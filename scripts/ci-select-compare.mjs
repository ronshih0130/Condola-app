import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

// No arbitrary log text or Markdown in artifacts, summaries or issue bodies.
export function safePath(file) {
  if (file === 'scripts/check-function-privileges.sh') return true;
  return typeof file === 'string' && file.length < 300 && !file.includes('..') &&
    /^(?:src|scripts|e2e)\/[\w./[\]-]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
}

export const ansi = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
export function failureLine(line) {
  const clean = line.replace(ansi, '');
  const footer = /^# test-file (\S+) (?:TIMEOUT|exit=(?!0\b))/.exec(clean);
  if (footer && safePath(footer[1])) return footer[1];
  // Playwright's `line` reporter prints "[1/8] [chromium] › file" when a test starts, so that isn't a failure. A failure has its number: "1) [chromium] › file".
  if (!/^\s*(?:location:|not ok |✖ |× |\d+\) )/.test(clean)) return;
  const file = clean.match(/(?:^|[\s/'"])((?:src|scripts|e2e)\/[\w./[\]-]+\.(?:test|spec)\.[cm]?[jt]sx?)(?=[:'"\s]|$)/)?.[1];
  if (safePath(file)) return file;
}

export function compare(selection, failures) {
  const { escalate, unit, rls } = selection;
  if (typeof escalate !== 'boolean' || !Array.isArray(unit) || !Array.isArray(rls)) throw Error('Invalid selection');
  const selected = new Set([...unit, ...rls]);
  const misses = escalate ? [] : [...new Set(failures.filter(f => safePath(f) && !selected.has(f)))].sort();
  return { escalated: escalate, unit: unit.length, rls: rls.length, misses };
}

async function collect() {
  const failures = new Set();
  for await (const line of createInterface({ input: process.stdin })) {
    const file = failureLine(line);
    if (file) failures.add(file);
  }
  if (safePath(process.argv[3])) failures.add(process.argv[3]);
  const pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH)).pull_request;
  const data = { pr: pr.number, base: pr.base.sha, full: pr.labels.some(l => l.name.toLowerCase() === 'full-ci'), files: [...failures] };
  appendFileSync(join(process.env.RUNNER_TEMP, 'failures.jsonl'), JSON.stringify(data) + '\n');
}

function api(path) {
  return execFileSync('gh', ['api', 'repos/' + process.env.GITHUB_REPOSITORY + '/actions/' + path],
    { stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, maxBuffer: 2 ** 20 });
}

// Never unpack untrusted artifact paths into the workspace. Only stream a
// fixed member as bounded data, and never load modules from the artifact.
function member(artifact, name) {
  if (!Number.isSafeInteger(artifact.id) || artifact.size_in_bytes > 2 ** 20) throw Error('Invalid artifact');
  const temp = mkdtempSync(join(tmpdir(), 'compare-'));
  try {
    const zip = join(temp, 'artifact.zip');
    writeFileSync(zip, api('artifacts/' + artifact.id + '/zip'));
    return execFileSync('unzip', ['-p', zip, name], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 2 ** 20, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin' },
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function report(run, list, read, pause) {
  const linux = run.path?.endsWith('ci-shadow-linux.yml');
  const suffix = linux ? '[1-6]' : 'hosted';
  const receipts = list(`runs/${run.id}/artifacts?per_page=100`)
    .filter(a => new RegExp(`^failures-${run.run_attempt}-${suffix}$`).test(a.name));
  const data = receipts.flatMap(a => read(a, 'failures.jsonl').trim().split('\n').map(line => JSON.parse(line)));
  const { pr, base, full } = data[0] ?? {};
  if (!Number.isSafeInteger(pr) || typeof base !== 'string' || !/^[a-f0-9]{40}$/.test(base) || typeof full !== 'boolean'
      || data.some(d => d.pr !== pr || d.base !== base || d.full !== full || !Array.isArray(d.files))) {
    throw Error('Missing or inconsistent coverage');
  }
  if (run.pull_requests?.length && !run.pull_requests.some(p => p.number === pr)) throw Error('Wrong PR');
  // Another workflow on this SHA could publish a matching selection-* artifact
  // and skew the counts. This is acceptable only while the summary is advisory
  // and no merge decision consumes it.
  const name = `selection-${pr}-${base}-${run.head_sha}-${full}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = list('artifacts?name=' + name).find(a => a.name === name &&
      a.workflow_run?.head_sha === run.head_sha && !a.expired);
    if (found) {
      const failures = data.flatMap(d => d.files);
      const result = compare(JSON.parse(read(found, 'selection.json')), failures);
      return { pr, ...result, receipts: receipts.length, failures: new Set(failures.filter(safePath)).size,
        incomplete: receipts.length !== (linux ? 6 : 1)
          || (run.conclusion !== 'success' && !failures.length) };
    }
    if (attempt < 4) await pause(15000);
  }
  return { pr, incomplete: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'collect') await collect();
  else if (process.argv[2] === 'summary') {
    const { workflow_run: run, workflow } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH));
    run.path ??= workflow?.path;
    let result;
    try {
      result = await report(run, path => JSON.parse(api(path)).artifacts, member,
        ms => new Promise(resolve => setTimeout(resolve, ms)));
    } catch {
      result = { pr: run.pull_requests?.[0]?.number ?? null, incomplete: true };
    }
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, '```json\n' + JSON.stringify(result) + '\n```\n');
  } else {
    const [selection, failures] = process.argv.slice(2).map(file => JSON.parse(readFileSync(file)));
    console.log(JSON.stringify(compare(selection, failures)));
  }
}
