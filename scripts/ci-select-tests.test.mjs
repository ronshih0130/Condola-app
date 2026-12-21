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
    ...['run-test-lists.mjs', 'test-chunks.mjs', 'rls-shards.mjs', 'ci-shard-rls.mjs', 'red-on-base.mjs',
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
