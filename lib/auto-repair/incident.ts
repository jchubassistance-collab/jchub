/**
 * Production incidents handed to the auto-repair: for now, server errors recorded by
 * lib/reports/server.ts. Which occurrences start a repair, how an incident travels to GitHub
 * Actions (a workflow input) and which source files a route points to. No imports: tested with
 * plain Node and used both by the site and by scripts/auto-repair/repair.mjs.
 */

export type ServerIncident = {
  kind: 'server-error';
  fingerprint: string;
  /** Error report id, for the admin link (admin.jchub.dev/admin/reports/<id>). */
  reportId: string;
  name: string;
  message: string;
  stack: string;
  code: string;
  status: number | null;
  /** Route file pattern (/[locale]/blog/[slug]) or redacted path pattern (/api/x/:id). */
  route: string;
  path: string;
  method: string;
  source: string;
  occurrences: number;
  firstAt: number;
  lastAt: number;
};

/** Occurrences that start a repair: a new error, then the same error coming back again and again. */
export const REPAIR_OCCURRENCES = [1, 10, 100];

/** Paths whose errors never start a repair: the auto-repair itself, and probes on missing files. */
const IGNORED_PATHS = /^\/api\/auto-repair\/|\.(?:php|env|asp|aspx|jsp|cgi|ini|bak|sql)(?:$|\/)|^\/(?:wp-|wordpress|\.git|\.well-known\/(?!workflow))/i;

export function shouldRepairIncident(input: {
  environment: string;
  status: number | null | undefined;
  source: string | undefined;
  occurrence: number;
  path: string;
  enabled?: string;
}): boolean {
  if (input.enabled?.trim().toLowerCase() === 'off') return false;
  if (input.environment !== 'production') return false;
  if (!REPAIR_OCCURRENCES.includes(input.occurrence)) return false;
  if (IGNORED_PATHS.test(input.path || '')) return false;
  // An error the site handled with a 4xx (bad input, missing page, quota) is not a bug to repair.
  const serverSide = (input.status ?? 0) >= 500 || input.source === 'non gérée';
  return serverSide;
}

/** Workflow inputs are text: the incident travels as base64url JSON, with its stack shortened. */
export const MAX_INCIDENT_INPUT = 50_000;

export function encodeIncident(incident: ServerIncident): string {
  let stack = incident.stack || '';
  for (;;) {
    const encoded = Buffer.from(JSON.stringify({ ...incident, stack }), 'utf8').toString('base64url');
    if (encoded.length <= MAX_INCIDENT_INPUT || !stack) return encoded;
    stack = stack.slice(0, Math.floor(stack.length * 0.7));
  }
}

export function decodeIncident(value: string): ServerIncident | null {
  try {
    const data = JSON.parse(Buffer.from(value.trim(), 'base64url').toString('utf8')) as Partial<ServerIncident>;
    if (data.kind !== 'server-error' || !/^[0-9a-f]{8,32}$/.test(data.fingerprint || '') || typeof data.message !== 'string') return null;
    return {
      kind: 'server-error',
      fingerprint: data.fingerprint!,
      reportId: String(data.reportId || '').slice(0, 80),
      name: String(data.name || 'Error').slice(0, 80),
      message: data.message.slice(0, 1000),
      stack: String(data.stack || '').slice(0, 40_000),
      code: String(data.code || '').slice(0, 80),
      status: Number.isInteger(data.status) ? data.status! : null,
      route: String(data.route || '').slice(0, 300),
      path: String(data.path || '').slice(0, 300),
      method: String(data.method || '').slice(0, 10),
      source: String(data.source || '').slice(0, 40),
      occurrences: Math.max(1, Number(data.occurrences) || 1),
      firstAt: Number(data.firstAt) || 0,
      lastAt: Number(data.lastAt) || 0,
    };
  } catch {
    return null;
  }
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Source files of the app/ folder that serve a route: its page, route handler, layout or error
 * boundary. Works from a route file (/[locale]/blog/[slug]) or a path (/fr/blog/mon-article,
 * /api/x/:id): a plain segment may be a dynamic folder, and route groups ((site)) are skipped.
 */
export function routeFileMatcher(route: string): RegExp | null {
  const segments = route.split('?')[0].split('/').filter(Boolean);
  if (!segments.length) return /^app\/(?:\([^/]+\)\/)*(?:\[locale\]\/)?(?:\([^/]+\)\/)*(?:page|layout|error|not-found)\.(?:tsx|ts|jsx|js)$/;
  const group = '(?:\\([^/]+\\)/)*';
  const dynamic = '\\[[^/]+\\]';
  const parts = segments.map((segment) => {
    if (segment === ':id' || /^\[.+\]$/.test(segment)) return dynamic;
    if (/^(fr|en)$/.test(segment)) return `(?:\\[locale\\]|${segment})`;
    return `(?:${escapeRegExp(segment)}|${dynamic})`;
  });
  return new RegExp(`^app/${group}${parts.join(`/${group}`)}/${group}(?:page|route|layout|error|not-found)\\.(?:tsx|ts|jsx|js)$`);
}

/** Project files a source imports through the @/ alias or a relative path, as paths without extension. */
export function importedModules(source: string, fromPath: string): string[] {
  const found = new Set<string>();
  const folder = fromPath.split('/').slice(0, -1);
  const pattern = /(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const specifier = match[1];
    if (specifier.startsWith('@/')) found.add(specifier.slice(2));
    else if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const parts = [...folder];
      for (const piece of specifier.split('/')) {
        if (piece === '..') parts.pop();
        else if (piece !== '.') parts.push(piece);
      }
      found.add(parts.join('/'));
    }
  }
  return Array.from(found).map((path) => path.replace(/\.(?:tsx?|jsx?|mjs)$/, ''));
}
