// Two database lanes on one machine (Ron 2026-12-22, "3A"). Lane 1 runs the lists that share one database, in
// their order. Lane 2 runs the lists in which every file makes its own copy of the database. It has its own
// PostgreSQL server, so neither lane sees the other's locks, roles or connections, and every list there starts
// from a fresh copy of the seeded database.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Lists run about this much slower with a second lane next to them (measured 2026-12-22 on the hosted machines).
export const SLOWER = 1.15;

/** CI_DB_LANES: empty or 1 = one list at a time; 2 = two lanes; 2-reverse = lane 2 backwards, to find hidden order. */
export function laneSetting(value) {
  if (!['', '1', '2', '2-reverse'].includes(value ?? '')) throw new Error('CI_DB_LANES must be 1, 2 or 2-reverse');
  return { two: Boolean(value) && value !== '1', reverse: value === '2-reverse' };
}

// Writes a file into src for a moment. The tests that read all of src are in lane 1, so it must not run beside them.
const WRITES_SRC = 'src/server/b017-custom-role-governance.integration.test.ts';

/** A list that is put in lane 2 by mistake still gets a fresh database, so it cannot disturb another one. */
export const laneOf = files => files.every(file => file !== WRITES_SRC && /cloneTestDatabase|CREATE DATABASE/.test(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))) ? 2 : 1;

/** Runs both lanes. After a failure no new list starts. Returns the first failing exit code, or 0. */
export async function runLanes(segments, { reverse = false, run, copy, log = console.log }) {
  let code = 0;
  async function lane(number, list) {
    for (const segment of list) {
      if (code) return;
      log(`segment ${segment.index} starts in lane ${number}`);
      const start = Date.now();
      let result;
      try {
        if (number === 2) await copy(async url => { result = await run(segment, url); });
        else result = await run(segment);
      } catch (error) {
        // A copy that cannot be made or dropped is a failure too, but it must not hide the list's own output.
        result = { status: result?.status || 1, output: `${result?.output ?? ''}\nci-db-lanes: ${error.message}\n` };
      }
      const seconds = ((Date.now() - start) / 1000).toFixed(1);
      log(`::group::segment ${segment.index} (lane ${number}, ${seconds} s): ${segment.command}\n${result.output.trimEnd()}\n::endgroup::`);
      if (result.status !== 0) {
        log(`ci-shard-rls: segment ${segment.index} failed`);
        code ||= result.status;
      }
    }
  }
  const second = segments.filter(s => s.lane === 2);
  await Promise.all([lane(1, segments.filter(s => s.lane !== 2)), lane(2, reverse ? second.reverse() : second)]);
  return code;
}

// A list that takes longer hangs (Ron 2026-12-23). The slowest one took 348 s on the hosted machines on 2026-12-23.
export const LIMIT = 900_000;

/**
 * The second reporter of a list (node --test-reporter): one line when a test starts and one when it ends.
 * The normal output shows a test only once it has ended.
 */
export default async function* startsAndEnds(events) {
  for await (const { type, data } of events) {
    if (type === 'test:dequeue' || type === 'test:complete') yield `${JSON.stringify([type === 'test:dequeue', data.file, data.name, data.nesting])}\n`;
  }
}

/** The last test that started and has not ended. A file is a test too; its name is its path. */
export function lastStarted(lines) {
  const open = [];
  for (const line of lines.split('\n').slice(0, -1)) {
    const [starts, ...test] = JSON.parse(line);
    const key = JSON.stringify(test);
    if (starts) open.push(key);
    else if (open.includes(key)) open.splice(open.lastIndexOf(key), 1);
  }
  if (!open.length) return null;
  const [file, name] = JSON.parse(open.at(-1));
  const relative = path.relative(process.cwd(), file ?? name);
  return { file: relative, name: path.resolve(name) === path.resolve(file ?? name) ? null : name };
}

// The lists that run now: how to stop each one, and what it printed so far.
const running = new Map();
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
let cancelled = false;

/** A cancelled run ends every list at once, also one that ignores the signal, and still shows what they printed. */
function cancel() {
  if (cancelled) return;
  cancelled = true;
  let text = '';
  for (const [stop, printed] of running) {
    stop();
    text += printed();
  }
  // One write for all lists: its callback comes after the last byte.
  process.stdout.write(text, () => process.exit(1));
}

