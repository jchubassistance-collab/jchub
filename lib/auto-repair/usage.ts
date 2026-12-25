/**
 * Vercel usage alert: reads `vercel billing usage --json` and tells the admin on Telegram before the
 * usage costs money or stops the site. Pure functions, tested by tests/vercel-usage.test.js; run by
 * scripts/auto-repair/usage-check.mjs.
 *
 * Two kinds of accounts (December 2026: two weeks offline on Hobby, then moved to Pro):
 *  - Pro: the plan includes a monthly usage credit (creditBalance.allocated, $20). Nothing pauses,
 *    usage beyond the credit is billed: the meter is the usage cost against that credit, then every
 *    further half-credit spent is announced again.
 *  - Hobby: services with a numeric included amount (or one given by VERCEL_USAGE_LIMITS); at 100 %
 *    Vercel pauses the project.
 * Real output (CLI 68.x, Pro): services[] = { name, product, quantity, unit, cost, included: false,
 * category: 'usage' | 'subscription' }, creditBalance = { allocated, used, remaining, currency },
 * period = { from, to }, totals = { cost }.
 * No imports (like policy.ts): the messages are returned as cards that the script lays out with
 * card() from ./telegram.ts.
 */

export type Meter = {
  name: string;
  used: number;
  /** Amount included in the plan; null when unknown. */
  included: number | null;
  unit: string;
  /** used / included × 100, or null when included is unknown. */
  percent: number | null;
};

export type Plan = 'pro' | 'hobby';

export type UsageReport = {
  plan: Plan;
  /** What is compared with the thresholds: the usage credit on Pro, each service on Hobby. */
  meters: Meter[];
  /** Usage services that cost the most this period, highest first. */
  topCosts: Array<{ name: string; cost: number; quantity: number; unit: string }>;
  /** Cost of usage (subscriptions excluded), in costUnit. */
  usageCost: number;
  currency: string;
  /** Usage billed beyond the credit (Pro), 0 otherwise. */
  overage: number;
  account?: string;
  period?: { from: string; to: string };
};

/** 0: below the first threshold, 1: ≥ 70 %, 2: ≥ 90 %, 3: 100 %, then +1 per further 50 %. */
export type Level = number;

export const DEFAULT_THRESHOLDS: [number, number] = [70, 90];
export const CREDIT_METER = 'Crédit d’usage Vercel';

/** Last level announced per meter: an alert is sent only when a meter climbs a level. */
export type UsageState = { levels: Record<string, Level>; unreadNotified?: boolean };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  if (isObject(value)) {
    for (const key of ['quantity', 'value', 'amount', 'total']) {
      const inner = toNumber(value[key]);
      if (inner !== null) return inner;
    }
  }
  return null;
}

const pick = (sources: Json[], keys: string[]): unknown => {
  for (const source of sources) for (const key of keys) if (source[key] !== undefined && source[key] !== null) return source[key];
  return undefined;
};

const USED_KEYS = ['quantity', 'usage', 'used', 'consumed', 'value'];
const INCLUDED_KEYS = ['included', 'includedQuantity', 'includedAmount', 'allowance', 'limit', 'quota'];

/** Normalises a service name for VERCEL_USAGE_LIMITS and the state: "Function  Invocations" → "function invocations". */
export const serviceKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');

/** Parses VERCEL_USAGE_LIMITS: JSON {"Function Invocations": 1000000, …}; invalid input is ignored. */
export function parseLimits(raw: string | undefined): Record<string, number> {
  if (!raw?.trim()) return {};
  try {
    const data = JSON.parse(raw) as unknown;
    if (!isObject(data)) return {};
    return Object.fromEntries(Object.entries(data).flatMap(([name, value]) => {
      const amount = toNumber(value);
      return amount !== null && amount > 0 ? [[serviceKey(name), amount]] : [];
    }));
  } catch {
    return {};
  }
}

export function parseThresholds(raw: string | undefined): [number, number] {
  const values = (raw || '').split(',').map((part) => Number(part.trim())).filter((n) => Number.isFinite(n) && n > 0 && n < 100);
  return values.length === 2 && values[0] < values[1] ? [values[0], values[1]] : DEFAULT_THRESHOLDS;
}

type Service = { name: string; product: string; quantity: number; unit: string; cost: number; category: string; included: number | null };

