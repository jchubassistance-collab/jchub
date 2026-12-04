import 'server-only';
import {
  autoRepairAdminIds, autoRepairToken, parseRepairCallback, telegramCall,
  type InlineKeyboard,
} from '@/lib/auto-repair/telegram';

/**
 * What the auto-repair bot does with the admin's buttons. The state of each repair lives in its
 * GitHub pull request (labels auto-repair/pending, /approved, /rejected), not in the database.
 * AUTOREPAIR_GITHUB_TOKEN (or GITHUB_TOKEN) needs Pull requests, Issues and Actions: write.
 */

export const LABELS = {
  base: 'auto-repair',
  pending: 'auto-repair/pending',
  approved: 'auto-repair/approved',
  rejected: 'auto-repair/rejected',
} as const;

/** An approval asked more than a day ago is no longer valid: the bot asks again on the next failure. */
const APPROVAL_TTL_SECONDS = 24 * 60 * 60;

type GithubRepo = { token: string; owner: string; repo: string; base: string };
type PullRequest = { number: number; state: string; merged: boolean; html_url: string; head: { sha: string }; labels: Array<{ name: string }> };

export type TelegramUpdate = {
  message?: { chat: { id: number; type: string }; from?: { id: number }; text?: string };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; first_name?: string; username?: string };
    message?: { message_id: number; date: number; text?: string; chat: { id: number; type: string }; reply_markup?: { inline_keyboard: InlineKeyboard } };
  };
};

function githubRepo(): GithubRepo | null {
  const token = (process.env.AUTOREPAIR_GITHUB_TOKEN || process.env.GITHUB_TOKEN)?.trim();
  const repository = process.env.GITHUB_REPOSITORY?.trim() || 'jchub';
  const [owner, repo] = repository.includes('/')
    ? repository.split('/')
    : [process.env.GITHUB_OWNER?.trim() || 'jchubassistance-collab', repository];
  if (!token || !/^[\w.-]+$/.test(owner || '') || !/^[\w.-]+$/.test(repo || '')) return null;
  return { token, owner, repo, base: process.env.AUTOREPAIR_BASE_BRANCH?.trim() || 'main' };
}

