/**
 * Technical SEO check of the production site (rules: lib/auto-repair/seo.ts).
 *   scan    — robots.txt, sitemap.xml and every page of the sitemap; writes SEO_REPORT (JSON) for
 *             scripts/auto-repair/repair.mjs and the outputs "errors" and "signature";
 *   verify  — after an SEO repair is deployed (auto-repair-deploy.yml): checks again the pages
 *             listed in the pull request and writes the output "seo" (resolved or what remains).
 * Env: AUTOREPAIR_SITE_URL (https://jchub.dev), AUTOREPAIR_SEO_MAX_PAGES (400), SEO_REPORT, and
 * for verify PR, GITHUB_REPOSITORY, GH_TOKEN.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import {
  checkDuplicateTitles, checkPage, checkRobots, checkSitemap, groupFindings, looksLikeOutage, parseSitemap,
  isAllowedSitemapUrl, problemLines, readPage, seoSignature,
} from '../../lib/auto-repair/seo.ts';

const env = process.env;
const SITE = (env.AUTOREPAIR_SITE_URL?.trim() || 'https://jchub.dev').replace(/\/$/, '');
const MAX_PAGES = Math.min(Math.max(Number(env.AUTOREPAIR_SEO_MAX_PAGES) || 400, 10), 2000);
const CONCURRENCY = 4;
const USER_AGENT = 'Mozilla/5.0 (compatible; jchub-auto-repair-seo/1.0; +https://jchub.dev)';
const sleep = (seconds) => new Promise((resolve) => { setTimeout(resolve, seconds * 1000); });

function output(name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${String(value).replace(/\n/g, ' ')}\n`);
}
function summary(markdown) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  console.log(markdown);
}

/** One request as a search engine makes it: no redirect followed, 20 s at most. */
async function fetchOnce(url, { bust = false } = {}) {
  if (!isAllowedSitemapUrl(url, SITE)) return { url, status: 0, error: 'Adresse ignorée : hôte différent ou protocole non HTTPS' };
  const target = bust ? `${url}${url.includes('?') ? '&' : '?'}auto-repair-seo=${Date.now()}` : url;
  try {
    const response = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xml;q=0.9,*/*;q=0.8' } });
    const type = response.headers.get('content-type') || '';
    const body = response.status === 200 && /html|xml|text/.test(type) ? await response.text() : '';
    return { url, status: response.status, location: response.headers.get('location'), xRobotsTag: response.headers.get('x-robots-tag'), html: body };
  } catch (error) {
    return { url, status: 0, error: error?.name === 'TimeoutError' ? 'Pas de réponse en 20 s' : String(error?.message || error) };
  }
}

/** A page that fails is asked again 20 s later: a single hiccup is not an SEO problem. */
async function fetchPage(url, options) {
  const first = await fetchOnce(url, options);
  if (first.status && first.status < 500) return first;
  await sleep(20);
  return fetchOnce(url, options);
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

/** robots.txt, then the sitemap (and the sitemaps of an index), then the pages. */
async function checkSite(only = null) {
  const findings = [];
  const robots = await fetchPage(`${SITE}/robots.txt`);
  findings.push(...checkRobots(robots.status, robots.html || '', SITE));

  const sitemapResponse = await fetchPage(`${SITE}/sitemap.xml`);
  let sitemap = sitemapResponse.status === 200 ? parseSitemap(sitemapResponse.html || '') : null;
  if (sitemap?.index) {
    findings.push(...checkSitemap(200, sitemap, SITE));
    const allowedSitemaps = sitemap.urls.filter((url) => isAllowedSitemapUrl(url, SITE)).slice(0, 20);
    const children = await mapLimit(allowedSitemaps, CONCURRENCY, (url) => fetchPage(url));
    const merged = { index: false, urls: [], alternates: {} };
    for (const child of children) {
      if (child.status !== 200) { findings.push({ code: 'sitemap-unreachable', level: 'error', url: child.url, detail: `HTTP ${child.status || 'sans réponse'}` }); continue; }
      const parsed = parseSitemap(child.html || '');
      merged.urls.push(...parsed.urls);
      Object.assign(merged.alternates, parsed.alternates);
    }
    sitemap = merged;
  }
  findings.push(...checkSitemap(sitemapResponse.status, sitemap, SITE));

  const listed = Array.from(new Set(sitemap?.urls ?? []));
  const urls = (only ? only : listed.slice(0, MAX_PAGES)).filter((url) => isAllowedSitemapUrl(url, SITE));
  const pages = await mapLimit(urls, CONCURRENCY, (url) => fetchPage(url, { bust: Boolean(only) }));
  const titles = [];
  for (const page of pages) {
    findings.push(...checkPage(page, { alternates: Boolean(sitemap?.alternates?.[page.url] && Object.keys(sitemap.alternates[page.url]).length > 1) }));
    if (page.status === 200) titles.push({ url: page.url, title: readPage(page.html || '').title });
  }
  findings.push(...checkDuplicateTitles(titles));
  return { findings, checked: pages.length, listed: listed.length };
}

const table = (problems) => problems.map((problem) => `| ${problem.label} | \`${problem.template}\` | ${problem.count} | ${problem.examples[0]?.url ?? ''} |`).join('\n');

async function scan() {
  const startedAt = Date.now();
  const { findings, checked, listed } = await checkSite();
  const errors = groupFindings(findings, 'error');
  const warnings = groupFindings(findings, 'warning');
  const outage = looksLikeOutage(findings, checked);
  const report = {
    site: SITE, checkedAt: startedAt, checked, listed, outage,
    signature: seoSignature(findings),
    errors: findings.filter((item) => item.level === 'error'),
    problems: errors, warnings: problemLines(warnings),
  };
  writeFileSync(env.SEO_REPORT || 'seo-report.json', JSON.stringify(report, null, 2));
  output('errors', outage ? 0 : report.errors.length);
  output('outage', outage);

  summary(`## 🔎 Contrôle SEO technique · ${SITE}`);
  summary(`${checked} page(s) contrôlée(s) sur ${listed} dans le sitemap, en ${Math.round((Date.now() - startedAt) / 1000)} s.`);
  if (outage) summary('\n⚠️ Plus de la moitié des pages ne répondent pas : c’est une panne, pas un problème de référencement. Pas de réparation SEO.');
  summary(errors.length ? `\n### Erreurs\n| Problème | Pages | Nombre | Exemple |\n|---|---|---|---|\n${table(errors)}` : '\n✅ Aucune erreur.');
  if (warnings.length) summary(`\n### Avertissements (pas de réparation)\n| Problème | Pages | Nombre | Exemple |\n|---|---|---|---|\n${table(warnings)}`);
}

/** The pages and problems an SEO repair was about, kept in its pull request's body. */
function repairedProblems(pr) {
  const body = JSON.parse(execFileSync('gh', ['pr', 'view', pr, '--repo', env.GITHUB_REPOSITORY, '--json', 'body'], { encoding: 'utf8' })).body || '';
  const match = body.match(/<!-- auto-repair:seo (\{[\s\S]*?\}) -->/);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch { return null; }
}

async function verify() {
  const pr = String(env.PR || '').trim();
  const repaired = /^\d+$/.test(pr) ? repairedProblems(pr) : null;
  if (!repaired?.signature) { output('seo', ''); summary('Pas une réparation SEO : rien à vérifier.'); return; }
  // Vercel serves the new deployment at once, but a page rendered before may still be in a cache for a moment.
  await sleep(30);
  const { findings } = await checkSite(repaired.urls?.length ? repaired.urls : null);
  const before = new Set(repaired.signature.split('\n'));
  const remaining = groupFindings(findings, 'error').filter((problem) => before.has(`${problem.code}@${problem.template}`));
  const result = remaining.length ? `remaining:${problemLines(remaining).join(' ; ')}` : 'resolved';
  output('seo', result);
  summary(remaining.length ? `⚠️ Encore présent après le déploiement : ${problemLines(remaining).join(' ; ')}` : `✅ Les problèmes SEO réparés ont disparu.`);
}

const commands = { scan, verify };
const command = commands[process.argv[2]];
if (!command) { console.error(`Commande inconnue : ${process.argv[2]} (scan ou verify).`); process.exit(1); }
await command();
