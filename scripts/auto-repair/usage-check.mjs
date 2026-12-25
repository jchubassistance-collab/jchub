/**
 * Daily Vercel usage check (workflow: .github/workflows/vercel-usage.yml; rules: lib/auto-repair/usage.ts).
 * Reads the output of `vercel billing usage --json` and alerts the admins on the auto-repair bot
 * when the Pro usage credit (or, on Hobby, a quota) climbs past 70 %, 90 %, 100 %, then every
 * further 50 %. Nothing is changed on the site or on Vercel.
 *
 *   node --experimental-strip-types scripts/auto-repair/usage-check.mjs [--dry-run]
 *
 * Env: USAGE_JSON (file written by the CLI), USAGE_STATE (levels already announced, kept between
 * runs by the workflow cache), VERCEL_USAGE_LIMITS (Hobby only, optional JSON of included amounts),
 * VERCEL_USAGE_THRESHOLDS (optional, "70,90"), AUTOREPAIR_TELEGRAM_BOT_TOKEN, AUTOREPAIR_TELEGRAM_ADMIN_IDS.
 * --dry-run prints the message instead of sending it, and leaves the state as it was.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { card, notifyAdmins, linkKeyboard } from '../../lib/auto-repair/telegram.ts';
import { decide, limitsMissingMessage, parseLimits, parseThresholds, readUsage, usageAlert } from '../../lib/auto-repair/usage.ts';

const env = process.env;
const dryRun = process.argv.includes('--dry-run');

function summary(markdown) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  console.log(markdown);
}

function readJson(path, fallback) {
  if (!path || !existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

const usagePath = env.USAGE_JSON;
if (!usagePath || !existsSync(usagePath)) {
  console.error('USAGE_JSON manquant : lancer d’abord `vercel billing usage --json > fichier`.');
  process.exit(1);
}
const raw = readFileSync(usagePath, 'utf8');
let data;
try {
  data = JSON.parse(raw);
} catch {
  console.error(`La CLI Vercel n’a pas renvoyé de JSON :\n${raw.slice(0, 500)}`);
  process.exit(1);
}

const report = readUsage(data, parseLimits(env.VERCEL_USAGE_LIMITS));
if (!report.meters.length) {
  // Unknown format: show the shape so the parser can be adapted, and fail so the admin is told.
  summary(`### Consommation Vercel\n\nAucune consommation lue. Structure reçue :\n\n\`\`\`json\n${JSON.stringify(data, null, 2).slice(0, 3000)}\n\`\`\``);
  process.exit(1);
}

const previous = readJson(env.USAGE_STATE, null);
const decision = decide(report, previous, parseThresholds(env.VERCEL_USAGE_THRESHOLDS));
const pct = (p) => (p === null ? '?' : `${p.toFixed(1)} %`);

summary([
  `### Consommation Vercel · plan ${report.plan === 'pro' ? 'Pro' : 'Hobby'}`,
  '',
  '| Compteur | Utilisé | Inclus | % |',
  '|---|---|---|---|',
  ...report.meters.filter((m) => m.used > 0 || m.included).map((m) => `| ${m.name} | ${m.used} ${m.unit} | ${m.included ?? '?'} | ${pct(m.percent)} |`),
  '',
  report.topCosts.length ? `Coûts principaux : ${report.topCosts.map((c) => `${c.name} ${c.cost.toFixed(4)} ${report.currency}`).join(', ')}` : '',
  '',
  decision.alert ? (dryRun ? '**Alerte à envoyer (essai : rien n’est envoyé).**' : '**Alerte envoyée sur Telegram.**') : 'Aucun seuil franchi depuis le dernier contrôle.',
].join('\n'));

const keyboard = linkKeyboard([['📊 Vercel Usage', 'https://vercel.com/dashboard/usage'], ['⚙️ Contrôle', env.RUN_URL]]);

const messages = [];
if (decision.alert) messages.push(card(usageAlert(decision, report)));
if (decision.askLimits) messages.push(card(limitsMissingMessage(report)));

for (const html of messages) {
  if (dryRun) {
    console.log(`\n--- Message Telegram ---\n${html}\n`);
    continue;
  }
  const sent = await notifyAdmins(html, { keyboard });
  if (!sent.length) {
    console.error('Message Telegram non envoyé : vérifier AUTOREPAIR_TELEGRAM_BOT_TOKEN et AUTOREPAIR_TELEGRAM_ADMIN_IDS.');
    process.exit(1);
  }
}

// The state moves only once the alert is delivered: a failed send is retried the next day.
if (!dryRun && env.USAGE_STATE) writeFileSync(env.USAGE_STATE, JSON.stringify(decision.next));
