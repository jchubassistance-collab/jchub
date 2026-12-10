import test from 'node:test';
import assert from 'node:assert/strict';
import {
  changedDatabasePackages, cleanLog, decideRoute, failureSignature, filesInLog, globToRegExp, usesDatabase,
} from '../lib/auto-repair/policy.ts';
import {
  approvalKeyboard, autoRepairAdminIds, autoRepairToken, autoRepairWebhookSecret, card, esc, isAutoRepairWebhookAuthorized,
  linkKeyboard, parseRepairCallback, parseThread, repairCallbackData, REPAIR_MESSAGES, statusKeyboard, threadComment,
} from '../lib/auto-repair/telegram.ts';
import {
  decodeIncident, encodeIncident, importedModules, MAX_INCIDENT_INPUT, routeFileMatcher, shouldRepairIncident,
} from '../lib/auto-repair/incident.ts';
import {
  checkDuplicateTitles, checkPage, checkRobots, checkSitemap, groupFindings, looksLikeOutage, normalizeUrl, pageTemplate,
  parseSitemap, problemLines, readPage, seoSignature, tagAttributes,
} from '../lib/auto-repair/seo.ts';
import {
  classifyResponse, formatDuration, parseUptimeMarkers, reminderDue, siteState, uptimeMarker,
} from '../lib/auto-repair/uptime.ts';

const file = (path, extra = {}) => ({ path, status: 'modified', additions: 3, deletions: 1, ...extra });
const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const SHA = '0123456789abcdef0123456789abcdef01234567';

test('glob : ** traverse les dossiers, * reste dans un nom', () => {
  assert.ok(globToRegExp('lib/**/*-store.ts').test('lib/resource-store.ts'));
  assert.ok(globToRegExp('lib/**/*-store.ts').test('lib/a/b/x-store.ts'));
  assert.ok(globToRegExp('app/admin/**').test('app/admin/inbox/page.tsx'));
  assert.ok(!globToRegExp('lib/*-store.ts').test('lib/a/x-store.ts'));
  assert.ok(!globToRegExp('proxy.ts').test('lib/proxy.ts'));
  assert.ok(globToRegExp('**/*.sql').test('db/init.sql'));
});

test('petit correctif hors zones sensibles : automatique', () => {
  const decision = decideRoute([file('app/[locale]/outils/page.tsx'), file('components/ToolCard.tsx')]);
  assert.equal(decision.route, 'auto');
});

test('base de données : jamais réparée, quelle que soit la taille', () => {
  for (const path of ['lib/turso-store.ts', 'lib/firebase-admin.ts', 'lib/reports/rtdb.ts', 'lib/insights/db.ts', 'lib/resource-store.ts', 'firestore.rules', 'database.rules.json', 'migrations/001.sql']) {
    assert.equal(decideRoute([file(path, { additions: 1, deletions: 0 })]).route, 'forbidden', path);
  }
  assert.equal(decideRoute([file('app/page.tsx')], { databasePackages: ['firebase-admin'] }).route, 'forbidden');
  assert.equal(decideRoute([]).route, 'forbidden');
});

test('zones sensibles, base interrogée, suppressions et taille : approbation', () => {
  for (const path of ['app/admin/inbox/page.tsx', 'app/api/admin/x/route.ts', 'app/api/momo/route.ts', 'app/api/webhooks/cinetpay/route.ts', 'lib/admin-auth.ts', 'lib/firebase-auth.ts', 'proxy.ts', 'next.config.ts', 'vercel.json', 'package.json', '.github/workflows/ci.yml', 'lib/auto-repair/policy.ts', 'scripts/x.mjs', '.env']) {
    assert.equal(decideRoute([file(path)]).route, 'approval', path);
  }
  assert.equal(decideRoute([file('lib/blog-comments.ts', { usesDatabase: true })]).route, 'approval');
  assert.equal(decideRoute([file('components/Old.tsx', { status: 'deleted' })]).route, 'approval');
  assert.equal(decideRoute([file('tests/csv.test.js')]).route, 'approval', 'un test existant modifié');
  assert.equal(decideRoute([file('tests/new.test.js', { status: 'added' })]).route, 'auto', 'un nouveau test');
  assert.equal(decideRoute(Array.from({ length: 6 }, (_, i) => file(`components/C${i}.tsx`))).route, 'approval');
  assert.equal(decideRoute([file('components/Big.tsx', { additions: 70, deletions: 20 })]).route, 'approval');
  assert.match(decideRoute([file('proxy.ts')]).reasons[0], /zone sensible/);
});

