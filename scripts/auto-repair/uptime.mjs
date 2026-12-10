/**
 * Availability watch of the production site, run by .github/workflows/uptime.yml, outside Vercel.
 *   check   — a few pages, twice 30 s apart before deciding. Down: one Telegram message and an open
 *             issue labelled "uptime" (the outage's memory), a reminder every 6 h, a message when
 *             it is back and the issue closed;
 *   tokens  — once a day: the accesses the auto-repair needs still work (Vercel, Gemini, Telegram).
 * Rules: lib/auto-repair/uptime.ts. Env: AUTOREPAIR_SITE_URL, AUTOREPAIR_UPTIME_PATHS, GH_TOKEN,
 * GITHUB_REPOSITORY, the bot's token and admin ids; for tokens VERCEL_TOKEN and GEMINI_API_KEY.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import {
  classifyResponse, formatDuration, parseUptimeMarkers, reminderDue, siteState, uptimeMarker,
} from '../../lib/auto-repair/uptime.ts';
import { REPAIR_MESSAGES, linkKeyboard, notifyAdmins } from '../../lib/auto-repair/telegram.ts';

const env = process.env;
const REPO = env.GITHUB_REPOSITORY;
const SITE = (env.AUTOREPAIR_SITE_URL?.trim() || 'https://jchub.dev').replace(/\/$/, '');
const PATHS = env.AUTOREPAIR_UPTIME_PATHS?.split(',').map((path) => path.trim()).filter(Boolean) ?? ['/fr', '/en', '/fr/blog'];
const LABEL = 'uptime';
const RUN_URL = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${REPO}/actions/runs/${env.GITHUB_RUN_ID || ''}`;
const sleep = (seconds) => new Promise((resolve) => { setTimeout(resolve, seconds * 1000); });
const gh = (args) => execFileSync('gh', [...args, '--repo', REPO], { encoding: 'utf8' }).trim();
const summary = (markdown) => { if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`); console.log(markdown); };

async function probe(path) {
  const url = `${SITE}${path}`;
  try {
    const response = await fetch(`${url}${url.includes('?') ? '&' : '?'}uptime=${Date.now()}`, {
      redirect: 'follow', signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'jchub-uptime/1.0 (+https://jchub.dev)' },
    });
    const body = response.status === 200 ? '' : (await response.text().catch(() => '')).slice(0, 2000);
    return classifyResponse(path, response.status, body);
  } catch (error) {
    return classifyResponse(path, 0, '', error?.name === 'TimeoutError' ? 'Pas de réponse en 20 s' : String(error?.message || error));
  }
}

const probeAll = () => Promise.all(PATHS.map(probe));
const lines = (probes) => probes.map((item) => `${item.url} → ${item.detail}`);

function openIssue() {
  const issues = JSON.parse(gh(['issue', 'list', '--label', LABEL, '--state', 'open', '--json', 'number,body,comments']));
  const issue = issues[0];
  if (!issue) return null;
  return { number: issue.number, memory: parseUptimeMarkers([issue.body || '', ...(issue.comments || []).map((comment) => comment.body || '')]) };
}

async function check() {
  let probes = await probeAll();
  let state = siteState(probes);
  if (state !== 'up') {
    // A single bad answer is not an outage: the pages are asked again 30 s later.
    await sleep(30);
    probes = await probeAll();
    state = siteState(probes);
  }
  summary(`${SITE} : ${state} · ${lines(probes).join(' · ')}`);
  if (state === 'unknown') return; // The firewall refuses the watcher: nothing can be said about the site.

  const now = Date.now();
  const issue = openIssue();
  const keyboard = linkKeyboard([['🌐 Site', SITE], ['⚙️ Contrôle', RUN_URL]]);

  if (state === 'up') {
    if (!issue) return;
    const duration = formatDuration(now - (issue.memory?.since ?? now));
    await notifyAdmins(REPAIR_MESSAGES.siteBack(duration), { keyboard: linkKeyboard([['🌐 Site', SITE]]) });
    gh(['issue', 'close', String(issue.number), '--comment', `✅ Site rétabli après ${duration} de coupure.`]);
    return;
  }

  if (!issue) {
    try { gh(['label', 'create', LABEL, '--color', 'b60205', '--force', '--description', 'Site hors ligne (sentinelle)']); } catch { /* Already there. */ }
    await notifyAdmins(REPAIR_MESSAGES.siteDown(state, lines(probes), now), { keyboard });
    gh(['issue', 'create', '--label', LABEL, '--title', state === 'paused' ? '🛑 Site hors ligne : déploiement Vercel suspendu' : '🔴 Site hors ligne',
      '--body', `${lines(probes).map((line) => `- ${line}`).join('\n')}\n\nCe ticket se ferme tout seul quand le site répond de nouveau.\n\n${uptimeMarker({ since: now, told: now, cause: state })}`]);
    return;
  }

  const memory = issue.memory ?? { since: now, told: 0, cause: state };
  const changed = memory.cause !== state;
  if (!changed && !reminderDue(memory.told, now)) return;
  await notifyAdmins(changed
    ? REPAIR_MESSAGES.siteDown(state, lines(probes), memory.since)
    : REPAIR_MESSAGES.siteStillDown(state, formatDuration(now - memory.since), lines(probes)), { keyboard });
  gh(['issue', 'comment', String(issue.number), '--body', `${changed ? 'Cause changée' : 'Rappel'} : ${lines(probes).join(' · ')}\n\n${uptimeMarker({ since: memory.since, told: now, cause: state })}`]);
}

