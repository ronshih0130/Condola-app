import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';

const migrationName = '20200101000000_p87_fixture.sql';
const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const env = process.env;
const passfile = env.PGPASSFILE;
const hasPassfile = passfile && fs.existsSync(passfile);
fs.appendFileSync(env.PSQL_ARGV_LOG, JSON.stringify({
  argv: process.argv.slice(2),
  connection: [env.PGHOST, env.PGPORT, env.PGUSER, env.PGDATABASE, env.PGSSLMODE],
  passwordEnv: 'PGPASSWORD' in env,
  urlEnv: 'DATABASE_URL' in env,
  passfile,
  mode: hasPassfile ? fs.statSync(passfile).mode & 0o777 : null,
  passfileHash: hasPassfile
    ? createHash('sha256').update(fs.readFileSync(passfile)).digest('hex')
    : null,
}) + '\\n', { mode: 0o600 });
// In particular, the -tA lookup prints no rows so an apply follows.
`;

const fixtures = [
  {
    label: 'plain password and explicit port',
    scheme: 'postgres',
    user: 'fixture-user',
    rawPassword: 'fixture-pass',
    address: '127.0.0.1:5432',
    host: '127.0.0.1',
    database: 'db',
  },
  {
    label: 'encoded credentials and IPv6 with a default port',
    scheme: 'postgresql',
    user: 'fixture:user',
    rawPassword: 'p%40ss%3A%5C',
    address: '[::1]',
    host: '::1',
    database: 'fixture:db',
  },
];

for (const fixture of fixtures) {
  test(`db-migrate keeps credentials off psql argv: ${fixture.label}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'db-migrate-argv-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const bin = join(root, 'bin');
    const scripts = join(root, 'scripts');
    const migrations = join(root, 'supabase', 'migrations');
    const scratch = join(root, 'tmp');
    for (const path of [bin, scripts, migrations, scratch]) {
      mkdirSync(path, { recursive: true });
    }

    const script = join(scripts, 'db-migrate.sh');
    copyFileSync(new URL('./db-migrate.sh', import.meta.url), script);
    writeFileSync(join(migrations, migrationName), '-- P87 test fixture\n');
    writeFileSync(join(bin, 'psql'), stub, { mode: 0o700 });

    const log = join(root, 'psql-argv.jsonl');
    const decodedPassword = decodeURIComponent(fixture.rawPassword);
    const url = [
      fixture.scheme, '://', encodeURIComponent(fixture.user), ':', fixture.rawPassword,
      '@', fixture.address, '/', encodeURIComponent(fixture.database), '?sslmode=require',
    ].join('');
    const env = { ...process.env };
    for (const key of ['BASH_ENV', 'ENV', 'PGPASSFILE', 'PGPASSWORD']) {
      delete env[key];
    }
    const result = spawnSync('bash', [script], {
      cwd: root,
      env: {
        ...env,
        PATH: [bin, dirname(process.execPath), env.PATH].join(delimiter),
        TMPDIR: scratch,
        PSQL_ARGV_LOG: log,
        DATABASE_URL: url,
      },
      timeout: 10_000,
    });

    // Do not show child output, logged argv, or password-bearing values on failure.
    assert.equal(result.status, 0, 'db-migrate did not exit successfully with stub psql');
    assert.ok(existsSync(log), 'psql stub was never invoked');
    const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.ok(calls.length > 0, 'psql stub was never invoked');

    const credentialedUrl = /postgres(?:ql)?:\/\/[^:/?#@\s]+:[^/?#@\s]*@/i;
    const credentialInArgv = calls.some(({ argv }) => argv.some((arg) =>
      credentialedUrl.test(arg)
      || arg.includes(fixture.rawPassword)
      || arg.includes(decodedPassword)));
    assert.ok(!credentialInArgv, 'credentialed postgres URL or password in psql argv');

    assert.equal(calls.length, 4, 'expected create, lookup, apply, and record calls');
    assert.ok(calls[1].argv.includes('-tA'), 'expected the applied-migration lookup');
    assert.ok(calls[2].argv.includes('-f'), 'expected the migration apply');

    const escape = (value) => value.replace(/[\\:]/g, (char) => '\\' + char);
    const expectedRecord = [fixture.host, '5432', fixture.database, fixture.user, decodedPassword]
      .map(escape).join(':') + '\n';
    const expectedHash = createHash('sha256').update(expectedRecord).digest('hex');
    const connection = [fixture.host, '5432', fixture.user, fixture.database, 'require'];
    for (const call of calls) {
      assert.ok(call.connection.every((value, index) => value === connection[index]),
        'psql did not receive the expected libpq connection settings');
      assert.ok(!call.passwordEnv && !call.urlEnv, 'psql received a credential environment variable');
      assert.ok(call.passfile && dirname(call.passfile) === scratch,
        'psql did not receive a temporary passfile under TMPDIR');
      assert.equal(call.mode, 0o600, 'passfile was not mode 600');
      assert.ok(call.passfileHash === expectedHash, 'passfile record was not encoded correctly');
      assert.ok(!existsSync(call.passfile), 'temporary passfile survived script exit');
    }
  });
}