test('détection du code qui touche la base de données', () => {
  assert.ok(usesDatabase("import { getAdminDb } from '@/lib/firebase-admin';"));
  assert.ok(usesDatabase("import { cacheGet } from '@/lib/turso-store';"));
  assert.ok(usesDatabase("import { listResources } from '@/lib/resource-store';"));
  assert.ok(usesDatabase("import { FieldValue } from 'firebase-admin/firestore';"));
  assert.ok(usesDatabase('const db = getAdminDb();'));
  assert.ok(!usesDatabase("import { slugify } from '@/lib/utils';"));
});

test('paquets de base de données dont la version change', () => {
  const before = JSON.stringify({ dependencies: { next: '16.4.6', 'firebase-admin': '13.10.0', '@libsql/client': '0.18.0' } });
  assert.deepEqual(changedDatabasePackages(before, JSON.stringify({ dependencies: { next: '16.5.0', 'firebase-admin': '13.10.0', '@libsql/client': '0.18.0' } })), []);
  assert.deepEqual(changedDatabasePackages(before, JSON.stringify({ dependencies: { next: '16.4.6', 'firebase-admin': '14.0.0', '@libsql/client': '0.18.0' } })), ['firebase-admin']);
  assert.deepEqual(changedDatabasePackages(before, 'pas du json'), ['@libsql/client', 'firebase-admin']);
});

test('signature de panne : stable d’une exécution à l’autre', () => {
  const run1 = 'checks\tTypes\t2026-12-04T09:11:09.1234567Z app/page.tsx:12:5 - error TS2322: Type string is not assignable (in 1.2s) abc1234def';
  const run2 = 'checks\tTypes\t2026-12-05T10:00:00.0000000Z app/page.tsx:14:9 - error TS2322: Type string is not assignable (in 3.4s) 9876fedcba';
  assert.equal(failureSignature(run1), failureSignature(run2));
  assert.notEqual(failureSignature(run1), failureSignature('lib/x.ts:1:1 error Unexpected any'));
  assert.equal(cleanLog('job\tstep\t2026-12-04T09:11:09.1Z \u001b[31mrouge\u001b[0m'), 'rouge');
});

test('fichiers du projet repérés dans un journal', () => {
  const log = [
    'Error: /home/runner/work/jchub/jchub/app/[locale]/outils/page.tsx:12:5',
    'lib/tools.ts(4,2): error TS2304',
    "  at file:///home/runner/work/jchub/jchub/tests/csv.test.js:10:3",
    'node_modules/next/dist/server.js:1:1',
  ].join('\n');
  assert.deepEqual(filesInLog(log), ['app/[locale]/outils/page.tsx', 'lib/tools.ts', 'tests/csv.test.js']);
});

test('bot : jeton, admins et secret du webhook', () => {
  assert.equal(autoRepairToken({}), null);
  assert.equal(autoRepairToken({ AUTOREPAIR_TELEGRAM_BOT_TOKEN: 'mauvais' }), null);
  assert.equal(autoRepairToken({ AUTOREPAIR_TELEGRAM_BOT_TOKEN: ` ${TOKEN} ` }), TOKEN);
  assert.deepEqual(autoRepairAdminIds({ TELEGRAM_ADMIN_IDS: '11, 22' }), [11, 22]);
  assert.deepEqual(autoRepairAdminIds({ TELEGRAM_ADMIN_IDS: '11', AUTOREPAIR_TELEGRAM_ADMIN_IDS: '33;abc' }), [33]);
  const secret = autoRepairWebhookSecret(TOKEN);
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.ok(isAutoRepairWebhookAuthorized(secret, TOKEN));
  assert.ok(!isAutoRepairWebhookAuthorized(secret.slice(1), TOKEN));
  assert.ok(!isAutoRepairWebhookAuthorized(secret, null));
  assert.ok(!isAutoRepairWebhookAuthorized(null, TOKEN));
});

