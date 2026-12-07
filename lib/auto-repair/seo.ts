/**
 * Technical SEO check of the production site, run every day by .github/workflows/auto-repair-seo.yml
 * (scripts/auto-repair/seo-scan.mjs): robots.txt, sitemap.xml, then every page of the sitemap as a
 * search engine reads it. Errors (a page Google cannot index or reads wrong) start a repair, always
 * approved by the admin; warnings only appear in the run's summary. Pure functions, no network.
 * The content written in the admin (Firestore) is never changed: only code and content/ files.
 */

export type SeoLevel = 'error' | 'warning';
export type SeoCode =
  | 'robots-unreachable' | 'robots-blocks-all' | 'robots-no-sitemap'
  | 'sitemap-unreachable' | 'sitemap-empty' | 'sitemap-foreign-url'
  | 'page-status' | 'page-redirect' | 'page-unreachable' | 'noindex'
  | 'title-missing' | 'description-missing' | 'canonical-mismatch' | 'jsonld-invalid'
  | 'canonical-missing' | 'hreflang-missing' | 'lang-missing' | 'h1-missing' | 'duplicate-title';
export type SeoFinding = { code: SeoCode; level: SeoLevel; url: string; detail: string };

/** What each problem means for the admin, in a word. */
export const SEO_LABELS: Record<SeoCode, string> = {
  'robots-unreachable': 'robots.txt inaccessible',
  'robots-blocks-all': 'robots.txt bloque tout le site',
  'robots-no-sitemap': 'robots.txt sans lien vers le sitemap',
  'sitemap-unreachable': 'Sitemap inaccessible',
  'sitemap-empty': 'Sitemap vide ou illisible',
  'sitemap-foreign-url': 'Sitemap avec des adresses d’un autre domaine',
  'page-status': 'Page du sitemap en erreur',
  'page-redirect': 'Page du sitemap qui redirige',
  'page-unreachable': 'Page du sitemap sans réponse',
  noindex: 'Page interdite d’indexation (noindex)',
  'title-missing': 'Titre manquant',
  'description-missing': 'Description manquante',
  'canonical-mismatch': 'URL canonique vers une autre page',
  'jsonld-invalid': 'Données structurées (JSON-LD) invalides',
  'canonical-missing': 'Pas d’URL canonique',
  'hreflang-missing': 'Pas de liens de langue (hreflang)',
  'lang-missing': 'Langue de la page non déclarée',
  'h1-missing': 'Pas de titre H1',
  'duplicate-title': 'Titre identique sur plusieurs pages',
};

const finding = (code: SeoCode, level: SeoLevel, url: string, detail: string): SeoFinding => ({ code, level, url, detail });

