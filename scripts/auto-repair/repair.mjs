/**
 * Auto-repair, run by .github/workflows/auto-repair.yml, for two kinds of incidents:
 *   - FAILED_RUN_ID: the CI failed on main. The failure is reproduced, then repaired;
 *   - INCIDENT: a production server error sent by the site (lib/auto-repair/dispatch.ts);
 *   - SEO_REPORT: errors of the daily technical SEO check (scripts/auto-repair/seo-scan.mjs).
 * Gemini proposes the smallest fix, it is applied and checked (types, lint, tests), a few attempts.
 * lib/auto-repair/policy.ts then routes the result: database → the admin is only told; a production
 * incident → always the admin's approval on Telegram; a small CI fix outside sensitive areas →
 * deployed automatically. Nothing is deployed from here: auto-repair-deploy.yml checks again first.
 *
 * Env: GH_TOKEN, GITHUB_REPOSITORY, GEMINI_API_KEY, AUTOREPAIR_TELEGRAM_BOT_TOKEN, admin ids;
 * optional AUTOREPAIR_MODEL, AUTOREPAIR_MAX_ATTEMPTS (3), AUTOREPAIR_DAILY_LIMIT (5),
 * AUTOREPAIR_BASE_BRANCH (main), AUTOREPAIR_ADMIN_HOST (admin.jchub.dev).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DATABASE_PATTERNS, changedDatabasePackages, cleanLog, decideRoute, failureSignature, filesInLog,
  matchesAny, normalizePath, usesDatabase,
} from '../../lib/auto-repair/policy.ts';
import { decodeIncident, importedModules, routeFileMatcher } from '../../lib/auto-repair/incident.ts';
import { SITE_CODES, problemLines } from '../../lib/auto-repair/seo.ts';
import {
  REPAIR_MESSAGES, approvalKeyboard, linkKeyboard, notifyAdmins, threadComment,
} from '../../lib/auto-repair/telegram.ts';

const env = process.env;
const REPO = env.GITHUB_REPOSITORY;
const SERVER = env.GITHUB_SERVER_URL || 'https://github.com';
const BASE = env.AUTOREPAIR_BASE_BRANCH?.trim() || 'main';
const ADMIN_HOST = env.AUTOREPAIR_ADMIN_HOST?.trim() || 'admin.jchub.dev';
const MAX_ATTEMPTS = clampInt(env.AUTOREPAIR_MAX_ATTEMPTS, 3, 1, 5);
const DAILY_LIMIT = clampInt(env.AUTOREPAIR_DAILY_LIMIT, 5, 1, 20);
// Strongest first; the others take over when a model has no quota or stays overloaded.
const MODELS = Array.from(new Set([env.AUTOREPAIR_MODEL, 'gemini-pro-latest', 'gemini-flash-latest', 'gemini-3.5-flash', 'gemini-flash-lite-latest'].map((model) => model?.trim()).filter(Boolean)));
/** Waits before trying an overloaded model again (503, 500, rate limit), in seconds. */
const RETRY_DELAYS = [15, 45];
const CHECKS = [
  { name: 'Types', command: ['npm', 'run', '-s', 'typecheck'] },
  { name: 'Lint', command: ['npm', 'run', '-s', 'lint'] },
  { name: 'Tests', command: ['npm', 'test'] },
];
const LABELS = { base: 'auto-repair', auto: 'auto-repair/auto', pending: 'auto-repair/pending', approved: 'auto-repair/approved', rejected: 'auto-repair/rejected', incident: 'auto-repair/incident', seo: 'auto-repair/seo' };
const MAX_FILE_CHARS = 60_000;
const MAX_CONTEXT_CHARS = 300_000;
const OWN_RUN_URL = env.GITHUB_RUN_ID ? `${SERVER}/${REPO}/actions/runs/${env.GITHUB_RUN_ID}` : '';

function clampInt(value, fallback, min, max) {
  const number = Number.parseInt(value ?? '', 10);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}
const log = (...parts) => console.log('[auto-repair]', ...parts);
const sh = (command, args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 << 20 }).trim();
const tail = (text, max) => (text.length > max ? `…${text.slice(-max)}` : text);
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const gh = (args) => sh('gh', [...args, '--repo', REPO]);

