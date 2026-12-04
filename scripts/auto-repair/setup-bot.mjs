/**
 * Registers the auto-repair bot with Telegram: webhook address and secret, command, description.
 * Run once after the webhook route is deployed, and again if the token changes:
 *   npm run auto-repair:setup
 * Reads AUTOREPAIR_TELEGRAM_BOT_TOKEN (and NEXT_PUBLIC_SITE_URL, https://jchub.dev by default) from .env.
 */
import { autoRepairToken, autoRepairWebhookSecret } from '../../lib/auto-repair/telegram.ts';

const token = autoRepairToken();
if (!token) { console.error('AUTOREPAIR_TELEGRAM_BOT_TOKEN manquant ou invalide dans .env.'); process.exit(1); }
const site = (process.env.TELEGRAM_WEBHOOK_SITE?.trim() || process.env.NEXT_PUBLIC_SITE_URL?.trim() || 'https://jchub.dev').replace(/\/$/, '');
if (!site.startsWith('https://') || /localhost|127\.0\.0\.1/.test(site)) { console.error(`Telegram exige une adresse HTTPS publique (reçu : ${site}). Utilise TELEGRAM_WEBHOOK_SITE=https://jchub.dev.`); process.exit(1); }

async function call(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!data.ok) throw new Error(`${method} : ${data.description}`);
  console.log(`✓ ${method}`);
  return data.result;
}

await call('setWebhook', {
  url: `${site}/api/auto-repair/telegram`,
  secret_token: autoRepairWebhookSecret(token),
  allowed_updates: ['message', 'callback_query'],
  drop_pending_updates: true,
  max_connections: 5,
});
await call('setMyCommands', { commands: [
  { command: 'etat', description: 'Réparations en cours' },
  { command: 'start', description: 'Ce que fait le bot' },
] });
await call('setMyDescription', { description: 'Bot privé de l’auto-repair JcHub : il surveille la CI et les erreurs serveur, te demande ton accord avant de déployer un correctif et te tient au courant de la suite.' });
await call('setMyShortDescription', { short_description: 'Auto-repair JcHub (privé)' });
const info = await call('getWebhookInfo', {});
console.log(`Webhook : ${info.url}${info.last_error_message ? ` (dernière erreur : ${info.last_error_message})` : ''}`);