/** The same page, whatever its query, fragment, trailing slash or host case. */
export function normalizeUrl(raw: string, base?: string): string {
  try {
    const url = new URL(raw, base);
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    return `${url.protocol}//${url.host.toLowerCase()}${path}`;
  } catch {
    return raw.trim();
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ' };
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Attributes of one tag, names in lower case (hrefLang → hreflang), values decoded. */
export function tagAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  for (let match = pattern.exec(tag); match; match = pattern.exec(tag)) {
    attributes[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attributes;
}

// ---------------------------------------------------------------------------------------------
// robots.txt and sitemap.xml

/** robots.txt: reachable, does not block everyone from the whole site, names the sitemap. */
export function checkRobots(status: number, text: string, site: string): SeoFinding[] {
  const url = `${site}/robots.txt`;
  if (status !== 200) return [finding('robots-unreachable', 'error', url, `HTTP ${status || 'sans réponse'}`)];
  const findings: SeoFinding[] = [];
  let agents: string[] = [];
  let inRules = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const [field, ...rest] = line.split(':');
    const key = field?.trim().toLowerCase();
    const value = rest.join(':').trim();
    if (key === 'user-agent') {
      if (inRules) agents = [];
      agents.push(value.toLowerCase());
      inRules = false;
    } else if (key === 'allow' || key === 'disallow') {
      inRules = true;
      if (key === 'disallow' && value === '/' && agents.some((agent) => agent === '*' || agent.includes('googlebot'))) {
        findings.push(finding('robots-blocks-all', 'error', url, `Disallow: / pour ${agents.join(', ')}`));
      }
    }
  }
  if (!/^\s*sitemap\s*:/im.test(text)) findings.push(finding('robots-no-sitemap', 'warning', url, 'Ligne « Sitemap: » absente'));
  return findings;
}

export type Sitemap = {
  /** A sitemap index lists other sitemaps instead of pages. */
  index: boolean;
  urls: string[];
  /** For each page, its versions in other languages (hreflang → address). */
  alternates: Record<string, Record<string, string>>;
};

/** Only crawl HTTPS URLs on the configured site's exact host. */
export function isAllowedSitemapUrl(raw: string, site: string): boolean {
  try {
    const target = new URL(raw);
    const base = new URL(site);
    return target.protocol === 'https:' && target.username === '' && target.password === ''
      && target.host.toLowerCase() === base.host.toLowerCase();
  } catch {
    return false;
  }
}

export function parseSitemap(xml: string): Sitemap {
  const index = /<sitemapindex[\s>]/i.test(xml);
  const urls: string[] = [];
  const alternates: Record<string, Record<string, string>> = {};
  const blocks = xml.match(index ? /<sitemap>[\s\S]*?<\/sitemap>/gi : /<url>[\s\S]*?<\/url>/gi) ?? [];
  for (const block of blocks) {
    const loc = block.match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i)?.[1];
    if (!loc) continue;
    const url = decodeEntities(loc.replace(/^<!\[CDATA\[|\]\]>$/g, '').trim());
    urls.push(url);
    const links = block.match(/<xhtml:link\b[^>]*>/gi) ?? [];
    for (const link of links) {
      const attributes = tagAttributes(link);
      if (attributes.rel === 'alternate' && attributes.hreflang && attributes.href) (alternates[url] ??= {})[attributes.hreflang] = attributes.href;
    }
  }
  return { index, urls, alternates };
}

export function checkSitemap(status: number, sitemap: Sitemap | null, site: string): SeoFinding[] {
  const url = `${site}/sitemap.xml`;
  if (status !== 200) return [finding('sitemap-unreachable', 'error', url, `HTTP ${status || 'sans réponse'}`)];
  if (!sitemap || !sitemap.urls.length) return [finding('sitemap-empty', 'error', url, 'Aucune adresse <loc> trouvée')];
  const host = new URL(site).host.toLowerCase();
  const foreign = sitemap.urls.filter((item) => !isAllowedSitemapUrl(item, site));
  let exampleHost = 'adresse invalide';
  try { if (foreign[0]) exampleHost = new URL(foreign[0]).host.toLowerCase() || exampleHost; } catch { /* Keep the safe fallback. */ }
  return foreign.length ? [finding('sitemap-foreign-url', 'error', url, `${foreign.length} adresse(s) HTTPS hors de ${host}, hôte d’exemple : ${exampleHost}`)] : [];
}

// ---------------------------------------------------------------------------------------------
// Pages

export type FetchedPage = {
  url: string;
  /** 0 when the page did not answer. */
  status: number;
  /** Where a 3xx answer points. */
  location?: string | null;
  xRobotsTag?: string | null;
  html?: string;
  /** Why it did not answer (timeout, network). */
  error?: string;
};

export type PageFacts = { title: string; description: string; canonical: string; hreflangs: string[]; noindex: boolean; lang: boolean; h1: boolean; jsonLdErrors: number };

/**
 * What a search engine reads in the page. The whole document is read: Next.js may stream the
 * metadata after the <head>. Scripts (except JSON-LD) and inline SVG titles are left out.
 */
export function readPage(html: string): PageFacts {
  let jsonLdErrors = 0;
  const jsonLd = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (let match = jsonLd.exec(html); match; match = jsonLd.exec(html)) {
    try { JSON.parse(match[1]); } catch { jsonLdErrors += 1; }
  }
  const markup = html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ').replace(/<template\b[\s\S]*?<\/template>/gi, ' ');
  const tags = (name: string) => (markup.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) ?? []).map(tagAttributes);
  const metas = tags('meta');
  const links = tags('link');
  const meta = (name: string) => metas.find((attributes) => attributes.name?.toLowerCase() === name)?.content?.trim() ?? '';
  const robots = metas.filter((attributes) => /^(robots|googlebot)$/i.test(attributes.name || '')).map((attributes) => attributes.content || '').join(',');
  return {
    title: decodeEntities(markup.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim(),
    description: meta('description'),
    canonical: links.find((attributes) => attributes.rel?.toLowerCase() === 'canonical')?.href?.trim() ?? '',
    hreflangs: links.filter((attributes) => attributes.rel?.toLowerCase() === 'alternate' && attributes.hreflang).map((attributes) => attributes.hreflang),
    noindex: /\bnoindex\b|\bnone\b/i.test(robots),
    lang: /<html\b[^>]*\blang\s*=\s*["']?[a-z]/i.test(markup),
    h1: /<h1[\s>]/i.test(markup),
    jsonLdErrors,
  };
}

/** One page of the sitemap. `alternates` says whether the sitemap gives it versions in other languages. */
export function checkPage(page: FetchedPage, options: { alternates?: boolean } = {}): SeoFinding[] {
  const { url } = page;
  if (!page.status) return [finding('page-unreachable', 'error', url, page.error || 'Pas de réponse')];
  if (page.status >= 300 && page.status < 400) return [finding('page-redirect', 'error', url, `HTTP ${page.status} → ${page.location || '?'}`)];
  if (page.status !== 200) return [finding('page-status', 'error', url, `HTTP ${page.status}`)];

  const findings: SeoFinding[] = [];
  if (/\bnoindex\b|\bnone\b/i.test(page.xRobotsTag || '')) findings.push(finding('noindex', 'error', url, `En-tête X-Robots-Tag : ${page.xRobotsTag}`));
  const facts = readPage(page.html || '');
  if (facts.noindex) findings.push(finding('noindex', 'error', url, 'Balise <meta name="robots"> avec noindex'));
  if (!facts.title) findings.push(finding('title-missing', 'error', url, 'Balise <title> absente ou vide'));
  if (!facts.description) findings.push(finding('description-missing', 'error', url, 'Balise <meta name="description"> absente ou vide'));
  if (facts.jsonLdErrors) findings.push(finding('jsonld-invalid', 'error', url, `${facts.jsonLdErrors} bloc(s) JSON-LD illisible(s)`));
  if (!facts.canonical) findings.push(finding('canonical-missing', 'warning', url, 'Balise <link rel="canonical"> absente'));
  else if (normalizeUrl(facts.canonical, url) !== normalizeUrl(url)) findings.push(finding('canonical-mismatch', 'error', url, `Canonique : ${facts.canonical}`));
  if (options.alternates && !facts.hreflangs.length) findings.push(finding('hreflang-missing', 'warning', url, 'Le sitemap donne d’autres langues, la page n’en déclare aucune'));
  if (!facts.lang) findings.push(finding('lang-missing', 'warning', url, '<html> sans attribut lang'));
  if (!facts.h1) findings.push(finding('h1-missing', 'warning', url, 'Aucune balise <h1>'));
  return findings;
}

/** The same <title> on several pages: Google may show only one of them. */
export function checkDuplicateTitles(pages: Array<{ url: string; title: string }>): SeoFinding[] {
  const byTitle = new Map<string, string[]>();
  for (const page of pages) {
    if (!page.title) continue;
    const key = page.title.toLowerCase();
    byTitle.set(key, [...(byTitle.get(key) ?? []), page.url]);
  }
  return Array.from(byTitle.values()).filter((urls) => urls.length > 1).map((urls) => finding('duplicate-title', 'warning', urls[0], `Même titre sur ${urls.length} pages : ${urls.slice(0, 3).join(', ')}`));
}

// ---------------------------------------------------------------------------------------------
// From findings to one repair

/**
 * The kind of page an address belongs to: /fr/blog/mon-article → /blog/*, /en/tools/json → /tools/*.
 * Thirty articles without description are one problem of the article template, not thirty.
 */
export function pageTemplate(raw: string): string {
  let path = raw;
  try { path = new URL(raw).pathname; } catch { /* Already a path. */ }
  const segments = path.split('/').filter(Boolean);
  if (segments[0] === 'fr' || segments[0] === 'en') segments.shift();
  if (segments.length <= 1) return `/${segments.join('/')}`;
  return `/${segments[0]}/${segments.length > 2 ? '*/*' : '*'}`;
}

/** Same problems on the same kinds of pages → same signature: one repair per set of problems. */
export function seoSignature(findings: SeoFinding[]): string {
  return Array.from(new Set(findings.filter((item) => item.level === 'error').map((item) => `${item.code}@${pageTemplate(item.url)}`))).sort().join('\n');
}

export type SeoProblem = { code: SeoCode; label: string; template: string; count: number; examples: SeoFinding[] };

/** Errors grouped by problem and kind of page, the most frequent first. */
export function groupFindings(findings: SeoFinding[], level: SeoLevel = 'error'): SeoProblem[] {
  const groups = new Map<string, SeoProblem>();
  for (const item of findings.filter((entry) => entry.level === level)) {
    const template = pageTemplate(item.url);
    const key = `${item.code}@${template}`;
    const group = groups.get(key) ?? { code: item.code, label: SEO_LABELS[item.code], template, count: 0, examples: [] };
    group.count += 1;
    if (group.examples.length < 5) group.examples.push(item);
    groups.set(key, group);
  }
  return Array.from(groups.values()).sort((a, b) => b.count - a.count);
}

/** One line per problem, for Telegram and the pull request: "Description manquante · /blog/* · 12 pages". */
export function problemLines(problems: SeoProblem[]): string[] {
  return problems.map((problem) => `${problem.label} · ${problem.template} · ${problem.count} page${problem.count > 1 ? 's' : ''}`);
}

/**
 * More than half of the pages do not answer: the site is down, not badly referenced. The server
 * errors' own repair takes it; an SEO repair would only add noise.
 */
export function looksLikeOutage(findings: SeoFinding[], checked: number): boolean {
  const down = findings.filter((item) => item.code === 'page-unreachable' || (item.code === 'page-status' && /HTTP 5\d\d/.test(item.detail))).length;
  return checked >= 4 && down / checked > 0.5;
}

/** The problems the site-wide files cause (robots.txt, sitemap), against those of the pages themselves. */
export const SITE_CODES: SeoCode[] = ['robots-unreachable', 'robots-blocks-all', 'robots-no-sitemap', 'sitemap-unreachable', 'sitemap-empty', 'sitemap-foreign-url'];
