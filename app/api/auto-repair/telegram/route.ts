import { NextRequest, NextResponse } from 'next/server';
import { reportOutcome, withReport } from '@/lib/reports/server';
import { autoRepairToken, isAutoRepairWebhookAuthorized } from '@/lib/auto-repair/telegram';
import { handleAutoRepairUpdate, type TelegramUpdate } from '@/lib/auto-repair/server';
import { reportUserError } from '@/lib/user-error';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * Button presses on the auto-repair bot (approve / reject a repair). Telegram signs each call with
 * the secret given to setWebhook (scripts/auto-repair/setup-bot.mjs). Once authentic, the answer is
 * always 200, or Telegram sends the same update again; a repeated press is harmless anyway, since
 * the pull request's labels already say whether it was approved.
 */
export const POST = withReport(async (request: NextRequest) => {
  if (!isAutoRepairWebhookAuthorized(request.headers.get('x-telegram-bot-api-secret-token'), autoRepairToken())) {
    return NextResponse.json({ error: 'Non autorisé.' }, { status: 401 });
  }
  const update = await request.json().catch(() => null) as TelegramUpdate | null;
  if (!update || typeof update !== 'object') return NextResponse.json({ ok: true });

  try {
    const outcome = await handleAutoRepairUpdate(update);
    reportOutcome(request, { summary: `Auto-repair Telegram : ${outcome}` });
  } catch (error) {
    reportUserError(error, { request });
  }
  return NextResponse.json({ ok: true });
});