function output(name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${String(value).replace(/\n/g, ' ')}\n`);
}
function summary(markdown) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  log(markdown);
}
async function tell(html, options = {}) {
  const sent = await notifyAdmins(html, options);
  if (!sent.length) console.warn('[auto-repair] Telegram non configuré ou injoignable : message non envoyé.');
  return sent;
}

// ---------------------------------------------------------------------------------------------
// Checks and edits

function runChecks() {
  const failures = [];
  for (const check of CHECKS) {
    const result = spawnSync(check.command[0], check.command.slice(1), {
      encoding: 'utf8', maxBuffer: 64 << 20, env: { ...env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    if (result.status !== 0) failures.push({ name: check.name, output: tail(`${result.stdout || ''}\n${result.stderr || ''}`.trim(), 12_000) });
  }
  // `next typegen` (run by the type check) rewrites this generated file: it is never part of a repair.
  try { sh('git', ['checkout', '-q', '--', 'next-env.d.ts']); } catch { /* Unchanged or absent. */ }
  return failures;
}
const describeFailures = (failures) => failures.map((failure) => `### ${failure.name}\n${failure.output}`).join('\n\n');

function resetTree() {
  sh('git', ['reset', '--hard', '-q']);
  sh('git', ['clean', '-fdq']);
}

/** Paths an answer may write: inside the project, never git, dependencies, builds or the database. */
function checkPath(rawPath) {
  const path = normalizePath(String(rawPath || '').trim());
  if (!path || path.startsWith('/') || path.split('/').includes('..') || /^(\.git|node_modules|\.next|\.vercel)(\/|$)/.test(path)) {
    return { error: `Chemin refusé : ${rawPath}` };
  }
  if (matchesAny(path, DATABASE_PATTERNS)) return { database: true, error: `${path} fait partie de la base de données.` };
  return { path };
}

function applyEdits(edits) {
  for (const edit of edits) {
    const checked = checkPath(edit.path);
    if (checked.error) return checked;
    const { path } = checked;
    const search = typeof edit.search === 'string' ? edit.search : '';
    const replace = typeof edit.replace === 'string' ? edit.replace : '';
    if (!search) {
      if (existsSync(path)) return { error: `${path} existe déjà : pour le modifier, "search" doit contenir le texte à remplacer.` };
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, replace);
      continue;
    }
    if (!existsSync(path)) return { error: `${path} n’existe pas.` };
    const content = readFileSync(path, 'utf8');
    const count = content.split(search).length - 1;
    if (count !== 1) return { error: `Dans ${path}, le texte "search" apparaît ${count} fois (il doit apparaître exactement une fois) : ${clip(search, 160)}` };
    writeFileSync(path, content.replace(search, () => replace));
  }
  return {};
}

function readContext(paths) {
  const parts = [];
  let total = 0;
  for (const raw of paths) {
    // Reading a database file to understand an error is fine: only writing to it is refused.
    const checked = checkPath(raw);
    const path = checked.path || (checked.database ? normalizePath(String(raw)) : null);
    if (!path || !existsSync(path) || !statSync(path).isFile()) continue;
    const content = readFileSync(path, 'utf8');
    const block = `--- ${path}${checked.database ? ' (base de données : lecture seule)' : ''} ---\n${content.length > MAX_FILE_CHARS ? `${content.slice(0, MAX_FILE_CHARS)}\n[… fichier tronqué]` : content}`;
    if (total + block.length > MAX_CONTEXT_CHARS) break;
    parts.push(block);
    total += block.length;
  }
  return parts.join('\n\n');
}

