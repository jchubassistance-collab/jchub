import 'server-only';

import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb, hasFirebaseAdminConfig } from '@/lib/firebase-admin';
import { uniqueSlug } from '@/lib/writer-articles';
import { normalizeCategory, readTime, slugify, WRITER_CATEGORIES, WRITER_LIMITS } from '@/lib/writer-rules';
import { telegramWriterAllowedIds, telegramWriterToken, type TelegramWriterUpdate } from '@/lib/telegram-writer';

const SITE = () => (process.env.NEXT_PUBLIC_SITE_URL?.trim() || 'https://jchub.dev').replace(/\/$/, '');
const sessionId = (userId: number) => String(userId);
const helpText = [
  'Commandes disponibles :',
  '/nouvel_article — commencer un brouillon',
  '/terminer — enregistrer le brouillon (pendant le texte)',
  '/annuler — abandonner le brouillon en cours',
  '/mon_id — afficher ton identifiant Telegram',
].join('\n');

async function telegramApi(method: string, body: Record<string, unknown>) {
  const token = telegramWriterToken();
  if (!token) throw new Error('TELEGRAM_WRITER_BOT_TOKEN manquant ou invalide.');
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000), cache: 'no-store', redirect: 'error',
  });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; description?: string };
  if (!data.ok) throw new Error(`Telegram ${method} : ${String(data.description || response.status).slice(0, 160)}`);
}

const send = (chatId: number, text: string) => telegramApi('sendMessage', {
  chat_id: chatId, text, link_preview_options: { is_disabled: true },
});

function command(text: string): string {
  return text.trim().split(/\s+/, 1)[0].split('@', 1)[0].toLowerCase();
}

function chooseCategory(value: string): string | null {
  const normalized = value.trim().toLocaleLowerCase('fr-FR');
  return WRITER_CATEGORIES.find((category) => category.toLocaleLowerCase('fr-FR') === normalized) || null;
}

type DraftSession = {
  step: 'title' | 'description' | 'category' | 'content';
  title?: string;
  description?: string;
  category?: string;
  content?: string;
  updatedAt?: { toMillis?: () => number };
};

