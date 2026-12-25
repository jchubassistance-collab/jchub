/**
 * The auto-repair bot on Telegram (AUTOREPAIR_TELEGRAM_BOT_TOKEN), separate from @jchub_bot: it
 * reports repairs and carries the admin's approvals. Every message is a "card" in Telegram HTML
 * (title, short facts, sections), and each repair is one thread: what happens next (approved,
 * deployed, blocked, rolled back) is a reply to its first message, whose buttons turn into a status.
 * Only node:crypto: tested with plain Node and used by the webhook and by scripts/auto-repair.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type Env = Record<string, string | undefined>;
export type InlineButton = { text: string; url: string } | { text: string; callback_data: string };
export type InlineKeyboard = InlineButton[][];
export type RepairAction = 'ok' | 'no';
export type RepairCallback = { action: RepairAction; pr: number; sha: string };
export type SentMessage = { chatId: number; messageId: number };
/** Chat id → message id of the first message of a repair, for the replies of its thread. */
export type Thread = Record<string, number>;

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

// ---------------------------------------------------------------------------------------------
// Layout

export const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const code = (text: string, max = 120) => `<code>${esc(clip(text, max))}</code>`;
const link = (text: string, url: string) => `<a href="${esc(url)}">${esc(text)}</a>`;

export function formatWhen(time: number, timeZone = 'Africa/Brazzaville'): string {
  if (!time) return '';
  return new Intl.DateTimeFormat('fr-FR', { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(time).replace(',', ' à');
}

type Card = {
  icon: string;
  title: string;
  subtitle?: string;
  /** [label, value already in HTML]. */
  fields?: Array<[string, string]>;
  /** [title, body already in HTML]. */
  sections?: Array<[string, string]>;
  note?: string;
};

/** The one layout of the bot: bold title, italic subtitle, aligned facts, titled sections, a closing note. */
export function card({ icon, title, subtitle, fields = [], sections = [], note }: Card): string {
  const lines = [`${icon} <b>${esc(title)}</b>`];
  if (subtitle) lines.push(`<i>${esc(subtitle)}</i>`);
  if (fields.length) lines.push('', ...fields.map(([label, value]) => `<b>${esc(label)}</b> · ${value}`));
  for (const [heading, body] of sections) if (body.trim()) lines.push('', ...(heading ? [`<b>${esc(heading)}</b>`] : []), body);
  if (note) lines.push('', `<i>${esc(note)}</i>`);
  return lines.join('\n');
}

const bullets = (items: string[], max = 6) => {
  const shown = items.slice(0, max).map((item) => `• ${esc(clip(item, 220))}`);
  if (items.length > max) shown.push(`<i>… et ${items.length - max} autre(s)</i>`);
  return shown.join('\n');
};

export type ChangedFileSummary = { path: string; additions: number; deletions: number };

const fileList = (files: ChangedFileSummary[]) => {
  const shown = files.slice(0, 6).map((file) => `• ${code(file.path, 80)}  <i>+${file.additions} −${file.deletions}</i>`);
  if (files.length > 6) shown.push(`<i>… et ${files.length - 6} autre(s)</i>`);
  return shown.join('\n');
};

export type IncidentFacts = {
  route: string;
  name: string;
  message: string;
  status: number | null;
  occurrences: number;
  firstAt: number;
  reportUrl?: string;
};

const incidentFields = (incident: IncidentFacts): Array<[string, string]> => [
  ['📍 Où', code(incident.route || '?', 90)],
  ['💥 Erreur', code(`${incident.name}: ${incident.message}`, 180)],
  ['📊 Vue', `${incident.occurrences} fois${incident.firstAt ? ` · depuis le ${esc(formatWhen(incident.firstAt))}` : ''}${incident.status ? ` · HTTP ${incident.status}` : ''}`],
];

/** What the daily SEO check found: one line per problem ("Description manquante · /blog/* · 12 pages"). */
export type SeoFacts = { site: string; checked: number; problems: string[] };

const seoFields = (seo: SeoFacts): Array<[string, string]> => [
  ['🌐 Site', esc(seo.site.replace(/^https?:\/\//, ''))],
  ['📊 Contrôle', `${seo.checked} pages lues comme Google les lit`],
];

export type RepairSummary = {
  kind: 'ci' | 'incident' | 'seo';
  diagnosis: string;
  files: ChangedFileSummary[];
  reasons: string[];
  pr: number;
  prUrl: string;
  runUrl?: string;
  incident?: IncidentFacts;
  seo?: SeoFacts;
};

export type IncidentCause = 'external' | 'database' | 'unknown';

const CAUSES: Record<IncidentCause, { icon: string; title: string; subtitle: string }> = {
  external: { icon: '🌐', title: 'Erreur serveur · cause externe', subtitle: 'Un service tiers, un quota ou le réseau : pas de correctif de code à faire.' },
  database: { icon: '🗄️', title: 'Erreur serveur · base de données', subtitle: 'Je ne touche pas à la base de données : à toi de voir.' },
  unknown: { icon: '🔎', title: 'Erreur serveur · à examiner', subtitle: 'Je n’ai pas trouvé de correctif sûr.' },
};

const SEO_CAUSES: Record<IncidentCause, { icon: string; title: string; subtitle: string }> = {
  external: { icon: '🌐', title: 'SEO · cause externe', subtitle: 'Hébergement, cache ou service tiers : pas de correctif de code à faire.' },
  database: { icon: '🗄️', title: 'SEO · contenu de la base', subtitle: 'Le contenu vient de l’admin (Firestore) : je n’y touche pas, à toi de le corriger.' },
  unknown: { icon: '🔎', title: 'SEO · à examiner', subtitle: 'Je n’ai pas trouvé de correctif sûr.' },
};

const SAFE_NOTE = 'Types, lint et tests passent. Même approuvé, rien ne part en production si une vérification échoue au déploiement.';

/** The messages of the bot. Plain values are escaped here; nothing else builds Telegram HTML. */
export const REPAIR_MESSAGES = {
  approval: (repair: RepairSummary) => card(repair.kind === 'seo' && repair.seo
    ? {
      icon: '🔎',
      title: 'SEO · correctif prêt',
      subtitle: `PR #${repair.pr} · ton accord est demandé`,
      fields: seoFields(repair.seo),
      sections: [['📉 Problèmes', bullets(repair.seo.problems)], ['🩺 Diagnostic', esc(clip(repair.diagnosis, 700))], ['🧩 Correctif', fileList(repair.files)], ['⚖️ Pourquoi ton accord', bullets(repair.reasons)]],
      note: `${SAFE_NOTE} Après la mise en ligne, je recontrôle les pages concernées.`,
    }
    : repair.kind === 'incident' && repair.incident
    ? {
      icon: '🔥',
      title: `Erreur serveur · correctif prêt`,
      subtitle: `PR #${repair.pr} · ton accord est demandé`,
      fields: incidentFields(repair.incident),
      sections: [['🩺 Diagnostic', esc(clip(repair.diagnosis, 700))], ['🧩 Correctif', fileList(repair.files)], ['⚖️ Pourquoi ton accord', bullets(repair.reasons)]],
      note: SAFE_NOTE,
    }
    : {
      icon: '🛠️',
      title: `Réparation prête · PR #${repair.pr}`,
      subtitle: 'La CI de main est en échec · ton accord est demandé',
      sections: [['🩺 Diagnostic', esc(clip(repair.diagnosis, 700))], ['🧩 Correctif', fileList(repair.files)], ['⚖️ Pourquoi ton accord', bullets(repair.reasons)]],
      note: SAFE_NOTE,
    }),
  autoDeploying: (repair: RepairSummary) => card({
    icon: '🤖',
    title: `Réparation automatique · PR #${repair.pr}`,
    subtitle: 'Petit correctif hors des zones sensibles · déploiement en cours',
    sections: [['🩺 Diagnostic', esc(clip(repair.diagnosis, 700))], ['🧩 Correctif', fileList(repair.files)]],
    note: 'Je te réponds ici dès que c’est en ligne, ou si quelque chose bloque.',
  }),
  diagnosis: (cause: IncidentCause, incident: IncidentFacts, diagnosis: string, advice: string) => card({
    ...CAUSES[cause],
    fields: incidentFields(incident),
    sections: [['🩺 Diagnostic', esc(clip(diagnosis, 700))], ['💡 Piste', esc(clip(advice, 600))]],
    note: 'Rien n’a été modifié ni déployé.',
  }),
  failed: (diagnosis: string, details: string) => card({
    icon: '❌',
    title: 'Réparation impossible',
    subtitle: 'Rien n’a été modifié ni déployé.',
    sections: [['🩺 Diagnostic', esc(clip(diagnosis, 600))], ['🧪 Ce qui bloque', `<pre>${esc(clip(details, 700))}</pre>`]],
  }),
  database: (diagnosis: string, reasons: string[]) => card({
    icon: '🗄️',
    title: 'Problème lié à la base de données',
    subtitle: 'Je n’y touche pas : à toi de voir.',
    sections: [['🩺 Diagnostic', esc(clip(diagnosis, 600))], ['📌 Détails', bullets(reasons)]],
  }),
  limitReached: (limit: number) => card({
    icon: '⏸️',
    title: 'Limite de réparations atteinte',
    subtitle: `${limit} réparations en 24 h : je m’arrête là pour éviter un emballement.`,
    note: 'Les nouvelles pannes restent visibles dans la CI et les rapports d’erreurs.',
  }),
  loopGuard: () => card({
    icon: '⚠️',
    title: 'La CI échoue sur un commit de l’auto-repair',
    subtitle: 'Je ne relance pas de réparation sur mon propre correctif : à toi de regarder.',
  }),
  recurrence: (incident: IncidentFacts, pr: number) => card({
    icon: '🔁',
    title: 'Erreur revenue après réparation',
    subtitle: `La PR #${pr} n’a pas suffi : je ne retente pas seul.`,
    fields: incidentFields(incident),
  }),
  seoDiagnosis: (cause: IncidentCause, seo: SeoFacts, diagnosis: string, advice: string) => card({
    ...SEO_CAUSES[cause],
    fields: seoFields(seo),
    sections: [['📉 Problèmes', bullets(seo.problems)], ['🩺 Diagnostic', esc(clip(diagnosis, 700))], ['💡 Piste', esc(clip(advice, 600))]],
    note: 'Rien n’a été modifié ni déployé. Je ne te le redemande pas tant que les problèmes restent les mêmes.',
  }),
  seoRecurrence: (seo: SeoFacts, pr: number) => card({
    icon: '🔁',
    title: 'SEO · problème revenu après réparation',
    subtitle: `La PR #${pr} n’a pas suffi : je ne retente pas seul.`,
    fields: seoFields(seo),
    sections: [['📉 Problèmes', bullets(seo.problems)]],
  }),
  // Replies in the thread of a repair.
  /** `seo`: result of the check made again after an SEO repair ("resolved" or "remaining:<lines>"). */
  deployed: (pr: number, deploymentUrl: string, seo = '') => card({
    icon: '🚀',
    title: 'En production',
    subtitle: `La PR #${pr} est en ligne et le site répond normalement.`,
    sections: [['🔎 Contrôle SEO après la mise en ligne', !seo ? '' : seo === 'resolved'
      ? '✅ Les problèmes réparés ont disparu.'
      : `⚠️ Encore présent :\n${bullets(seo.replace(/^remaining:/, '').split(' ; ').filter(Boolean))}`]],
    note: deploymentUrl ? `Déploiement : ${deploymentUrl}` : undefined,
  }),
  deployBlocked: (pr: number, step: string) => card({
    icon: '🚫',
    title: 'Déploiement bloqué',
    subtitle: 'Rien n’a été mis en production.',
    fields: [['Étape en échec', `<b>${esc(step)}</b>`], ['PR', `#${pr}`]],
  }),
  rolledBack: (pr: number, reason: string, restored: boolean) => card({
    icon: restored ? '↩️' : '🆘',
    title: restored ? 'Production restaurée' : 'Production dégradée',
    subtitle: restored ? `La PR #${pr} dégradait le site : retour à la version précédente.` : `La PR #${pr} dégrade le site et le retour automatique a échoué : remets la version précédente à la main (vercel rollback).`,
    sections: [['📉 Constaté', esc(clip(reason, 600))]],
    note: restored ? 'Après correction, réactive les déploiements avec : vercel promote <url-du-nouveau-déploiement>.' : undefined,
  }),
  // Availability watch (scripts/auto-repair/uptime.mjs), outside Vercel.
  siteDown: (cause: 'paused' | 'down', problems: string[], since: number) => card(cause === 'paused'
    ? {
      icon: '🛑',
      title: 'Site hors ligne · Vercel a suspendu le déploiement',
      subtitle: 'Ce n’est pas le code : limite d’usage du plan ou facturation. Aucune réparation automatique possible.',
      fields: [['🕒 Constaté', esc(formatWhen(since))]],
      sections: [['📉 Réponses', bullets(problems)], ['💡 À faire', 'Ouvre vercel.com › <b>Usage</b> : la bannière donne la raison et la date de fin de la pause.']],
      note: 'Je te préviens dès que le site répond de nouveau.',
    }
    : {
      icon: '🔴',
      title: 'Site hors ligne',
      subtitle: 'Aucune des pages testées ne répond correctement.',
      fields: [['🕒 Constaté', esc(formatWhen(since))]],
      sections: [['📉 Réponses', bullets(problems)]],
      note: 'Contrôlé deux fois à 30 s d’écart. Je te préviens dès que le site répond de nouveau.',
    }),
  siteStillDown: (cause: 'paused' | 'down', duration: string, problems: string[]) => card({
    icon: cause === 'paused' ? '🛑' : '🔴',
    title: `Toujours hors ligne · depuis ${duration}`,
    subtitle: cause === 'paused' ? 'Le déploiement Vercel est toujours suspendu.' : 'Aucune des pages testées ne répond correctement.',
    sections: [['📉 Réponses', bullets(problems)]],
  }),
  siteBack: (duration: string) => card({
    icon: '✅',
    title: 'Site rétabli',
    subtitle: `Les pages répondent de nouveau, après ${duration} de coupure.`,
  }),
  tokensBroken: (problems: string[]) => card({
    icon: '🔑',
    title: 'Accès à renouveler',
    subtitle: 'Sans eux, les réparations ou les déploiements échoueront.',
    sections: [['📌 Détails', bullets(problems)]],
    note: 'Contrôlé chaque jour. Mets la nouvelle valeur dans les secrets GitHub (Settings › Secrets › Actions).',
  }),
  status: (repairs: Array<{ number: number; title: string; url: string; labels: string[]; createdAt: string }>) => card(repairs.length
    ? {
      icon: '📋',
      title: `Réparations en cours · ${repairs.length}`,
      sections: [['', repairs.slice(0, 10).map((repair) => {
        const state = repair.labels.includes('auto-repair/approved') ? '🔵 approuvée' : repair.labels.includes('auto-repair/auto') ? '🟢 automatique' : '🟡 en attente';
        return `${state} · ${link(`#${repair.number}`, repair.url)} ${esc(clip(repair.title.replace(/^auto-repair:\s*/i, ''), 90))}`;
      }).join('\n')]],
    }
    : { icon: '✨', title: 'Aucune réparation en cours', subtitle: 'Tout est calme.' }),
  start: () => card({
    icon: '🛠️',
    title: 'Auto-repair JcHub · actif',
    subtitle: 'Je surveille la CI de main, les erreurs serveur, la disponibilité du site (toutes les 10 min) et son SEO technique (chaque jour).',
    sections: [['Ce que tu recevras ici', bullets([
      'Les correctifs qui demandent ton accord, avec Approuver / Refuser',
      'Les diagnostics quand la cause n’est pas dans le code',
      'La suite de chaque réparation, en réponse à son message',
    ])], ['Commandes', '/etat · réparations en cours']],
    note: 'Les boutons n’agissent que pour toi.',
  }),
};

// ---------------------------------------------------------------------------------------------
// Buttons

export function approvalKeyboard(repair: { pr: number; sha: string; prUrl: string; reportUrl?: string; runUrl?: string }): InlineKeyboard {
  const extra: InlineButton[] = [{ text: '🔍 Correctif', url: `${repair.prUrl}/files` }];
  if (repair.reportUrl) extra.push({ text: '📄 Rapport', url: repair.reportUrl });
  else if (repair.runUrl) extra.push({ text: '⚙️ CI', url: repair.runUrl });
  return [
    [{ text: '✅ Approuver', callback_data: repairCallbackData('ok', repair.pr, repair.sha) }, { text: '❌ Refuser', callback_data: repairCallbackData('no', repair.pr, repair.sha) }],
    extra,
  ];
}

export function linkKeyboard(links: Array<[string, string | undefined]>): InlineKeyboard | undefined {
  const buttons = links.filter((entry): entry is [string, string] => Boolean(entry[1])).map(([text, url]) => ({ text, url }));
  return buttons.length ? [buttons] : undefined;
}

/** What the first message's buttons become once the admin decided or the deployment ended. */
export const statusKeyboard = (text: string, url: string): InlineKeyboard => [[{ text, url }]];

// ---------------------------------------------------------------------------------------------
// Threads: the first message of a repair is remembered in a hidden comment of its pull request.

const THREAD_MARKER = /<!--\s*auto-repair:telegram\s+(\{[^}]*\})\s*-->/;

export function threadComment(sent: SentMessage[]): string {
  const thread: Thread = Object.fromEntries(sent.map((message) => [String(message.chatId), message.messageId]));
  return `<!-- auto-repair:telegram ${JSON.stringify(thread)} -->\nFil Telegram de cette réparation.`;
}

export function parseThread(text: string): Thread | null {
  const match = THREAD_MARKER.exec(text || '');
  if (!match) return null;
  try {
    const data = JSON.parse(match[1]) as Record<string, unknown>;
    const thread = Object.fromEntries(Object.entries(data).filter(([chat, id]) => /^-?\d+$/.test(chat) && Number.isSafeInteger(id)));
    return Object.keys(thread).length ? thread as Thread : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Sending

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

export const htmlMessage = (chatId: number, html: string, keyboard?: InlineKeyboard) => ({
  chat_id: chatId,
  text: html.length > 4000 ? `${html.slice(0, 3990)}…` : html,
  parse_mode: 'HTML',
  link_preview_options: { is_disabled: true },
  ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
});

/**
 * Sends a card to every admin, as a reply in the repair's thread when one is given; returns the
 * messages sent (empty when the bot is not configured).
 */
export async function notifyAdmins(html: string, options: { env?: Env; keyboard?: InlineKeyboard; thread?: Thread | null } = {}): Promise<SentMessage[]> {
  const env = options.env ?? process.env;
  const token = autoRepairToken(env);
  const admins = autoRepairAdminIds(env);
  if (!token || !admins.length) return [];
  const results = await Promise.allSettled(admins.map(async (chatId) => {
    const replyTo = options.thread?.[String(chatId)];
    const message = await telegramCall<{ message_id: number }>(token, 'sendMessage', {
      ...htmlMessage(chatId, html, options.keyboard),
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    });
    return { chatId, messageId: message.message_id };
  }));
  return results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
}

/** Changes the buttons of the first message of a thread (approved, in production, blocked…). */
export async function updateThreadButtons(thread: Thread | null, keyboard: InlineKeyboard, env: Env = process.env): Promise<void> {
  const token = autoRepairToken(env);
  if (!token || !thread) return;
  await Promise.allSettled(Object.entries(thread).map(([chatId, messageId]) => telegramCall(token, 'editMessageReplyMarkup', {
    chat_id: Number(chatId), message_id: messageId, reply_markup: { inline_keyboard: keyboard },
  })));
}