test('boutons : liés à une PR et à un commit, sous 64 octets', () => {
  const data = repairCallbackData('ok', 123456, SHA);
  assert.ok(Buffer.byteLength(data) <= 64);
  assert.deepEqual(parseRepairCallback(data), { action: 'ok', pr: 123456, sha: SHA.slice(0, 12) });
  assert.deepEqual(parseRepairCallback(repairCallbackData('no', 7, SHA)).action, 'no');
  for (const bad of [undefined, '', 'ar:deploy:1:0123456789ab', 'ar:ok:1:XYZ', 'menu', 'ar:ok:-1:0123456789ab']) assert.equal(parseRepairCallback(bad), null, String(bad));
  const keyboard = approvalKeyboard({ pr: 5, sha: SHA, prUrl: 'https://github.com/o/r/pull/5', reportUrl: 'https://admin.jchub.dev/admin/reports/e1' });
  assert.deepEqual(keyboard[0].map((button) => button.text), ['✅ Approuver', '❌ Refuser']);
  assert.deepEqual(keyboard[1].map((button) => button.url), ['https://github.com/o/r/pull/5/files', 'https://admin.jchub.dev/admin/reports/e1']);
  assert.equal(approvalKeyboard({ pr: 5, sha: SHA, prUrl: 'u', runUrl: 'ci' })[1][1].url, 'ci');
  assert.equal(linkKeyboard([['A', undefined], ['B', '']]), undefined);
  assert.deepEqual(statusKeyboard('🚀 En production', 'u'), [[{ text: '🚀 En production', url: 'u' }]]);
});

