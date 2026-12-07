/** Registers the dedicated JcHub writer bot after its webhook route is deployed. */
import { telegramWriterToken, telegramWriterUsername, telegramWriterWebhookSecret } from '../lib/telegram-writer.ts';

const token = telegramWriterToken();
const username = telegramWriterUsername();
if (!token) { console.error('TELEGRAM_WRITER_BOT_TOKEN manquant ou invalide.'); process.exit(1); }
if (!username) { console.error('TELEGRAM_WRITER_BOT_USERNAME manquant ou invalide.'); process.exit(1); }
const site = (process.env.TELEGRAM_WEBHOOK_SITE?.trim() || process.env.NEXT_PUBLIC_SITE_URL?.trim() || 'https://jchub.dev').replace(/\/$/, '');
if (!site.startsWith('https://') || /localhost|127\.0\.0\.1/.test(site)) {
  console.error('Telegram exige une adresse HTTPS publique. Définis TELEGRAM_WEBHOOK_SITE=https://jchub.dev.');
  process.exit(1);
}

async function call(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!data.ok) throw new Error(`${method} : ${String(data.description || response.status).slice(0, 180)}`);
  return data.result;
}

await call('setWebhook', {
  url: `${site}/api/telegram-writer/webhook`,
  secret_token: telegramWriterWebhookSecret(token),
  allowed_updates: ['message'],
  max_connections: 5,
});
await call('setMyCommands', { commands: [
  { command: 'nouvel_article', description: 'Commencer un brouillon' },
  { command: 'terminer', description: 'Enregistrer le texte reçu' },
  { command: 'annuler', description: 'Abandonner le brouillon en cours' },
  { command: 'mon_id', description: 'Afficher ton identifiant Telegram' },
  { command: 'aide', description: 'Afficher les commandes' },
] });
await call('setMyDescription', { description: 'Bot privé de rédaction JcHub. Rédige tes articles en plusieurs étapes et envoie-les comme brouillons à relire.' });
await call('setMyShortDescription', { short_description: 'Rédaction des brouillons JcHub' });
const info = await call('getWebhookInfo', {});
console.log(`Bot @${username} configuré. Webhook : ${info.url}`);
