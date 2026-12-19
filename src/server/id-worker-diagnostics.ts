// Test helper for src/server/id-worker.integration.test.ts only (CoS 2026-12-15: id-worker timeout follow-up).
// Import it BEFORE "wrangler": wrangler fixes its debug-log path when its module first loads, so the
// WRANGLER_LOG_PATH default below has to be an import side effect (ES imports run before any test code).
// Nothing here retries or catches assertion failures; it only reports where the time went.
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync, writeSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const WRANGLER_LOG_DIR = path.join(tmpdir(), `condola-wrangler-logs-${process.pid}`);
// Not `??=`: an empty WRANGLER_LOG_PATH="" (dotenv/CI) counts as unset.
if (!process.env.WRANGLER_LOG_PATH?.trim()) process.env.WRANGLER_LOG_PATH = WRANGLER_LOG_DIR;

const NO_LOG = "(no wrangler log written)";
const TAIL_BYTES = 64 * 1024;
const SECRET_NAME = String.raw`[A-Za-z0-9_.-]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|AUTH|COOKIE|CREDENTIAL|SESSION)[A-Za-z0-9_.-]*`;

/** Hides key material, credentials and connection strings (the worker vars carry the test ID-document keys). */
export function redact(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]*@\S*/gi, "<url-with-credentials>")
    .replace(/postgres(?:ql)?:(?:\\?\/){2}\S+/gi, "<db-url>")
    .replace(/\b(Authorization["']?\s*[:=]\s*["']?)[^\n"']+/gi, "$1<redacted>")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "<auth>")
    .replace(/\b((?:Set-)?Cookie["']?\s*:\s*)[^\n]*/gi, "$1<redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "<jwt>")
    .replace(new RegExp(String.raw`(["']?${SECRET_NAME}["']?\s*[:=]\s*)(["']?)[^\s"',}]+`, "gi"), "$1$2<redacted>")
    .replace(/(?<![0-9a-f])[0-9a-f]{32,}(?![0-9a-f])/gi, "<hex>")
    // Token-shaped runs (base64/base64url/random ids). `/` is left out so file paths stay readable;
    // a lookbehind instead of \b so runs starting with + or - are still caught.
    .replace(/(?<![A-Za-z0-9+_-])[A-Za-z0-9+_-]{32,}={0,2}/g, "<token>");
}

/** The last bytes of a file, without reading the whole file into memory. */
function readTail(file: string): string {
  const size = statSync(file).size;
  const length = Math.min(size, TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  let read = 0;
  try {
    read = readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  const text = buffer.subarray(0, read).toString("utf8");
  // Starting mid-file: drop the partial first line.
  return size > TAIL_BYTES ? text.slice(text.indexOf("\n") + 1) : text;
}

/**
 * The last `lines` lines of the newest wrangler log, redacted; a note when wrangler wrote none.
 * WRANGLER_LOG_PATH may name a directory or a single .log file. Never throws: it runs inside the watchdog timer.
 */
export function wranglerLogTail(lines = 80, where = process.env.WRANGLER_LOG_PATH?.trim() || WRANGLER_LOG_DIR): string {
  try {
    if (!where.trim() || !existsSync(where)) return NO_LOG;
    let file = where;
    if (statSync(where).isDirectory()) {
      const logs = readdirSync(where)
        .filter((name) => name.endsWith(".log"))
        .map((name) => ({ file: path.join(where, name), at: statSync(path.join(where, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      if (!logs.length) return NO_LOG;
      file = logs[0].file;
    }
    return redact(readTail(file).replace(/\n+$/, "").split("\n").slice(-lines).join("\n"));
  } catch (error) {
    return `(could not read wrangler log: ${redact(String((error as Error)?.message ?? error))})`;
  }
}

/** Removes the log directory this helper chose; leaves a caller-supplied WRANGLER_LOG_PATH alone. */
export async function removeOwnLogDir(): Promise<void> {
  if (process.env.WRANGLER_LOG_PATH !== WRANGLER_LOG_DIR) return;
  // Async: a synchronous recursive delete blocks the event loop on a busy disk.
  await rm(WRANGLER_LOG_DIR, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
}

/** Logs each phase's elapsed time as `[id-worker] phase <name> <ms>ms`, and remembers the phase in progress. */
export function phaseClock(report: (line: string) => void, now: () => number = () => performance.now()) {
  const start = now();
  let mark = start;
  let current = "start";
  return {
    phase(name: string) {
      const at = now();
      report(`[id-worker] phase ${current} ${Math.round(at - mark)}ms (total ${Math.round(at - start)}ms)`);
      mark = at;
      current = name;
    },
    current: () => current,
    elapsed: () => Math.round(now() - start),
  };
}

type Timers = {
  setTimeout: (fn: () => void, ms: number) => { unref?: () => unknown };
  clearTimeout: (timer: never) => void;
};

/**
 * Calls `onFire` once after `ms` unless cancelled. The timer is unref'd so it never keeps the process alive,
 * and an exception from `onFire` is swallowed so a diagnostic can never fail or crash the test run.
 */
export function watchdog(ms: number, onFire: () => void, timers: Timers = globalThis as unknown as Timers): () => void {
  const timer = timers.setTimeout(() => {
    try {
      onFire();
    } catch {
      // diagnostics only
    }
  }, ms);
  timer.unref?.();
  return () => timers.clearTimeout(timer as never);
}

/**
 * Writes one line to stderr synchronously, so it reaches the CI log even if the process is killed right
 * after or its event loop never runs again. A short write continues from where it stopped (the wrangler log
 * tail can exceed one pipe write); an error such as EAGAIN on a full pipe ends the attempt. Diagnostics only.
 */
export function writeLineSync(
  line: string,
  write: (fd: number, buffer: Buffer, offset: number, length: number) => number = writeSync,
): void {
  const buffer = Buffer.from(line.endsWith("\n") ? line : `${line}\n`);
  let offset = 0;
  try {
    while (offset < buffer.length) {
      const written = write(2, buffer, offset, buffer.length - offset);
      if (!(written > 0)) return;
      offset += written;
    }
  } catch {
    // diagnostics only
  }
}

type IntervalTimers = {
  setInterval: (fn: () => void, ms: number) => { unref?: () => unknown };
  clearInterval: (timer: never) => void;
};

/**
 * Every `ms`, reports how late that beat ran (event-loop lag) and the current phase. A blocked event loop
 * shows as missing beats and then one large lag; an await that never resolves shows as steady ~0 ms beats.
 * The interval is unref'd and a failing report is swallowed, so it can never keep the process alive or fail a test.
 */
export function loopLagMonitor(
  ms: number,
  report: (line: string) => void,
  label: () => string,
  now: () => number = () => performance.now(),
  timers: IntervalTimers = globalThis as unknown as IntervalTimers,
): () => void {
  let expected = now() + ms;
  const timer = timers.setInterval(() => {
    const at = now();
    const lag = Math.max(0, Math.round(at - expected));
    expected = at + ms;
    try {
      report(`[id-worker] loop beat lag ${lag}ms in phase ${label()}`);
    } catch {
      // diagnostics only
    }
  }, ms);
  timer.unref?.();
  return () => timers.clearInterval(timer as never);
}

/**
 * Resolves "done" when `work` settles in time, or "timeout" after `ms` (the work keeps running unobserved).
 * A rejection of `work` is passed through unchanged, so teardown errors still fail the test as before.
 * The timer is cleared as soon as either side settles.
 */
export function withDeadline(
  work: Promise<unknown>,
  ms: number,
  timers: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (timer: never) => void } =
    globalThis as never,
): Promise<"done" | "timeout"> {
  let timer: unknown;
  // Not unref'd: the deadline must keep the loop alive long enough to fire; it is always cleared below.
  const deadline = new Promise<"timeout">((resolve) => {
    timer = timers.setTimeout(() => resolve("timeout"), ms);
  });
  return Promise.race([work.then(() => "done" as const), deadline]).finally(() => timers.clearTimeout(timer as never));
}

/**
 * File count and total bytes under `dir`, walked asynchronously (lstat; links counted, not followed) so it
 * never blocks the event loop. Stops early after `maxEntries` entries or `budgetMs` (truncated: true). An entry
 * that disappears mid-walk is skipped; only an unreadable top-level dir reports `error`. Never throws.
 */
export async function dirStats(
  dir: string,
  { maxEntries = 50_000, budgetMs = 10_000, now = () => performance.now() } = {},
): Promise<{ files: number; bytes: number; truncated?: true; error?: string }> {
  let files = 0;
  let bytes = 0;
  let seen = 0;
  const started = now();
  const pending = [dir];
  while (pending.length) {
    if (now() - started > budgetMs) return { files, bytes, truncated: true };
    const current = pending.pop() as string;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (current === dir) return { files, bytes, error: (error as NodeJS.ErrnoException).code ?? "error" };
      continue;
    }
    for (const entry of entries) {
      if (++seen > maxEntries || now() - started > budgetMs) return { files, bytes, truncated: true };
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(file);
        continue;
      }
      try {
        bytes += (await lstat(file)).size;
        files += 1;
      } catch {
        // removed mid-walk
      }
    }
  }
  return { files, bytes };
}
