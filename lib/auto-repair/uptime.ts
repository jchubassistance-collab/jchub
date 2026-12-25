/**
 * The availability watch of the production site, run by .github/workflows/uptime.yml
 * (scripts/auto-repair/uptime.mjs), outside Vercel: it still speaks when the site, its crons and
 * its own alerts are down. Pure functions, no network.
 */

export type ProbeState = 'ok' | 'paused' | 'error' | 'unreachable' | 'blocked';
export type Probe = { url: string; state: ProbeState; status: number; detail: string };

/**
 * One answer of the site. A Vercel deployment paused or disabled (usage limits, billing) answers
 * 402 with its code in the body: no code fix can help, the admin has to act on the account. A 403
 * or 429 is the firewall refusing the watcher, not the site being down.
 */
export function classifyResponse(url: string, status: number, body = '', error = ''): Probe {
  if (!status) return { url, state: 'unreachable', status: 0, detail: error || 'Pas de réponse' };
  const code = body.match(/\b(DEPLOYMENT_[A-Z_]+|FUNCTION_[A-Z_]+|MIDDLEWARE_[A-Z_]+|NOT_FOUND)\b/)?.[1] ?? '';
  if (status === 402 || /^DEPLOYMENT_(DISABLED|PAUSED|BLOCKED)$/.test(code)) return { url, state: 'paused', status, detail: code || `HTTP ${status}` };
  if (status === 403 || status === 429) return { url, state: 'blocked', status, detail: `HTTP ${status}` };
  if (status >= 200 && status < 400) return { url, state: 'ok', status, detail: `HTTP ${status}` };
  return { url, state: 'error', status, detail: code ? `HTTP ${status} · ${code}` : `HTTP ${status}` };
}

export type SiteState = 'up' | 'paused' | 'down' | 'unknown';

/** The site as a whole: down when no page answers, paused when Vercel says so. */
export function siteState(probes: Probe[]): SiteState {
  if (!probes.length) return 'unknown';
  if (probes.some((probe) => probe.state === 'ok')) return 'up';
  if (probes.some((probe) => probe.state === 'paused')) return 'paused';
  if (probes.every((probe) => probe.state === 'blocked')) return 'unknown';
  return 'down';
}

/** « 2 h 15 min », « 3 j 4 h », « 12 min ». */
export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  return `${Math.floor(hours / 24)} j${hours % 24 ? ` ${hours % 24} h` : ''}`;
}

/** While the site stays down, a reminder every few hours, not every check. */
export const REMINDER_EVERY_MS = 6 * 3600_000;
export function reminderDue(lastTold: number, now: number): boolean {
  return now - lastTold >= REMINDER_EVERY_MS;
}

/** What the outage issue remembers, in a hidden line of its body or comments. */
export function uptimeMarker(state: { since: number; told: number; cause: SiteState }): string {
  return `<!-- uptime ${JSON.stringify(state)} -->`;
}
export function parseUptimeMarkers(texts: string[]): { since: number; told: number; cause: SiteState } | null {
  let found: { since: number; told: number; cause: SiteState } | null = null;
  for (const text of texts) {
    const match = text.match(/<!-- uptime (\{[^}]*\}) -->/);
    if (!match) continue;
    try {
      const value = JSON.parse(match[1]);
      if (Number.isFinite(value.since) && Number.isFinite(value.told)) found = value;
    } catch { /* Ignored. */ }
  }
  return found;
}
