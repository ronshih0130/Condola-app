#!/usr/bin/env node
// D1: preserve package.json as the sole RLS inventory (including repetitions).
// Dependency audit: the older b021-base suites include shared-db tests (auth
// and property-owner resetAndSeed; rls, signup, expenses, etc. use the source
// directly). Other shared-db suites occur before and after that expansion.
// Keep ALL such files on one cluster, in their original invocation order.
// b027-denial-inventory explicitly reseeds its private clone because earlier
// suites mutate the template. cloneTestDatabase and explicit CREATE DATABASE
// fixtures own their database; those suites may run on other clusters. DR-1
// creates/drops a private clone per test, including committed tx/svc writes. Files
// statement-preview mixes one private clone with direct shared-db tests. Files
// with no recognized private-db setup default conservatively to the shared
// group (including source-only checks). Repeated files are indivisible too.
// This grouping is regex-based, not a semantic dependency analysis. For a new
// file that also accesses shared condola, explicitly add it to the shared
// exception in dependencyKey (like statement-preview) and the grouping test.
// Keep original invocation boundaries: node --test sorts/deduplicates file
// arguments and prefixes without --test-concurrency=1 can run concurrently.
// Combining across original && boundaries would reorder shared state, drop
// repetitions or introduce concurrency. Within each original batch, selected
// consecutive units with identical prefixes are invoked together.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const filePattern = /^(?:src|scripts)\/[\w./-]+\.test\.(?:tsx?|mjs)$/;
const RESERVED_PORTS = [5432, 55432];
const LIBPQ_OVERRIDES = new Set(['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGSERVICE', 'PGSERVICEFILE',
  'PGOPTIONS', 'PGDATABASE', 'PGUSER', 'PGPASSWORD']);
const prefixes = [
  ['tsx', '--test'],
  ['tsx', '--test', '--test-concurrency=1'],
  ['node', '--import', 'tsx', '--test', '--test-concurrency=1'],
];

export function parseScripts(scripts) {
  const units = [];
  let batch = 0;
  function expand(name, stack = []) {
    if (stack.includes(name) || typeof scripts[name] !== 'string') throw new Error(`Invalid RLS script: ${name}`);
    for (const command of scripts[name].split('&&')) {
      const words = command.trim().split(/\s+/);
      if (words.join(' ') === 'npm run test:rls:b021-base') {
        expand('test:rls:b021-base', [...stack, name]);
        continue;
      }
      const first = words.findIndex(word => filePattern.test(word));
      const prefix = words.slice(0, first);
      if (first < 1 || !prefixes.some(allowed => allowed.join(' ') === prefix.join(' ')) ||
          !words.slice(first).every(word => filePattern.test(word))) {
        throw new Error(`Unsupported RLS command in ${name}, batch ${batch}`);
      }
      for (const file of words.slice(first)) units.push({ file, prefix, batch, index: units.length });
      batch++;
    }
  }
  expand('test:rls');
  return units;
}

// A clone helper call or an explicitly created database fixture is evidence
// of private setup, not just an import of the helper. Unknown files are kept
// with shared-state files until their setup is understood.
export function dependencyKey(file, source) {
  if (file === 'src/server/statement-preview.integration.test.ts') return 'shared-condola';
  if (/\bawait\s+cloneTestDatabase\s*\(/.test(source) || /\bawait\b[^;\n]*\bCREATE DATABASE\b/i.test(source)) return file;
  return 'shared-condola';
}

export function countShards(raw = '1') {
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 40104) throw new Error('RLS_SHARDS must be a positive integer within the disposable port range');
  return Number(raw);
}

