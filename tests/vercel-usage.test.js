import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CREDIT_METER, decide, levelOf, limitsMissingMessage, parseLimits, parseThresholds, readUsage, usageAlert,
} from '../lib/auto-repair/usage.ts';
import { card } from '../lib/auto-repair/telegram.ts';

// Shape of the real `vercel billing usage --json` output of a Pro team (CLI 68.x, December 2026).
const pro = (used, extra = []) => ({
  period: { from: '2026-12-24T08:00:00.000Z', to: '2027-01-24T08:00:00.000Z' },
  context: 'jc-hub-s-projects',
  costUnit: 'USD',
  creditBalance: { cadence: 'monthly', currency: 'USD', allocated: 20, used, remaining: 20 - used },
  services: [
    { name: 'Pro', product: 'pro', quantity: 1, unit: 'licenses', cost: 20, included: false, category: 'subscription' },
    { name: 'Fluid Active CPU', product: 'fluidCpuDuration', quantity: 0.13, unit: 'hour', cost: 0.0188, included: false, category: 'usage' },
    { name: 'Build CPU Minutes', product: 'buildCpuMinutes', quantity: 4, unit: 'minute', cost: 0.014, included: false, category: 'usage' },
    { name: 'Function Invocations', product: 'functionInvocation', quantity: 4022, unit: 'Invocations', cost: 0.0024, included: false, category: 'usage' },
    { name: 'Fast Data Transfer', product: 'fastDataTransfer', quantity: 0, unit: 'gigabyte', cost: 0, included: false, category: 'usage' },
    { name: 'Page Integrity Views', product: 'pageIntegrityView', quantity: 0, cost: 0, included: false, category: 'usage' },
    ...extra,
  ],
  totals: { cost: 20 + used },
});

test('a Pro team is watched through its usage credit', () => {
  const report = readUsage(pro(0.08));
  assert.equal(report.plan, 'pro');
  assert.equal(report.meters.length, 1);
  assert.equal(report.meters[0].name, CREDIT_METER);
  assert.equal(report.meters[0].included, 20);
  assert.equal(report.meters[0].unit, 'USD');
  assert.ok(Math.abs(report.meters[0].percent - 0.4) < 1e-9);
  assert.equal(report.overage, 0);
  assert.equal(report.account, 'jc-hub-s-projects');
  assert.deepEqual(report.period, { from: '2026-12-24T08:00:00.000Z', to: '2027-01-24T08:00:00.000Z' });
  // Subscriptions are not usage; zero-cost services are left out of the top costs.
  assert.deepEqual(report.topCosts.map((c) => c.name), ['Fluid Active CPU', 'Build CPU Minutes', 'Function Invocations']);
  assert.ok(Math.abs(report.usageCost - 0.0352) < 1e-9);
});

test('`included: false` is not an included amount', () => {
  const report = readUsage({ services: [{ name: 'CPU', quantity: 3, unit: 'hour', cost: 0, included: false, category: 'usage' }] });
  assert.equal(report.plan, 'hobby');
  assert.equal(report.meters[0].included, null);
});

test('without creditBalance a Pro team falls back to the summed usage cost', () => {
  const data = pro(0);
  delete data.creditBalance;
  const report = readUsage(data);
  assert.equal(report.plan, 'pro');
  // No allocated credit known: services are listed but none can be compared.
  assert.ok(report.meters.every((m) => m.included === null));
  assert.equal(decide(report, null).askLimits, false);
});

test('overage is what goes beyond the credit', () => {
  const report = readUsage(pro(27.5));
  assert.equal(report.overage, 7.5);
  assert.equal(levelOf(report.meters[0].percent), 3);
});

test('Hobby services with numeric included amounts, or VERCEL_USAGE_LIMITS', () => {
  const data = { services: [
    { name: 'Function Invocations', quantity: 850000, included: 1000000, unit: 'invocations', category: 'usage' },
    { name: 'Active CPU', quantity: 3, unit: 'hour', included: false, category: 'usage' },
  ] };
  const report = readUsage(data, parseLimits('{"active   cpu": 4}'));
  assert.equal(report.plan, 'hobby');
  assert.deepEqual(report.meters.map((m) => m.percent), [85, 75]);
});

test('parseLimits and parseThresholds ignore bad input', () => {
  assert.deepEqual(parseLimits('not json'), {});
  assert.deepEqual(parseLimits('{"A": -1, "B": "20"}'), { b: 20 });
  assert.deepEqual(parseThresholds(''), [70, 90]);
  assert.deepEqual(parseThresholds('90,70'), [70, 90]);
  assert.deepEqual(parseThresholds('60, 85'), [60, 85]);
});

test('levelOf: 70, 90, 100, then every further 50 %', () => {
  assert.equal(levelOf(null), 0);
  assert.equal(levelOf(69.9), 0);
  assert.equal(levelOf(70), 1);
  assert.equal(levelOf(90), 2);
  assert.equal(levelOf(100), 3);
  assert.equal(levelOf(149), 3);
  assert.equal(levelOf(150), 4);
  assert.equal(levelOf(210), 5);
});

test('decide alerts only when the credit climbs a level, and again after a new month', () => {
  const first = decide(readUsage(pro(15)), null);
  assert.equal(first.alert, true);
  const same = decide(readUsage(pro(16)), first.next);
  assert.equal(same.alert, false);
  const higher = decide(readUsage(pro(19)), same.next);
  assert.equal(higher.alert, true);
  const newMonth = decide(readUsage(pro(0.5)), higher.next);
  assert.equal(newMonth.alert, false);
  assert.equal(decide(readUsage(pro(14.5)), newMonth.next).alert, true);
});

test('decide asks once for the quotas on Hobby when none can be read', () => {
  const report = readUsage({ services: [{ name: 'CPU', quantity: 3, unit: 'hour', included: false, category: 'usage' }] });
  const first = decide(report, null);
  assert.equal(first.askLimits, true);
  assert.equal(first.alert, false);
  assert.equal(decide(report, first.next).askLimits, false);
});

test('the Pro alert shows the credit, the overage and the top costs, escaped', () => {
  const report = readUsage(pro(31, [{ name: '<Sandbox>', quantity: 2, unit: 'hour', cost: 9, category: 'usage' }]));
  const html = card(usageAlert(decide(report, null), report));
  assert.match(html, /crédit dépassé/);
  assert.match(html, /Facturé en plus<\/b> · 11 \$/);
  assert.match(html, /&lt;Sandbox&gt; · 9 \$/);
  assert.match(html, /du 24\/12\/2026 au 24\/01\/2027/);
  assert.match(html, /Spend Management/);
  assert.match(card(limitsMissingMessage(readUsage({ services: [{ name: 'A<b>', quantity: 1 }] }))), /A&lt;b&gt;/);
});
