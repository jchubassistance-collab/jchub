/**
 * Auto-repair of a CI failure on main, run by .github/workflows/auto-repair.yml:
 *   1. reads the failed run's log and reproduces the failure (types, lint, tests);
 *   2. asks Gemini for the smallest fix, applies it and runs the checks again (a few attempts);
 *   3. routes the result with lib/auto-repair/policy.ts: database → the admin is only told;
 *      small and safe → pull request + deployment; anything else → approval on Telegram.
 * Nothing is deployed from here: auto-repair-deploy.yml does it, after checking again.
 *
 * Env: FAILED_RUN_ID, GH_TOKEN, GITHUB_REPOSITORY, GEMINI_API_KEY, AUTOREPAIR_TELEGRAM_BOT_TOKEN,
 * AUTOREPAIR_TELEGRAM_ADMIN_IDS (or TELEGRAM_ADMIN_IDS); optional AUTOREPAIR_MODEL,
 * AUTOREPAIR_MAX_ATTEMPTS (3), AUTOREPAIR_DAILY_LIMIT (5), AUTOREPAIR_BASE_BRANCH (main).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DATABASE_PATTERNS, changedDatabasePackages, cleanLog, decideRoute, failureSignature, filesInLog,
  matchesAny, normalizePath, usesDatabase,
} from '../../lib/auto-repair/policy.ts';
import { REPAIR_MESSAGES, approvalKeyboard, notifyAdmins } from '../../lib/auto-repair/telegram.ts';

const env = process.env;
const REPO = env.GITHUB_REPOSITORY;
const SERVER = env.GITHUB_SERVER_URL || 'https://github.com';
const BASE = env.AUTOREPAIR_BASE_BRANCH?.trim() || 'main';
const MAX_ATTEMPTS = clampInt(env.AUTOREPAIR_MAX_ATTEMPTS, 3, 1, 5);
const DAILY_LIMIT = clampInt(env.AUTOREPAIR_DAILY_LIMIT, 5, 1, 20);
const MODELS = Array.from(new Set([env.AUTOREPAIR_MODEL, 'gemini-pro-latest', 'gemini-flash-latest'].map((model) => model?.trim()).filter(Boolean)));
const CHECKS = [
  { name: 'Types', command: ['npm', 'run', '-s', 'typecheck'] },
  { name: 'Lint', command: ['npm', 'run', '-s', 'lint'] },
  { name: 'Tests', command: ['npm', 'test'] },
];
const LABELS = { base: 'auto-repair', auto: 'auto-repair/auto', pending: 'auto-repair/pending', approved: 'auto-repair/approved', rejected: 'auto-repair/rejected' };
const MAX_FILE_CHARS = 60_000;
const MAX_CONTEXT_CHARS = 300_000;

function clampInt(value, fallback, min, max) {
  const number = Number.parseInt(value ?? '', 10);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}
const log = (...parts) => console.log('[auto-repair]', ...parts);
const sh = (command, args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 << 20 }).trim();
const tail = (text, max) => (text.length > max ? `…${text.slice(-max)}` : text);
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function output(name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${String(value).replace(/\n/g, ' ')}\n`);
}
function summary(markdown) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  log(markdown);
}
async function tell(text, keyboard) {
  const sent = await notifyAdmins(text, { keyboard });
  if (!sent) console.warn('[auto-repair] Telegram non configuré ou injoignable : message non envoyé.');
}

function runChecks() {
  const failures = [];
  for (const check of CHECKS) {
    const result = spawnSync(check.command[0], check.command.slice(1), {
      encoding: 'utf8', maxBuffer: 64 << 20, env: { ...env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    if (result.status !== 0) failures.push({ name: check.name, output: tail(`${result.stdout || ''}\n${result.stderr || ''}`.trim(), 12_000) });
  }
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

function prompt({ ciLog, failures, files, previous }) {
  return [
    'Tu es l’agent d’auto-repair du site JcHub : Next.js 16 (App Router, dossier app/[locale]), TypeScript, next-intl, Tailwind.',
    'La CI de la branche main échoue. Trouve la cause et corrige-la avec le plus petit changement possible.',
    '',
    'Règles strictes :',
    `- Ne modifie JAMAIS ces fichiers, qui sont la base de données : ${DATABASE_PATTERNS.join(', ')}. Si la cause est dans la base de données, renvoie "database": true et aucune modification.`,
    '- Ne supprime pas, ne saute pas (skip/todo) et n’affaiblis pas un test ou une assertion : corrige le code testé.',
    '- Pas de eslint-disable, @ts-ignore, @ts-expect-error, ni de "any" ajouté pour faire taire une erreur.',
    '- Ne touche à package.json ou package-lock.json que si l’erreur l’exige vraiment.',
    '- Garde le style du fichier (indentation, guillemets, commentaires en anglais, textes du site en français).',
    '- Chaque modification : "search" est un extrait EXACT du fichier actuel, présent une seule fois, assez long pour être unique ; "replace" est le nouveau texte. Pour créer un fichier : "search" vide.',
    '- S’il te manque un fichier pour comprendre, mets son chemin dans "needFiles" et laisse "edits" vide.',
    '',
    'Réponds uniquement avec ce JSON :',
    '{"diagnosis": "cause en français, 1 ou 2 phrases simples", "database": false, "needFiles": [], "edits": [{"path": "…", "search": "…", "replace": "…"}]}',
    '',
    '## Erreurs reproduites',
    describeFailures(failures),
    '',
    '## Journal de la CI (fin)',
    tail(cleanLog(ciLog), 15_000),
    ...(previous ? ['', '## Tentative précédente (annulée)', `Modifications :\n${tail(previous.diff, 15_000)}`, '', `Résultat :\n${tail(previous.problem, 12_000)}`] : []),
    '',
    '## Fichiers',
    files || '(aucun fichier repéré dans les erreurs)',
  ].join('\n');
}

async function askGemini(text) {
  const key = env.GEMINI_API_KEY?.trim();
  if (!key) throw new Error('GEMINI_API_KEY manquant dans les secrets GitHub.');
  let lastError = null;
  for (const model of MODELS) {
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text }] }], generationConfig: { temperature: 0.1, responseMimeType: 'application/json' } }),
        signal: AbortSignal.timeout(240_000),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`${model} : ${response.status} ${clip(String(data?.error?.message || ''), 200)}`);
      const answer = (data.candidates?.[0]?.content?.parts ?? []).map((part) => part.text || '').join('');
      const json = JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/g, ''));
      log(`Réponse de ${model}.`);
      return {
        diagnosis: clip(String(json.diagnosis || 'Cause non précisée.'), 800),
        database: json.database === true,
        needFiles: Array.isArray(json.needFiles) ? json.needFiles.map(String).slice(0, 10) : [],
        edits: Array.isArray(json.edits) ? json.edits.slice(0, 20) : [],
      };
    } catch (error) {
      lastError = error;
      log(`Modèle ${model} indisponible : ${error.message}`);
    }
  }
  throw lastError ?? new Error('Aucun modèle disponible.');
}

function gh(args) {
  return sh('gh', [...args, '--repo', REPO]);
}

function ensureLabels() {
  const colors = { [LABELS.base]: '5319e7', [LABELS.auto]: '0e8a16', [LABELS.pending]: 'fbca04', [LABELS.approved]: '1d76db', [LABELS.rejected]: 'b60205' };
  for (const [name, color] of Object.entries(colors)) {
    try { gh(['label', 'create', name, '--color', color, '--force', '--description', 'Réparation automatique de la CI']); } catch { /* Already there with other rights: fine. */ }
  }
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

