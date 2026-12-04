import 'server-only';
import { github, githubRepo } from '@/lib/auto-repair/github';
import {
  REPAIR_MESSAGES, autoRepairAdminIds, autoRepairToken, formatWhen, htmlMessage, parseRepairCallback,
  statusKeyboard, telegramCall, type InlineKeyboard,
} from '@/lib/auto-repair/telegram';

/**
 * What the auto-repair bot does with the admin's messages and buttons. The state of each repair
 * lives in its GitHub pull request (labels auto-repair/pending, /approved, /rejected), not in the
 * database. Once decided, the request's buttons become its status (approved, rejected, expired…).
 */

export const LABELS = {
  base: 'auto-repair',
  auto: 'auto-repair/auto',
  pending: 'auto-repair/pending',
  approved: 'auto-repair/approved',
  rejected: 'auto-repair/rejected',
} as const;

/** An approval asked more than a day ago is no longer valid: the bot asks again on the next failure. */
const APPROVAL_TTL_SECONDS = 24 * 60 * 60;

type PullRequest = { number: number; state: string; merged: boolean; html_url: string; title: string; created_at: string; head: { sha: string }; labels: Array<{ name: string }> };
type Callback = NonNullable<TelegramUpdate['callback_query']>;

export type TelegramUpdate = {
  message?: { chat: { id: number; type: string }; from?: { id: number }; text?: string };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; first_name?: string; username?: string };
    message?: { message_id: number; date: number; chat: { id: number; type: string } };
  };
};

const answer = (token: string, id: string, text: string) =>
  telegramCall(token, 'answerCallbackQuery', { callback_query_id: id, text, show_alert: text.length > 60 }).catch(() => undefined);

/** Turns the request's buttons into its outcome, linked to the pull request. */
async function settle(token: string, callback: Callback, keyboard: InlineKeyboard) {
  const message = callback.message;
  if (!message) return;
  await telegramCall(token, 'editMessageReplyMarkup', {
    chat_id: message.chat.id, message_id: message.message_id, reply_markup: { inline_keyboard: keyboard },
  }).catch(() => undefined);
}

async function sendStatus(token: string, chatId: number) {
  const repo = githubRepo();
  if (!repo) {
    await telegramCall(token, 'sendMessage', htmlMessage(chatId, REPAIR_MESSAGES.failed('GitHub n’est pas configuré sur le site.', 'AUTOREPAIR_GITHUB_TOKEN manquant sur Vercel.')));
    return;
  }
  const pulls = await github<PullRequest[]>(repo, `/pulls?state=open&per_page=50`);
  const repairs = pulls
    .filter((pull) => pull.labels.some((label) => label.name === LABELS.base))
    .map((pull) => ({ number: pull.number, title: pull.title, url: pull.html_url, labels: pull.labels.map((label) => label.name), createdAt: pull.created_at }));
  await telegramCall(token, 'sendMessage', htmlMessage(chatId, REPAIR_MESSAGES.status(repairs)));
}

