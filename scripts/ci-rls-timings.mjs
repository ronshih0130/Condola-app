#!/usr/bin/env node
// Rebuild ci/rls-timings.json from hosted job logs:
//   gh api repos/<repo>/actions/jobs/<job id>/logs > <dir>/<run id>.<job id>.log   (every DB job of a few green runs)
//   node scripts/ci-rls-timings.mjs <dir> > ci/rls-timings.json
// A segment's log gives one time for all its files, so each file gets an equal share.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) throw new Error('Usage: node scripts/ci-rls-timings.mjs <log directory>');
const samples = new Map();
const runs = new Set();
for (const name of readdirSync(dir).filter(n => /^\d+\.\d+\.log$/.test(n))) {
  let open;
  for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
    const [, at, text] = /^\uFEFF?(\S+Z) (.*)$/.exec(line) ?? [];
    if (!text) continue;
    const command = /^##\[group\]segment \d+: (.*)$/.exec(text)?.[1];
    if (command) open = { from: Date.parse(at), files: command.split(' ').filter(t => /\.test\.tsx?$/.test(t)) };
    else if (open && text.startsWith('##[endgroup]')) {
      const share = (Date.parse(at) - open.from) / 1000 / open.files.length;
      for (const file of open.files) samples.set(file, [...(samples.get(file) ?? []), share]);
      runs.add(Number(name.split('.')[0]));
      open = undefined;
    }
  }
}
const median = v => v.sort((a, b) => a - b)[v.length >> 1];
const seconds = Object.fromEntries([...samples].sort(([a], [b]) => a < b ? -1 : 1).map(([file, v]) => [file, Number(median(v).toFixed(1))]));
console.log(JSON.stringify({ runs: [...runs].sort(), seconds }, null, 1));