export function assignShards(units, n, { durations, key = unit => unit.file } = {}) {
  if (durations !== undefined && (!durations || typeof durations !== 'object' || Array.isArray(durations))) throw new Error('Invalid RLS durations');
  const known = Object.values(durations ?? {});
  if (known.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) throw new Error('Invalid RLS durations');
  known.sort((a, b) => a - b);
  const median = known.length ? (known[Math.floor((known.length - 1) / 2)] + known[Math.floor(known.length / 2)]) / 2 : 1;
  const groups = new Map();
  for (const unit of units) {
    const groupKey = key(unit);
    if (!groups.has(groupKey)) groups.set(groupKey, { units: [], seconds: 0 });
    const group = groups.get(groupKey);
    group.units.push(unit);
    group.seconds += (durations && Object.hasOwn(durations, unit.file) ? durations[unit.file] : median);
  }
  const shards = Array.from({ length: n }, () => ({ units: [], seconds: 0 }));
  const ordered = [...groups.values()];
  function add(shard, group) {
    shard.units.push(...group.units);
    shard.seconds += group.seconds;
  }
  if (durations !== undefined) {
    // Stable longest-first bin packing with deterministic lowest-index ties.
    for (const group of ordered.sort((a, b) => b.seconds - a.seconds)) {
      const shard = shards.reduce((best, candidate) => candidate.seconds < best.seconds || (candidate.seconds === best.seconds && candidate.units.length < best.units.length) ? candidate : best);
      add(shard, group);
    }
  } else {
    // Contiguous balanced blocks of atomic groups, ordered by first occurrence.
    // Noncontiguous group members (shared/repeated files) travel together.
    let remaining = units.length, cursor = 0;
    for (let k = 0; k < n && cursor < ordered.length; k++) {
      const target = remaining / (n - k);
      const shard = shards[k];
      do {
        add(shard, ordered[cursor++]);
        const next = ordered[cursor];
        if (!next || k === n - 1) continue;
        if (ordered.length - cursor <= n - k - 1 ||
            Math.abs(shard.units.length - target) <= Math.abs(shard.units.length + next.units.length - target)) break;
      } while (cursor < ordered.length);
      remaining -= shard.units.length;
    }
  }
  for (const shard of shards) shard.units.sort((a, b) => a.index - b.index);
  return shards;
}

export function batches(units) {
  const result = [];
  for (const unit of units) {
    const last = result.at(-1);
    if (last?.batch === unit.batch) last.files.push(unit.file);
    else result.push({ batch: unit.batch, prefix: unit.prefix, files: [unit.file] });
  }
  return result;
}

function shardUrls(n, env) {
  const urls = Array.from({ length: n }, (_, k) =>
    env[`DATABASE_URL_SHARD_${k}`] ?? (n === 1 ? env.DATABASE_URL : undefined));
  if (urls.some(url => !url)) throw new Error('Missing disposable shard DATABASE_URL');
  const portBase = Number(env.RLS_PORT_BASE ?? 25432);
  if (!Number.isSafeInteger(portBase) || portBase < 1024 || portBase > 60000 ||
      portBase + n - 1 > 65535) throw new Error('RLS_PORT_BASE or shard port range out of range');
  if (RESERVED_PORTS.some(port => port >= portBase && port < portBase + n)) {
    throw new Error('Disposable shard port range includes a reserved port');
  }
  // Fail closed before any spawn, including single-shard runs; distinct URLs
  // are not enough if they name different databases on the same cluster.
  for (let k = 0; k < n; k++) {
    let url;
    try { url = new URL(urls[k]); } catch { throw new Error(`Invalid shard ${k} URL`); }
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' ||
        Number(url.port) !== portBase + k || url.pathname !== '/condola' || url.search || url.hash) {
      throw new Error(`Shard ${k} URL must target its own disposable cluster`);
    }
  }
  if (env.CONDOLA_RLS_DISPOSABLE !== 'YES') throw new Error('Disposable RLS environment required');
  return urls;
}