test('cartes HTML : tout texte variable est échappé', () => {
  assert.equal(esc('<b>&'), '&lt;b&gt;&amp;');
  const html = card({ icon: '🔥', title: 'A <script>', subtitle: 'x & y', fields: [['Où', '<code>/x</code>']], sections: [['Diag', 'ok'], ['Vide', '  ']], note: '<i>' });
  assert.match(html, /^🔥 <b>A &lt;script&gt;<\/b>\n<i>x &amp; y<\/i>/);
  assert.match(html, /<b>Où<\/b> · <code>\/x<\/code>/);
  assert.ok(!html.includes('Vide'), 'une section vide est omise');
  assert.match(html, /<i>&lt;i&gt;<\/i>$/);
  const incident = { route: '/[locale]/blog/[slug]', name: 'TypeError', message: "Cannot read properties of undefined (reading '<x>')", status: 500, occurrences: 3, firstAt: Date.parse('2026-12-04T13:02:00Z'), reportUrl: 'r' };
  const approval = REPAIR_MESSAGES.approval({ kind: 'incident', diagnosis: 'Article sans <date>', files: [{ path: 'lib/blog.ts', additions: 2, deletions: 1 }], reasons: ['Erreur de production : ton accord est toujours demandé.'], pr: 9, prUrl: 'u', incident });
  assert.match(approval, /^🔥 <b>Erreur serveur · correctif prêt<\/b>/);
  assert.match(approval, /<code>\/\[locale\]\/blog\/\[slug\]<\/code>/);
  assert.match(approval, /reading '&lt;x&gt;'/);
  assert.match(approval, /3 fois · depuis le 4 déc\. à 14:02 · HTTP 500/);
  assert.match(approval, /<code>lib\/blog\.ts<\/code>  <i>\+2 −1<\/i>/);
  assert.match(approval, /rien ne part en production si une vérification échoue/);
  assert.match(REPAIR_MESSAGES.approval({ kind: 'ci', diagnosis: 'd', files: [], reasons: ['r'], pr: 4, prUrl: 'u' }), /^🛠️ <b>Réparation prête · PR #4<\/b>/);
  assert.match(REPAIR_MESSAGES.diagnosis('external', incident, 'Quota Gemini dépassé', 'Attendre ou augmenter le quota'), /^🌐 <b>Erreur serveur · cause externe<\/b>[\s\S]*💡 Piste/);
  assert.match(REPAIR_MESSAGES.deployBlocked(9, 'Tests'), /Rien n’a été mis en production[\s\S]*<b>Tests<\/b>/);
  assert.match(REPAIR_MESSAGES.rolledBack(9, 'x', false), /^🆘/);
  assert.match(REPAIR_MESSAGES.status([]), /Aucune réparation en cours/);
  assert.match(REPAIR_MESSAGES.status([{ number: 12, title: 'auto-repair: Corrige <x>', url: 'https://g/12', labels: ['auto-repair', 'auto-repair/pending'], createdAt: '' }]), /🟡 en attente · <a href="https:\/\/g\/12">#12<\/a> Corrige &lt;x&gt;/);
  for (const message of [approval, REPAIR_MESSAGES.failed('x'.repeat(5000), 'y'.repeat(5000)), REPAIR_MESSAGES.start()]) assert.ok(message.length < 4000);
});

test('fil Telegram : retrouvé dans un commentaire de la PR', () => {
  const comment = threadComment([{ chatId: 111, messageId: 42 }, { chatId: -100200, messageId: 7 }]);
  assert.deepEqual(parseThread(`texte\n${comment}`), { 111: 42, '-100200': 7 });
  assert.equal(parseThread('rien'), null);
  assert.equal(parseThread('<!-- auto-repair:telegram {"a":1} -->'), null);
  assert.equal(parseThread('<!-- auto-repair:telegram {pas du json} -->'), null);
});

test('incident : quelles erreurs déclenchent une réparation', () => {
  const base = { environment: 'production', status: 500, source: 'non gérée', occurrence: 1, path: '/fr/blog/x' };
  assert.ok(shouldRepairIncident(base));
  assert.ok(shouldRepairIncident({ ...base, occurrence: 10 }));
  assert.ok(shouldRepairIncident({ ...base, status: null }), 'non gérée, sans statut');
  assert.ok(!shouldRepairIncident({ ...base, occurrence: 2 }), 'déjà vue');
  assert.ok(!shouldRepairIncident({ ...base, environment: 'preview' }));
  assert.ok(!shouldRepairIncident({ ...base, status: 404, source: 'gérée' }), 'erreur gérée en 4xx');
  assert.ok(shouldRepairIncident({ ...base, status: 502, source: 'gérée' }));
  assert.ok(!shouldRepairIncident({ ...base, enabled: 'off' }), 'interrupteur');
  for (const path of ['/api/auto-repair/telegram', '/wp-login.php', '/.env', '/.git/config']) assert.ok(!shouldRepairIncident({ ...base, path }), path);
});

test('incident : aller-retour vers le workflow, trace raccourcie au besoin', () => {
  const incident = { kind: 'server-error', fingerprint: '0123abcd4567ef89', reportId: 'e1', name: 'TypeError', message: 'boom', stack: 'at x\n'.repeat(20_000), code: '', status: 500, route: '/api/x', path: '/api/x', method: 'POST', source: 'non gérée', occurrences: 1, firstAt: 1, lastAt: 2 };
  const encoded = encodeIncident(incident);
  assert.ok(encoded.length <= MAX_INCIDENT_INPUT);
  assert.match(encoded, /^[\w-]+$/);
  const decoded = decodeIncident(encoded);
  assert.equal(decoded.message, 'boom');
  assert.ok(decoded.stack.length < incident.stack.length);
  assert.equal(decodeIncident('pas-du-base64'), null);
  assert.equal(decodeIncident(Buffer.from(JSON.stringify({ ...incident, fingerprint: '../x' })).toString('base64url')), null);
});

test('incident : fichiers de la route en cause', () => {
  const blog = routeFileMatcher('/[locale]/blog/[slug]');
  assert.ok(blog.test('app/[locale]/blog/[slug]/page.tsx'));
  assert.ok(!blog.test('app/[locale]/blog/page.tsx'));
  const path = routeFileMatcher('/fr/blog/mon-article');
  assert.ok(path.test('app/[locale]/blog/[slug]/page.tsx'), 'un segment simple peut être un dossier dynamique');
  assert.ok(path.test('app/[locale]/(site)/blog/[slug]/layout.tsx'), 'groupes de routes ignorés');
  const api = routeFileMatcher('/api/admin/tools/:id');
  assert.ok(api.test('app/api/admin/tools/[id]/route.ts'));
  assert.ok(!api.test('app/api/admin/tools/route.ts'));
  assert.ok(routeFileMatcher('/').test('app/[locale]/page.tsx'));
  assert.deepEqual(importedModules("import { a } from '@/lib/blog';\nimport b from './card.tsx';\nconst c = await import('../x');\nimport 'react';", 'app/[locale]/blog/page.tsx'), ['lib/blog', 'app/[locale]/blog/card', 'app/[locale]/x']);
});

test('une erreur de production demande toujours l’approbation, même minuscule', () => {
  const decision = decideRoute([file('app/[locale]/outils/page.tsx', { additions: 1, deletions: 1 })], { forceApproval: 'Erreur de production : ton accord est toujours demandé.' });
  assert.equal(decision.route, 'approval');
  assert.equal(decision.reasons[0], 'Erreur de production : ton accord est toujours demandé.');
  assert.equal(decideRoute([file('lib/turso-store.ts')], { forceApproval: 'x' }).route, 'forbidden', 'la base reste interdite');
});

const SITE = 'https://jchub.dev';
const html = (head, body = '<h1>Titre</h1>') => `<!DOCTYPE html><html lang="fr"><head>${head}</head><body>${body}</body></html>`;
const GOOD_HEAD = '<title>Mon article utile | JcHub</title><meta name="description" content="Une description claire de la page."/><link rel="canonical" href="https://jchub.dev/fr/blog/mon-article"/><link rel="alternate" hrefLang="en" href="https://jchub.dev/en/blog/my-article"/><script type="application/ld+json">{"@type":"Article"}</script>';
const page = (head, extra = {}) => ({ url: 'https://jchub.dev/fr/blog/mon-article', status: 200, html: html(head), ...extra });
const codes = (findings) => findings.map((item) => `${item.level}:${item.code}`).sort();

test('SEO : une page saine ne remonte rien', () => {
  assert.deepEqual(checkPage(page(GOOD_HEAD), { alternates: true }), []);
  const facts = readPage(html(GOOD_HEAD));
  assert.equal(facts.title, 'Mon article utile | JcHub');
  assert.deepEqual(facts.hreflangs, ['en']);
  assert.deepEqual(tagAttributes('<link rel="alternate" hrefLang="en" href="/a?x=1&amp;y=2">'), { rel: 'alternate', hreflang: 'en', href: '/a?x=1&y=2' });
});

test('SEO : erreurs d’une page (noindex, titre, description, canonique, JSON-LD)', () => {
  assert.deepEqual(codes(checkPage(page('<meta name="robots" content="noindex, follow"/><link rel="canonical" href="https://jchub.dev/fr/blog"/><script type="application/ld+json">{"@type":</script>'))), [
    'error:canonical-mismatch', 'error:description-missing', 'error:jsonld-invalid', 'error:noindex', 'error:title-missing',
  ]);
  assert.deepEqual(codes(checkPage(page(GOOD_HEAD, { xRobotsTag: 'noindex' }))), ['error:noindex']);
  // Metadata streamed into the body still counts; an SVG <title> or a script does not.
  assert.equal(readPage(`<html lang="fr"><body><svg><title>Icône</title></svg><script>"<title>x</title>"</script><title>Vrai titre</title></body></html>`).title, 'Vrai titre');
  assert.equal(checkPage(page(GOOD_HEAD.replace('mon-article"', 'mon-article/"'))).length, 0, 'barre finale : même page');
});

test('SEO : statut, redirection et absence de réponse', () => {
  assert.deepEqual(codes(checkPage({ url: `${SITE}/fr/x`, status: 404 })), ['error:page-status']);
  assert.deepEqual(codes(checkPage({ url: `${SITE}/fr/x`, status: 308, location: '/fr/y' })), ['error:page-redirect']);
  assert.deepEqual(codes(checkPage({ url: `${SITE}/fr/x`, status: 0, error: 'Pas de réponse en 20 s' })), ['error:page-unreachable']);
  const bare = html(GOOD_HEAD.replace(/<link rel="(canonical|alternate)"[^>]*>/g, ''), '<p>pas de h1</p>').replace(' lang="fr"', '');
  assert.deepEqual(codes(checkPage({ url: `${SITE}/fr/blog/mon-article`, status: 200, html: bare }, { alternates: true })),
    ['warning:canonical-missing', 'warning:h1-missing', 'warning:hreflang-missing', 'warning:lang-missing'], 'avertissements seulement');
});

test('SEO : robots.txt et sitemap', () => {
  assert.deepEqual(checkRobots(200, 'User-Agent: *\nAllow: /\nDisallow: /admin/\n\nSitemap: https://jchub.dev/sitemap.xml', SITE), []);
  assert.deepEqual(codes(checkRobots(200, 'User-agent: *\nDisallow: /', SITE)), ['error:robots-blocks-all', 'warning:robots-no-sitemap']);
  assert.deepEqual(codes(checkRobots(200, 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\nSitemap: x', SITE)), [], 'bloquer un seul robot est un choix');
  assert.deepEqual(codes(checkRobots(500, '', SITE)), ['error:robots-unreachable']);

  const sitemap = parseSitemap('<urlset><url><loc>https://jchub.dev/fr</loc><xhtml:link rel="alternate" hreflang="fr" href="https://jchub.dev/fr" /><xhtml:link rel="alternate" hreflang="en" href="https://jchub.dev/en" /></url><url><loc>https://other.dev/x</loc></url></urlset>');
  assert.deepEqual(sitemap.urls, ['https://jchub.dev/fr', 'https://other.dev/x']);
  assert.deepEqual(sitemap.alternates['https://jchub.dev/fr'], { fr: 'https://jchub.dev/fr', en: 'https://jchub.dev/en' });
  assert.deepEqual(codes(checkSitemap(200, sitemap, SITE)), ['error:sitemap-foreign-url']);
  assert.deepEqual(codes(checkSitemap(200, parseSitemap('<urlset></urlset>'), SITE)), ['error:sitemap-empty']);
  assert.deepEqual(codes(checkSitemap(404, null, SITE)), ['error:sitemap-unreachable']);
  assert.ok(parseSitemap('<sitemapindex><sitemap><loc>https://jchub.dev/s1.xml</loc></sitemap></sitemapindex>').index);
});

test('SEO : un problème par type de page, signature stable', () => {
  assert.equal(pageTemplate('https://jchub.dev/fr/blog/mon-article'), '/blog/*');
  assert.equal(pageTemplate('https://jchub.dev/en/tools/json'), '/tools/*');
  assert.equal(pageTemplate('https://jchub.dev/fr'), '/');
  assert.equal(pageTemplate('https://jchub.dev/fr/contact'), '/contact');
  assert.equal(normalizeUrl('https://JCHUB.dev/fr/blog/?x=1#a'), 'https://jchub.dev/fr/blog');
  const findings = ['a', 'b', 'c'].map((slug) => ({ code: 'description-missing', level: 'error', url: `${SITE}/fr/blog/${slug}`, detail: '' }));
  findings.push({ code: 'h1-missing', level: 'warning', url: `${SITE}/fr`, detail: '' });
  const groups = groupFindings(findings);
  assert.equal(groups.length, 1);
  assert.deepEqual(problemLines(groups), ['Description manquante · /blog/* · 3 pages']);
  assert.equal(seoSignature(findings), 'description-missing@/blog/*');
  assert.equal(seoSignature(findings.slice(1).reverse()), seoSignature(findings), 'mêmes problèmes, même signature, quel que soit l’ordre');
  assert.deepEqual(codes(checkDuplicateTitles([{ url: 'a', title: 'X' }, { url: 'b', title: 'x' }, { url: 'c', title: 'Y' }])), ['warning:duplicate-title']);
  assert.ok(looksLikeOutage(Array.from({ length: 6 }, (_, index) => ({ code: 'page-unreachable', level: 'error', url: `${SITE}/${index}`, detail: '' })), 10));
  assert.ok(!looksLikeOutage(findings, 10));
});

test('bot : messages SEO', () => {
  const seo = { site: 'https://jchub.dev', checked: 242, problems: ['Description manquante · /blog/* · 3 pages'] };
  const approval = REPAIR_MESSAGES.approval({ kind: 'seo', seo, diagnosis: 'Le gabarit <article> oublie la description.', files: [{ path: 'app/[locale]/blog/[slug]/page.tsx', additions: 2, deletions: 1 }], reasons: ['Correctif SEO en production : ton accord est toujours demandé.'], pr: 9, prUrl: 'https://github.com/o/r/pull/9' });
  assert.match(approval, /^🔎 <b>SEO · correctif prêt<\/b>/);
  assert.match(approval, /jchub\.dev/);
  assert.match(approval, /&lt;article&gt;/);
  assert.match(approval, /Description manquante · \/blog\/\* · 3 pages/);
  assert.match(REPAIR_MESSAGES.seoDiagnosis('database', seo, 'Description vide dans l’admin.', 'Remplis-la.'), /SEO · contenu de la base/);
  assert.match(REPAIR_MESSAGES.deployed(9, '', 'resolved'), /Les problèmes réparés ont disparu/);
  assert.match(REPAIR_MESSAGES.deployed(9, '', 'remaining:Titre manquant · / · 1 page'), /Encore présent :\n• Titre manquant/);
  assert.doesNotMatch(REPAIR_MESSAGES.deployed(9, ''), /Contrôle SEO/, 'pas de section SEO pour une autre réparation');
});

test('sentinelle : réponses du site', () => {
  assert.equal(classifyResponse('/fr', 402, 'Payment required\n\nDEPLOYMENT_DISABLED\n').state, 'paused');
  assert.equal(classifyResponse('/fr', 402, 'Payment required\n\nDEPLOYMENT_DISABLED\n').detail, 'DEPLOYMENT_DISABLED');
  assert.equal(classifyResponse('/fr', 503, 'DEPLOYMENT_PAUSED').state, 'paused');
  assert.equal(classifyResponse('/fr', 200).state, 'ok');
  assert.equal(classifyResponse('/fr', 500, 'FUNCTION_INVOCATION_FAILED').detail, 'HTTP 500 · FUNCTION_INVOCATION_FAILED');
  assert.equal(classifyResponse('/fr', 403).state, 'blocked');
  assert.equal(classifyResponse('/fr', 0, '', 'Pas de réponse en 20 s').state, 'unreachable');
  const ok = classifyResponse('/fr', 200);
  const paused = classifyResponse('/en', 402, 'DEPLOYMENT_DISABLED');
  const failed = classifyResponse('/en', 502);
  const blocked = classifyResponse('/en', 429);
  assert.equal(siteState([ok, failed]), 'up', 'une page qui répond : le site est en ligne');
  assert.equal(siteState([paused, failed]), 'paused');
  assert.equal(siteState([failed, classifyResponse('/x', 0)]), 'down');
  assert.equal(siteState([blocked, blocked]), 'unknown', 'le pare-feu qui refuse la sentinelle ne dit rien du site');
});

test('sentinelle : durées, rappels et mémoire du ticket', () => {
  assert.equal(formatDuration(12 * 60_000), '12 min');
  assert.equal(formatDuration(135 * 60_000), '2 h 15 min');
  assert.equal(formatDuration(76 * 3600_000), '3 j 4 h');
  assert.ok(!reminderDue(0 + 1, 5 * 3600_000));
  assert.ok(reminderDue(0, 6 * 3600_000));
  const first = uptimeMarker({ since: 1000, told: 1000, cause: 'paused' });
  const later = uptimeMarker({ since: 1000, told: 9000, cause: 'down' });
  assert.deepEqual(parseUptimeMarkers(['texte', first, `Rappel\n\n${later}`]), { since: 1000, told: 9000, cause: 'down' }, 'le dernier marqueur gagne');
  assert.equal(parseUptimeMarkers(['rien']), null);
  assert.match(REPAIR_MESSAGES.siteDown('paused', ['/fr → DEPLOYMENT_DISABLED'], Date.UTC(2026, 11, 10, 9)), /Vercel a suspendu le déploiement[\s\S]*DEPLOYMENT_DISABLED/);
  assert.match(REPAIR_MESSAGES.siteBack('3 j 4 h'), /après 3 j 4 h de coupure/);
  assert.match(REPAIR_MESSAGES.tokensBroken(['VERCEL_TOKEN refusé (HTTP 403) : <x>']), /&lt;x&gt;/);
});