/** A module path without extension (lib/blog) → the file that exists (lib/blog.ts, lib/blog/index.ts…). */
function resolveModule(path) {
  for (const suffix of ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx']) {
    const candidate = `${path}${suffix}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The model

const RULES = [
  'Règles strictes :',
  `- Ne modifie JAMAIS ces fichiers, qui sont la base de données : ${DATABASE_PATTERNS.join(', ')}. Si la cause est dans la base de données, réponds "cause": "database" sans modification.`,
  '- Ne supprime pas, ne saute pas (skip/todo) et n’affaiblis pas un test ou une assertion : corrige le code.',
  '- Pas de eslint-disable, @ts-ignore, @ts-expect-error, ni de "any" ajouté pour faire taire une erreur. Pas de try/catch qui avale l’erreur sans la traiter.',
  '- Ne touche à package.json ou package-lock.json que si l’erreur l’exige vraiment.',
  '- Garde le style du fichier (indentation, guillemets, commentaires en anglais, textes du site en français).',
  '- Chaque modification : "search" est un extrait EXACT du fichier actuel, présent une seule fois, assez long pour être unique ; "replace" est le nouveau texte. Pour créer un fichier : "search" vide.',
  '- S’il te manque un fichier pour comprendre, mets son chemin dans "needFiles" et laisse "edits" vide.',
  '',
  'Réponds uniquement avec ce JSON :',
  '{"diagnosis": "cause en français, 1 ou 2 phrases simples", "cause": "code" | "external" | "database" | "unknown", "advice": "si ce n’est pas du code : ce que l’admin peut faire, en une phrase", "needFiles": [], "edits": [{"path": "…", "search": "…", "replace": "…"}]}',
  '"external" = service tiers, quota, réseau, configuration ou variable d’environnement : pas de correctif de code. Ne propose des "edits" que pour "cause": "code".',
].join('\n');

function prompt({ intro, evidence, files, previous }) {
  return [
    'Tu es l’agent d’auto-repair du site JcHub : Next.js 16 (App Router, dossier app/[locale]), TypeScript, next-intl, Tailwind, déployé sur Vercel.',
    intro,
    '',
    RULES,
    '',
    evidence,
    ...(previous ? ['', '## Tentative précédente (annulée)', `Modifications :\n${tail(previous.diff, 15_000)}`, '', `Résultat :\n${tail(previous.problem, 12_000)}`] : []),
    '',
    '## Fichiers',
    files || '(aucun fichier repéré)',
  ].join('\n');
}

const sleep = (seconds) => new Promise((resolve) => { setTimeout(resolve, seconds * 1000); });

/** A failed call worth retrying on the same model: overloaded or rate-limited, not out of quota. */
function isTransient(status, message) {
  if (status === 500 || status === 502 || status === 503 || status === 504) return true;
  return status === 429 && !/quota|billing|plan/i.test(message);
}

async function callGemini(model, key, text) {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text }] }], generationConfig: { temperature: 0.1, responseMimeType: 'application/json' } }),
    signal: AbortSignal.timeout(240_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = String(data?.error?.message || '');
    const error = new Error(`${model} : ${response.status} ${clip(message, 200)}`);
    error.transient = isTransient(response.status, message);
    throw error;
  }
  const answer = (data.candidates?.[0]?.content?.parts ?? []).map((part) => part.text || '').join('');
  return JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/g, ''));
}

async function askGemini(text) {
  const key = env.GEMINI_API_KEY?.trim();
  if (!key) throw new Error('GEMINI_API_KEY manquant dans les secrets GitHub.');
  let lastError = null;
  for (const model of MODELS) {
    for (let retry = 0; retry <= RETRY_DELAYS.length; retry += 1) {
      try {
        const json = await callGemini(model, key, text);
        log(`Réponse de ${model}.`);
        const cause = ['code', 'external', 'database', 'unknown'].includes(json.cause) ? json.cause : (json.database === true ? 'database' : 'code');
        return {
          diagnosis: clip(String(json.diagnosis || 'Cause non précisée.'), 800),
          cause,
          advice: clip(String(json.advice || ''), 600),
          needFiles: Array.isArray(json.needFiles) ? json.needFiles.map(String).slice(0, 10) : [],
          edits: cause === 'code' && Array.isArray(json.edits) ? json.edits.slice(0, 20) : [],
        };
      } catch (error) {
        lastError = error;
        // Out of quota or unknown model: no use waiting, the next model takes over.
        if (!error.transient || retry === RETRY_DELAYS.length) { log(`Modèle ${model} indisponible : ${error.message}`); break; }
        log(`Modèle ${model} surchargé, nouvel essai dans ${RETRY_DELAYS[retry]} s : ${error.message}`);
        await sleep(RETRY_DELAYS[retry]);
      }
    }
  }
  throw new Error(`Aucun modèle Gemini disponible (${MODELS.join(', ')}). Dernière erreur : ${lastError?.message || 'inconnue'}`);
}

/**
 * The repair loop shared by both kinds: ask, apply, check, retry with what went wrong.
 * Returns { outcome: 'fixed' | 'not-code' | 'database' | 'failed', diagnosis, cause, advice, problem }.
 */
async function attemptRepair({ intro, evidence, paths }) {
  let contextPaths = paths;
  let previous = null;
  let last = { diagnosis: 'Cause non trouvée.', cause: 'unknown', advice: '' };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    log(`Tentative ${attempt}/${MAX_ATTEMPTS} — fichiers : ${contextPaths.join(', ') || 'aucun'}`);
    const answer = await askGemini(prompt({ intro, evidence, files: readContext(contextPaths), previous }));
    last = answer;
    if (answer.cause === 'database') return { outcome: 'database', ...answer, problem: 'Le modèle situe la cause dans la base de données.' };
    if (answer.cause === 'external' || answer.cause === 'unknown') {
      // Before giving up on code, the model may ask for files it has not seen.
      const more = answer.needFiles.filter((path) => !contextPaths.includes(path));
      if (answer.cause === 'unknown' && more.length && attempt < MAX_ATTEMPTS) {
        contextPaths = [...contextPaths, ...more].slice(0, 24);
        previous = { diff: '(aucune)', problem: `Fichiers ajoutés : ${more.join(', ')}` };
        continue;
      }
      return { outcome: 'not-code', ...answer, problem: '' };
    }
    if (!answer.edits.length) {
      const more = answer.needFiles.filter((path) => !contextPaths.includes(path));
      contextPaths = [...contextPaths, ...more].slice(0, 24);
      previous = { diff: '(aucune)', problem: more.length ? `Fichiers ajoutés : ${more.join(', ')}` : 'Aucune modification proposée.' };
      continue;
    }

    const applied = applyEdits(answer.edits);
    if (applied.database) { resetTree(); return { outcome: 'database', ...answer, problem: applied.error }; }
    if (applied.error) {
      resetTree();
      previous = { diff: JSON.stringify(answer.edits).slice(0, 15_000), problem: applied.error };
      continue;
    }

    const after = runChecks();
    if (!after.length) return { outcome: 'fixed', ...answer, problem: '' };
    previous = { diff: sh('git', ['diff']), problem: describeFailures(after) };
    contextPaths = Array.from(new Set([...contextPaths, ...filesInLog(describeFailures(after))])).slice(0, 24);
    resetTree();
  }
  return { outcome: 'failed', ...last, problem: previous?.problem || '' };
}

// ---------------------------------------------------------------------------------------------
// GitHub

function ensureLabels() {
  const colors = { [LABELS.base]: '5319e7', [LABELS.auto]: '0e8a16', [LABELS.pending]: 'fbca04', [LABELS.approved]: '1d76db', [LABELS.rejected]: 'b60205', [LABELS.incident]: 'd93f0b', [LABELS.seo]: '0052cc' };
  for (const [name, color] of Object.entries(colors)) {
    try { gh(['label', 'create', name, '--color', color, '--force', '--description', 'Réparation automatique']); } catch { /* Already there: fine. */ }
  }
}

function existingRepair(branch) {
  const found = JSON.parse(gh(['pr', 'list', '--state', 'all', '--head', branch, '--json', 'number,state,url']));
  return found[0] ?? null;
}

function dailyLimitReached() {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const recent = JSON.parse(gh(['pr', 'list', '--state', 'all', '--label', LABELS.base, '--search', `created:>=${since}`, '--json', 'number']));
  return recent.length >= DAILY_LIMIT;
}

/** Files changed by the repair, as the policy reads them (rename detection on). */
function changedFiles() {
  sh('git', ['add', '-A']);
  const stats = new Map(sh('git', ['diff', '--cached', '-M', '--numstat']).split('\n').filter(Boolean).map((line) => {
    const [additions, deletions, ...rest] = line.split('\t');
    const path = rest.join('\t').replace(/^.*\{.* => (.*)\}.*$/, '$1').replace(/^.* => /, '');
    return [path, { additions: Number(additions) || 0, deletions: Number(deletions) || 0 }];
  }));
  return sh('git', ['diff', '--cached', '-M', '--name-status']).split('\n').filter(Boolean).map((line) => {
    const [code, ...paths] = line.split('\t');
    const path = paths[paths.length - 1];
    const status = code.startsWith('A') ? 'added' : code.startsWith('D') ? 'deleted' : code.startsWith('R') ? 'renamed' : 'modified';
    const source = status === 'deleted' ? '' : readFileSync(path, 'utf8');
    return { path, status, ...(stats.get(path) ?? { additions: 0, deletions: 0 }), usesDatabase: usesDatabase(source) };
  });
}

/**
 * Commits the checked repair on its own branch, opens its pull request, then either starts the
 * deployment (route "auto") or asks the admin; the Telegram messages become the repair's thread.
 */
const KIND_TITLES = { ci: 'CI en échec', incident: 'Erreur serveur en production', seo: 'Contrôle SEO technique de la production' };
const KIND_HEADINGS = { ci: '🛠️ Réparation automatique de la CI', incident: '🔥 Réparation d’une erreur serveur', seo: '🔎 Réparation SEO technique' };

async function publish({ kind, branch, diagnosis, decision, files, origin, incident, seo }) {
  const title = `auto-repair: ${clip(diagnosis.replace(/\s+/g, ' '), 90)}`;
  sh('git', ['switch', '-q', '-c', branch]);
  sh('git', ['-c', 'user.name=jchub-auto-repair[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit', '-q', '-m', title,
    '-m', `${KIND_TITLES[kind]} : ${origin}\nCircuit : ${decision.route === 'auto' ? 'automatique' : 'approbation'}\n${decision.reasons.map((reason) => `- ${reason}`).join('\n')}`]);
  sh('git', ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);

  const body = [
    `## ${KIND_HEADINGS[kind]}`,
    '',
    ...(incident ? [
      `**Erreur** : \`${incident.name}: ${clip(incident.message, 200)}\``,
      `**Route** : \`${incident.route || incident.path}\` · vue ${incident.occurrences} fois`,
      '',
    ] : []),
    ...(seo ? [
      `**Problèmes** (${seo.facts.checked} pages contrôlées) :`,
      ...seo.facts.problems.map((line) => `- ${line}`),
      '',
    ] : []),
    `**Diagnostic** : ${diagnosis}`,
    '',
    `**Circuit** : ${decision.route === 'auto' ? 'automatique (petit correctif hors zones sensibles)' : 'approbation sur Telegram'}`,
    ...decision.reasons.map((reason) => `- ${reason}`),
    '',
    `**Fichiers** : ${files.map((file) => `\`${file.path}\` (+${file.additions} −${file.deletions})`).join(', ')}`,
    '',
    'Types, lint et tests passent sur ce commit. Le déploiement les relance avant de fusionner : s’ils échouent, rien n’est mis en production, même avec une approbation.',
    '',
    `Origine : ${origin}`,
    // Read again by seo-scan.mjs verify once deployed: the same problems on the same pages must be gone.
    ...(seo ? ['', `<!-- auto-repair:seo ${JSON.stringify({ signature: seo.signature, urls: seo.urls })} -->`] : []),
  ].join('\n');
  const labels = [LABELS.base, decision.route === 'auto' ? LABELS.auto : LABELS.pending, ...(kind === 'incident' ? [LABELS.incident] : []), ...(kind === 'seo' ? [LABELS.seo] : [])];
  gh(['pr', 'create', '--base', BASE, '--head', branch, '--title', title, '--body', body, ...labels.flatMap((label) => ['--label', label])]);
  const pr = JSON.parse(gh(['pr', 'view', branch, '--json', 'number,url,headRefOid']));
  output('pr', pr.number);
  output('sha', pr.headRefOid);
  // A push made with the workflow's token starts no workflow: the CI is asked for explicitly, for the record on the PR.
  try { gh(['workflow', 'run', 'ci.yml', '--ref', branch]); } catch (error) { log(`CI de la PR non lancée : ${error.message}`); }

  const repair = {
    kind, diagnosis, reasons: decision.reasons, pr: pr.number, prUrl: pr.url, runUrl: kind === 'ci' ? origin : undefined,
    files: files.map(({ path, additions, deletions }) => ({ path, additions, deletions })), incident: incident ? incidentFacts(incident) : undefined, seo: seo?.facts,
  };
  let sent;
  if (decision.route === 'auto') {
    gh(['workflow', 'run', 'auto-repair-deploy.yml', '--ref', BASE, '-f', `pr=${pr.number}`, '-f', `sha=${pr.headRefOid}`]);
    sent = await tell(REPAIR_MESSAGES.autoDeploying(repair), { keyboard: linkKeyboard([['🔍 Correctif', `${pr.url}/files`], ['⚙️ CI', repair.runUrl]]) });
    summary(`Réparation automatique : ${pr.url}, déploiement lancé.`);
  } else {
    sent = await tell(REPAIR_MESSAGES.approval(repair), { keyboard: approvalKeyboard({ pr: pr.number, sha: pr.headRefOid, prUrl: pr.url, reportUrl: repair.incident?.reportUrl, runUrl: repair.runUrl }) });
    summary(`Réparation en attente d’approbation : ${pr.url}`);
  }
  if (sent.length) {
    try { gh(['pr', 'comment', String(pr.number), '--body', threadComment(sent)]); } catch (error) { log(`Fil Telegram non enregistré : ${error.message}`); }
  }
}

// ---------------------------------------------------------------------------------------------
// CI failure on main

async function repairCi(runId) {
  const run = JSON.parse(gh(['run', 'view', runId, '--json', 'headSha,headBranch,attempt,conclusion,url']));
  const runUrl = run.url || `${SERVER}/${REPO}/actions/runs/${runId}`;
  if (run.conclusion !== 'failure') { summary(`La CI ${runId} n’est pas en échec (${run.conclusion}) : rien à réparer.`); return; }
  if (run.headBranch !== BASE) { summary(`La CI ${runId} concerne ${run.headBranch}, pas ${BASE} : ignorée.`); return; }

  const latest = sh('git', ['ls-remote', 'origin', `refs/heads/${BASE}`]).split('\t')[0];
  if (latest && latest !== run.headSha) { summary(`${BASE} a avancé depuis ce commit (${run.headSha.slice(0, 7)} → ${latest.slice(0, 7)}) : la CI du nouveau commit décidera.`); return; }
  if (sh('git', ['rev-parse', 'HEAD']) !== run.headSha) sh('git', ['checkout', '-q', '--detach', run.headSha]);

  if (/^auto-repair:/i.test(sh('git', ['log', '-1', '--format=%s']))) {
    await tell(REPAIR_MESSAGES.loopGuard(), { keyboard: linkKeyboard([['⚙️ CI', runUrl]]) });
    summary('Échec sur un commit de l’auto-repair : pas de nouvelle tentative.');
    return;
  }

  let ciLog = '';
  try { ciLog = gh(['run', 'view', runId, '--log-failed']); } catch (error) { log(`Journal indisponible : ${error.message}`); }

  const failures = runChecks();
  if (!failures.length) {
    // Not reproduced here: a network hiccup or a flaky step. One automatic re-run, then the admin.
    if (Number(run.attempt) <= 1) {
      gh(['run', 'rerun', runId, '--failed']);
      summary('Échec non reproduit (sans doute passager) : la CI est relancée une fois.');
    } else {
      await tell(REPAIR_MESSAGES.failed('Échec de la CI que je n’arrive pas à reproduire : types, lint et tests passent ici.', tail(cleanLog(ciLog), 600)), { keyboard: linkKeyboard([['⚙️ CI', runUrl]]) });
      summary('Échec non reproduit après relance : admin prévenu.');
    }
    return;
  }

  const fingerprint = createHash('sha256').update(failureSignature(`${describeFailures(failures)}\n${ciLog}`)).digest('hex').slice(0, 10);
  const branch = `auto-repair/${fingerprint}`;
  ensureLabels();
  const existing = existingRepair(branch);
  if (existing) { summary(`Cette panne (${fingerprint}) a déjà une réparation : ${existing.url} (${existing.state}). Pas de nouvelle tentative.`); return; }
  if (dailyLimitReached()) { await tell(REPAIR_MESSAGES.limitReached(DAILY_LIMIT), { keyboard: linkKeyboard([['⚙️ CI', runUrl]]) }); summary('Limite quotidienne atteinte.'); return; }

  const result = await attemptRepair({
    intro: 'La CI de la branche main échoue. Trouve la cause et corrige-la avec le plus petit changement possible.',
    evidence: ['## Erreurs reproduites', describeFailures(failures), '', '## Journal de la CI (fin)', tail(cleanLog(ciLog), 15_000)].join('\n'),
    paths: filesInLog(`${describeFailures(failures)}\n${ciLog}`).slice(0, 12),
  });
  const keyboard = linkKeyboard([['⚙️ CI', runUrl]]);
  if (result.outcome === 'database') { await tell(REPAIR_MESSAGES.database(result.diagnosis, [result.problem]), { keyboard }); summary(`Base de données : ${result.diagnosis}`); return; }
  if (result.outcome !== 'fixed') {
    const details = result.outcome === 'not-code' ? (result.advice || result.diagnosis) : `Après ${MAX_ATTEMPTS} tentatives, les vérifications échouent encore.\n\n${tail(result.problem || describeFailures(failures), 600)}`;
    await tell(REPAIR_MESSAGES.failed(result.diagnosis, details), { keyboard });
    summary(`Réparation impossible : ${result.diagnosis}`);
    return;
  }

  const files = changedFiles();
  const decision = decideRoute(files, { databasePackages: changedDatabasePackages(sh('git', ['show', 'HEAD:package.json']), readFileSync('package.json', 'utf8')) });
  output('route', decision.route);
  if (decision.route === 'forbidden') { resetTree(); await tell(REPAIR_MESSAGES.database(result.diagnosis, decision.reasons), { keyboard }); summary(`Bloquée : ${decision.reasons.join(' ')}`); return; }
  await publish({ kind: 'ci', branch, diagnosis: result.diagnosis, decision, files, origin: runUrl });
}

// ---------------------------------------------------------------------------------------------
// Server error in production

function incidentFacts(incident) {
  return {
    route: incident.route || incident.path, name: incident.name, message: incident.message, status: incident.status,
    occurrences: incident.occurrences, firstAt: incident.firstAt,
    reportUrl: incident.reportId ? `https://${ADMIN_HOST}/admin/reports/${encodeURIComponent(incident.reportId)}` : undefined,
  };
}