/**
 * Runs one list. Its output is kept together, so that two lanes do not mix in the log, or goes straight to the log (live).
 * A list that hangs is stopped at the limit with everything it started, and fails with the name of its last test.
 */
export function runSegment({ index, tokens: [executable, ...args] }, env, { patience = 600_000, limit = LIMIT, live = false, log = console.log } = {}) {
  return new Promise(resolve => {
    // The other lane may get here while the output of a cancelled run is being written.
    if (cancelled) return;
    const output = [];
    const notes = mkdtempSync(path.join(tmpdir(), 'ci-list-'));
    const events = path.join(notes, 'events');
    const at = args.indexOf('--test') + 1;
    if (at) args.splice(at, 0, '--test-reporter=tap', '--test-reporter-destination=stdout', `--test-reporter=${import.meta.url}`, `--test-reporter-destination=${events}`);
    // A process group of its own, so that the limit also ends the test processes.
    const child = spawn(executable, args, { stdio: live ? 'inherit' : ['ignore', 'pipe', 'pipe'], env, detached: true });
    const stop = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    if (!running.size) for (const signal of SIGNALS) process.on(signal, cancel);
    running.set(stop, () => {
      rmSync(notes, { recursive: true, force: true });
      return live ? '' : `segment ${index} was cancelled. Output so far:\n${Buffer.concat(output)}\n`;
    });
    let hung = null;
    const end = setTimeout(() => {
      let last = null;
      try { last = lastStarted(readFileSync(events, 'utf8')); } catch { /* no test has started */ }
      const where = !last ? 'No test was running.' : last.name === null ? `It hung in ${last.file}, outside a test with a name.` : `Last test started: "${last.name}" in ${last.file}.`;
      const text = `Segment ${index} took longer than ${limit / 60_000} minutes and was stopped. ${where}`;
      // The first line puts it in the run's summary, the second in the list of failed files.
      hung = `\n::error title=A database test hangs::${text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}\n${last ? `# test-file ${last.file} TIMEOUT\n` : ''}`;
      stop();
    }, limit);
    // The longest list takes a few minutes. Show how far a hanging one got, before the step's time limit ends it.
    const slow = live ? undefined : setTimeout(() => log(`segment ${index} is still running. Output so far:\n${Buffer.concat(output)}`), patience);
    const done = status => {
      clearTimeout(slow);
      clearTimeout(end);
      // Its output has been shown, and no further list may start.
      if (cancelled) return;
      running.delete(stop);
      if (!running.size) for (const signal of SIGNALS) process.off(signal, cancel);
      rmSync(notes, { recursive: true, force: true });
      resolve({ status: hung ? status || 1 : status, output: Buffer.concat(output).toString() + (hung ?? '') });
    };
    if (!live) for (const stream of [child.stdout, child.stderr]) stream.on('data', data => output.push(data));
    child.on('error', error => { output.push(Buffer.from(`cannot start ${executable}: ${error.code}\n`)); done(1); });
    child.on('close', status => done(status ?? 1));
    // A process that a test left behind may keep the pipes open. The list itself is over.
    child.on('exit', status => {
      clearTimeout(end);
      setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); done(status ?? 1); }, 10_000).unref();
    });
  });
}

/** Makes a fresh copy of the seeded database on lane 2's server for one list, and drops it afterwards. */
export function freshCopy(Client, seed) {
  const source = new URL(seed).pathname.slice(1);
  const at = name => Object.assign(new URL(seed), { pathname: `/${name}` }).href;
  async function admin(...statements) {
    const client = new Client({ connectionString: at('postgres') });
    client.on('error', () => {}); // The failed query below reports a lost connection.
    await client.connect();
    try { for (const statement of statements) await client.query(statement); } finally { await client.end(); }
  }
  let made = 0;
  return async work => {
    const name = `condola_list_${++made}`;
    // CREATE DATABASE does not copy a database's own settings. The stub gives the role and the database the same search_path.
    await admin(`CREATE DATABASE ${name} TEMPLATE "${source}"`, `ALTER DATABASE ${name} SET search_path FROM CURRENT`);
    try { return await work(at(name)); } finally { await admin(`DROP DATABASE ${name} WITH (FORCE)`); }
  };
}