async function main() {
  const runId = env.FAILED_RUN_ID?.trim();
  if (!/^\d+$/.test(runId || '') || !REPO) throw new Error('FAILED_RUN_ID et GITHUB_REPOSITORY sont requis.');
  const run = JSON.parse(gh(['run', 'view', runId, '--json', 'headSha,headBranch,attempt,conclusion,url,displayTitle']));
  const runUrl = run.url || `${SERVER}/${REPO}/actions/runs/${runId}`;
  output('route', 'none');
  if (run.conclusion !== 'failure') { summary(`La CI ${runId} n’est pas en échec (${run.conclusion}) : rien à réparer.`); return; }
  if (run.headBranch !== BASE) { summary(`La CI ${runId} concerne ${run.headBranch}, pas ${BASE} : ignorée.`); return; }

  const latest = sh('git', ['ls-remote', 'origin', `refs/heads/${BASE}`]).split('\t')[0];
  if (latest && latest !== run.headSha) { summary(`${BASE} a avancé depuis ce commit (${run.headSha.slice(0, 7)} → ${latest.slice(0, 7)}) : la CI du nouveau commit décidera.`); return; }
  if (sh('git', ['rev-parse', 'HEAD']) !== run.headSha) sh('git', ['checkout', '-q', '--detach', run.headSha]);

  if (/^auto-repair:/i.test(sh('git', ['log', '-1', '--format=%s']))) {
    await tell(REPAIR_MESSAGES.loopGuard(runUrl));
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
      await tell(REPAIR_MESSAGES.failed('Échec de la CI que je n’arrive pas à reproduire (types, lint et tests passent ici).', tail(cleanLog(ciLog), 800), runUrl));
      summary('Échec non reproduit après relance : admin prévenu.');
    }
    return;
  }

  const fingerprint = createHash('sha256').update(failureSignature(`${describeFailures(failures)}\n${ciLog}`)).digest('hex').slice(0, 10);
  const branch = `auto-repair/${fingerprint}`;
  output('fingerprint', fingerprint);

  ensureLabels();
  const existing = JSON.parse(gh(['pr', 'list', '--state', 'all', '--head', branch, '--json', 'number,state,url']));
  if (existing.length) { summary(`Cette panne (${fingerprint}) a déjà une réparation : ${existing[0].url} (${existing[0].state}). Pas de nouvelle tentative.`); return; }

  const since = new Date(Date.now() - 24 * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const recent = JSON.parse(gh(['pr', 'list', '--state', 'all', '--label', LABELS.base, '--search', `created:>=${since}`, '--json', 'number']));
  if (recent.length >= DAILY_LIMIT) { await tell(REPAIR_MESSAGES.limitReached(DAILY_LIMIT, runUrl)); summary('Limite quotidienne atteinte.'); return; }

  let contextPaths = filesInLog(`${describeFailures(failures)}\n${ciLog}`).slice(0, 12);
  let previous = null;
  let diagnosis = 'Cause non trouvée.';
  let success = false;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !success; attempt += 1) {
    log(`Tentative ${attempt}/${MAX_ATTEMPTS} — fichiers : ${contextPaths.join(', ') || 'aucun'}`);
    const answer = await askGemini(prompt({ ciLog, failures, files: readContext(contextPaths), previous }));
    diagnosis = answer.diagnosis;
    if (answer.database) {
      await tell(REPAIR_MESSAGES.database(diagnosis, ['Le modèle situe la cause dans la base de données.'], runUrl));
      summary(`Cause dans la base de données : ${diagnosis}`);
      return;
    }
    if (!answer.edits.length) {
      const more = answer.needFiles.filter((path) => !contextPaths.includes(path));
      contextPaths = [...contextPaths, ...more].slice(0, 20);
      previous = { diff: '(aucune)', problem: more.length ? `Fichiers ajoutés : ${more.join(', ')}` : 'Aucune modification proposée.' };
      continue;
    }

    const applied = applyEdits(answer.edits);
    if (applied.database) {
      resetTree();
      await tell(REPAIR_MESSAGES.database(diagnosis, [applied.error], runUrl));
      summary(`La réparation toucherait la base de données : ${applied.error}`);
      return;
    }
    if (applied.error) {
      resetTree();
      previous = { diff: JSON.stringify(answer.edits).slice(0, 15_000), problem: applied.error };
      continue;
    }

    const after = runChecks();
    if (!after.length) { success = true; break; }
    previous = { diff: sh('git', ['diff']), problem: describeFailures(after) };
    contextPaths = Array.from(new Set([...contextPaths, ...filesInLog(describeFailures(after))])).slice(0, 20);
    resetTree();
  }

  if (!success) {
    await tell(REPAIR_MESSAGES.failed(diagnosis, `Après ${MAX_ATTEMPTS} tentatives, les vérifications échouent encore.\n\n${tail(previous?.problem || describeFailures(failures), 700)}`, runUrl));
    summary(`Réparation impossible après ${MAX_ATTEMPTS} tentatives : ${diagnosis}`);
    return;
  }

  // `next typegen` (run by the type check) rewrites this generated file: it is not part of the repair.
  try { sh('git', ['checkout', '-q', '--', 'next-env.d.ts']); } catch { /* Unchanged or absent. */ }
  const files = changedFiles();
  const before = sh('git', ['show', 'HEAD:package.json']);
  const decision = decideRoute(files, { databasePackages: changedDatabasePackages(before, readFileSync('package.json', 'utf8')) });
  output('route', decision.route);
  if (decision.route === 'forbidden') {
    resetTree();
    await tell(REPAIR_MESSAGES.database(diagnosis, decision.reasons, runUrl));
    summary(`Réparation bloquée : ${decision.reasons.join(' ')}`);
    return;
  }

  sh('git', ['switch', '-q', '-c', branch]);
  sh('git', ['-c', 'user.name=jchub-auto-repair[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit', '-q', '-m', `auto-repair: ${clip(diagnosis.replace(/\s+/g, ' '), 90)}`,
    '-m', `Panne ${fingerprint}, CI ${runUrl}\nCircuit : ${decision.route === 'auto' ? 'automatique' : 'approbation'}\n${decision.reasons.map((reason) => `- ${reason}`).join('\n')}`]);
  sh('git', ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);

  const routeLabel = decision.route === 'auto' ? LABELS.auto : LABELS.pending;
  const body = [
    `## 🛠️ Réparation automatique de la CI`,
    '',
    `**Problème** : ${diagnosis}`,
    '',
    `**Circuit** : ${decision.route === 'auto' ? 'automatique (petit correctif hors zones sensibles)' : 'approbation sur Telegram'}`,
    ...decision.reasons.map((reason) => `- ${reason}`),
    '',
    `**Fichiers** : ${files.map((file) => `\`${file.path}\` (+${file.additions} −${file.deletions})`).join(', ')}`,
    '',
    `Types, lint et tests passent sur ce commit. Le déploiement les relance avant de fusionner : s’ils échouent, rien n’est mis en production, même avec une approbation.`,
    '',
    `CI d’origine : ${runUrl} · panne \`${fingerprint}\``,
  ].join('\n');
  gh(['pr', 'create', '--base', BASE, '--head', branch, '--title', `auto-repair: ${clip(diagnosis.replace(/\s+/g, ' '), 90)}`, '--body', body, '--label', LABELS.base, '--label', routeLabel]);
  const pr = JSON.parse(gh(['pr', 'view', branch, '--json', 'number,url,headRefOid']));
  output('pr', pr.number);
  output('sha', pr.headRefOid);
  // A push made with the workflow's token starts no workflow: the CI is asked for explicitly, for the record on the PR.
  try { gh(['workflow', 'run', 'ci.yml', '--ref', branch]); } catch (error) { log(`CI de la PR non lancée : ${error.message}`); }

  const repair = { diagnosis, files: files.map((file) => file.path), reasons: decision.reasons, pr: pr.number, prUrl: pr.url, runUrl };
  if (decision.route === 'auto') {
    gh(['workflow', 'run', 'auto-repair-deploy.yml', '--ref', BASE, '-f', `pr=${pr.number}`, '-f', `sha=${pr.headRefOid}`]);
    await tell(REPAIR_MESSAGES.autoDeploying(repair));
    summary(`Réparation automatique : ${pr.url}, déploiement lancé.`);
  } else {
    await tell(REPAIR_MESSAGES.approval(repair), approvalKeyboard(pr.number, pr.headRefOid, pr.url));
    summary(`Réparation en attente d’approbation : ${pr.url}`);
  }
}

main().catch(async (error) => {
  console.error(error);
  const runUrl = env.GITHUB_RUN_ID ? `${SERVER}/${REPO}/actions/runs/${env.GITHUB_RUN_ID}` : '';
  await notifyAdmins(REPAIR_MESSAGES.failed('L’auto-repair lui-même a rencontré une erreur.', clip(String(error?.message || error), 600), runUrl)).catch(() => 0);
  process.exitCode = 1;
});