async function github<T>(config: GithubRepo, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${config.owner}/${config.repo}${path}`, {
    method: init.method || 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'jchub-auto-repair',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => null) as { message?: string } | null;
  if (!response.ok) throw new Error(`GitHub ${response.status} : ${String(data?.message || 'erreur inconnue').slice(0, 200)}`);
  return data as T;
}

const answer = (token: string, id: string, text: string) =>
  telegramCall(token, 'answerCallbackQuery', { callback_query_id: id, text, show_alert: text.length > 60 }).catch(() => undefined);

/** Writes the outcome under the original request and keeps only its link button. */
async function closeRequest(token: string, callback: NonNullable<TelegramUpdate['callback_query']>, outcome: string) {
  const message = callback.message;
  if (!message) return;
  const links = (message.reply_markup?.inline_keyboard ?? []).map((row) => row.filter((button) => 'url' in button)).filter((row) => row.length);
  await telegramCall(token, 'editMessageText', {
    chat_id: message.chat.id,
    message_id: message.message_id,
    text: `${message.text || ''}\n\n${outcome}`.slice(0, 4000),
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: links },
  }).catch(() => undefined);
}

export async function handleAutoRepairUpdate(update: TelegramUpdate): Promise<string> {
  const token = autoRepairToken();
  if (!token) return 'no-token';
  const admins = autoRepairAdminIds();

  if (update.message) {
    const { chat, from, text } = update.message;
    if (chat.type !== 'private' || !from || !admins.includes(from.id)) return 'ignored';
    if (/^\/(start|aide|help)\b/.test(text || '')) {
      await telegramCall(token, 'sendMessage', { chat_id: chat.id, text: '🛠️ Bot d’auto-repair JcHub actif.\n\nTu recevras ici les réparations qui demandent ton approbation, les échecs et les déploiements. Les boutons Approuver / Refuser n’agissent que pour toi.' });
      return 'start';
    }
    return 'ignored';
  }

  const callback = update.callback_query;
  if (!callback) return 'ignored';
  if (!admins.includes(callback.from.id)) { await answer(token, callback.id, 'Non autorisé.'); return 'unauthorized'; }
  const request = parseRepairCallback(callback.data);
  if (!request) { await answer(token, callback.id, 'Bouton inconnu.'); return 'unknown'; }

  const sentAt = callback.message?.date ?? 0;
  if (Date.now() / 1000 - sentAt > APPROVAL_TTL_SECONDS) {
    await answer(token, callback.id, 'Demande expirée (plus de 24 h) : rien n’est fait. Une nouvelle demande arrivera si la CI échoue encore.');
    await closeRequest(token, callback, '⌛ Demande expirée : rien n’a été fait.');
    return 'expired';
  }

  const repo = githubRepo();
  if (!repo) { await answer(token, callback.id, 'GitHub n’est pas configuré sur le site (AUTOREPAIR_GITHUB_TOKEN).'); return 'no-github'; }

  const pr = await github<PullRequest>(repo, `/pulls/${request.pr}`);
  const labels = pr.labels.map((label) => label.name);
  if (!labels.includes(LABELS.base)) { await answer(token, callback.id, 'Cette PR n’est pas une réparation automatique.'); return 'not-repair'; }
  if (pr.state !== 'open') {
    await answer(token, callback.id, pr.merged ? 'Déjà déployée.' : 'Cette PR est fermée.');
    await closeRequest(token, callback, pr.merged ? '✅ Déjà fusionnée.' : '🚪 PR fermée entre-temps.');
    return 'closed';
  }
  if (!pr.head.sha.startsWith(request.sha)) {
    await answer(token, callback.id, 'Le correctif a changé depuis cette demande : l’approbation ne s’applique pas. Regarde la nouvelle version sur GitHub.');
    await closeRequest(token, callback, '⚠️ Le correctif a changé depuis : approbation non appliquée.');
    return 'stale';
  }
  if (labels.includes(LABELS.approved) || labels.includes(LABELS.rejected)) {
    await answer(token, callback.id, labels.includes(LABELS.approved) ? 'Déjà approuvée.' : 'Déjà refusée.');
    return 'duplicate';
  }

  const who = callback.from.username ? `@${callback.from.username}` : (callback.from.first_name || String(callback.from.id));
  const time = new Date().toLocaleString('fr-FR', { timeZone: 'Africa/Brazzaville', dateStyle: 'short', timeStyle: 'short' });
  await github(repo, `/issues/${pr.number}/labels/${encodeURIComponent(LABELS.pending)}`, { method: 'DELETE' }).catch(() => undefined);

  if (request.action === 'no') {
    await github(repo, `/issues/${pr.number}/labels`, { method: 'POST', body: { labels: [LABELS.rejected] } });
    await github(repo, `/issues/${pr.number}/comments`, { method: 'POST', body: { body: `❌ Refusée sur Telegram par ${who} (${time}).` } });
    await github(repo, `/pulls/${pr.number}`, { method: 'PATCH', body: { state: 'closed' } });
    await answer(token, callback.id, 'Refusée : la PR est fermée.');
    await closeRequest(token, callback, `❌ Refusée par ${who} le ${time}. PR fermée.`);
    return 'rejected';
  }

  await github(repo, `/issues/${pr.number}/labels`, { method: 'POST', body: { labels: [LABELS.approved] } });
  await github(repo, `/issues/${pr.number}/comments`, { method: 'POST', body: { body: `✅ Approuvée sur Telegram par ${who} (${time}) pour le commit ${pr.head.sha}. Le déploiement n’a lieu que si les vérifications passent sur ce commit.` } });
  await github(repo, '/actions/workflows/auto-repair-deploy.yml/dispatches', { method: 'POST', body: { ref: repo.base, inputs: { pr: String(pr.number), sha: pr.head.sha } } });
  await answer(token, callback.id, 'Approuvée : vérifications puis déploiement.');
  await closeRequest(token, callback, `✅ Approuvée par ${who} le ${time}. Vérifications en cours : déploiement seulement si tout passe.`);
  return 'approved';
}
