// Two database lanes on one machine (Ron 2026-12-22, "3A"). Lane 1 runs the lists that share one database, in
// their order. Lane 2 runs the lists in which every file makes its own copy of the database. It has its own
// PostgreSQL server, so neither lane sees the other's locks, roles or connections, and every list there starts
// from a fresh copy of the seeded database.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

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

/** Runs one list and keeps its output together, so the two lanes do not mix in the log. */
export function runSegment({ index, tokens: [executable, ...args] }, env, { patience = 600_000, log = console.log } = {}) {
  return new Promise(resolve => {
    const output = [];
    const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    // The longest list takes a few minutes. Show how far a hanging one got, before the step's time limit ends it.
    const slow = setTimeout(() => log(`segment ${index} is still running. Output so far:\n${Buffer.concat(output)}`), patience);
    const done = status => { clearTimeout(slow); resolve({ status, output: Buffer.concat(output).toString() }); };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => output.push(data));
    child.on('error', error => { output.push(Buffer.from(`cannot start ${executable}: ${error.code}\n`)); done(1); });
    child.on('close', status => done(status ?? 1));
    // A process that a test left behind may keep the pipes open. The list itself is over.
    child.on('exit', status => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); done(status ?? 1); }, 10_000).unref());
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
