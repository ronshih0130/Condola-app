#!/usr/bin/env node
// LPQ-77: run the test:unit chunks one after another, even after file failures, unless interrupted.
//
// package.json keeps its chunks separated by a quoted '&&' argument (so the shell passes it through
// instead of short-circuiting). Each file runs in its own process group, in a bounded pool within its
// chunk. A stalled file is terminated without hiding later files/chunks. Output is buffered per file
// and emitted in completion order; nothing is retried. Per-chunk exit codes and times are retained.
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";

export const SEPARATOR = "&&";
const isTestFile = arg => /\.test\.(?:tsx?|mjs)$/.test(arg);
const writeLog = line => process.stderr.write(`${line}\n`);
const GROUP_KILL_GRACE_MS = 5000;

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

/** Preserve the command prefix (including Node/tsx flags) and the original file order. */
export function splitCommand(command) {
  const firstFile = command.findIndex(isTestFile);
  if (firstFile < 1 || !command.slice(firstFile).every(isTestFile)) {
    throw new Error("test-chunks: expected a command prefix followed by test files");
  }
  return { prefix: command.slice(0, firstFile), files: command.slice(firstFile) };
}

export function poolSize(prefix, parallelism = availableParallelism) {
  const flag = prefix.find(arg => arg.startsWith("--test-concurrency="));
  const size = flag ? Number(flag.split("=")[1]) : Math.max(1, parallelism() - 1);
  if (!Number.isSafeInteger(size) || size < 1) throw new Error("test-chunks: invalid test concurrency");
  return size;
}

function killGroup(pid, signal) {
  if (pid) process.kill(-pid, signal);
}

/** Keep cancellation and its first signal's exit code across chunk boundaries. */
function signalState(signals) {
  const state = { code: 0, active: new Set() };
  const forward = code => {
    const signal = state.code ? "SIGKILL" : "SIGTERM";
    state.code ||= code;
    for (const terminate of state.active) terminate(signal);
  };
  const onInt = () => forward(130);
  const onTerm = () => forward(143);
  signals.on("SIGINT", onInt);
  signals.on("SIGTERM", onTerm);
  state.dispose = () => {
    signals.off("SIGINT", onInt);
    signals.off("SIGTERM", onTerm);
  };
  return state;
}

