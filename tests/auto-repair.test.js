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
