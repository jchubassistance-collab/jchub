import { NextRequest, NextResponse } from 'next/server';
import { reportOutcome, withReport } from '@/lib/reports/server';
import { isTelegramWriterWebhookAuthorized, telegramWriterToken, type TelegramWriterUpdate } from '@/lib/telegram-writer';
import { handleTelegramWriterUpdate } from '@/lib/telegram-writer-server';
import { reportUserError } from '@/lib/user-error';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Separate, authenticated webhook for @JcHubRedactionBot. */
export const POST = withReport(async (request: NextRequest) => {
  const token = telegramWriterToken();
  if (!isTelegramWriterWebhookAuthorized(request.headers.get('x-telegram-bot-api-secret-token'), token)) {
    return NextResponse.json({ error: 'Non autorisé.' }, { status: 401 });
  }
  const update = await request.json().catch(() => null) as TelegramWriterUpdate | null;
  if (!update || typeof update !== 'object') return NextResponse.json({ ok: true });
  try {
    await handleTelegramWriterUpdate(update);
    reportOutcome(request, { summary: 'Bot rédacteur Telegram' });
  } catch (error) {
    reportUserError(error, { request });
  }
  return NextResponse.json({ ok: true });
});
