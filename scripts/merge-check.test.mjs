// RULES.md §12 (hub #458) and the main-update exception. Offline only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';
import { bodyChecks, ciCheck, githubContext, migrationRisk, ownerGo, receipt, report } from './merge-check.mjs';

const script = fileURLToPath(new URL('./merge-check.mjs', import.meta.url));
const body = 'Spec-Change: n/a\n## Verification\n~~~sh\n$ node --test\n# pass 1\n~~~';
const mac = 'shadow (self-hosted macOS)';
const shadow = '.github/workflows/ci-shadow.yml';
const hosted = '.github/workflows/ci.yml';
const linux = '.github/workflows/ci-shadow-linux.yml';
const run = (conclusion = 'SUCCESS', id = 123, workflowPath = shadow, name = mac) => ({
  workflowPath, runId: String(id), databaseId: 456,
  name, checkSuite: { app: { slug: 'github-actions' } }, isRequired: true,
  conclusion, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS',
  detailsUrl: 'https://github.com/fixture/app/actions/runs/' + id + '/job/456',
});
const ownerId = 42;
const comment = (sha, id = ownerId) => ({ user: { id }, body: 'GO-SHA: ' + sha });
const old = 'supabase/migrations/20261202000000_original.sql';
const addition = 'supabase/migrations/20261203000000_add.sql';
const inventory = 'e2e-evidence/B-027/denial-inventory.md';
const auth = 'src/server/session.ts';
const table = 'CREATE TABLE app.widgets (id uuid PRIMARY KEY, title text);';
const enable = 'ALTER TABLE app.widgets ENABLE ROW LEVEL SECURITY;';
const additive = table + '\n' + enable + '\nCREATE INDEX widgets_idx ON app.widgets (title);\n';
const check = (report, name) => report.checks.find(r => r.name === name);

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'merge-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  const sha = ref => git('rev-parse', ref);
  const write = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const commit = (files, amend = false) => {
    for (const [path, text] of Object.entries(files)) write(path, text);
    git('add', '-A');
    git('commit', '-qm', 'fixture', ...(amend ? ['--amend'] : []));
    return sha('HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  commit({ [old]: 'SELECT 1;', 'a.md': 'base\n', 'wrangler.jsonc': '{"vars":{"feature":false}}' });
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('switch', '-qc', 'topic');
  const context = (go, overrides = {}) => {
    const head = sha('topic');
    return {
      number: 7, head, main: sha('main'), title: 'ci: example', body, ownerId, authorId: ownerId,
      comments: go ? [comment(go)] : [], ci: { oid: head, nodes: [run()] }, ...overrides,
    };
  };
  const advance = (files, merge = true) => {
    git('switch', '-q', 'main');
    commit(files);
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('switch', '-q', 'topic');
    if (merge) git('merge', '--no-ff', '-qm', 'sync main', 'main');
  };
  return { cwd, git, commit, context, advance, write, inspect: (...args) => report(context(...args), cwd) };
}

test('clean routine PR, tree and CLI receipt use the real head and exact CI run', t => {
  const f = fixture(t);
  const head = f.commit({ 'a.md': 'docs' });
  const result = f.inspect();
  assert.equal(result.tier, 'routine');
  assert.deepEqual(result.checks.map(c => c.status), ['PASS', 'N-A', 'N-A', 'PASS', 'PASS', 'PASS', 'PASS']);
  f.write('pr.json', JSON.stringify(f.context()));
  execFileSync(process.execPath, [script, '--fixture', 'pr.json', 'receipt.md'], { cwd: f.cwd });
  const text = readFileSync(join(f.cwd, 'receipt.md'), 'utf8');
  assert.equal(text, receipt(result));
  assert.ok(text.includes(head) && text.includes('PR #7') && text.includes('123'));
});

test('owner comment is a standalone directive with full SHA, newest wins', () => {
  const sha = 'b'.repeat(40);
  assert.equal(ownerGo([comment(sha, 1)], ownerId), null);
  assert.equal(ownerGo([comment(sha + '\nGO-REF: hub#458')], ownerId), sha);
  assert.equal(ownerGo([comment(sha), comment('invalid')], ownerId), null);
  assert.equal(ownerGo([comment(sha + '\nmore')], ownerId), null);
  assert.equal(ownerGo([comment('a'.repeat(40)), comment(sha.toUpperCase()), comment('bad', 1)], ownerId), sha);
});

test('GO survives several main merges, same-file context shifts and B-027 regeneration', t => {
  const f = fixture(t);
  f.commit({ 'a.md': 'base\n2\n3\n4\n5\n6\n7\n8\n9\n' });
  f.git('branch', '-f', 'main', 'HEAD');
  const go = f.commit({ [auth]: 'v1', 'a.md': 'base\n2\n3\n4\n5\n6\n7\n8\nchanged\n' });
  f.advance({ 'a.md': 'prefix\nbase\n2\n3\n4\n5\n6\n7\n8\n9\n' });
  f.advance({ 'other.md': 'more' });
  f.commit({ [inventory]: 'regenerated' }, true);
  const result = f.inspect(go);
  assert.equal(check(result, 'GO-SHA binding').status, 'WARN');
  const changes = check(result, 'PR changes since GO');
  assert.equal(changes.status, 'PASS', changes.evidence);
  assert.match(changes.evidence, /2 main merge/);
});

test('GO fails after a non-merge even if it only regenerates a list', t => {
  const f = fixture(t);
  const go = f.commit({ [auth]: 'v1' });
  f.commit({ [inventory]: 'generated' });
  f.advance({ 'b.md': 'main' });
  const binding = check(f.inspect(go), 'GO-SHA binding');
  assert.equal(binding.status, 'FAIL');
  assert.match(binding.evidence, /non-merge/);
});

test('unrelated GO and a merge from a side branch cannot pass', t => {
  const f = fixture(t);
  const go = f.commit({ [auth]: 'v1' });
  f.git('switch', '-qc', 'side', 'main');
  const side = f.commit({ [inventory]: 'more' });
  f.git('switch', '-q', 'topic');
  assert.match(check(f.inspect(side), 'GO-SHA binding').evidence, /not an ancestor/);
  f.git('merge', '--no-ff', '-qm', 'side', 'side');
  assert.match(check(f.inspect(go), 'GO-SHA binding').evidence, /non-main/);
  assert.equal(check(f.inspect(side), 'GO-SHA binding').status, 'FAIL');
});

test('a merge cannot smuggle an extra edit into a test manifest or other PR file', t => {
  const f = fixture(t);
  const go = f.commit({ [auth]: 'v1' });
  f.advance({ 'b.md': 'main' });
  f.commit({ 'tests/lists/unit/01/000-legacy.txt': 'changed' }, true);
  assert.match(check(f.inspect(go), 'GO-SHA binding').evidence, /PR diff changed/);
  f.commit({ [auth]: 'edited during conflict resolution' }, true);
  assert.match(check(f.inspect(go), 'GO-SHA binding').evidence, /sensitive bytes/);
});

test('a sensitive file inherited only from main is outside the GO diff', t => {
  const f = fixture(t);
  const go = f.commit({ [auth]: 'v1' });
  f.advance({ [addition]: additive });
  const result = f.inspect(go);
  assert.equal(check(result, 'PR changes since GO').status, 'PASS');
  assert.equal(check(result, 'GO-SHA binding').status, 'WARN');
  assert.equal(result.hashes.length, 0);
});

test('a GO migration survives another PR migration merging into main and then head', t => {
  const f = fixture(t);
  const own = 'supabase/migrations/20261204000000_own.sql';
  const go = f.commit({ [own]: 'GRANT SELECT ON app.widgets TO authenticated;' });
  f.advance({ [addition]: additive });
  const result = f.inspect(go);
  assert.equal(result.tier, 'Ron GO');
  assert.equal(check(result, 'GO-SHA binding').status, 'WARN');
  for (const key of ['PR changes since GO', 'Migrations', 'Merge tree', 'CI']) {
    assert.equal(check(result, key).status, 'PASS', key);
  }
  assert.deepEqual(result.hashes.map(h => h.file), [own]);
  f.commit({ [own]: 'REVOKE SELECT ON app.widgets FROM authenticated;' }, true);
  assert.match(check(f.inspect(go), 'GO-SHA binding').evidence, /sensitive bytes/);
});

test('an owner-account directive never proves provenance, and hub citations cannot undo revocation', t => {
  const f = fixture(t);
  const go = f.commit({ [auth]: 'v1' });
  const inspect = overrides => check(f.inspect(go, overrides), 'GO-SHA binding');
  const cited = body + '\nGO-REF: hub#458\n<!-- GO-REF: hub#111 -->\n~~~\nGO-REF: hub#222\n~~~';
  const match = inspect({ body: cited, comments: [comment(go), { user: { id: ownerId }, body: 'See also\nGO-REF: hub#12' }] });
  assert.equal(match.status, 'WARN');
  assert.match(match.evidence, /SHA matches an owner-account directive.*provenance .*Ron vs agent.*CoS.*hub GO record/);
  assert.match(match.evidence, /hub#458/);
  assert.match(match.evidence, /hub#12/);
  assert.doesNotMatch(match.evidence, /hub#111|hub#222/);
  const reference = inspect({ comments: [comment(go, 1)], body: cited });
  assert.equal(reference.status, 'WARN');
  assert.match(reference.evidence, /hub#458/);
  assert.doesNotMatch(reference.evidence, /SHA matches/);
  assert.equal(inspect({ comments: [{ user: { id: ownerId }, body: 'GO-REF: hub#12 extra' }] }).status, 'FAIL');
  const revoked = inspect({ comments: [comment(go), comment('revoked')], body: cited });
  assert.equal(revoked.status, 'FAIL');
  assert.match(revoked.evidence, /revoked/);
  assert.equal(inspect({ comments: [comment(go), comment('bad')], body: cited }).status, 'FAIL');
});

test('GO-REF requires a numeric owner ID on the comment or PR body', t => {
  const f = fixture(t);
  f.commit({ [auth]: 'v1' });
  const cited = body + '\nGO-REF: hub#458';
  const ref = id => ({ user: { id }, body: 'GO-REF: hub#12' });
  const binding = overrides => check(f.inspect(null, { body: cited, ...overrides }), 'GO-SHA binding');
  for (const id of [1, String(ownerId), undefined]) {
    const result = binding({ authorId: id, comments: [ref(id)] });
    assert.equal(result.status, 'FAIL');
    assert.doesNotMatch(result.evidence, /GO-REF/);
  }
  const mixed = binding({ authorId: 1, comments: [ref(ownerId), { user: { id: 1 }, body: cited }] });
  assert.equal(mixed.status, 'WARN');
  assert.match(mixed.evidence, /hub#12/);
  assert.doesNotMatch(mixed.evidence, /hub#458/);
});

test('missing GO fails, pending exact-head CI with matching GO stays unproven', t => {
  const f = fixture(t);
  const go = f.commit({ [auth]: 'v1' });
  assert.equal(check(f.inspect(), 'GO-SHA binding').status, 'FAIL');
  assert.equal(check(f.inspect(go, { comments: null }), 'GO-SHA binding').status, 'WARN');
  assert.equal(check(f.inspect(go, { ci: { oid: go, nodes: [run(null)] } }), 'GO-SHA binding').status, 'WARN');
  assert.equal(check(f.inspect(go, { ci: { oid: go, nodes: [run('FAILURE')] } }), 'GO-SHA binding').status, 'FAIL');
});

test('SQL parser permits only complete additive statements with per-table RLS', () => {
  for (const sql of [
    additive,
    'BEGIN; /* ; /* test */ */ ' + additive + 'COMMIT;',
    'CREATE TABLE "Widget" (id uuid, n numeric(12,2) NOT NULL); ALTER TABLE "Widget" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE app.t ADD COLUMN IF NOT EXISTS flag boolean NOT NULL DEFAULT false, ADD COLUMN stamp timestamptz;',
    'ALTER TABLE app.t ADD COLUMN parent_id uuid, ADD COLUMN created_at timestamp with time zone;',
    "COMMENT ON COLUMN app.t.x IS 'don''t DROP; -- GRANT'; -- DELETE",
    'CREATE UNIQUE INDEX IF NOT EXISTS i ON t USING btree (a, b DESC);',
  ]) assert.equal(migrationRisk(sql), null, sql);
  for (const sql of [
    table, enable, table + 'ALTER TABLE other ENABLE ROW LEVEL SECURITY;',
    additive + 'CREATE TABLE unprotected (x text);',
    additive + 'GRANT ALL ON app.widgets TO anon;', 'REVOKE ALL ON t FROM public;',
    'CREATE OR REPLACE FUNCTION x() RETURNS void AS $$BEGIN NULL; END$$ LANGUAGE plpgsql;',
    'CREATE POLICY p ON t USING (true);', 'ALTER POLICY p ON t TO public;', 'DROP TABLE t;',
    'ALTER TABLE t ADD COLUMN x int, DROP COLUMN y;', 'ALTER TABLE t ALTER COLUMN x TYPE int;',
    'ALTER TABLE t ADD COLUMN required text NOT NULL;', 'INSERT INTO t VALUES (1);',
    'UPDATE t SET x = 0;', 'DELETE FROM t;', 'DO $$BEGIN NULL; END$$;',
    "COMMENT ON TABLE t IS 'unterminated", '/*', 'CREATE INDEX i ON t (', 'CREATE TABLE x nonsense;',
    'ALTER TABLE t ADD COLUMN', 'ALTER TABLE t ADD COLUMN x int trailing;', 'CREATE TABLE x AS SELECT 1;',
    'ALTER TABLE t ADD COLUMN interest_rate numeric;', 'garbage;', '',
  ]) assert.ok(migrationRisk(sql), sql);
  for (const name of ['full_name', 'name', 'national_id', 'id_number', 'bank_account', 'account_number',
    'birthday', 'birth_date', 'dob', 'address', 'phone', 'email', 'line_user_id', 'line_id', 'passport',
    'outbox', 'deliveries', 'notification', 'handoff']) {
    assert.match(migrationRisk(table.replace('title', name) + enable), /personal or outbound/);
  }
});

test('concurrent indexes, unsafe ADD COLUMN and tables in other schemas require Ron GO', () => {
  for (const sql of [
    table.replace('uuid PRIMARY KEY', 'uuid DEFAULT gen_random_uuid()') + enable,
    table.replace('title text', 'stamp timestamp DEFAULT now()') + enable,
    'CREATE INDEX CONCURRENTLY ON t (x);',
    'BEGIN; CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (x); COMMIT;',
    ...['serial', 'bigserial', 'smallserial', 'int GENERATED ALWAYS AS IDENTITY',
      'bigint GENERATED BY DEFAULT AS IDENTITY', 'uuid DEFAULT gen_random_uuid()',
      'timestamptz DEFAULT now()', 'timestamp NOT NULL DEFAULT clock_timestamp()', 'real DEFAULT random()',
      'int DEFAULT app.some_func()', 'int DEFAULT f(1)', 'timestamp DEFAULT current_timestamp',
      'date DEFAULT current_date', 'int DEFAULT (1)', 'int PRIMARY KEY', 'text UNIQUE',
      'uuid REFERENCES app.parent(id)', 'int NOT NULL DEFAULT 0 UNIQUE',
    ].map(column => 'ALTER TABLE app.t ADD COLUMN x ' + column + ';'),
    ...['auth', 'storage', 'private', '"APP"'].map(schema => additive.replaceAll('app.', schema + '.')),
  ]) assert.ok(migrationRisk(sql), sql);
  for (const safe of ['text DEFAULT \'pending\'', 'int NOT NULL DEFAULT -1', 'boolean DEFAULT true', 'numeric DEFAULT 0.5']) {
    assert.equal(migrationRisk('ALTER TABLE t ADD COLUMN x ' + safe + ';'), null, safe);
  }
  assert.equal(migrationRisk(additive.replaceAll('app.', 'public.')), null);
});

test('migration classifications, raw SHA-256 and independent RLS scope across files', t => {
  const f = fixture(t);
  const bytes = additive.replaceAll('\n', '\r\n');
  f.commit({ [addition]: bytes });
  const result = f.inspect();
  assert.match(result.tier, /CoS tier 2.*test:rls.*catalog DELTA/);
  assert.equal(check(result, 'Tier').status, 'WARN');
  assert.equal(check(result, 'Migrations').status, 'PASS');
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.ok(receipt(result).includes(digest));
  for (const sql of ['GRANT SELECT ON app.widgets TO public;', 'CREATE FUNCTION fn() RETURNS int AS $$SELECT 1$$ LANGUAGE sql;']) {
    f.commit({ [addition]: additive + sql }, true);
    assert.equal(f.inspect().tier, 'Ron GO');
  }
  f.commit({ [addition]: table, 'supabase/migrations/20261204000000_enable.sql': enable }, true);
  assert.equal(f.inspect().tier, 'Ron GO');
});

test('timestamp must follow current main, including when head is behind', t => {
  const f = fixture(t);
  f.commit({ [addition]: additive });
  f.advance({ 'supabase/migrations/20261204000000_newer.sql': additive }, false);
  const result = f.inspect();
  assert.equal(check(result, 'Migrations').status, 'FAIL');
  assert.match(check(result, 'Migrations').evidence, /20261204000000/);
  assert.equal(check(result, 'Merge tree').status, 'WARN');
  assert.match(check(result, 'Merge tree').evidence, /newer.sql/);
});

test('equal or malformed timestamps fail independently and still carry the added blob hashes', t => {
  const f = fixture(t);
  f.commit({ [old.replace('original', 'equal')]: additive, 'supabase/migrations/no-date.sql': additive });
  const result = f.inspect();
  assert.equal(check(result, 'Migrations').status, 'FAIL');
  assert.match(check(result, 'Migrations').evidence, /not newer than main/);
  assert.match(check(result, 'Migrations').evidence, /invalid migration filename/);
  assert.equal(result.hashes.length, 2);
});

test('migration edits, deletions and duplicate stamps fail, conflicts are reported', t => {
  const f = fixture(t);
  f.commit({ [old]: additive, [addition]: additive, [addition.replace('add', 'other')]: additive });
  const result = f.inspect();
  assert.equal(result.tier, 'Ron GO');
  assert.equal(check(result, 'Migrations').status, 'FAIL');
  assert.match(check(result, 'Migrations').evidence, /existing.*duplicate/);
  f.git('rm', '-q', old);
  f.commit({ 'a.md': 'topic' });
  f.advance({ 'a.md': 'main' }, false);
  const conflicted = f.inspect();
  assert.equal(check(conflicted, 'Merge tree').status, 'FAIL');
  assert.match(check(conflicted, 'Migrations').evidence, /existing/);
});

test('auth, secrets, RLS and outbound override additive classification', t => {
  const f = fixture(t);
  for (const file of [auth, 'src/middleware.ts', 'src/lib/oauth.ts', 'src/server/perms.ts',
    'supabase/policies/t.sql', 'scripts/secrets-run.sh', 'src/server/line/transport.ts',
    'src/server/mail.ts', 'src/server/sms/transport.ts', 'wrangler.jsonc']) {
    f.git('switch', '-qC', 'topic', 'main');
    f.commit({ [addition]: additive, [file]: file === 'wrangler.jsonc' ? '{"vars":{"feature":true}}' : 'test' });
    assert.equal(f.inspect().tier, 'Ron GO', file);
  }
  f.git('switch', '-qC', 'topic', 'main');
  f.commit({ 'wrangler.jsonc': '{"name":"demo","vars":{"feature":false}}' });
  assert.equal(f.inspect().tier, 'Ron GO');
});

test('CI, config, dependencies, secrets and flag controls give a specific Ron GO reason', t => {
  const f = fixture(t);
  for (const [file, why] of [
    [hosted, /security|workflow/i], ['.github/actions/build/action.yml', /security|action/i],
    ['supabase/config.toml', /config/i], ['supabase/functions/x/index.ts', /security|function/i],
    ['package-lock.json', /dependenc/i], ['scripts/liff-sdk/package-lock.json', /dependenc/i],
    ['pnpm-lock.yaml', /dependenc/i], ['yarn.lock', /dependenc/i],
    ['wrangler.jsonc', /config/i], ['scripts/secrets-run.sh', /secret/i], ['ops/flags.yaml', /flag/i],
  ]) {
    f.git('switch', '-qC', 'topic', 'main');
    f.commit({ [file]: 'changed' });
    const result = f.inspect();
    assert.equal(result.tier, 'Ron GO', file);
    const evidence = check(result, 'Tier').evidence;
    assert.ok(evidence.includes(file));
    assert.match(evidence.replace(file, ''), why);
  }
});

test('package manifests compare dependency fields and escalate unreadable metadata', t => {
  const f = fixture(t);
  const base = { dependencies: { a: '1', b: '1' } };
  f.commit({ 'package.json': JSON.stringify(base) });
  f.git('branch', '-f', 'main', 'HEAD');
  f.commit({ 'package.json': JSON.stringify({ scripts: { docs: 'echo hello' }, dependencies: { b: '1', a: '1' } }) });
  assert.equal(f.inspect().tier, 'routine');
  for (const text of ['{', '{}', ...['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies',
    'overrides', 'resolutions'].map(key => JSON.stringify({ ...base, [key]: { a: '2' } }))]) {
    f.commit({ 'package.json': text }, true);
    assert.match(check(f.inspect(), 'Tier').evidence, /Ron GO.*dependenc/i, text);
  }
});

test('Spec-Change must be visible, Verification needs a prompted command, fixes reuse R4', () => {
  for (const replacement of ['', 'Spec-Change:', '<!-- Spec-Change: covered -->', '~~~\nSpec-Change: inside\n~~~']) {
    assert.equal(bodyChecks(body.replace('Spec-Change: n/a', replacement))[0].status, 'FAIL');
  }
  assert.equal(bodyChecks(body.replace('$ ', ''))[1].status, 'FAIL');
  assert.equal(bodyChecks(body.replace('# pass 1', 'TODO'))[1].status, 'FAIL');
  assert.equal(bodyChecks(body.replace('$ node --test\n# pass 1', 'unrelated\n$ node --test'))[1].status, 'FAIL');
  assert.equal(bodyChecks(body, 'fix: repair')[1].status, 'FAIL');
  const fix = body + '\nRed-On-Base: PASS\n~~~\n$ node scripts/red-on-base.mjs --test x --expect reason\n' +
    'RED-ON-BASE: PASS base=0123456 head=abcdef0 tests=1\n~~~';
  assert.equal(bodyChecks(fix, 'fix(scope): repair')[1].status, 'PASS');
  assert.equal(bodyChecks(fix.replace('tests=1', 'tests=0'))[1].status, 'FAIL');
});

test('CI requires exact-head Mac Actions evidence and every required context', () => {
  const head = 'a'.repeat(40);
  const evaluate = (nodes, required) => ciCheck(head, { oid: head, nodes, required });
  assert.equal(ciCheck(head, { oid: 'b'.repeat(40), nodes: [run()] }).check.status, 'WARN');
  assert.equal(evaluate([]).check.status, 'WARN');
  assert.equal(evaluate([{ context: mac, state: 'SUCCESS' }]).check.status, 'WARN');
  assert.equal(evaluate([run()], ['missing']).check.status, 'WARN');
  assert.equal(ciCheck(head, { oid: head, nodes: [run()], partial: true }).check.status, 'WARN');
  assert.equal(evaluate([run(), { context: 'extra', state: 'SUCCESS', isRequired: true }]).check.status, 'WARN');
  assert.equal(evaluate([run(null, 126), run('SUCCESS', 124)]).check.status, 'WARN');
  assert.equal(evaluate([{ ...run(null), databaseId: 457 }, run()]).check.status, 'WARN');
  assert.equal(evaluate([run(), run('SUCCESS', 125, hosted, 'check')], ['check']).check.status, 'PASS');
});

test('CI keys jobs by trusted workflow path, name and app', () => {
  const head = 'a'.repeat(40);
  const evaluate = (...nodes) => ciCheck(head, { oid: head, nodes });
  for (const spoof of [
    { ...run(), workflowPath: undefined }, run('SUCCESS', 180, '.github/workflows/other.yml'),
    run('SUCCESS', 180, hosted), { ...run(), checkSuite: { app: { slug: 'other' } } },
    { ...run(), headSha: 'b'.repeat(40) },
  ]) {
    assert.equal(evaluate(spoof).check.status, 'WARN');
    assert.deepEqual(evaluate(spoof).runIds, []);
  }
  const separate = evaluate(run(), run(null, 120, linux, 'check'), run('SUCCESS', 124, hosted, 'check'));
  assert.equal(separate.check.status, 'WARN');
  assert.deepEqual(separate.runIds.sort(), ['120', '123', '124']);
  assert.equal(evaluate(run(), { ...run('FAILURE', 125, linux, 'check (shard 1/2)'), isRequired: false }).check.status, 'FAIL');
  assert.equal(evaluate(run(), run('FAILURE', 125, '.github/workflows/other.yml')).check.status, 'PASS');
  const failed = { head_sha: head, id: 126, path: hosted, conclusion: 'failure' };
  const workflow = (other, changed) => ciCheck(head, { oid: head, nodes: [run()], runs: [other] }, changed);
  assert.equal(workflow(failed).check.status, 'FAIL');
  assert.equal(workflow({ ...failed, head_sha: 'b'.repeat(40) }).check.status, 'PASS');
  assert.equal(workflow(failed, new Set([hosted])).check.status, 'PASS');
  assert.equal(workflow({ ...failed, path: shadow, conclusion: null, status: 'in_progress' }).check.status, 'WARN');
});

test('CI uses the latest run first, then its highest attempt, regardless of response order', () => {
  const head = 'a'.repeat(40);
  const old = { ...run('FAILURE', 99), runAttempt: 9 };
  const failed = { ...run('FAILURE'), runAttempt: 1, databaseId: 500 };
  const green = { ...run(), run_attempt: 2 };
  const runs = [
    { head_sha: head, id: 123, path: shadow, run_attempt: 2, conclusion: 'success' },
    { head_sha: head, id: 99, path: shadow, run_attempt: 9, conclusion: 'failure' },
  ];
  for (const nodes of [[old, failed, green], [green, failed, old]]) {
    const result = ciCheck(head, { oid: head, nodes, runs });
    assert.equal(result.check.status, 'PASS', result.check.evidence);
    assert.match(result.check.evidence, /attempt 1 failed/);
    assert.match(result.check.evidence, /run 99 attempt 9 failed/);
    assert.deepEqual(result.runIds, ['123']);
  }
  const pending = { ...runs[0], run_attempt: 3, conclusion: null };
  assert.equal(ciCheck(head, { oid: head, nodes: [failed, green], runs: [...runs, pending] }).check.status, 'WARN');
  const unrelated = { ...green, workflowPath: hosted, runId: '456' };
  assert.equal(ciCheck(head, { oid: head, nodes: [failed, unrelated] }).check.status, 'FAIL');
});

test('CI fails on any current failure, including an optional job or a workflow without a job', () => {
  const head = 'a'.repeat(40);
  const evaluate = (nodes, runs) => ciCheck(head, { oid: head, nodes, runs }).check;
  const failed = { ...run('FAILURE'), runAttempt: 2 };
  for (const nodes of [[failed, run()], [run(), failed], [failed, { ...run(), runAttempt: 2, databaseId: 500 }]]) {
    assert.equal(evaluate(nodes).status, 'FAIL');
    assert.match(evaluate(nodes).evidence, /ci-shadow.yml.*FAILURE/);
  }
  const shard = { ...run('FAILURE', 125, linux, 'shard'), isRequired: false };
  const retry = { ...shard, runAttempt: 2, conclusion: 'SUCCESS' };
  assert.equal(evaluate([run(), shard, retry]).status, 'PASS');
  assert.equal(evaluate([run(), shard, retry, { ...shard, runAttempt: 2, name: 'another job' }]).status, 'FAIL');
  const current = { head_sha: head, id: 124, path: shadow, run_attempt: 1, conclusion: 'failure' };
  assert.equal(evaluate([run()], [current]).status, 'FAIL');
});

test('added and modified workflows in the PR diff cannot establish CI', t => {
  const f = fixture(t);
  const head = f.commit({ [shadow]: 'changes' });
  const added = f.inspect(head);
  assert.equal(check(added, 'CI').status, 'WARN');
  assert.match(check(added, 'CI').evidence, /PR.*ci-shadow.yml/);
  assert.deepEqual(added.runIds, []);
  f.git('branch', '-f', 'main', 'HEAD');
  f.commit({ [shadow]: 'more changes' });
  assert.equal(check(f.inspect(), 'CI').status, 'WARN');
  f.git('switch', '-qC', 'topic', 'main');
  f.commit({ 'a.md': 'docs' });
  f.advance({ [shadow]: 'other PR' });
  assert.equal(check(f.inspect(), 'CI').status, 'PASS');
});

function actionsData(head) {
  return {
    ['/repos/fixture/app/actions/runs']: { total_count: 1, workflow_runs: [
      { head_sha: head, id: 123, path: shadow, check_suite_id: 44, conclusion: 'success' },
    ] },
    ['/repos/fixture/app/commits/' + head + '/check-runs']: { total_count: 1, check_runs: [
      { head_sha: head, id: 456, check_suite: { id: 44 }, app: { slug: 'github-actions' }, name: mac, conclusion: 'success' },
    ] },
  };
}

test('API adapter reads live PR and paginated owner comments and exact check rollup', async t => {
  const f = fixture(t);
  const head = f.commit({ [auth]: 'current' });
  const { main } = f.context();
  const pr = { state: 'open', base: { ref: 'main', sha: main }, head: { sha: head }, body, title: 'ci: test' };
  const actions = actionsData(head);
  const options = { cwd: f.cwd, number: 7, repository: 'fixture/app', ownerId, token: 'fixture', expectedHead: head };
  const request = async (url, init) => {
    const path = new URL(url).pathname;
    let data;
    if (path.endsWith('/pulls/7')) data = pr;
    else if (actions[path]) {
      assert.ok(url.includes(path.endsWith('check-runs') ? 'filter=all' : 'head_sha=' + head));
      data = actions[path];
    } else if (path.endsWith('/issues/7/comments')) {
      data = url.endsWith('&page=1') ? Array(100).fill(comment(head, 17)) : [comment(head)];
    } else {
      assert.equal(path, '/graphql');
      const { variables, query } = JSON.parse(init.body);
      assert.equal(variables.sha, head);
      assert.match(query, /isRequired\(pullRequestNumber:/);
      const first = !variables.cursor;
      const contexts = {
        pageInfo: { hasNextPage: first, endCursor: 'next' },
        nodes: first ? [run()] : [{ context: 'other', isRequired: false, state: 'SUCCESS' }],
      };
      data = { data: { repository: { object: { oid: head, statusCheckRollup: { contexts } } } } };
    }
    return { ok: true, json: async () => data };
  };
  const ctx = await githubContext(options, request);
  const result = report(ctx, f.cwd);
  assert.equal(check(result, 'GO-SHA binding').status, 'WARN');
  assert.equal(check(result, 'CI').status, 'PASS');
  assert.match(check(result, 'CI').evidence, /ci-shadow.yml.*SUCCESS/);
  const runs = actions['/repos/fixture/app/actions/runs'];
  const jobs = actions['/repos/fixture/app/commits/' + head + '/check-runs'];
  runs.workflow_runs[0].path = '.github/workflows/other.yml';
  assert.equal(check(report(await githubContext(options, request), f.cwd), 'CI').status, 'WARN');
  runs.workflow_runs[0].path = shadow;
  jobs.check_runs.push({ ...jobs.check_runs[0], id: 455, conclusion: 'failure' });
  jobs.total_count++;
  assert.equal(check(report(await githubContext(options, request), f.cwd), 'CI').status, 'FAIL');
  const unavailable = await githubContext(options, (url, init) =>
    url.endsWith('/graphql') ? { ok: false } : request(url, init));
  assert.equal(check(report(unavailable, f.cwd), 'CI').status, 'FAIL');
  jobs.check_runs.pop();
  assert.equal(check(report(await githubContext(options, request), f.cwd), 'CI').status, 'WARN');
  await assert.rejects(githubContext({ ...options, expectedHead: 'd'.repeat(40) }, request), /stale/);
  const denied = await githubContext(options, (url, init) =>
    url.endsWith('/pulls/7') ? request(url, init) : { ok: false });
  const incomplete = report(denied, f.cwd);
  assert.equal(check(incomplete, 'CI').status, 'WARN');
  assert.equal(check(incomplete, 'GO-SHA binding').status, 'WARN');
});

test('Actions attempt data clears a Mac failure only after a green retry and preserves the failed step', async t => {
  const f = fixture(t);
  const head = f.commit({ [auth]: 'current' });
  const actions = actionsData(head);
  const [workflow] = actions['/repos/fixture/app/actions/runs'].workflow_runs;
  workflow.run_attempt = 2;
  const checks = actions['/repos/fixture/app/commits/' + head + '/check-runs'];
  checks.check_runs.push({ ...checks.check_runs[0], id: 455, conclusion: 'failure' });
  checks.total_count++;
  const jobs = checks.check_runs.map(({ id, head_sha, name, conclusion }, i) => ({
    id, head_sha, name, conclusion, run_id: 123, run_attempt: 2 - i,
    steps: i ? [{ name: 'unit tests', conclusion: 'timed_out' }] : [],
  }));
  const data = {
    ...actions,
    '/repos/fixture/app/actions/runs/123/jobs': { total_count: jobs.length, jobs },
    '/repos/fixture/app/pulls/7': { state: 'open', base: { ref: 'main' }, head: { sha: head },
      user: { id: 17 }, body: body + '\nGO-REF: hub#11' },
    '/repos/fixture/app/issues/7/comments': [comment(head)],
    '/graphql': { data: { repository: { object: { oid: head } } } },
  };
  const readContext = () => githubContext({
    cwd: f.cwd, number: 7, repository: 'fixture/app', ownerId, token: 'fixture', expectedHead: head,
  }, async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/jobs')) assert.equal(searchParams.get('filter'), 'all');
    return { ok: !!data[pathname], json: async () => data[pathname] };
  });
  const inspect = async () => report(await readContext(), f.cwd);
  const green = await inspect();
  assert.equal(check(green, 'CI').status, 'PASS');
  assert.match(check(green, 'CI').evidence, /attempt 1 failed: step-timeout unit tests/);
  assert.equal(check(green, 'GO-SHA binding').status, 'WARN');
  assert.doesNotMatch(check(green, 'GO-SHA binding').evidence, /hub#11/);
  const runs = data['/repos/fixture/app/actions/runs'];
  runs.workflow_runs.push({ ...workflow, id: 124, path: hosted, check_suite_id: 45 });
  runs.total_count++;
  // Missing retry data matters only for a workflow that the PR can use.
  const { ci } = await readContext();
  assert.equal(ciCheck(head, ci).check.status, 'WARN');
  assert.equal(ciCheck(head, ci, new Set([hosted])).check.status, 'PASS');
  runs.workflow_runs.pop();
  runs.total_count--;
  data['/repos/fixture/app/pulls/7'].user.id = ownerId;
  jobs[0].conclusion = checks.check_runs[0].conclusion = workflow.conclusion = 'failure';
  const red = await inspect();
  assert.equal(check(red, 'CI').status, 'FAIL');
  assert.equal(check(red, 'GO-SHA binding').status, 'FAIL');
  assert.match(check(red, 'GO-SHA binding').evidence, /hub#11/);
});

test('a FAIL is informational and the CLI never prints input text or unsafe Markdown', t => {
  const f = fixture(t);
  f.commit({ 'src/server/auth|\x60\nspoof.ts': 'private source' });
  f.write('pr.json', JSON.stringify(f.context(null, { body: 'private prose' })));
  const text = execFileSync(process.execPath, [script, '--fixture', 'pr.json'], { cwd: f.cwd, encoding: 'utf8' });
  assert.match(text, /GO-SHA binding \| FAIL/);
  assert.match(text, /Spec-Change \| FAIL/);
  assert.doesNotMatch(text, /private source|private prose|\nspoof|auth\|/);
});

test('comment and Mac-completion receipts keep the PR head and follow fetched main across runs', t => {
  const f = fixture(t);
  const head = f.commit({ [auth]: 'test' });
  const main = f.git('rev-parse', 'main');
  f.git('switch', '-q', 'main');
  f.git('update-ref', 'refs/remotes/origin/main', main);
  f.write('event.json', JSON.stringify({ repository: { owner: { id: ownerId } }, issue: { number: 7 } }));
  const responses = {
    ...actionsData(head),
    '/repos/fixture/app/pulls/7': { state: 'open', base: { ref: 'main', sha: main }, head: { sha: head }, body },
    '/repos/fixture/app/issues/7/comments': [comment(head)],
    '/graphql': { data: { repository: { object: {
      oid: head, statusCheckRollup: { contexts: { nodes: [run()], pageInfo: { hasNextPage: false } } },
    } } } },
  };
  f.write('offline-api.mjs', 'const responses = ' + JSON.stringify(responses) + ';\n' +
    'globalThis.fetch = async url => ({ ok: true, json: async () => responses[new URL(url).pathname] });\n');
  const readReceipt = () => {
    execFileSync(process.execPath, ['--import', './offline-api.mjs', script, '--github', 'receipt.md'], {
      cwd: f.cwd, env: { PATH: process.env.PATH, PR_NUMBER: '7', GITHUB_REPOSITORY: 'fixture/app',
        GITHUB_EVENT_PATH: 'event.json', GITHUB_TOKEN: 'fixture' },
    });
    return readFileSync(join(f.cwd, 'receipt.md'), 'utf8');
  };
  const md = readReceipt();
  assert.match(md, /GO-SHA binding \| WARN/);
  assert.match(md, /CI \| PASS/);
  assert.ok(md.includes(head) && md.includes(main));
  const next = f.commit({ 'main-only.md': 'new main' });
  f.git('update-ref', 'refs/remotes/origin/main', next);
  f.write('event.json', JSON.stringify({ repository: { owner: { id: ownerId } }, workflow_run: { head_sha: head } }));
  const moved = readReceipt();
  assert.ok(moved.includes(head) && moved.includes(next));
  assert.match(moved, /Merge tree \| WARN.*main-only.md/);
});

test('Actions CLI catches errors, exits zero and leaves a sanitized WARN receipt', t => {
  const f = fixture(t);
  const head = f.commit({ 'docs.md': 'test' });
  f.write('event.json', JSON.stringify({ repository: { owner: { id: ownerId } }, workflow_run: { head_sha: head } }));
  f.write('offline.mjs', 'globalThis.fetch = async () => { throw Error("private exception"); };');
  const out = execFileSync(process.execPath, ['--import', './offline.mjs', script, '--github', 'warn.md'], {
    cwd: f.cwd, encoding: 'utf8', env: { PATH: process.env.PATH, PR_NUMBER: '7', GITHUB_REPOSITORY: 'fixture/app',
      GITHUB_EVENT_PATH: 'event.json', GITHUB_TOKEN: 'fixture' },
  });
  const md = readFileSync(join(f.cwd, 'warn.md'), 'utf8');
  assert.match(md, /PR #7/);
  assert.match(md, /WARN/);
  assert.ok(md.includes(head));
  assert.doesNotMatch(md + out, /private exception|fixture/);
});

const workflow = parseYaml(readFileSync(new URL('../.github/workflows/merge-check.yml', import.meta.url), 'utf8'));
const job = workflow.jobs.report;

test('the report job gates PR comments by owner ID before entering per-PR concurrency', () => {
  assert.ok(job.if.replace(/\s+/g, ' ').includes(
    "(github.event_name == 'issue_comment' && github.event.issue.pull_request && " +
    'github.event.comment.user.id > 0 && github.event.comment.user.id == github.event.repository.owner.id)'));
  assert.doesNotMatch(job.if, /GO-REF|comment\.body|changes\.body/);
});

test('workflow keeps trusted read-only reporting and cancels stale runs per PR across events', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['issue_comment', 'pull_request', 'workflow_run']);
  assert.deepEqual(workflow.on.pull_request.branches, ['main']);
  assert.deepEqual(job.concurrency, { group: 'merge-check-' + job.env.PR_NUMBER, 'cancel-in-progress': true });
  assert.equal(job.env.PR_NUMBER,
    '${{ github.event.pull_request.number || github.event.issue.number || github.event.workflow_run.pull_requests[0].number }}');
  assert.equal(job['runs-on'], 'ubuntu-latest');
  assert.deepEqual(workflow.permissions, {
    contents: 'read', 'pull-requests': 'read', checks: 'read', statuses: 'read', actions: 'read',
  });
  assert.equal(job.permissions, undefined);
  assert.deepEqual(job.steps.filter(s => s.uses).map(s => s.uses), ['actions/checkout@v4', 'actions/upload-artifact@v4']);
  assert.deepEqual(job.steps[0].with, { ref: 'main', 'fetch-depth': 0, 'persist-credentials': false });
  assert.match(job.steps[1].run, /\[\[ "\$PR_NUMBER" =~ \^\[1-9\]\[0-9\]\*\$ \]\]/);
  for (const step of job.steps.filter(s => s.run)) assert.doesNotMatch(step.run, /\$\{\{|secrets\./);
});

test('real workflow shell survives a missing or throwing main reporter and publishes the same head WARN twice', t => {
  const f = fixture(t);
  const head = f.commit({ 'scripts/merge-check.mjs': 'throw Error("must not run the PR script");' });
  f.git('update-ref', 'refs/pull/7/head', head);
  f.git('switch', '-q', 'main');
  f.git('remote', 'add', 'origin', '.');
  const env = {
    PATH: process.env.PATH, HOME: f.cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    PR_NUMBER: '7', RUNNER_TEMP: f.cwd, GITHUB_ENV: join(f.cwd, 'env'), GITHUB_STEP_SUMMARY: join(f.cwd, 'summary'),
  };
  const shell = (step, extra) => execFileSync('bash', ['-eo', 'pipefail', '-c', step.run], {
    cwd: f.cwd, env: { ...env, ...extra }, stdio: 'pipe',
  });
  const [, build, publish, upload] = job.steps;
  assert.equal(upload.with.path, '${{ runner.temp }}/merge-report/');
  for (const installed of [false, true]) {
    if (installed) f.write('scripts/merge-check.mjs', 'throw Error("unavailable");');
    f.write('env', '');
    f.write('summary', '');
    shell(build);
    assert.equal(readFileSync(env.GITHUB_ENV, 'utf8').trim(), 'MERGE_CHECK_HEAD=' + head);
    shell(publish, { MERGE_CHECK_HEAD: head });
    const md = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.equal(md, readFileSync(join(f.cwd, 'merge-report/merge-check-' + head + '.md'), 'utf8'));
    assert.ok(md.includes(head) && md.includes('WARN') && md.includes('PR #7'));
    assert.equal(f.git('rev-parse', 'HEAD'), f.git('rev-parse', 'main'));
  }
});
