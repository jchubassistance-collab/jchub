/**
 * Auto-repair: which way a repair goes once it passes the checks. Fixed rules, never the AI's own
 * judgment: anything that is not plainly safe waits for the admin's approval on Telegram, and
 * anything that touches the database is never repaired automatically (the admin only gets told).
 * No imports: tested with plain Node (tests/auto-repair.test.js) and used by scripts/auto-repair.
 */

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export type ChangedFile = {
  path: string;
  status: ChangeStatus;
  additions: number;
  deletions: number;
  /** The file reads or writes the database (Firestore, Realtime Database, Turso): see usesDatabase. */
  usesDatabase?: boolean;
};

export type RepairRoute = 'auto' | 'approval' | 'forbidden';

export type RepairDecision = { route: RepairRoute; reasons: string[] };

/** The database layer itself: never changed by the auto-repair, whatever the checks say. */
export const DATABASE_PATTERNS = [
  'lib/turso-store.ts',
  'lib/firebase-admin.ts',
  'lib/firebase.ts',
  'lib/reports/rtdb.ts',
  'lib/insights/db.ts',
  'lib/*-store.ts',
  'lib/**/*-store.ts',
  'firestore.rules',
  'firestore.indexes.json',
  'database.rules.json',
  'storage.rules',
  'firebase.json',
  'migrations/**',
  'drizzle/**',
  'prisma/**',
  '**/*.sql',
];

/** Packages that are the database: their version never moves without the admin. */
export const DATABASE_PACKAGES = ['@libsql/client', 'firebase', 'firebase-admin'];

/** Sensitive areas: a repair there is deployed only after the admin approves it. */
export const SENSITIVE_PATTERNS = [
  'app/admin/**',
  'app/api/admin/**',
  'components/admin/**',
  'lib/admin-*.ts',
  'lib/**/*auth*',
  'lib/*auth*',
  'app/**/auth/**',
  'app/api/checkout/**',
  'app/api/payment/**',
  'app/api/momo/**',
  'app/api/webhooks/**',
  'app/api/cron/**',
  'app/api/telegram/**',
  'app/api/auto-repair/**',
  'lib/auto-repair/**',
  'scripts/**',
  '.github/**',
  'proxy.ts',
  'middleware.ts',
  'instrumentation.ts',
  'next.config.*',
  'vercel.json',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'eslint.config.*',
  '.env*',
  '.vercelignore',
  '.gitignore',
];

/** Beyond these sizes a repair is no longer a small fix: the admin looks at it first. */
export const AUTO_LIMITS = { files: 5, lines: 80 };

const regexCache = new Map<string, RegExp>();

/** Minimal glob: `**` spans folders, `*` stays inside one name. Paths use forward slashes. */
export function globToRegExp(pattern: string): RegExp {
  const cached = regexCache.get(pattern);
  if (cached) return cached;
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      // "**/" also matches no folder at all: lib/**/x.ts matches lib/x.ts.
      if (pattern[index + 2] === '/') { source += '(?:.*/)?'; index += 2; } else { source += '.*'; index += 1; }
    } else if (char === '*') {
      source += '[^/]*';
    } else {
      source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  const regex = new RegExp(`^${source}$`);
  regexCache.set(pattern, regex);
  return regex;
}

export const matchesAny = (path: string, patterns: string[]) => patterns.some((pattern) => globToRegExp(pattern).test(normalizePath(path)));

