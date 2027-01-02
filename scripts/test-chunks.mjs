#!/usr/bin/env node
// LPQ-77: run the test:unit chunks one after another, even after file failures, unless interrupted.
//
// run-test-lists supplies the chunks with an internal '&&' separator (not a shell operator).
// Each file runs in its own process group, in a bounded pool within its
// chunk. A stalled file is terminated without hiding later files/chunks. Output is buffered per file
// and emitted in completion order; nothing is retried. Per-chunk exit codes and times are retained.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { basename, join, relative, resolve as resolvePath } from "node:path";
import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";

export const SEPARATOR = "&&";
const isTestFile = arg => /\.test\.(?:tsx?|mjs)$/.test(arg);
const writeLog = line => process.stderr.write(`${line}\n`);
const GROUP_KILL_GRACE_MS = 5000;
const DIAG_BUDGET_MS = 10000;
const PS_BUDGET_MS = 2000;
const START_SNAPSHOT_DELAY_MS = 2000;
const MAX_DIAG_BYTES = 32 * 1024 * 1024;

function nodeCommand(command) {
  return /^(?:node|nodejs)$/.test(basename(command));
}

// Allowlist the counted symbol names from sample's call tree. In particular,
// the header, thread/queue names, arguments, image names, addresses, source
// paths, symbol signatures and all material after the tree are not copied.
// Unrecognizable frame formats are omitted rather than saving raw text.
function sampleGraph(raw) {
  const tree = [];
  let threads = 0;
  const lines = raw.split(/\r?\n/);
  const start = lines.lastIndexOf("Call graph:");
  if (start < 0) return null;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\S/.test(line)) break;
    const thread = line.match(/^\s+(\d+)\s+Thread_\d+(?:\s|$)/);
    if (thread) {
      tree.push(`    ${thread[1]} Thread ${++threads}`);
      continue;
    }
    const frame = line.match(/^([ \t+|:!]*)(\d+)\s+(.+?)\s+\(in [^)]+\)(?:\s+\+ \d+)?\s+\[0x[0-9a-fA-F]+\]/);
    if (!frame) continue;
    // Retain names (including qualified C++ names), not parameter or template
    // contents, which may carry arbitrary strings. Unknown addresses are not
    // useful symbols but preserve their position in the call tree.
    const symbol = frame[3] === "???" ? "[unresolved]" :
      frame[3].match(/^([A-Za-z_$~][A-Za-z0-9_$~]*(?:::[A-Za-z_$~][A-Za-z0-9_$~]*)*)(?=$|[<(])/)?.[1];
    if (symbol) tree.push(`${frame[1]}${frame[2]} ${symbol}`);
  }
  return tree.length ? `Call graph:\n${tree.join("\n")}\n` : null;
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
        if (size > MAX_DIAG_BYTES) cancel();
        else chunks.push(Buffer.from(data));
      });
      child.on("error", cancel);
      child.on("close", code => finish(code === 0 ? Buffer.concat(chunks).toString() : null));
      signal.addEventListener("abort", cancel, { once: true });
      timer = setTimer(cancel, ms);
    } catch { cancel(); }
  });
}

async function snapshotProcesses(pgid, opts, ms = PS_BUDGET_MS) {
  // Request only executable names (comm), never command lines or environments.
  // One snapshot avoids mismatching rows between separate ps invocations.
  const processes = await helper("/bin/ps", ["-ww", "-c", "-axo", "pid=,ppid=,pgid=,etime=,stat=,comm="], opts, ms);
  if (processes === null) return null;

  const rows = [];
  const nodePids = new Set();
  let esbuild = false;
  for (const line of processes.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([0-9:-]+)\s+([A-Za-z+<>-]+)\s+(.+)$/);
    if (!match || Number(match[3]) !== pgid) continue;
    const name = basename(match[6].trim());
    // Never persist an unexpected executable field (e.g. argv or control
    // characters). Use a fixed placeholder, not a free-text redaction.
    const binary = /^[A-Za-z0-9._+-]+$/.test(name) ? name : "[unknown]";
    rows.push(`${match.slice(1, 6).join(" ")} ${binary}`);
    if (nodeCommand(binary)) nodePids.add(Number(match[1]));
    if (binary === "esbuild") esbuild = true;
  }
  return { rows, nodePids, esbuild };
}

