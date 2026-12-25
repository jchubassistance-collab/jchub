import test from 'node:test';
import assert from 'node:assert/strict';
import { confettiDay, formatCountdown, HOLIDAY_BOOT_SCRIPT, holidayDay, holidaySeason, NEW_YEAR_INSTANT } from '../lib/holiday.ts';

test('holidaySeason: Christmas, New Year\'s Eve, New Year, then nothing', () => {
  assert.equal(holidaySeason('2026-12-19'), null);
  assert.equal(holidaySeason('2026-12-20'), 'noel');
  assert.equal(holidaySeason('2026-12-30'), 'noel');
  assert.equal(holidaySeason('2026-12-31'), 'reveillon');
  assert.equal(holidaySeason('2027-01-01'), 'nouvel-an');
  assert.equal(holidaySeason('2027-01-06'), 'nouvel-an');
  assert.equal(holidaySeason('2027-01-07'), null);
  assert.equal(holidaySeason('2027-12-25'), null);
});

test('holidayDay reads the date in Brazzaville (UTC+1), where the new year starts at NEW_YEAR_INSTANT', () => {
  assert.equal(holidayDay(new Date('2026-12-31T22:59:59Z')), '2026-12-31');
  assert.equal(holidayDay(new Date(NEW_YEAR_INSTANT)), '2027-01-01');
  assert.equal(holidayDay(new Date(NEW_YEAR_INSTANT - 1000)), '2026-12-31');
});

test('formatCountdown', () => {
  assert.equal(formatCountdown(5 * 3600_000 + 4 * 60_000 + 9_000, 'fr'), '5 h 04 min 09 s');
  assert.equal(formatCountdown(4 * 60_000 + 9_000, 'fr'), '4 min 09 s');
  assert.equal(formatCountdown(9_400, 'fr'), '10 s');
  assert.equal(formatCountdown(-5, 'fr'), '0 s');
  assert.equal(formatCountdown(2 * 86_400_000 + 5 * 3600_000 + 4 * 60_000, 'fr'), '2 j 5 h 04 min');
  assert.equal(formatCountdown(2 * 86_400_000 + 5 * 3600_000 + 4 * 60_000, 'en'), '2 d 5 h 04 min');
});

test('confetti greet first visits from January 1st to 3rd', () => {
  assert.equal(confettiDay('2026-12-31'), false);
  assert.equal(confettiDay('2027-01-01'), true);
  assert.equal(confettiDay('2027-01-03'), true);
  assert.equal(confettiDay('2027-01-04'), false);
});

function runBoot(now, { stored = {}, search = '' } = {}) {
  const attributes = {};
  const sandbox = {
    document: { documentElement: { setAttribute: (k, v) => { attributes[k] = v; } } },
    localStorage: { getItem: (k) => stored[k] ?? null },
    location: { search },
    Intl,
    Date: class extends Date { constructor() { super(now); } },
  };
  new Function(...Object.keys(sandbox), HOLIDAY_BOOT_SCRIPT)(...Object.values(sandbox));
  return attributes;
}

test('the boot script follows the same rules as holidaySeason', () => {
  assert.deepEqual(runBoot('2026-12-25T10:00:00Z'), { 'data-holiday': 'noel' });
  assert.deepEqual(runBoot('2026-12-31T22:00:00Z'), { 'data-holiday': 'reveillon' });
  assert.deepEqual(runBoot('2026-12-31T23:00:00Z'), { 'data-holiday': 'nouvel-an' });
  assert.deepEqual(runBoot('2027-01-07T10:00:00Z'), {});
  assert.deepEqual(runBoot('2026-12-10T10:00:00Z'), {});
});

test('a banner closed for one season comes back for the next; the animation choice is kept', () => {
  const stored = { 'jchub-holiday-dismissed': 'noel', 'jchub-holiday-snow': 'off' };
  assert.deepEqual(runBoot('2026-12-26T10:00:00Z', { stored }), { 'data-holiday': 'noel', 'data-holiday-closed': '', 'data-holiday-snow': 'off' });
  assert.deepEqual(runBoot('2026-12-31T10:00:00Z', { stored }), { 'data-holiday': 'reveillon', 'data-holiday-snow': 'off' });
});

test('?fetes= previews a season at any date and ignores the visitor\'s stored choices', () => {
  const stored = { 'jchub-holiday-dismissed': 'nouvel-an', 'jchub-holiday-snow': 'off' };
  assert.deepEqual(runBoot('2026-06-01T10:00:00Z', { search: '?fetes=nouvel-an', stored }), { 'data-holiday-preview': 'nouvel-an', 'data-holiday': 'nouvel-an' });
  assert.deepEqual(runBoot('2026-12-25T10:00:00Z', { search: '?x=1&fetes=minuit' }), { 'data-holiday-preview': 'minuit', 'data-holiday': 'reveillon' });
  assert.deepEqual(runBoot('2026-12-25T10:00:00Z', { search: '?fetes=autre' }), { 'data-holiday': 'noel' });
});
