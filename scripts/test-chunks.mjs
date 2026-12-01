#!/usr/bin/env node
// LPQ-77: run the test:unit chunks one after another, ALWAYS run every chunk, then fail if any chunk failed.
//
// package.json keeps the chunks exactly as before, separated by a quoted '&&' argument (so the shell passes it through
// to this runner instead of short-circuiting). Before this runner the shell's && meant that one stalled or failed
// chunk silently dropped the results of every later chunk (seen: a 30 s mounted-test timeout in the first chunk hid
// 1,003 tests). Each chunk runs as its own command with stdout/stderr passed through unchanged; nothing is retried, and
// the run's exit status is non-zero whenever any chunk's is. A per-chunk line on stderr records exit code and time.
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export const SEPARATOR = "&&";

/** Split argv into chunks on the separator; an empty chunk is a configuration error. */
export function splitChunks(argv) {
  const chunks = [[]];
  for (const arg of argv) {
    if (arg === SEPARATOR) chunks.push([]);
    else chunks.at(-1).push(arg);
  }
  if (chunks.some(chunk => chunk.length === 0)) throw new Error("test-chunks: empty chunk (check the '&&' separators)");
  return chunks;
}

/** Run one chunk (no shell); resolve its exit status. A signal or a failure to start counts as a failure. */
export function runChunk(command, { spawnImpl = spawn, signals = process, warn = line => process.stderr.write(`${line}\n`) } = {}) {
  return new Promise(resolve => {
    const child = spawnImpl(command[0], command.slice(1), { stdio: "inherit" });
    // A cancelled CI step or Ctrl-C reaches the running chunk too, so no test process is orphaned.
    const forward = signal => child.kill(signal);
    for (const signal of ["SIGINT", "SIGTERM"]) signals.on(signal, forward);
    const done = code => { for (const signal of ["SIGINT", "SIGTERM"]) signals.off(signal, forward); resolve(code); };
    child.on("error", error => { warn(`test-chunks: could not start ${command[0]}: ${error.message}`); done(127); });
    child.on("exit", (code, signal) => done(signal ? 128 : code ?? 1));
  });
}

/** Run every chunk in order; return per-chunk results and the overall exit status (0 only when every chunk passed). */
export async function runAll(argv, { run = runChunk, log = line => process.stderr.write(`${line}\n`), now = () => Date.now() } = {}) {
  const chunks = splitChunks(argv);
  const results = [];
  for (const [index, command] of chunks.entries()) {
    const label = `chunk ${index + 1}/${chunks.length}`;
    const started = now();
    const code = await run(command);
    results.push({ label, code });
    log(`# test-chunks ${label} exit=${code} seconds=${Math.round((now() - started) / 1000)} files=${command.filter(arg => /\.test\.(?:tsx?|mjs)$/.test(arg)).length}`);
  }
  const failed = results.filter(result => result.code !== 0);
  log(failed.length ? `# test-chunks FAIL: ${failed.map(result => `${result.label} exit=${result.code}`).join(", ")}; every chunk ran`
    : `# test-chunks PASS: all ${results.length} chunks`);
  return { results, code: failed.length ? 1 : 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAll(process.argv.slice(2)).then(({ code }) => process.exit(code), error => { process.stderr.write(`${error.message}\n`); process.exit(2); });
}