/** A file owns a process group; await close for complete output, but bound timeout cleanup too. */
function runFile(prefix, file, {
  spawnImpl = spawn, kill = killGroup, active, log = writeLog, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout, timeoutMs,
}) {
  return new Promise(resolve => {
    const started = now();
    const output = [];
    let child, deadline, escalation, termination, startFailed = false, finished = false;
    const seconds = () => Math.round((now() - started) / 1000);
    const finish = code => {
      if (finished) return;
      finished = true;
      clearTimer(deadline);
      clearTimer(escalation);
      active.delete(terminate);
      const body = Buffer.concat(output).toString();
      const timedOut = termination === "TIMEOUT";
      const footer = timedOut ? `TIMEOUT after ${timeoutMs / 1000}s` : `exit=${code} seconds=${seconds()}`;
      log(`# test-file ${file}\n${body}${body && !body.endsWith("\n") ? "\n" : ""}# test-file ${file} ${footer}`);
      resolve({ file, code, timedOut });
    };
    const send = signal => {
      try { kill(child.pid, signal); }
      catch (error) {
        if (error.code !== "ESRCH") output.push(Buffer.from(`test-chunks: could not signal group: ${error.message}\n`));
      }
    };
    const groupExists = () => {
      if (!child.pid) return false;
      try { kill(child.pid, 0); return true; }
      catch (error) { return error.code !== "ESRCH"; }
    };
    const terminationCode = () => termination === "TIMEOUT" ? 124 : 128;
    const escalate = () => {
      if (finished) return;
      // POSIX cannot reuse a PID while it is still an existing group's PGID.
      // Probing immediately before KILL leaves only a negligible reuse window.
      if (groupExists()) send("SIGKILL");
      // Don't wait indefinitely for pipes held by descendants after the group kill.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref?.();
      finish(terminationCode());
    };
    const terminate = (signal, reason = signal) => {
      if (finished) return;
      if (signal === "SIGKILL") {
        termination ||= reason;
        escalate();
        return;
      }
      if (termination) return;
      termination = reason;
      clearTimer(deadline);
      send(signal);
      // Even if the leader exits on TERM, descendants can still be alive in its group.
      if (!finished) escalation = setTimer(escalate, GROUP_KILL_GRACE_MS);
    };
    try {
      child = spawnImpl(prefix[0], [...prefix.slice(1), file], {
        detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      output.push(Buffer.from(`test-chunks: could not start ${prefix[0]}: ${error.message}\n`));
      finish(127);
      return;
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on("data", data => output.push(Buffer.from(data)));
    }
    child.on("error", error => {
      startFailed = true;
      output.push(Buffer.from(`test-chunks: could not start ${prefix[0]}: ${error.message}\n`));
    });
    child.on("close", (code, signal) => {
      if (!termination) finish(startFailed ? 127 : signal ? 128 : code ?? 1);
      else if (!groupExists()) finish(terminationCode());
    });
    active.add(terminate);
    deadline = setTimer(() => terminate("SIGTERM", "TIMEOUT"), timeoutMs);
  });
}

/** Run a chunk using independent file processes and a shared signal-forwarding handler. */
export async function runChunk(command, options = {}) {
  const { prefix, files } = splitCommand(command);
  const { signals = process, parallelism, timeoutMs = Number(process.env.TEST_FILE_TIMEOUT_S ?? 180) * 1000 } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new Error("test-chunks: invalid TEST_FILE_TIMEOUT_S");
  }
  const size = poolSize(prefix, parallelism);
  const state = options.state ?? signalState(signals);
  const results = [];
  let next = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(size, files.length) }, async () => {
      while (!state.code && next < files.length) {
        const index = next++;
        results[index] = await runFile(prefix, files[index], { ...options, active: state.active, timeoutMs });
      }
    }));
    return { files: results, code: state.code || (results.find(result => result.code !== 0)?.code ?? 0) };
  } finally {
    if (!options.state) state.dispose();
  }
}

/** Run chunks in order until interrupted; otherwise fail only after every file ran. */
export async function runAll(argv, options = {}) {
  const { run = runChunk, log = writeLog, now = Date.now, signals = process } = options;
  const chunks = splitChunks(argv);
  const results = [];
  const state = signalState(signals);
  try {
    for (const [index, command] of chunks.entries()) {
      if (state.code) break;
      const label = `chunk ${index + 1}/${chunks.length}`;
      const started = now();
      const { code, files } = await run(command, { ...options, state });
      results.push({ label, code, files });
      log(`# test-chunks ${label} exit=${code} seconds=${Math.round((now() - started) / 1000)} files=${files.length}`);
    }
    if (state.code) {
      const skipped = chunks.flat().filter(isTestFile).length - results.reduce((count, result) => count + result.files.length, 0);
      const skippedChunks = chunks.length - results.length;
      log(`# test-chunks interrupted: skipped ${skipped} file${skipped === 1 ? "" : "s"} and ${skippedChunks} chunk${skippedChunks === 1 ? "" : "s"}; exit=${state.code}`);
      return { results, code: state.code };
    }
    const failed = results.flatMap(result => result.files.filter(file => file.code !== 0));
    log(failed.length ? `# test-chunks FAIL: ${failed.map(file => `${file.file} ${file.timedOut ? "TIMEOUT" : `exit=${file.code}`}`).join(", ")}; every chunk ran`
      : `# test-chunks PASS: all ${results.length} chunks`);
    return { results, code: failed.length ? 1 : 0 };
  } finally {
    state.dispose();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAll(process.argv.slice(2)).then(({ code }) => { process.exitCode = code; }, error => { process.stderr.write(`${error.message}\n`); process.exitCode = 2; });
}