// Option (b): native sampling only, without Node report flags, an inspector,
// or per-PID diagnostic signals. Normal test processes (and all descendants,
// including those with scrubbed environments) behave exactly as before.
async function captureDiagnostics(file, diagRoot, pgid, startSnapshot, opts) {
  const { io, log, signal, now } = opts;
  const end = now() + DIAG_BUDGET_MS;
  const run = (command, args, ms = end - now()) => helper(command, args, opts, Math.min(ms, end - now()));
  const snapshot = await snapshotProcesses(pgid, opts, Math.min(PS_BUDGET_MS, end - now()));
  if (signal.aborted) return;

  const testPath = relative(process.cwd(), resolvePath(file));
  const label = testPath.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180);
  const hash = createHash("sha256").update(testPath).digest("hex").slice(0, 12);
  const dir = resolvePath(diagRoot, `file-${label}-${hash}`);
  io.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // If we could not confirm group membership, do not sample a guessed or
  // potentially stale PID, even the original leader.
  const nodePids = snapshot?.nodePids ?? new Set();
  const listing = value => `TEST FILE: ${testPath}\nPID PPID PGID ELAPSED STAT EXECUTABLE\n${value?.rows.join("\n") ?? "# ps executable listing unavailable"}\n`;
  // "no" means not observed; an unavailable listing is marked explicitly.
  const presence = `esbuild at start: ${startSnapshot?.esbuild ? "yes" : "no"}; at timeout: ${snapshot?.esbuild ? "yes" : "no"}`;
  io.writeFileSync(join(dir, "processes.txt"), `${listing(snapshot)}${presence}\n`, { mode: 0o600 });
  io.writeFileSync(join(dir, "processes-at-start.txt"), listing(startSnapshot), { mode: 0o600 });
  log(`# test-file ${file} ${presence}`);
  log(`# test-file ${file} diagnostics: collecting native samples`);
  if (!io.existsSync("/usr/bin/sample") || !nodePids.size || signal.aborted) return;

  // macOS sample writes a report to a file. Keep it only in a private hidden
  // staging directory (excluded by CI artifact upload), created on timeout
  // only. Never emit helper stdout/stderr or upload the raw report.
  const staging = io.mkdtempSync(join(dir, ".sample-"));
  try {
    await Promise.all([...nodePids].map(async pid => {
      const rawPath = join(staging, `${pid}.txt`);
      const result = await run("/usr/bin/sample", [String(pid), "2", "-file", rawPath]);
      if (signal.aborted) return;
      try {
        if (result === null) throw new Error("sample unavailable");
        const stat = io.lstatSync(rawPath);
        if (!stat.isFile() || stat.size > MAX_DIAG_BYTES) throw new Error("sample unavailable");
        const graph = sampleGraph(io.readFileSync(rawPath, "utf8"));
        if (!graph) {
          log(`# diagnostic node ${pid}: no recognized native call graph`);
          return;
        }
        io.writeFileSync(join(dir, `${pid}.sample.txt`), graph, { mode: 0o600 });
      } catch {
        log(`# diagnostic node ${pid}: native sample unavailable`);
      } finally {
        io.rmSync(rawPath, { force: true });
      }
    }));
  } finally {
    io.rmSync(staging, { recursive: true, force: true });
  }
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

/** Parse once consistently: only pool-owned test flags can be removed. */
function parsePrefix(prefix) {
  const [command, ...flags] = prefix;
  const isTsx = arg => basename(arg ?? "") === "tsx" || /(?:^|\/)tsx\/dist\/cli\.mjs$/.test(arg ?? "");
  const configurationError = detail => new Error(`test-chunks: configuration error: ${detail}`);
  let usesTsx = isTsx(command), concurrency;
  if (!usesTsx && (!command || !nodeCommand(command))) throw configurationError(`unrecognized prefix command ${command}`);
  const direct = usesTsx ? [process.execPath, "--import", "tsx"] : [command];
  // Keep runtime flags, consuming separate values before looking for a tsx
  // entrypoint (e.g. the tsx in --import tsx is not a CLI entrypoint).
  const valueOptions = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader", "--max-old-space-size"]);
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--test" || flag === "--test-force-exit") continue;
    if (flag === "--test-concurrency" || flag.startsWith("--test-concurrency=")) {
      const value = flag === "--test-concurrency" ? flags[++i] : flag.slice("--test-concurrency=".length);
      concurrency = Number(value);
      if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw configurationError(`invalid test concurrency (${flag})`);
    } else if (flag.startsWith("--test")) {
      throw configurationError(`unsupported test flag ${flag}`);
    } else if (!usesTsx && isTsx(flag)) {
      usesTsx = true;
      direct.push("--import", "tsx");
    } else if (valueOptions.has(flag)) {
      const value = flags[++i];
      if (!value || value.startsWith("-")) throw configurationError(`missing value for ${flag}${value ? ` before ${value}` : ""}`);
      direct.push(flag, value);
    } else if (flag.startsWith("-") && flag !== "--" && flag !== "-") {
      direct.push(flag);
    } else {
      throw configurationError(`unrecognized prefix argument ${flag}`);
    }
  }
  // Node 20 accepts the TAP reporter without --test; explicitly use stdout TAP.
  return { direct: [...direct, "--test-reporter=tap"], concurrency };
}