export async function runShards(shards, {
  env = process.env, spawnImpl = spawn, signals = process,
  killGroup = (pid, signal) => process.kill(-pid, signal),
  log = block => process.stdout.write(block + '\n'), now = Date.now,
} = {}) {
  const urls = shardUrls(shards.length, env);
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !/^DATABASE_URL_SHARD_\d+$/.test(name) && !LIBPQ_OVERRIDES.has(name)));
  const active = new Set();
  let interrupted = null;
  let escalation;
  function terminate(signal) {
    if (interrupted) return;
    interrupted = signal;
    for (const pid of active) send(pid, signal);
    escalation = setTimeout(() => {
      for (const pid of active) send(pid, 'SIGKILL');
    }, 5000);
    escalation.unref();
  }
  function send(pid, signal) {
    try { killGroup(pid, signal); } catch (error) {
      if (error.code !== 'ESRCH') log(`# rls-shards: could not signal process group (${signal})`);
    }
  }
  const onInt = () => terminate('SIGINT');
  const onTerm = () => terminate('SIGTERM');
  signals.on('SIGINT', onInt);
  signals.on('SIGTERM', onTerm);
  const signalExit = signal => signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1;

  function runBatch(batch, url, output) {
    return new Promise(resolve => {
      let child;
      try {
        child = spawnImpl(batch.prefix[0], [...batch.prefix.slice(1), ...batch.files], {
          env: { ...childEnv, DATABASE_URL: url }, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        output.push('Could not start RLS test invocation\n');
        resolve(127);
        return;
      }
      if (child.pid) {
        active.add(child.pid);
        if (interrupted) send(child.pid, interrupted);
      }
      for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => output.push(String(chunk)));
      child.on('error', () => output.push('Could not start RLS test invocation\n'));
      // close (not exit) means all captured stdout/stderr has drained.
      child.once('close', (code, signal) => {
        if (child.pid) {
          // A cancelled group can outlive its leader (e.g. a grandchild
          // closed its pipes). Ensure residual members cannot escape.
          if (interrupted) send(child.pid, 'SIGKILL');
          active.delete(child.pid);
        }
        resolve(signal ? signalExit(signal) : code ?? 127);
      });
    });
  }

  try {
    const results = await Promise.all(shards.map(async (shard, k) => {
      const started = now();
      const output = [];
      const failures = [];
      let files = 0, code = 0;
      for (const batch of batches(shard.units)) {
        if (interrupted) break;
        const from = output.length;
        const exit = await runBatch(batch, urls[k], output);
        files += batch.files.length;
        if (exit) {
          // Node's TAP reports failed file-level subtests. If unavailable,
          // name the failed invocation's candidates, not a guessed exact file.
          const emitted = output.slice(from).join('');
          const exact = batch.files.filter(file => emitted.split('\n').some(line => /^not ok /.test(line) && line.includes(file)));
          failures.push({ files: exact.length ? exact : batch.files, exact: exact.length > 0 || batch.files.length === 1 });
          code ||= exit;
          // Match the existing && chain's fail-fast semantics per shard.
          break;
        }
      }
      if (interrupted) code = signalExit(interrupted);
      const seconds = Math.round((now() - started) / 1000);
      let body = output.join('');
      for (const url of [...urls, env.DATABASE_URL].filter(Boolean)) body = body.split(url).join('[DATABASE_URL redacted]');
      log(`# rls-shard ${k}/${shards.length} seconds=${seconds} files=${files}/${shard.units.length} exit=${code}\n${body}`);
      return { k, code, files, failures };
    }));
    const failed = results.filter(result => result.code !== 0);
    log(failed.length || interrupted
      ? `# rls-shards FAIL: ${failed.map(result => `shard ${result.k} exit=${result.code}${result.failures.map(failure => ` (${failure.exact ? 'failed' : 'batch candidates'}: ${failure.files.join(', ')})`).join('')}`).join('; ')}${interrupted ? ` interrupted by ${interrupted}` : ''}`
      : `# rls-shards PASS: all ${shards.length} shards`);
    return { results, code: interrupted ? signalExit(interrupted) : failed.length ? 1 : 0 };
  } finally {
    clearTimeout(escalation);
    signals.off('SIGINT', onInt);
    signals.off('SIGTERM', onTerm);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--list')) throw new Error('Usage: rls-shards.mjs [--list]');
  const n = countShards(process.env.RLS_SHARDS);
  const units = parseScripts(JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).scripts);
  let durations;
  try { durations = JSON.parse(readFileSync(new URL('scripts/rls-durations.json', root), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const keys = new Map();
  for (const { file } of units) {
    if (!keys.has(file)) keys.set(file, dependencyKey(file, readFileSync(new URL(file, root), 'utf8')));
  }
  const shards = assignShards(units, n, { durations, key: unit => keys.get(unit.file) });
  if (args[0] === '--list') {
    for (const [k, shard] of shards.entries()) {
      console.log(`# rls-shard ${k}/${n} files=${shard.units.length} estimated seconds=${shard.seconds.toFixed(1)}${durations === undefined ? ' (count proxy; no timings)' : ''}`);
      for (const unit of shard.units) console.log(`  ${unit.file}`);
    }
    return;
  }
  process.exitCode = (await runShards(shards)).code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(`rls-shards: ${error.message}`); process.exitCode = 2; });
}
