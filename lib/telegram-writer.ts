import { createHmac, timingSafeEqual } from 'node:crypto';

export type TelegramWriterEnv = Record<string, string | undefined>;

export function telegramWriterToken(env: TelegramWriterEnv = process.env): string | null {
  const token = env.TELEGRAM_WRITER_BOT_TOKEN?.trim();
  return token && /^\d+:[\w-]{20,}$/.test(token) ? token : null;
}

export function telegramWriterUsername(env: TelegramWriterEnv = process.env): string | null {
  const username = env.TELEGRAM_WRITER_BOT_USERNAME?.trim().replace(/^@/, '');
  return username && /^[A-Za-z0-9_]{5,32}$/.test(username) ? username : null;
}

export function telegramWriterAllowedIds(env: TelegramWriterEnv = process.env): number[] {
  return (env.TELEGRAM_WRITER_ALLOWED_USER_IDS || '').split(/[\s,;]+/)
    .map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
}

export function telegramWriterWebhookSecret(token: string): string {
  return createHmac('sha256', token).update('jchub-telegram-writer-webhook').digest('hex');
}

export function isTelegramWriterWebhookAuthorized(header: string | null, token: string | null): boolean {
  if (!token || !header) return false;
  const expected = Buffer.from(telegramWriterWebhookSecret(token));
  const received = Buffer.from(header);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export type TelegramWriterUpdate = {
  update_id?: number;
  message?: {
    message_id: number;
    chat: { id: number; type: string };
    from?: { id: number; is_bot?: boolean; first_name?: string; username?: string };
    text?: string;
  };
};