// TEST_UNIT_POOL (optional, 1-9999) replaces the default pool of available
// parallelism minus one; a chunk's own --test-concurrency still wins. The Mac
// CI lane sets it to leave headroom for timing asserts (Ron 12/18 「4」).
export function poolSize(prefix, parallelism = availableParallelism, env = process.env) {
  const pool = env.TEST_UNIT_POOL;
  if (pool !== undefined && pool !== "" && !/^[1-9]\d{0,3}$/.test(pool)) throw new Error("test-chunks: invalid TEST_UNIT_POOL");
  const size = parsePrefix(prefix).concurrency ?? (pool ? Number(pool) : Math.max(1, parallelism() - 1));
  if (!Number.isSafeInteger(size) || size < 1) throw new Error("test-chunks: invalid test concurrency");
  return size;
}

/** The outer pool already isolates files; avoid Node's redundant --test child runner. */
export function inProcessPrefix(prefix) {
  return parsePrefix(prefix).direct;
}

const countKeys = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];
const resultLine = /^\s*(?:not )?ok \d+(?:\s|$)/;

/** The final Node summary, not plans or result lines, determines the verdict. */
export function tapSummary(stdout) {
  let plan = null, bailedOut = false;
  const counts = {}, positions = {};
  const lines = stdout.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const match = line.match(/^1\.\.(\d+)(?:\s|$)/);
    if (match) plan = Number(match[1]); // informational only
    if (line.startsWith("Bail out!")) bailedOut = true;
    const count = line.match(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/);
    if (count) {
      counts[count[1]] = Number(count[2]);
      positions[count[1]] = index; // last occurrence wins
    }
  }
  // All six last occurrences must belong to the same final block; don't
  // borrow an older count to fill a truncated summary. Node includes a
  // separate suites line between tests and pass, which isn't a test count.
  const complete = countKeys.every((key, index) => {
    if (!Number.isSafeInteger(counts[key])) return false;
    if (index === 0) return true;
    const previous = positions[countKeys[index - 1]];
    return positions[key] === previous + 1 ||
      (key === "pass" && positions[key] === previous + 2 && /^# suites \d+\s*$/.test(lines[previous + 1]));
  });
  // Only the normal trailing duration and blank lines may follow the block.
  // A complete summary printed earlier in the file isn't its final verdict.
  const trailing = complete ? lines.slice(positions.todo + 1).filter(line => line.trim()) : [];
  const summaryNotFinal = trailing.length > 1 || (trailing.length === 1 && !/^# duration_ms \d+(?:\.\d+)?\s*$/.test(trailing[0]));
  return { plan, bailedOut, summaryNotFinal, counts: complete && !summaryNotFinal ? counts : null };
}

export function tapTotals(files) {
  const totals = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, counted: 0, uncounted: 0 };
  for (const file of files) {
    if (!file.counts) { totals.uncounted++; continue; }
    totals.counted++;
    for (const key of countKeys) totals[key] += file.counts[key];
  }
  return totals;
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
}) {
  return new Promise(resolve => {
    const started = now();
    const output = [], stdout = [];
    let pendingLine = "", lastResultAt = null, exitedAt = null;
    let child, deadline, escalation, termination, diagnosticTimer, controller, closed = false, startFailed = false, finished = false;
    let startSnapshotTimer, startSnapshotController, startSnapshot = null;
    const cancelStartSnapshot = () => {
      clearTimer(startSnapshotTimer);
      startSnapshotController?.abort();
    };
    const seconds = () => Math.round((now() - started) / 1000);
    const finish = code => {
      if (finished) return;
      finished = true;
      clearTimer(deadline);
      clearTimer(escalation);
      clearTimer(diagnosticTimer);
      controller?.abort();
      cancelStartSnapshot();
      active.delete(terminate);
      const body = Buffer.concat(output).toString();
      const timedOut = termination === "TIMEOUT";
      const { bailedOut, counts, summaryNotFinal } = tapSummary(Buffer.concat(stdout).toString());
      const reasons = [];
      if (code !== 0) reasons.push(`non-zero exit (${code})`);
      if (bailedOut) reasons.push("Bail out!");
      if (summaryNotFinal) reasons.push("summary not final");
      else if (!counts) reasons.push("missing TAP summary (incomplete or invalid counts)");
      else {
        if (counts.tests === 0) reasons.push("zero tests");
        if (counts.fail > 0) reasons.push(`fail=${counts.fail}`);
        if (counts.cancelled > 0) reasons.push(`cancelled=${counts.cancelled}`);
        if (counts.pass + counts.skipped + counts.todo !== counts.tests) reasons.push("counts don't add up");
      }
      const reason = reasons.join("; ") || null;
      if (code === 0 && reason) code = 1;
      const exitLagMs = lastResultAt === null ? null : Math.max(0, (exitedAt ?? now()) - lastResultAt);
      const footer = timedOut ? `TIMEOUT after ${timeoutMs / 1000}s` : `exit=${code} seconds=${seconds()}`;
      log(`# test-file ${file}\n${body}${body && !body.endsWith("\n") ? "\n" : ""}# test-file ${file} ${footer}`);
      log(`# test-file-metrics ${file} ${JSON.stringify({ counts, exitLagMs, timedOut, reason })}`);
      resolve({ file, code, timedOut, counts, exitLagMs });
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
      cancelStartSnapshot();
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
      if (reason === "TIMEOUT" && env.TEST_DIAG_DIR && child.pid) {
        controller = new AbortController();
        // Samples run concurrently across all Node processes in this group.
        setMaxListeners(0, controller.signal);
        const capture = controller;
        diagnosticTimer = setTimer(startTerm, DIAG_BUDGET_MS);
        captureDiagnostics(file, env.TEST_DIAG_DIR, child.pid, startSnapshot, {
          io, log, now, signal: capture.signal, diagnosticSpawn, setTimer, clearTimer,
        }).catch(() => { /* best-effort diagnostics never change timeout failure */ }).finally(() => {
          if (controller === capture && !finished) startTerm();
        });
      } else startTerm();
    };
    try {
      // A parent node:test test may have set its private serialization context.
      // The independent process must emit TAP rather than inherit that protocol.
      const childEnv = { ...process.env };
      delete childEnv.NODE_TEST_CONTEXT;
      child = spawnImpl(prefix[0], [...prefix.slice(1), file], {
        detached: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv,
      });
    } catch (error) {
      output.push(Buffer.from(`test-chunks: could not start ${prefix[0]}: ${error.message}\n`));
      finish(127);
      return;
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on("data", data => output.push(Buffer.from(data)));
    }
    child.stdout?.on("data", data => {
      stdout.push(Buffer.from(data));
      const lines = (pendingLine + data.toString()).split("\n");
      pendingLine = lines.pop();
      for (const line of lines) if (resultLine.test(line)) lastResultAt = now();
    });
    child.on("exit", () => { exitedAt = now(); });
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
    if (env.TEST_DIAG_DIR && child.pid) {
      startSnapshotTimer = setTimer(() => {
        startSnapshotController = new AbortController();
        const signal = startSnapshotController.signal;
        // Never await this snapshot on the file's completion/timeout path.
        snapshotProcesses(child.pid, { signal, diagnosticSpawn, setTimer, clearTimer })
          .then(snapshot => { if (!signal.aborted) startSnapshot = snapshot; })
          .catch(() => { /* best-effort, unavailable snapshot */ });
      }, START_SNAPSHOT_DELAY_MS);
    }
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
  const direct = inProcessPrefix(prefix);
  const state = options.state ?? signalState(signals);
  const results = [];
  let next = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(size, files.length) }, async () => {
      while (!state.code && next < files.length) {
        const index = next++;
        results[index] = await runFile(direct, files[index], { ...options, active: state.active, timeoutMs });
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
  // Reject invalid configuration in any chunk before starting any file.
  for (const command of chunks) parsePrefix(splitCommand(command).prefix);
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
    const allFiles = results.flatMap(result => result.files);
    log(`# test-chunks TAP totals ${JSON.stringify(tapTotals(allFiles))}`);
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
