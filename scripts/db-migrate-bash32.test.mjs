import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// LPQ-59: macOS /bin/bash 3.2 cannot parse a here-document that is opened
// inside a process substitution (`< <(cmd <<'JS' … JS)`); it fails with
// "ambiguous redirect" before psql runs. The Mac runs this script and its
// test with that bash, so the parser program must be read outside any <( ).
const script = readFileSync(new URL('./db-migrate.sh', import.meta.url), 'utf8');

test('db-migrate.sh opens no here-document inside a process substitution (bash 3.2)', () => {
  const offending = script.split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => /<\(.*<<-?\s*['"]?[A-Za-z_]/.test(line));
  assert.deepEqual(offending.map(({ n }) => n), [], 'here-document opened inside <( … ) at these lines');
});

test('db-migrate.sh still feeds the URL parser to node on stdin, not argv', () => {
  assert.match(script, /IFS= read -r -d '' parse_url_js <<'JS'/);
  assert.match(script, /printf '%s' "\$\{parse_url_js\}" \| node --input-type=commonjs - /);
  assert.doesNotMatch(script, /node[^\n]*\s-e\s/, 'the parser must not be passed on argv');
});