async function tokens() {
  const problems = [];
  const call = async (name, url, headers, hint) => {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
      if (response.status === 401 || response.status === 403) problems.push(`${name} refusé (HTTP ${response.status}) : ${hint}`);
      else if (!response.ok) console.warn(`${name} : HTTP ${response.status}, sans doute passager.`);
    } catch (error) {
      console.warn(`${name} injoignable : ${error.message}`);
    }
  };
  if (env.VERCEL_TOKEN) await call('VERCEL_TOKEN', 'https://api.vercel.com/v2/user', { Authorization: `Bearer ${env.VERCEL_TOKEN}` }, 'les déploiements automatiques échoueront. Crée un jeton sur vercel.com › Account › Tokens.');
  else problems.push('VERCEL_TOKEN absent des secrets GitHub : les déploiements automatiques échoueront.');
  if (env.GEMINI_API_KEY) await call('GEMINI_API_KEY', 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { 'x-goog-api-key': env.GEMINI_API_KEY }, 'aucune réparation ne pourra être préparée. Crée une clé sur aistudio.google.com.');
  else problems.push('GEMINI_API_KEY absent des secrets GitHub : aucune réparation ne pourra être préparée.');

  // The bot itself: if it cannot speak, the failed run is the only signal left (GitHub e-mails it).
  const bot = await fetch(`https://api.telegram.org/bot${env.AUTOREPAIR_TELEGRAM_BOT_TOKEN}/getMe`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!bot?.ok) { console.error('::error::Le jeton du bot Telegram (AUTOREPAIR_TELEGRAM_BOT_TOKEN) ne fonctionne plus.'); process.exitCode = 1; }

  summary(problems.length ? `🔑 ${problems.join(' · ')}` : '🔑 Accès Vercel, Gemini et Telegram valides.');
  if (problems.length) await notifyAdmins(REPAIR_MESSAGES.tokensBroken(problems), { keyboard: linkKeyboard([['⚙️ Contrôle', RUN_URL]]) });
}

const commands = { check, tokens };
const command = commands[process.argv[2]];
if (!command) { console.error(`Commande inconnue : ${process.argv[2]} (check ou tokens).`); process.exit(1); }
await command();
