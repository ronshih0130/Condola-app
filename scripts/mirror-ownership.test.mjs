import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('mirror ownership accepts only the fresh exact host and supervising session', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'condola-mirror-owner-'));
  const file = path.join(dir, 'status');
  const session = '3099AC86-6AF0-4681-9944-304E930BFDC2';
  const good = `[repo] effective=ACTIVE observed_at=2026-10-29T19:00:00-0700 PT (America/Los_Angeles)\nresource=repo\nstate=ACTIVE\nhost=owned-host\nsession_uuid=${session}\n`;
  const check = (text, host = 'owned-host', id = session) => {
    writeFileSync(file, text);
    try { execFileSync('python3', ['scripts/check-mirror-ownership.py', file, host, id], {stdio:'pipe'}); return true; }
    catch { return false; }
  };
  try {
    assert.equal(check(good), true);
    for (const text of [
      good.replace('effective=ACTIVE','effective=SUSPECT'),
      good.replace('state=ACTIVE','state=RELEASED'),
      good.replace('resource=repo','resource=staging'),
      good.replace('host=owned-host','host=other-host'),
      good + 'state=ACTIVE\n',
      good + '[prod] effective=ACTIVE\nresource=prod\n',
      good.replace(/^.*\n/,''),
      'resource=repo state=ACTIVE host=owned-host\n',
    ]) assert.equal(check(text), false);
    assert.equal(check(good, 'other-host'), false);
    assert.equal(check(good, 'owned-host', session.replace('3099','4099')), false);
    assert.equal(check(good, 'owned-host', ''), false);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('mirror compares the claim label, never the system hostname (public ops-lock record)', () => {
  const src = readFileSync('scripts/mirror-github.sh', 'utf8');
  assert.doesNotMatch(src, /\$\(hostname\)|`hostname`|\bid -un\b/);
  assert.match(src, /check_lock\(\) \{\s+local LC_ALL=C/);
  assert.match(src, /check-mirror-ownership\.py" \\\n\s+"\$tmp\/status" "\$CLAIM_HOST_LABEL"/);
  assert.match(src, /\^\[a-z0-9-\]\{3,32\}\$/);
});

test('mirror check_lock passes the public label and rejects missing or invalid labels before the checker', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'condola-check-lock-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  mkdirSync(path.join(dir, 'scripts'));
  const argv = path.join(dir, 'argv');
  // Stub git accepts only root discovery. The checker exits before any mirror operation.
  writeFileSync(path.join(dir, 'git'), '#!/bin/bash\n[[ "$*" == "rev-parse --show-toplevel" ]] || exit 2\npwd\n', {mode:0o700});
  writeFileSync(path.join(dir, 'hostname'), '#!/bin/bash\necho private-vm-name\n', {mode:0o700});
  writeFileSync(path.join(dir, 'scripts/claim.sh'), '[[ "$1" == status && "$CLAIM_RESOURCE" == repo ]] || exit 1\necho "[repo] effective=ACTIVE"\n');
  writeFileSync(path.join(dir, 'scripts/check-mirror-ownership.py'), `
import json, pathlib, sys
pathlib.Path('argv').write_text(json.dumps(sys.argv[1:]))
assert pathlib.Path(sys.argv[1]).read_text().strip() == '[repo] effective=ACTIVE'
sys.exit(42)
`);
  const run = label => spawnSync('bash', [path.resolve('scripts/mirror-github.sh'), '--dry-run'], {
    cwd:dir, encoding:'utf8',
    env:{PATH:`${dir}:${process.env.PATH}`, HOME:dir, TMPDIR:dir, CONDOLA_SESSION_ID:'test-session', CLAIM_HOST_LABEL:label},
  });
  for (const label of [undefined, 'ABc', 'ab', 'a_b', 'ééé', 'x'.repeat(33)]) {
    const result = run(label);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /CLAIM_HOST_LABEL/);
    assert.equal(existsSync(argv), false);
  }
  const result = run('mac-a');
  assert.equal(result.status, 42, result.stderr);
  const args = JSON.parse(readFileSync(argv, 'utf8'));
  assert.deepEqual(args.slice(1), ['mac-a', 'test-session']);
  assert.doesNotMatch(args.join(' '), /private-vm-name/);
});