export async function handleAutoRepairUpdate(update: TelegramUpdate): Promise<string> {
  const token = autoRepairToken();
  if (!token) return 'no-token';
  const admins = autoRepairAdminIds();

  if (update.message) {
    const { chat, from, text } = update.message;
    if (chat.type !== 'private' || !from || !admins.includes(from.id)) return 'ignored';
    if (/^\/(etat|état|status)\b/i.test(text || '')) { await sendStatus(token, chat.id); return 'status'; }
    if (/^\/(start|aide|help)\b/i.test(text || '')) {
      await telegramCall(token, 'sendMessage', htmlMessage(chat.id, REPAIR_MESSAGES.start()));
      return 'start';
    }
    return 'ignored';
  }

  const callback = update.callback_query;
  if (!callback) return 'ignored';
  if (!admins.includes(callback.from.id)) { await answer(token, callback.id, 'Non autorisé.'); return 'unauthorized'; }
  const request = parseRepairCallback(callback.data);
  if (!request) { await answer(token, callback.id, 'Bouton inconnu.'); return 'unknown'; }

  const repo = githubRepo();
  if (!repo) { await answer(token, callback.id, 'GitHub n’est pas configuré sur le site (AUTOREPAIR_GITHUB_TOKEN).'); return 'no-github'; }
  const pr = await github<PullRequest>(repo, `/pulls/${request.pr}`);

  if (Date.now() / 1000 - (callback.message?.date ?? 0) > APPROVAL_TTL_SECONDS) {
    await answer(token, callback.id, 'Demande expirée (plus de 24 h) : rien n’est fait. Une nouvelle demande arrivera si le problème revient.');
    await settle(token, callback, statusKeyboard('⌛ Demande expirée · rien n’a été fait', pr.html_url));
    return 'expired';
  }

  const labels = pr.labels.map((label) => label.name);
  if (!labels.includes(LABELS.base)) { await answer(token, callback.id, 'Cette PR n’est pas une réparation automatique.'); return 'not-repair'; }
  if (pr.state !== 'open') {
    await answer(token, callback.id, pr.merged ? 'Déjà fusionnée.' : 'Cette PR est fermée.');
    await settle(token, callback, statusKeyboard(pr.merged ? '✅ Déjà fusionnée' : '🚪 PR fermée entre-temps', pr.html_url));
    return 'closed';
  }
  if (!pr.head.sha.startsWith(request.sha)) {
    await answer(token, callback.id, 'Le correctif a changé depuis cette demande : l’approbation ne s’applique pas. Regarde la nouvelle version sur GitHub.');
    await settle(token, callback, statusKeyboard('⚠️ Correctif modifié depuis · voir la PR', pr.html_url));
    return 'stale';
  }
  if (labels.includes(LABELS.approved) || labels.includes(LABELS.rejected)) {
    await answer(token, callback.id, labels.includes(LABELS.approved) ? 'Déjà approuvée.' : 'Déjà refusée.');
    return 'duplicate';
  }

  const who = callback.from.username ? `@${callback.from.username}` : (callback.from.first_name || String(callback.from.id));
  const time = formatWhen(Date.now());
  await github(repo, `/issues/${pr.number}/labels/${encodeURIComponent(LABELS.pending)}`, { method: 'DELETE' }).catch(() => undefined);

  if (request.action === 'no') {
    await github(repo, `/issues/${pr.number}/labels`, { method: 'POST', body: { labels: [LABELS.rejected] } });
    await github(repo, `/issues/${pr.number}/comments`, { method: 'POST', body: { body: `❌ Refusée sur Telegram par ${who} (${time}).` } });
    await github(repo, `/pulls/${pr.number}`, { method: 'PATCH', body: { state: 'closed' } });
    await answer(token, callback.id, 'Refusée : la PR est fermée.');
    await settle(token, callback, statusKeyboard(`❌ Refusée par ${who} · ${time}`, pr.html_url));
    return 'rejected';
  }

  await github(repo, `/issues/${pr.number}/labels`, { method: 'POST', body: { labels: [LABELS.approved] } });
  await github(repo, `/issues/${pr.number}/comments`, { method: 'POST', body: { body: `✅ Approuvée sur Telegram par ${who} (${time}) pour le commit ${pr.head.sha}. Le déploiement n’a lieu que si les vérifications passent sur ce commit.` } });
  await github(repo, '/actions/workflows/auto-repair-deploy.yml/dispatches', { method: 'POST', body: { ref: repo.base, inputs: { pr: String(pr.number), sha: pr.head.sha } } });
  await answer(token, callback.id, 'Approuvée : vérifications puis déploiement. Je te réponds sous ce message.');
  await settle(token, callback, statusKeyboard(`⏳ Approuvée par ${who} · vérifications en cours`, pr.html_url));
  return 'approved';
}
