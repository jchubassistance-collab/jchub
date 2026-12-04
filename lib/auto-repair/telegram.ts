/**
 * The auto-repair bot on Telegram (AUTOREPAIR_TELEGRAM_BOT_TOKEN), separate from @jchub_bot: it
 * reports repairs and carries the admin's approvals. Only node:crypto: tested with plain Node and
 * used both by the webhook (app/api/auto-repair/telegram) and by scripts/auto-repair in GitHub Actions.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type Env = Record<string, string | undefined>;
export type InlineButton = { text: string; url: string } | { text: string; callback_data: string };
export type InlineKeyboard = InlineButton[][];
export type RepairAction = 'ok' | 'no';
export type RepairCallback = { action: RepairAction; pr: number; sha: string };

export function autoRepairToken(env: Env = process.env): string | null {
  const token = env.AUTOREPAIR_TELEGRAM_BOT_TOKEN?.trim();
  return token && /^\d+:[\w-]{20,}$/.test(token) ? token : null;
}

/** Who may approve: AUTOREPAIR_TELEGRAM_ADMIN_IDS, or else the admins of @jchub_bot (TELEGRAM_ADMIN_IDS). */
export function autoRepairAdminIds(env: Env = process.env): number[] {
  const raw = env.AUTOREPAIR_TELEGRAM_ADMIN_IDS?.trim() || env.TELEGRAM_ADMIN_IDS || '';
  return raw.split(/[\s,;]+/).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
}

/** Secret Telegram sends back on each webhook call: derived from the token, nothing to configure. */
export function autoRepairWebhookSecret(token: string): string {
  return createHmac('sha256', token).update('jchub-auto-repair-webhook').digest('hex');
}

export function isAutoRepairWebhookAuthorized(header: string | null, token: string | null): boolean {
  if (!token || !header) return false;
  const expected = Buffer.from(autoRepairWebhookSecret(token));
  const received = Buffer.from(header);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/**
 * Button data: action, pull request and the first 12 characters of the commit approved. An
 * approval only ever covers that commit: if the repair changes afterwards, it no longer applies.
 */
export function repairCallbackData(action: RepairAction, pr: number, sha: string): string {
  return `ar:${action}:${pr}:${sha.slice(0, 12)}`;
}

export function parseRepairCallback(data: string | undefined): RepairCallback | null {
  const match = /^ar:(ok|no):(\d{1,9}):([0-9a-f]{12})$/.exec(data || '');
  return match ? { action: match[1] as RepairAction, pr: Number(match[2]), sha: match[3] } : null;
}

export function approvalKeyboard(pr: number, sha: string, prUrl: string): InlineKeyboard {
  return [
    [{ text: '✅ Approuver', callback_data: repairCallbackData('ok', pr, sha) }, { text: '❌ Refuser', callback_data: repairCallbackData('no', pr, sha) }],
    [{ text: '🔍 Voir le correctif', url: `${prUrl}/files` }],
  ];
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const bullets = (items: string[]) => items.slice(0, 8).map((item) => `• ${clip(item, 200)}`).join('\n');

export type RepairSummary = {
  diagnosis: string;
  files: string[];
  reasons: string[];
  pr: number;
  prUrl: string;
  runUrl?: string;
};

/** The messages of the bot, plain text (no parse_mode): nothing to escape, nothing to break. */
export const REPAIR_MESSAGES = {
  approval: (repair: RepairSummary) => [
    `🛠️ Réparation prête, en attente de ton approbation (PR #${repair.pr})`,
    '',
    `Problème : ${clip(repair.diagnosis, 600)}`,
    '',
    `Fichiers : ${clip(repair.files.join(', '), 400)}`,
    '',
    'Pourquoi ton approbation :',
    bullets(repair.reasons),
    '',
    'Les vérifications (types, lint, tests) passent. Même approuvée, la réparation ne sera déployée que si elles passent encore au moment du déploiement.',
  ].join('\n'),
  autoDeploying: (repair: RepairSummary) => [
    `🤖 Réparation automatique (PR #${repair.pr}) : déploiement en cours`,
    '',
    `Problème : ${clip(repair.diagnosis, 600)}`,
    `Fichiers : ${clip(repair.files.join(', '), 400)}`,
    '',
    repair.prUrl,
  ].join('\n'),
  failed: (diagnosis: string, details: string, runUrl: string) => [
    '❌ Réparation impossible : rien n’a été modifié ni déployé.',
    '',
    `Problème : ${clip(diagnosis, 600)}`,
    '',
    clip(details, 900),
    '',
    `CI : ${runUrl}`,
  ].join('\n'),
  database: (diagnosis: string, reasons: string[], runUrl: string) => [
    '🗄️ Problème lié à la base de données : je n’y touche pas, à toi de voir.',
    '',
    `Problème : ${clip(diagnosis, 600)}`,
    '',
    bullets(reasons),
    '',
    `CI : ${runUrl}`,
  ].join('\n'),
  deployBlocked: (pr: number, reason: string, url: string) => [
    `🚫 Déploiement bloqué (PR #${pr})`,
    '',
    clip(reason, 900),
    '',
    'Rien n’a été mis en production.',
    url,
  ].join('\n'),
  deployed: (pr: number, deploymentUrl: string) => `✅ Réparation de la PR #${pr} en production, le site répond normalement.\n\n${deploymentUrl}`,
  rolledBack: (pr: number, reason: string) => [
    `↩️ Réparation de la PR #${pr} annulée : la production a été remise sur la version précédente.`,
    '',
    clip(reason, 900),
    '',
    'Pour réactiver les déploiements suivants après correction : vercel promote <url-du-nouveau-déploiement>.',
  ].join('\n'),
  limitReached: (limit: number, runUrl: string) => `⏸️ Limite de ${limit} réparations automatiques sur 24 h atteinte : la CI est toujours en échec.\n\n${runUrl}`,
  loopGuard: (runUrl: string) => `⚠️ La CI échoue sur un commit fait par l’auto-repair lui-même : je ne relance pas de réparation, à toi de regarder.\n\n${runUrl}`,
};

export async function telegramCall<T = unknown>(token: string, method: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; result?: T; description?: string };
  if (!data.ok) throw new Error(`Telegram ${method} : ${String(data.description || response.status).slice(0, 200)}`);
  return data.result as T;
}

/** Sends a message to every admin; returns how many received it. */
export async function notifyAdmins(text: string, options: { env?: Env; keyboard?: InlineKeyboard } = {}): Promise<number> {
  const env = options.env ?? process.env;
  const token = autoRepairToken(env);
  const admins = autoRepairAdminIds(env);
  if (!token || !admins.length) return 0;
  const results = await Promise.allSettled(admins.map((chatId) => telegramCall(token, 'sendMessage', {
    chat_id: chatId,
    text: clip(text, 4000),
    link_preview_options: { is_disabled: true },
    ...(options.keyboard ? { reply_markup: { inline_keyboard: options.keyboard } } : {}),
  })));
  return results.filter((result) => result.status === 'fulfilled').length;
}
