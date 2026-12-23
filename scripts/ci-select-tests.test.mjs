import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { manifest, inventory, select, trigger } from './ci-select-tests.mjs';
import { loadTestLists } from './run-test-lists.mjs';

test('core exists and suite routing agrees with current runners', () => {
  const lists = loadTestLists();
  const files = new Map(execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 8e6 })
    .split('\0').filter(Boolean).map(file => [file, file.startsWith('tests/lists/') ? readFileSync(file, 'utf8') : '']));
  const expected = new Map();
  for (const suite of ['unit', 'rls']) {
    for (const file of lists[suite].flatMap(b => b.files)) {
      expected.set(file, suite);
      files.set(file, '');
    }
  }
  assert.deepEqual(inventory(files), expected);
  const script = 'scripts/check-function-privileges.sh';
  assert.equal(JSON.parse(readFileSync('package.json')).scripts['test:fn-priv'], 'bash ' + script);
  expected.set(script, 'rls');
  assert.equal(new Set(manifest.map(m => m.file)).size, manifest.length);
  for (const { file, suite, category, reason } of manifest) {
    assert.ok(existsSync(file) && category && reason && !reason.includes('\n'), file);
    assert.equal(expected.get(file), suite, file);
  }
  for (const name of ['tenant-directory', 'b3-tenants', 'mgt172-room-invite', 'owner-payment-reminder-send',
    'function-privileges', 'migration-custom-guc-guard', 'pgcrypto-extensions-schema', 'check-function-privileges']) {
    assert.ok(manifest.some(m => m.file.includes('/' + name + '.')), name);
  }
});

test('full triggers and test-only exceptions', () => {
  for (const file of ['supabase/migrations/a', 'x.sql', 'scripts/check-function-privileges.sh',
    'src/server/b017-entry-permissions.json', 'src/server/session.ts', 'src/server/auth-actions.ts',
    'src/server/rls-drizzle.ts', 'src/middleware.ts', 'src/server/portal-role.ts', 'src/server/consent-gate.ts',
    ...['run-test-lists.mjs', 'test-chunks.mjs', 'rls-shards.mjs', 'ci-shard-rls.mjs', 'ci-db-lanes.mjs', 'red-on-base.mjs',
      'red-on-base-helper.sh', 'db-setup.sh', 'line-channel-seed.mjs'].map(name => 'scripts/' + name),
    'src/server/seed.ts', 'supabase/stub/a', 'src/test-db.ts', 'src/server/test-db.ts', 'tests/helpers/a',
    'package-lock.json', '.github/x', '.depot/x']) assert.ok(trigger(file), file);
  for (const file of ['tests/lists/unit/a.txt', 'src/server/auth.test.ts', 'src/server/b017-a.integration.test.ts',
    'scripts/red-on-base.test.mjs', 'docs/a.ts', 'notes.md', 'ops/roles/a.md', 'e2e-evidence/a.ts',
    'src/components/a/signup/form.tsx']) assert.equal(trigger(file), undefined, file);
  const pkg = JSON.stringify({ scripts: { 'test:unit': 'a', lint: 'b' } });
  assert.equal(trigger('package.json', pkg, pkg.replace('"a"', '"c"')), undefined);
  for (const after of [pkg.replace('"b"', '"c"'), '{"engines":{}}', '{"dependencies":{}}', '']) {
    assert.equal(trigger('package.json', pkg, after), 'package');
  }
});