async function saveDraft(user: { id: number; firstName?: string; username?: string }, session: DraftSession) {
  if (!hasFirebaseAdminConfig()) throw new Error('Firebase Admin indisponible.');
  const db = getAdminDb();
  const reference = db.collection('articles').doc();
  const slug = await uniqueSlug(slugify(session.title || ''), reference.id);
  const author = `Telegram · ${(user.firstName || 'Rédacteur').slice(0, 60)}${user.username ? ` (@${user.username.slice(0, 32)})` : ''}`;
  await reference.create({
    slug,
    title: session.title,
    description: session.description || '',
    excerpt: session.description || '',
    content: session.content || '',
    category: session.category || 'Développement',
    keywords: [],
    plannedFor: null,
    readTime: readTime(session.content || ''),
    author,
    source: 'telegram-writer',
    telegramWriterId: user.id,
    ...(user.username ? { telegramWriterUsername: user.username } : {}),
    status: 'draft',
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  return { id: reference.id, slug };
}

export async function handleTelegramWriterUpdate(update: TelegramWriterUpdate): Promise<void> {
  const message = update.message;
  const from = message?.from;
  const text = message?.text?.trim();
  if (!message || !from || !text || from.is_bot) return;
  // Writer drafts are private; never accept submissions from a group chat.
  if (message.chat.type !== 'private' || message.chat.id !== from.id) return;

  const chatId = message.chat.id;
  const userId = from.id;
  const action = command(text);
  const allowed = telegramWriterAllowedIds().includes(userId);

  if (action === '/mon_id' || action === '/id') {
    await send(chatId, `Ton identifiant Telegram est : ${userId}\nEnvoie-le au propriétaire de JcHub pour qu’il t’autorise à créer des brouillons.`);
    return;
  }
  if (!allowed) {
    await send(chatId, 'Ce bot est réservé aux rédacteurs autorisés. Pour demander l’accès, envoie /mon_id au propriétaire de JcHub.');
    return;
  }

  const db = getAdminDb();
  const sessionRef = db.collection('telegram_writer_sessions').doc(sessionId(userId));
  const snapshot = await sessionRef.get();
  const session = snapshot.exists ? snapshot.data() as DraftSession : null;
  const updatedAt = session?.updatedAt?.toMillis?.() || 0;
  const active = session && Date.now() - updatedAt < 7 * 24 * 60 * 60 * 1000 ? session : null;

  if (action === '/start' || action === '/aide' || action === '/help') {
    await send(chatId, `Bienvenue sur le bot de rédaction JcHub.\n\n${helpText}`);
    return;
  }
  if (action === '/annuler' || action === '/cancel') {
    await sessionRef.delete();
    await send(chatId, active ? 'Brouillon abandonné. Rien n’a été enregistré.' : 'Aucun brouillon en cours.');
    return;
  }
  if (action === '/nouvel_article' || action === '/new') {
    await sessionRef.set({ step: 'title', content: '', updatedAt: FieldValue.serverTimestamp() });
    await send(chatId, `Quel est le titre de l’article ? (10 à ${WRITER_LIMITS.title} caractères)\n\nÀ tout moment, /annuler abandonne le brouillon.`);
    return;
  }
  if (!active) {
    await send(chatId, `Aucun brouillon en cours. Envoie /nouvel_article pour commencer.\n\n${helpText}`);
    return;
  }

  if (action === '/terminer' || action === '/done') {
    if (active.step !== 'content') {
      await send(chatId, 'Le texte de l’article n’a pas encore été demandé. Continue les étapes ou envoie /annuler.');
      return;
    }
    const content = (active.content || '').trim();
    if (content.length < 100) {
      await send(chatId, `Le texte est encore très court (${content.length} caractères). Ajoute la suite ou envoie /terminer quand tu veux enregistrer le brouillon.`);
      return;
    }
    await saveDraft({ id: userId, firstName: from.first_name, username: from.username }, active);
    await sessionRef.delete();
    await send(chatId, `✅ Brouillon enregistré dans JcHub.\n\n${active.title}\nCatégorie : ${active.category}\n\nIl est en statut « brouillon » et doit être relu et publié depuis l’administration.\n${SITE()}/admin/content`);
    return;
  }

  const clean = text.replace(/\s+$/g, '');
  if (active.step === 'title') {
    if (clean.length < 10 || clean.length > WRITER_LIMITS.title) {
      await send(chatId, `Le titre doit contenir entre 10 et ${WRITER_LIMITS.title} caractères. Réessaie.`);
      return;
    }
    await sessionRef.set({ ...active, title: clean, step: 'description', updatedAt: FieldValue.serverTimestamp() });
    await send(chatId, `Écris un résumé de l’article (50 à ${WRITER_LIMITS.description} caractères).`);
    return;
  }
  if (active.step === 'description') {
    if (clean.length < 50 || clean.length > WRITER_LIMITS.description) {
      await send(chatId, `Le résumé doit contenir entre 50 et ${WRITER_LIMITS.description} caractères. Réessaie.`);
      return;
    }
    await sessionRef.set({ ...active, description: clean, step: 'category', updatedAt: FieldValue.serverTimestamp() });
    await send(chatId, `Choisis une catégorie en envoyant son nom exact :\n${WRITER_CATEGORIES.join(' · ')}`);
    return;
  }
  if (active.step === 'category') {
    const category = chooseCategory(clean);
    if (!category) {
      await send(chatId, `Catégorie inconnue. Choisis une valeur de cette liste :\n${WRITER_CATEGORIES.join(' · ')}`);
      return;
    }
    await sessionRef.set({ ...active, category: normalizeCategory(category), step: 'content', content: '', updatedAt: FieldValue.serverTimestamp() });
    await send(chatId, `Envoie maintenant le texte de l’article. Tu peux l’envoyer en plusieurs messages : ils seront assemblés.\n\nQuand tu as terminé, envoie /terminer. Maximum ${Math.round(WRITER_LIMITS.content / 1000)} 000 caractères.`);
    return;
  }
  if (active.step === 'content') {
    const content = [active.content, clean].filter(Boolean).join('\n\n');
    if (content.length > WRITER_LIMITS.content) {
      await send(chatId, `Le brouillon dépasse la limite de ${WRITER_LIMITS.content} caractères. Envoie /terminer pour enregistrer le texte déjà reçu, ou /annuler.`);
      return;
    }
    await sessionRef.set({ ...active, content, updatedAt: FieldValue.serverTimestamp() });
    await send(chatId, `Texte reçu (${content.length} caractères). Envoie la suite ou /terminer pour enregistrer.`);
  }
}