/** Source files behind the error: the route's files, those named in the stack, and what they import. */
function incidentPaths(incident) {
  return filesForRoutes([incident.route, incident.path], filesInLog(incident.stack).filter((file) => existsSync(file)));
}

/** The files of these routes (page or route handler first, then layouts), the extra files, and what they import. */
function filesForRoutes(routes, extra = [], max = 14) {
  const appFiles = sh('git', ['ls-files', 'app']).split('\n').filter(Boolean);
  const routeFiles = [];
  for (const route of routes) {
    const matcher = route ? routeFileMatcher(route) : null;
    if (!matcher) continue;
    // The deepest folder first (its page or route handler), then the layouts around it.
    routeFiles.push(...appFiles.filter((file) => matcher.test(file)).sort((a, b) => Number(/\/(page|route)\./.test(b)) - Number(/\/(page|route)\./.test(a))));
  }
  const direct = Array.from(new Set([...routeFiles.slice(0, 6), ...extra.filter((file) => existsSync(file))]));
  const dependencies = [];
  for (const file of direct) {
    if (!existsSync(file)) continue;
    for (const imported of importedModules(readFileSync(file, 'utf8'), file)) {
      const resolved = resolveModule(imported);
      if (resolved && !resolved.startsWith('lib/auto-repair/') && !/^(components\/ui|i18n)\//.test(resolved)) dependencies.push(resolved);
    }
  }
  return Array.from(new Set([...direct, ...dependencies])).slice(0, max);
}

async function repairIncident(incident) {
  const facts = incidentFacts(incident);
  const reportKeyboard = linkKeyboard([['📄 Rapport', facts.reportUrl], ['⚙️ Auto-repair', OWN_RUN_URL]]);
  const branch = `auto-repair/err-${incident.fingerprint}`;
  ensureLabels();

  const existing = existingRepair(branch);
  if (existing) {
    if (existing.state === 'MERGED') await tell(REPAIR_MESSAGES.recurrence(facts, existing.number), { keyboard: linkKeyboard([['📄 Rapport', facts.reportUrl], ['🔍 PR', existing.url]]) });
    summary(`Erreur ${incident.fingerprint} déjà traitée : ${existing.url} (${existing.state}).`);
    return;
  }
  if (dailyLimitReached()) { await tell(REPAIR_MESSAGES.limitReached(DAILY_LIMIT), { keyboard: reportKeyboard }); summary('Limite quotidienne atteinte.'); return; }

  // The repair is checked against main: if main itself does not pass, the CI's own repair comes first.
  const baseline = runChecks();
  if (baseline.length) { summary(`${BASE} ne passe pas ses vérifications : la réparation de la CI passe d’abord.`); return; }

  const result = await attemptRepair({
    intro: 'Une erreur serveur se produit en production. Trouve la cause dans le code et corrige-la avec le plus petit changement possible, sans masquer l’erreur. Si la cause est hors du code (service tiers, quota, réseau, configuration), dis-le.',
    evidence: [
      '## Erreur en production',
      `Route : ${incident.route || '(inconnue)'} · chemin : ${incident.path || '?'} · méthode : ${incident.method || '?'} · statut : ${incident.status ?? '?'} · ${incident.source}`,
      `Vue ${incident.occurrences} fois.`,
      `${incident.name}: ${incident.message}${incident.code ? ` (code ${incident.code})` : ''}`,
      '',
      'Trace (code compilé par Next.js : repère la route et la fonction en cause) :',
      tail(incident.stack || '(pas de trace)', 12_000),
    ].join('\n'),
    paths: incidentPaths(incident),
  });

  if (result.outcome === 'database' || result.outcome === 'not-code') {
    const cause = result.outcome === 'database' ? 'database' : result.cause === 'external' ? 'external' : 'unknown';
    await tell(REPAIR_MESSAGES.diagnosis(cause, facts, result.diagnosis, result.advice || result.problem || 'À examiner à partir du rapport d’erreur.'), { keyboard: reportKeyboard });
    summary(`Diagnostic seulement (${cause}) : ${result.diagnosis}`);
    return;
  }
  if (result.outcome !== 'fixed') {
    await tell(REPAIR_MESSAGES.failed(result.diagnosis, `Après ${MAX_ATTEMPTS} tentatives, aucun correctif ne passe les vérifications.\n\n${tail(result.problem, 500)}`), { keyboard: reportKeyboard });
    summary(`Réparation impossible : ${result.diagnosis}`);
    return;
  }

  const files = changedFiles();
  const decision = decideRoute(files, {
    databasePackages: changedDatabasePackages(sh('git', ['show', 'HEAD:package.json']), readFileSync('package.json', 'utf8')),
    forceApproval: 'Erreur de production : ton accord est toujours demandé.',
  });
  output('route', decision.route);
  if (decision.route === 'forbidden') { resetTree(); await tell(REPAIR_MESSAGES.diagnosis('database', facts, result.diagnosis, decision.reasons.join(' ')), { keyboard: reportKeyboard }); return; }
  await publish({ kind: 'incident', branch, diagnosis: result.diagnosis, decision, files, origin: facts.reportUrl || OWN_RUN_URL, incident });
}

// ---------------------------------------------------------------------------------------------
// Technical SEO problems in production

/**
 * A notice that needs no pull request (diagnosis, failure) is kept as an issue: the same problems
 * are told again at most once a week, not every morning.
 */
function seoNoticeSent(fingerprint) {
  try {
    const since = new Date(Date.now() - 7 * 24 * 3600_000).toISOString().slice(0, 10);
    const found = JSON.parse(gh(['issue', 'list', '--state', 'all', '--label', LABELS.seo, '--search', `"seo-${fingerprint}" in:body created:>=${since}`, '--json', 'number']));
    return found.length > 0;
  } catch { return false; }
}
function recordSeoNotice(fingerprint, title, body) {
  try { gh(['issue', 'create', '--title', title, '--label', LABELS.base, '--label', LABELS.seo, '--body', `${body}\n\nEmpreinte : seo-${fingerprint} (le même problème n’est pas re-signalé avant 7 jours ; ferme ce ticket une fois traité).`]); } catch (error) { log(`Suivi SEO non enregistré : ${error.message}`); }
}

/** The files behind the problems: robots and sitemap for site-wide ones, the page templates otherwise. */
function seoPaths(report) {
  const siteWide = report.problems.some((problem) => SITE_CODES.includes(problem.code));
  const routes = [];
  const extra = [];
  for (const problem of report.problems) {
    if (SITE_CODES.includes(problem.code)) continue;
    const url = problem.examples[0]?.url;
    if (!url) continue;
    const path = new URL(url).pathname;
    routes.push(path);
    // An article written in content/articles: its file name is its French slug.
    const slug = path.match(/^\/(?:fr|en)\/blog\/([^/]+)$/)?.[1];
    if (slug && existsSync(`content/articles/${slug}.md`)) extra.push(`content/articles/${slug}.md`);
  }
  const shared = ['app/[locale]/layout.tsx', 'lib/seo.ts', 'lib/site-url.ts'];
  const site = siteWide ? ['app/robots.ts', 'app/sitemap.ts'] : [];
  return Array.from(new Set([...site, ...filesForRoutes(routes.slice(0, 4), [...extra, ...shared], 16)])).slice(0, 18);
}

async function repairSeo(report) {
  const errors = report.problems;
  if (!errors.length || report.outage) { summary(report.outage ? 'Panne plutôt que SEO : pas de réparation SEO.' : 'Aucune erreur SEO.'); return; }
  const fingerprint = createHash('sha256').update(report.signature).digest('hex').slice(0, 10);
  const branch = `auto-repair/seo-${fingerprint}`;
  const facts = { site: report.site, checked: report.checked, problems: problemLines(errors) };
  const runKeyboard = linkKeyboard([['⚙️ Contrôle SEO', OWN_RUN_URL]]);
  ensureLabels();

  const existing = existingRepair(branch);
  if (existing) {
    if (existing.state === 'MERGED' && !seoNoticeSent(fingerprint)) {
      await tell(REPAIR_MESSAGES.seoRecurrence(facts, existing.number), { keyboard: linkKeyboard([['🔍 PR', existing.url], ['⚙️ Contrôle SEO', OWN_RUN_URL]]) });
      recordSeoNotice(fingerprint, `🔁 SEO revenu après la PR #${existing.number}`, facts.problems.map((line) => `- ${line}`).join('\n'));
    }
    summary(`Ces problèmes SEO (${fingerprint}) ont déjà une réparation : ${existing.url} (${existing.state}).`);
    return;
  }
  if (seoNoticeSent(fingerprint)) { summary(`Ces problèmes SEO (${fingerprint}) ont déjà été signalés cette semaine.`); return; }
  if (dailyLimitReached()) { await tell(REPAIR_MESSAGES.limitReached(DAILY_LIMIT), { keyboard: runKeyboard }); summary('Limite quotidienne atteinte.'); return; }

  const baseline = runChecks();
  if (baseline.length) { summary(`${BASE} ne passe pas ses vérifications : la réparation de la CI passe d’abord.`); return; }

  const result = await attemptRepair({
    intro: [
      'Le contrôle SEO technique quotidien a lu les pages de la production comme Google les lit et a trouvé les erreurs ci-dessous.',
      'Corrige leur cause dans le code (métadonnées generateMetadata/metadata, sitemap, robots, données structurées, redirections) avec le plus petit changement possible, pour toutes les pages du même type.',
      'Les articles « live », les outils et les ressources viennent de Firestore (fichiers lib/*-store.ts, lecture seule) : un repli raisonnable dans le code est permis (ex. la description reprend l’extrait), mais si seul le contenu saisi dans l’admin peut corriger le problème, réponds "cause": "database".',
      'Ne mets pas noindex, ne retire pas de page du sitemap et ne change pas d’adresse pour faire disparaître une erreur : corrige la page.',
    ].join('\n'),
    evidence: [
      `## Erreurs SEO (${report.checked} pages contrôlées sur ${report.site})`,
      ...errors.map((problem) => [
        `### ${problem.label} · pages ${problem.template} · ${problem.count} page(s)`,
        ...problem.examples.map((item) => `- ${item.url} : ${item.detail}`),
      ].join('\n')),
    ].join('\n\n'),
    paths: seoPaths(report),
  });

  if (result.outcome === 'database' || result.outcome === 'not-code' || result.outcome === 'failed') {
    const cause = result.outcome === 'database' ? 'database' : result.cause === 'external' ? 'external' : 'unknown';
    const advice = result.outcome === 'failed'
      ? `Après ${MAX_ATTEMPTS} tentatives, aucun correctif ne passe les vérifications. ${clip(result.problem, 300)}`
      : result.advice || result.problem || 'À examiner à partir du contrôle SEO.';
    await tell(REPAIR_MESSAGES.seoDiagnosis(cause, facts, result.diagnosis, advice), { keyboard: runKeyboard });
    recordSeoNotice(fingerprint, `🔎 SEO à examiner : ${clip(facts.problems[0], 80)}`, [`**Diagnostic** : ${result.diagnosis}`, '', `**Piste** : ${advice}`, '', ...facts.problems.map((line) => `- ${line}`), '', `Contrôle : ${OWN_RUN_URL}`].join('\n'));
    summary(`Diagnostic seulement (${cause}) : ${result.diagnosis}`);
    return;
  }

  const files = changedFiles();
  const decision = decideRoute(files, {
    databasePackages: changedDatabasePackages(sh('git', ['show', 'HEAD:package.json']), readFileSync('package.json', 'utf8')),
    forceApproval: 'Correctif SEO en production : ton accord est toujours demandé.',
  });
  output('route', decision.route);
  if (decision.route === 'forbidden') { resetTree(); await tell(REPAIR_MESSAGES.seoDiagnosis('database', facts, result.diagnosis, decision.reasons.join(' ')), { keyboard: runKeyboard }); return; }
  const urls = Array.from(new Set(report.errors.map((item) => item.url))).slice(0, 25);
  await publish({ kind: 'seo', branch, diagnosis: result.diagnosis, decision, files, origin: OWN_RUN_URL, seo: { facts, signature: report.signature, urls } });
}

// ---------------------------------------------------------------------------------------------

async function main() {
  if (!REPO) throw new Error('GITHUB_REPOSITORY est requis.');
  output('route', 'none');
  const runId = env.FAILED_RUN_ID?.trim();
  const rawIncident = env.INCIDENT?.trim();
  const seoReport = env.SEO_REPORT?.trim();
  if (seoReport) {
    await repairSeo(JSON.parse(readFileSync(seoReport, 'utf8')));
  } else if (rawIncident) {
    const incident = decodeIncident(rawIncident);
    if (!incident) throw new Error('Incident illisible (entrée "incident" du workflow).');
    await repairIncident(incident);
  } else if (/^\d+$/.test(runId || '')) {
    await repairCi(runId);
  } else {
    throw new Error('Rien à réparer : il faut FAILED_RUN_ID (CI), INCIDENT (erreur serveur) ou SEO_REPORT (contrôle SEO).');
  }
}

main().catch(async (error) => {
  console.error(error);
  await notifyAdmins(REPAIR_MESSAGES.failed('L’auto-repair lui-même a rencontré une erreur.', clip(String(error?.message || error), 600)), { keyboard: linkKeyboard([['⚙️ Auto-repair', OWN_RUN_URL]]) }).catch(() => []);
  process.exitCode = 1;
});