test('session, cookie, consent and authorization guards escalate even with mapped tests', () => {
  const guards = [
    ...['session', 'staff-entry-session', 'auth', 'auth-actions', 'rls-drizzle', 'b017-admission',
      'b041-session-context', 'b041-account-context', 'org-guard', 'org-scope', 'cron-auth', 'db', 'perms',
      'portal-role', 'public-origin', 'sign-out', 'consent', 'consent-actions', 'consent-gate',
      'partner-consent', 'partner-consent-gate', 'partner-consent-rules', 'flag-gate', 'page-flag-gate',
      'payee', 'payee-action-context', 'payee-consent', 'tenant-account', 'tenant-account-actions',
      'vendor-accounts', 'vendor-notification-access', 'vendor-workbench', 'notification-preferences',
      'signup', 'signup-actions', 'signup-admission', 'signup-gotrue', 'signup-v3', 'reset-limit',
      'unit-qr-cookie', 'unit-qr-signup', 'line/oauth-authorize', 'line/oauth-exchange', 'line/login-link',
      'line/login-token', 'line/login-routes', 'line/bootstrap', 'line/entry', 'line/portal', 'line/switch',
      'line/invite-handoff-route', 'line/vendor-entry', 'line/vendor-job-routes', 'line/vendor-match-routes',
      'line/vendor-scope', 'line/webhook', 'actions',
      'esign/line-identity', 'esign/line-routes', 'esign/access'].map(name => 'src/server/' + name + '.ts'),
    ...['auth/enter', 'auth/sign-out', 'account/context', 'account/contexts', 'env', 'line/session',
      'line/login/start', 'line/login/callback', 'line/reauth', 'line/bind', 'line/flows', 'line/identity',
      'line/links', 'line/links/[id]', 'line/portal', 'line/switch', 'line/entry', 'line/invites/accept',
      'line/handoff/redeem', 'line/webhook', 'line/vendor-job', 'esign/line/start', 'esign/line/callback',
      'vendor-account/address', 'vendor-account/issuer-type', 'vendor-account/stamp', 'id-documents/photo',
      'demo/reset']
      .map(name => 'src/app/api/' + name + '/route.ts'),
    'src/middleware.ts',
  ];
  const files = new Map(guards.map(file => [file, '']));
  files.set('src/guard.test.ts', JSON.stringify(guards));
  files.set('src/other.integration.test.ts', '');
  for (const file of guards) {
    assert.ok(existsSync(file), file);
    const result = select(files, [file], '', false, []);
    assert.deepEqual(result.reasons, ['permissions'], file);
    assert.equal(result.escalate, true, file);
    assert.deepEqual(result.rls, ['src/other.integration.test.ts'], file);
  }
  for (const file of ['src/server/line/oauth-new.ts', 'src/app/api/auth/nested/new.ts']) {
    assert.equal(trigger(file), 'permissions', file);
  }
  for (const file of ['src/server/line/oauth-exchange.test.ts', 'src/app/api/auth/enter/route.test.ts',
    'src/server/line/transport.ts', 'src/components/v3/signup/signup-shell.tsx']) {
    assert.equal(trigger(file), undefined, file);
  }
});

test('transitive imports, cycles, re-exports, alias, literal paths and changed tests', () => {
  const files = new Map(Object.entries({
    'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
    'src/a.ts': 'export * from "./b.js"', 'src/b.ts': 'import "./a"',
    'src/x.test.ts': 'import("@/a")', 'src/y.integration.test.ts': 'readFileSync("src/b.ts")',
    'src/z.test.ts': 'read("./b.ts")', 'src/other.test.ts': '', 'src/u.test.ts': '',
  }));
  const run = (changed, full) => select(files, changed, '', full, [{ file: 'src/u.test.ts', suite: 'unit' }]);
  const result = run(['src/b.ts']);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.unit.sort(), ['src/u.test.ts', 'src/x.test.ts', 'src/z.test.ts']);
  assert.deepEqual(result.rls, ['src/y.integration.test.ts']);
  assert.deepEqual(run(['src/other.test.ts']).unit.sort(), ['src/other.test.ts', 'src/u.test.ts']);
  assert.deepEqual(run(['src/unused.ts']).reasons, ['unmapped-code']);
  assert.deepEqual(run([], true).reasons, ['full-ci']);
  files.set('src/a.ts', 'import "./missing"');
  assert.deepEqual(run(['src/a.ts']).reasons, ['unresolved-import']);
  assert.equal(run([]).unit.length, 4);
});
