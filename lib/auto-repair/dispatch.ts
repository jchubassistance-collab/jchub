import 'server-only';
import { github, githubRepo } from '@/lib/auto-repair/github';
import { encodeIncident, shouldRepairIncident, type ServerIncident } from '@/lib/auto-repair/incident';

/** Errors already handed over by this server instance: a burst of the same error starts one repair. */
const started = new Map<string, number>();
const RESTART_AFTER_MS = 6 * 60 * 60_000;

/**
 * Called by recordError for every stored error: starts .github/workflows/auto-repair.yml for a new
 * production server error (and when it keeps coming back). Never throws and never waits more than
 * a few seconds: a report must not fail because GitHub is slow. AUTOREPAIR_INCIDENTS=off stops it.
 */
export async function requestIncidentRepair(incident: ServerIncident, context: { environment: string }): Promise<void> {
  if (!shouldRepairIncident({
    environment: context.environment,
    status: incident.status,
    source: incident.source,
    occurrence: incident.occurrences,
    path: incident.path,
    enabled: process.env.AUTOREPAIR_INCIDENTS,
  })) return;
  const key = `${incident.fingerprint}:${incident.occurrences}`;
  const now = Date.now();
  if (now - (started.get(key) ?? 0) < RESTART_AFTER_MS) return;
  started.set(key, now);

  const repo = githubRepo();
  if (!repo) return;
  try {
    await github(repo, '/actions/workflows/auto-repair.yml/dispatches', {
      method: 'POST',
      body: { ref: repo.base, inputs: { incident: encodeIncident(incident) } },
      timeoutMs: 5000,
    });
  } catch (error) {
    started.delete(key);
    console.warn('Auto-repair non lancé pour une erreur serveur.', error instanceof Error ? error.message : error);
  }
}
