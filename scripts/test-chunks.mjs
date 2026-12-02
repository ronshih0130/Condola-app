#!/usr/bin/env node
// LPQ-77: run the test:unit chunks one after another, even after file failures, unless interrupted.
//
// package.json keeps its chunks separated by a quoted '&&' argument (so the shell passes it through
// instead of short-circuiting). Each file runs in its own process group, in a bounded pool within its
// chunk. A stalled file is terminated without hiding later files/chunks. Output is buffered per file
// and emitted in completion order; nothing is retried. Per-chunk exit codes and times are retained.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { basename, join, resolve as resolvePath } from "node:path";
import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";

export const SEPARATOR = "&&";
const isTestFile = arg => /\.test\.(?:tsx?|mjs)$/.test(arg);
const writeLog = line => process.stderr.write(`${line}\n`);
const GROUP_KILL_GRACE_MS = 5000;
const DIAG_BUDGET_MS = 10000;
const REPORT_BUDGET_MS = 5000;
const PS_BUDGET_MS = 2000;

// Conservative: redact the rest of a line after the first secret-looking token,
// including a separate argument or quoted value containing spaces. Redact before truncating.
function redact(value) {
  return value.replace(/(?:[\w-]*(?:KEY|TOKEN|SECRET|PASSWORD)[\w-]*|postgres(?:ql)?:\/\/)[^\r\n]*/gi, "[REDACTED]");
}

function nodeCommand(command) {
  return /^(?:node|nodejs)$/.test(basename(command));
}

function prepareDiagnostics(file, env, io, makeFifo) {
  if (!env.TEST_DIAG_DIR) return null;
  const label = file.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180);
  const hash = createHash("sha256").update(file).digest("hex").slice(0, 12);
  const dir = resolvePath(env.TEST_DIAG_DIR, `${label}-${hash}`);
  io.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Node 20 has no --report-exclude-env. A FIFO lets its native signal handler
  // stream raw JSON into memory, never into a regular file. Hidden staging is
  // excluded by upload-artifact even if the job is forcibly interrupted.
  const staging = io.mkdtempSync(join(dir, ".report-"));
  const fifo = join(staging, "report.fifo");
  makeFifo(fifo);
  const flags = `--report-on-signal --report-signal=SIGUSR2 --report-directory="${staging.replace(/["\\]/g, "\\$&")}" --report-filename=report.fifo`;
  return { dir, fifo, env: { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, flags].filter(Boolean).join(" ") } };
}

// Each helper is independently cancellable, including one that never closes
// its pipes. No helper stderr or unsanitized stdout is ever logged.
function helper(command, args, { diagnosticSpawn, setTimer, clearTimer, signal }, ms) {
  return new Promise(resolve => {
    if (signal.aborted || ms <= 0) { resolve(null); return; }
    let child, timer, done = false;
    const chunks = [];
    let size = 0;
    const finish = (result, stop = false) => {
      if (done) return;
      done = true;
      clearTimer(timer);
      signal.removeEventListener("abort", cancel);
      if (stop) {
        try { child?.kill("SIGKILL"); } catch { /* already gone */ }
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        child?.unref?.();
      }
      resolve(result);
    };
    const cancel = () => finish(null, true);
    try {
      child = diagnosticSpawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
      child.stdout?.on("data", data => {
        size += data.length;
        // Limit untrusted diagnostic output kept in memory.
        if (size > 32 * 1024 * 1024) cancel();
        else chunks.push(Buffer.from(data));
      });
      child.on("error", cancel);
      child.on("close", code => finish(code === 0 ? Buffer.concat(chunks).toString() : null));
      signal.addEventListener("abort", cancel, { once: true });
      timer = setTimer(cancel, ms);
    } catch { cancel(); }
  });
}

function saveReport(raw, dir, nodePids, io, log) {
  if (!raw) return;
  try {
    const report = JSON.parse(raw);
    const pid = report.header?.processId;
    if (!nodePids.has(pid) || !report.javascriptStack) return;
    // Strip environment sections at every depth (worker reports can be nested).
    // Join command arguments first so a sensitive flag and its separate value
    // are redacted together.
    const clean = JSON.stringify(report, (key, value) => {
      if (key === "environmentVariables") return undefined;
      if (key === "commandLine" && Array.isArray(value)) return [redact(value.join(" "))];
      return typeof value === "string" ? redact(value) : value;
    }, 2);
    io.writeFileSync(join(dir, `${pid}.report.json`), clean, { mode: 0o600 });
    const stack = (report.javascriptStack.stack ?? []).slice(0, 15).map(line => redact(String(line)));
    const handles = new Map();
    for (const handle of report.libuv ?? []) {
      const type = redact(String(handle.type));
      const count = handles.get(type) ?? { total: 0, active: 0 };
      count.total++;
      if (handle.is_active) count.active++;
      handles.set(type, count);
    }
    log(`# diagnostic node ${pid} JS stack:\n${stack.join("\n")}\n# diagnostic node ${pid} libuv: ${[...handles].map(([type, count]) => `${type}=${count.total} (active=${count.active})`).join(", ")}`);
  } catch { /* malformed, partial or unavailable diagnostic: never persist raw data */ }
}