function readServices(root: Json): Service[] {
  const list = Array.isArray(root.services)
    ? root.services
    : isObject(root.services) ? Object.entries(root.services).map(([name, value]) => (isObject(value) ? { name, ...value } : { name, quantity: value })) : [];
  return list.flatMap((item): Service[] => {
    if (!isObject(item) || typeof item.name !== 'string' || !item.name.trim()) return [];
    const sources = [item, ...['usage', 'details'].map((key) => item[key]).filter(isObject)];
    const quantity = toNumber(pick(sources, USED_KEYS));
    if (quantity === null) return [];
    // `included: false` (Pro) is no amount: only a positive number counts.
    const included = toNumber(pick(sources, INCLUDED_KEYS));
    return [{
      name: item.name.trim(),
      product: typeof item.product === 'string' ? item.product : '',
      quantity,
      unit: typeof item.unit === 'string' ? item.unit : '',
      cost: toNumber(item.cost) ?? 0,
      category: typeof item.category === 'string' ? item.category : 'usage',
      included: included !== null && included > 0 ? included : null,
    }];
  });
}

const meter = (name: string, used: number, included: number | null, unit: string): Meter => ({
  name, used, included, unit, percent: included ? (used / included) * 100 : null,
});

/** Reads `vercel billing usage --json`. */
export function readUsage(data: unknown, limits: Record<string, number> = {}): UsageReport {
  const root = isObject(data) ? data : {};
  const services = readServices(root);
  const usage = services.filter((service) => service.category !== 'subscription');
  const usageCost = usage.reduce((sum, service) => sum + service.cost, 0);
  const credit = isObject(root.creditBalance) ? root.creditBalance : null;
  const allocated = credit ? toNumber(credit.allocated) : null;
  const currency = (credit && typeof credit.currency === 'string' && credit.currency)
    || (typeof root.costUnit === 'string' ? root.costUnit : 'USD');
  const isPro = services.some((service) => service.category === 'subscription' && /^pro$/i.test(service.product || service.name))
    || (allocated !== null && allocated > 0);

  let meters: Meter[];
  if (isPro && allocated) {
    // The credit's own counter when given, else the sum of the usage costs.
    const used = toNumber(credit?.used) ?? usageCost;
    meters = [meter(CREDIT_METER, used, allocated, currency)];
  } else {
    meters = usage.map((service) => meter(service.name, service.quantity, limits[serviceKey(service.name)] ?? service.included, service.unit));
  }
  const period = isObject(root.period)
    ? { from: String(root.period.from ?? root.period.start ?? ''), to: String(root.period.to ?? root.period.end ?? '') }
    : undefined;
  return {
    plan: isPro ? 'pro' : 'hobby',
    meters,
    topCosts: usage.filter((service) => service.cost > 0).sort((a, b) => b.cost - a.cost).slice(0, 5)
      .map(({ name, cost, quantity, unit }) => ({ name, cost, quantity, unit })),
    usageCost,
    currency,
    overage: isPro && allocated ? Math.max(0, (toNumber(credit?.used) ?? usageCost) - allocated) : 0,
    account: typeof root.context === 'string' ? root.context : undefined,
    period: period?.from && period.to ? period : undefined,
  };
}

export function levelOf(percent: number | null, [warn, danger]: [number, number] = DEFAULT_THRESHOLDS): Level {
  if (percent === null) return 0;
  if (percent >= 100) return 3 + Math.floor((percent - 100) / 50);
  if (percent >= danger) return 2;
  if (percent >= warn) return 1;
  return 0;
}

export type UsageDecision = {
  /** Meters ≥ the first threshold, highest first. */
  watched: Array<Meter & { level: Level; risen: boolean }>;
  /** True when at least one meter climbed a level since the last run: send an alert. */
  alert: boolean;
  /** Hobby only: ask once that the quotas be configured, when none can be read at all. */
  askLimits: boolean;
  next: UsageState;
};

/**
 * Compares today's usage with the levels already announced. A meter that drops back (new month)
 * is stored at its new level, so it is announced again when it climbs; nothing is sent while
 * levels hold.
 */
export function decide(report: UsageReport, previous: UsageState | null, thresholds: [number, number] = DEFAULT_THRESHOLDS): UsageDecision {
  const before = previous?.levels ?? {};
  const levels: Record<string, Level> = {};
  const watched: UsageDecision['watched'] = [];
  for (const item of report.meters) {
    const key = serviceKey(item.name);
    const level = levelOf(item.percent, thresholds);
    levels[key] = level;
    if (level > 0) watched.push({ ...item, level, risen: level > (before[key] ?? 0) });
  }
  watched.sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0));
  const noneRead = report.plan === 'hobby' && report.meters.length > 0 && report.meters.every((item) => item.included === null);
  return {
    watched,
    alert: watched.some((item) => item.risen),
    askLimits: noneRead && !previous?.unreadNotified,
    next: { levels, unreadNotified: noneRead ? true : undefined },
  };
}

