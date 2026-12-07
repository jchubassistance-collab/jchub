import test from 'node:test';
import assert from 'node:assert/strict';
import { isTelegramWriterWebhookAuthorized, telegramWriterAllowedIds, telegramWriterToken, telegramWriterUsername, telegramWriterWebhookSecret } from '../lib/telegram-writer.ts';

const token = '123456789:abcdefghijklmnopqrstuvwxyz_1234567890';

test('reads only a well-formed dedicated bot token and username', () => {
  assert.equal(telegramWriterToken({ TELEGRAM_WRITER_BOT_TOKEN: token }), token);
  assert.equal(telegramWriterToken({ TELEGRAM_WRITER_BOT_TOKEN: 'invalid' }), null);
  assert.equal(telegramWriterUsername({ TELEGRAM_WRITER_BOT_USERNAME: '@JcHubRedactionBot' }), 'JcHubRedactionBot');
  assert.equal(telegramWriterUsername({ TELEGRAM_WRITER_BOT_USERNAME: 'bad name' }), null);
});

test('accepts only positive numeric Telegram ids from the allowlist', () => {
  assert.deepEqual(telegramWriterAllowedIds({ TELEGRAM_WRITER_ALLOWED_USER_IDS: '42, 73;bad 0 -2' }), [42, 73]);
  assert.deepEqual(telegramWriterAllowedIds({}), []);
});

test('authenticates the webhook with the writer bot secret, separately from other bots', () => {
  const secret = telegramWriterWebhookSecret(token);
  assert.equal(isTelegramWriterWebhookAuthorized(secret, token), true);
  assert.equal(isTelegramWriterWebhookAuthorized(secret, `${token}x`), false);
  assert.equal(isTelegramWriterWebhookAuthorized('wrong', token), false);
  assert.equal(isTelegramWriterWebhookAuthorized(secret, null), false);
});