async function captureDiagnostics(file, diag, pgid, executable, opts) {
  const { io, log, signal, now, signalPid } = opts;
  const end = now() + DIAG_BUDGET_MS;
  const run = (command, args, ms = end - now()) => helper(command, args, opts, Math.min(ms, end - now()));
  log(`# test-file ${file} diagnostics: ${diag.dir}`);
  // Separate comm from command so a node argument on an unrelated process
  // cannot be mistaken for a Node executable. Both snapshots filter by PGID.
  const [processes, executables] = await Promise.all([
    run("/bin/ps", ["-ww", "-axo", "pid=,ppid=,pgid=,etime=,stat=,command="], PS_BUDGET_MS),
    run("/bin/ps", ["-ww", "-axo", "pid=,pgid=,comm="], PS_BUDGET_MS),
  ]);
  if (signal.aborted) return;
  const rows = [];
  for (const line of (processes ?? "").split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (match && Number(match[3]) === pgid) {
      rows.push(`${match.slice(1, 6).join(" ")} ${redact(match[6]).slice(0, 300)}`);
    }
  }
  if (processes === null) rows.push("# ps command listing unavailable");
  if (executables === null) rows.push("# ps executable listing unavailable");
  io.writeFileSync(join(diag.dir, "processes.txt"), `PID PPID PGID ELAPSED STAT COMMAND\n${rows.join("\n")}\n`, { mode: 0o600 });
  const nodePids = new Set();
  for (const line of (executables ?? "").split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (match && Number(match[2]) === pgid && nodeCommand(match[3].trim())) nodePids.add(Number(match[1]));
  }
  // Some local sandboxes deny ps entirely. The explicitly spawned Node
  // leader is still known, without guessing which descendant is Node.
  if (executables === null && nodeCommand(executable) && pgid) nodePids.add(pgid);
  const samples = io.existsSync("/usr/bin/sample") ? [...nodePids].map(pid =>
    run("/usr/bin/sample", [String(pid), "2", "-file", join(diag.dir, `${pid}.sample.txt`)])) : [];
  // Request reports serially to avoid interleaving responsive writers. Share
  // the five-second window fairly so an unresponsive PID cannot prevent
  // the remaining signal attempts. If a late writer overlaps the next one,
  // saveReport discards the malformed JSON rather than persisting raw output.
  const reportEnd = Math.min(end, now() + REPORT_BUDGET_MS);
  const pids = [...nodePids];
  for (const [index, pid] of pids.entries()) {
    if (signal.aborted) break;
    const remaining = Math.max(0, reportEnd - now());
    const reading = run("/bin/cat", [diag.fifo], remaining / (pids.length - index));
    try { signalPid(pid, "SIGUSR2"); } catch { /* exited or unavailable */ }
    const raw = await reading;
    if (!signal.aborted) saveReport(raw, diag.dir, nodePids, io, log);
  }
  await Promise.all(samples);
}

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
  env = process.env, io = fs, diagnosticSpawn = spawn,
  signalPid = (pid, signal) => process.kill(pid, signal),
  makeFifo = path => {
    const result = spawnSync("/usr/bin/mkfifo", ["-m", "600", path], { timeout: 1000, killSignal: "SIGKILL", stdio: "ignore" });
    if (result.status !== 0) throw new Error("diagnostic FIFO unavailable");
  },
}) {
  return new Promise(resolve => {
    const started = now();
    const output = [];
    let child, deadline, escalation, termination, diag, diagnosticTimer, controller, closed = false, startFailed = false, finished = false;
    const seconds = () => Math.round((now() - started) / 1000);
    const finish = code => {
      if (finished) return;
      finished = true;
      clearTimer(deadline);
      clearTimer(escalation);
      clearTimer(diagnosticTimer);
      controller?.abort();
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
    const startTerm = () => {
      if (finished) return;
      clearTimer(diagnosticTimer);
      controller?.abort();
      controller = undefined;
      // A group may have exited during diagnostic collection. Avoid signalling
      // its former PGID if it is already gone.
      if (closed && !groupExists()) { finish(terminationCode()); return; }
      send("SIGTERM");
      // Even if the leader exits on TERM, descendants can still be alive in its group.
      if (!finished) escalation = setTimer(escalate, GROUP_KILL_GRACE_MS);
    };
    const terminate = (signal, reason = signal) => {
      if (finished) return;
      if (signal === "SIGKILL") {
        termination ||= reason;
        escalate();
        return;
      }
      if (termination) {
        if (controller && reason !== "TIMEOUT") startTerm();
        return;
      }
      termination = reason;
      clearTimer(deadline);
      if (reason === "TIMEOUT" && diag && child.pid) {
        controller = new AbortController();
        // Samples run concurrently across all Node processes in this group.
        setMaxListeners(0, controller.signal);
        const capture = controller;
        diagnosticTimer = setTimer(startTerm, DIAG_BUDGET_MS);
        captureDiagnostics(file, diag, child.pid, prefix[0], {
          io, log, now, signal: capture.signal, diagnosticSpawn, signalPid, setTimer, clearTimer,
        }).catch(() => { /* best-effort diagnostics never change timeout failure */ }).finally(() => {
          if (controller === capture && !finished) startTerm();
        });
      } else {
        if (reason === "TIMEOUT" && env.TEST_DIAG_DIR && !diag) log(`# test-file ${file} diagnostics: unavailable (setup failed)`);
        startTerm();
      }
    };
    try { diag = prepareDiagnostics(file, env, io, makeFifo); }
    catch { /* diagnostics setup failure must not prevent running the test */ }
    try {
      child = spawnImpl(prefix[0], [...prefix.slice(1), file], {
        detached: true, stdio: ["ignore", "pipe", "pipe"], ...(diag ? { env: diag.env } : {}),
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
      closed = true;
      if (!termination) finish(startFailed ? 127 : signal ? 128 : code ?? 1);
      else if (!controller && !groupExists()) finish(terminationCode());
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