// ---------------------------------------------------------------------------------------------
// Messages: the shape card() of ./telegram.ts lays out. Values are escaped here.

export type UsageCard = {
  icon: string;
  title: string;
  subtitle?: string;
  fields?: Array<[string, string]>;
  sections?: Array<[string, string]>;
  note?: string;
};

const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const number = (value: number, digits = value < 10 ? 2 : 0) => new Intl.NumberFormat('fr-FR', { maximumFractionDigits: digits }).format(value);
const money = (value: number, currency: string) => (currency === 'USD' ? `${number(value, 2)} $` : `${number(value, 2)} ${esc(currency)}`);
const amount = (value: number, unit: string) => (unit === 'USD' ? money(value, unit) : `${number(value)}${unit ? ` ${esc(unit)}` : ''}`);
const levelIcon = (level: Level) => (level >= 3 ? '🔴' : level === 2 ? '🟠' : '🟡');
const day = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');

function bar(percent: number): string {
  const filled = Math.max(0, Math.min(10, Math.round(percent / 10)));
  return `${'▰'.repeat(filled)}${'▱'.repeat(10 - filled)}`;
}

export function usageAlert(decision: UsageDecision, report: UsageReport): UsageCard {
  const top = decision.watched[0]?.level ?? 0;
  const pro = report.plan === 'pro';
  const title = top >= 3
    ? (pro ? 'Vercel · crédit dépassé' : 'Vercel · quota atteint')
    : top === 2 ? (pro ? 'Vercel · crédit bientôt épuisé' : 'Vercel · quota bientôt atteint') : 'Vercel · consommation en hausse';
  const subtitle = pro
    ? (top >= 3 ? 'Le site reste en ligne, mais ce qui dépasse le crédit inclus est facturé.' : 'Au-delà du crédit inclus dans Pro, la consommation sera facturée.')
    : (top >= 3 ? 'Vercel peut mettre le site en pause à tout moment (plan Hobby).' : 'Sans action, Vercel mettra le site en pause quand un quota atteindra 100 %.');
  const meters = decision.watched.map((item) => [
    `${levelIcon(item.level)} <b>${esc(item.name)}</b>${item.risen ? ' <i>· nouveau</i>' : ''}`,
    `${bar(item.percent ?? 0)} ${number(item.percent ?? 0, 0)} % · ${amount(item.used, item.unit)} sur ${amount(item.included ?? 0, item.unit)}`,
  ].join('\n'));
  const costs = report.topCosts.map((item) => `• ${esc(item.name)} · ${money(item.cost, report.currency)} <i>(${amount(item.quantity, item.unit)})</i>`);
  return {
    icon: top >= 3 ? '🚨' : '📈',
    title,
    subtitle,
    fields: [
      ...(report.account ? [['👤 Compte', esc(report.account)] as [string, string]] : []),
      ['📅 Période', report.period ? `du ${esc(day(report.period.from))} au ${esc(day(report.period.to))}` : '30 derniers jours'],
      ...(report.overage > 0 ? [['💸 Facturé en plus', money(report.overage, report.currency)] as [string, string]] : []),
    ],
    sections: [
      [pro ? 'Crédit' : 'Quotas surveillés', meters.join('\n\n')],
      ['Ce qui coûte le plus', costs.join('\n')],
      ['Que faire', [
        '• Vercel → Usage : voir quel projet et quelle route consomment.',
        pro ? '• Fixer un plafond : Settings → Billing → Spend Management.' : '• Mettre en pause une tâche lourde (vercel.json) ou passer au plan Pro.',
      ].join('\n')],
    ],
    note: 'Contrôle quotidien depuis GitHub Actions : il ne consomme rien sur Vercel.',
  };
}

export function limitsMissingMessage(report: UsageReport): UsageCard {
  const names = report.meters.slice(0, 12).map((item) => `• ${esc(item.name)} · ${amount(item.used, item.unit)}`).join('\n');
  return {
    icon: '🔎',
    title: 'Vercel · quotas illisibles',
    subtitle: 'La CLI donne la consommation mais pas les quotas inclus : je ne peux pas calculer de pourcentage.',
    sections: [
      ['Consommation lue', names],
      ['À faire une fois', 'Ajouter la variable GitHub <code>VERCEL_USAGE_LIMITS</code> avec les quotas de la page Vercel → Usage, par exemple :\n<code>{"Function Invocations": 1000000}</code>'],
    ],
    note: 'Ce message n’est envoyé qu’une fois.',
  };
}
