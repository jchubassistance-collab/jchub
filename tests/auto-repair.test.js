import test from 'node:test';
import assert from 'node:assert/strict';
import {
  changedDatabasePackages, cleanLog, decideRoute, failureSignature, filesInLog, globToRegExp, usesDatabase,
} from '../lib/auto-repair/policy.ts';
import {
  approvalKeyboard, autoRepairAdminIds, autoRepairToken, autoRepairWebhookSecret, isAutoRepairWebhookAuthorized,
  parseRepairCallback, repairCallbackData, REPAIR_MESSAGES,
} from '../lib/auto-repair/telegram.ts';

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
  const keyboard = approvalKeyboard(5, SHA, 'https://github.com/o/r/pull/5');
  assert.equal(keyboard[0].length, 2);
  assert.equal(keyboard[1][0].url, 'https://github.com/o/r/pull/5/files');
});

test('messages : précisent qu’une approbation ne passe pas outre un échec', () => {
  const text = REPAIR_MESSAGES.approval({ diagnosis: 'Type manquant', files: ['app/page.tsx'], reasons: ['proxy.ts est dans une zone sensible.'], pr: 9, prUrl: 'u' });
  assert.match(text, /PR #9/);
  assert.match(text, /ne sera déployée que si elles passent encore/);
  assert.match(REPAIR_MESSAGES.deployBlocked(9, 'Étape en échec : Tests.', 'u'), /Rien n’a été mis en production/);
  assert.ok(REPAIR_MESSAGES.failed('x'.repeat(5000), 'y'.repeat(5000), 'u').length < 2000);
});