export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** True when a source file's text reaches the database, so a change to it needs the admin. */
export function usesDatabase(source: string): boolean {
  return /from\s+['"](?:@\/lib\/(?:turso-store|firebase-admin|reports\/rtdb|insights\/db|[\w/-]*-store)|@libsql\/client|firebase-admin(?:\/[\w-]+)?|firebase\/(?:firestore|database))['"]|\bgetAdminDb\s*\(|\bgetAdminRtdb\s*\(/.test(source);
}

/** Database packages whose version differs between two package.json texts. */
export function changedDatabasePackages(before: string, after: string): string[] {
  const read = (text: string) => {
    try {
      const json = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
      return { ...json.dependencies, ...json.devDependencies, ...json.optionalDependencies } as Record<string, string>;
    } catch {
      return {};
    }
  };
  const [old, next] = [read(before), read(after)];
  return DATABASE_PACKAGES.filter((name) => old[name] !== next[name]);
}

/**
 * `forceApproval` names why the admin must approve whatever the size: a production incident is
 * always approved by the admin, even when the fix is tiny.
 */
export function decideRoute(files: ChangedFile[], options: { databasePackages?: string[]; forceApproval?: string } = {}): RepairDecision {
  if (!files.length) return { route: 'forbidden', reasons: ['Aucune modification à appliquer.'] };

  const forbidden: string[] = [];
  for (const file of files) {
    if (matchesAny(file.path, DATABASE_PATTERNS)) forbidden.push(`${file.path} fait partie de la base de données.`);
  }
  for (const name of options.databasePackages ?? []) forbidden.push(`Le paquet ${name} (base de données) changerait de version.`);
  if (forbidden.length) return { route: 'forbidden', reasons: forbidden };

  const reasons: string[] = options.forceApproval ? [options.forceApproval] : [];
  for (const file of files) {
    if (matchesAny(file.path, SENSITIVE_PATTERNS)) reasons.push(`${file.path} est dans une zone sensible.`);
    else if (file.usesDatabase) reasons.push(`${file.path} interroge la base de données.`);
    if (file.status === 'deleted') reasons.push(`${file.path} serait supprimé.`);
    if (file.status === 'renamed') reasons.push(`${file.path} serait renommé.`);
    // Changing an existing test could make it pass by weakening it: only new tests go through alone.
    if (/^tests\//.test(normalizePath(file.path)) && file.status !== 'added') reasons.push(`${file.path} est un test existant modifié.`);
  }
  const lines = files.reduce((total, file) => total + file.additions + file.deletions, 0);
  if (files.length > AUTO_LIMITS.files) reasons.push(`${files.length} fichiers modifiés (au plus ${AUTO_LIMITS.files} sans approbation).`);
  if (lines > AUTO_LIMITS.lines) reasons.push(`${lines} lignes modifiées (au plus ${AUTO_LIMITS.lines} sans approbation).`);

  return reasons.length ? { route: 'approval', reasons } : { route: 'auto', reasons: ['Petit correctif hors des zones sensibles, vérifications au vert.'] };
}

/**
 * Stable identity of a CI failure: the error lines, without timestamps, hashes, durations or
 * positions, so the same breakage seen on two runs is repaired (and retried) only once.
 */
export function failureSignature(log: string): string {
  const lines = cleanLog(log).split('\n')
    .filter((line) => /error|fail|✖|✗|not ok|cannot find|is not assignable|unexpected/i.test(line))
    .map((line) => line
      .replace(/\b[0-9a-f]{7,40}\b/gi, '#')
      .replace(/\d+(?:\.\d+)?\s?(?:ms|s)\b/g, '#')
      .replace(/:\d+(?::\d+)?/g, ':#')
      .replace(/\(\d+,\d+\)/g, '(#)')
      .replace(/\s+/g, ' ')
      .trim())
    .filter(Boolean);
  return Array.from(new Set(lines)).sort().join('\n').slice(0, 20_000);
}

/** GitHub Actions log without the job/step prefix, timestamps or colour codes. */
export function cleanLog(log: string): string {
  return log
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map((line) => line.replace(/^[^\t]*\t[^\t]*\t/, '').replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, ''))
    .join('\n');
}

/** Files of the project named in a log (type errors, lint, failed tests), in order of appearance. */
export function filesInLog(log: string): string[] {
  const found = cleanLog(log).match(/(?:^|[\s('"`/])((?:app|lib|components|tests|scripts|i18n|messages|content|hooks|types|data)\/[\w\-[\]().@/]+\.(?:tsx?|jsx?|mjs|cjs|json|md|mdx))/g) ?? [];
  const paths = found.map((match) => match.replace(/^[\s('"`]/, '').replace(/^\/+/, '').replace(/^.*?\/(?=(?:app|lib|components|tests|scripts|i18n|messages|content|hooks|types|data)\/)/, ''));
  return Array.from(new Set(paths.map(normalizePath)));
}
