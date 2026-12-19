// Test helper for src/server/id-worker.integration.test.ts only (CoS 2026-12-15: id-worker timeout follow-up).
// Import it BEFORE "wrangler": wrangler fixes its debug-log path when its module first loads, so the
// WRANGLER_LOG_PATH default below has to be an import side effect (ES imports run before any test code).
// Nothing here retries or catches assertion failures; it only reports where the time went.
import { closeSync, existsSync, openSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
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
export function removeOwnLogDir(): void {
  if (process.env.WRANGLER_LOG_PATH !== WRANGLER_LOG_DIR) return;
  try {
    rmSync(WRANGLER_LOG_DIR, { recursive: true, force: true });
  } catch {
    // cleanup only; never fail a passing test over a temp dir
  }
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

/** A worker boot that did not finish within its budget. Only this error is retried; any other boot error propagates. */
export class BootTimeout extends Error {
  constructor(readonly attempt: number, readonly ms: number) {
    super(`[id-worker] boot attempt ${attempt} did not finish within ${ms}ms`);
    this.name = "BootTimeout";
  }
}

/**
 * CoS 12/15: the wrangler unstable_dev boot sometimes hangs on the loaded Mac. Each attempt gets `timeoutMs`; a hang
 * is retried at most `retries` times (default once) and every retry is reported to the CI log. Only the boot is
 * retried: a boot that rejects propagates at once, and nothing after the boot (warmup, uploads, asserts) is ever
 * retried. A boot that finishes after its attempt timed out is stopped, so no orphan worker is left running.
 */
export async function bootWithRetry<W>(
  start: () => Promise<W>,
  options: { timeoutMs: number; retries?: number; report: (line: string) => void; stopLate: (worker: W) => Promise<unknown> },
): Promise<W> {
  const retries = options.retries ?? 1;
  for (let attempt = 1; ; attempt += 1) {
    const pending = start();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new BootTimeout(attempt, options.timeoutMs)), options.timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([pending, timedOut]);
    } catch (error) {
      if (!(error instanceof BootTimeout)) throw error;
      pending.then(worker => options.stopLate(worker), () => undefined).catch(() => undefined);
      if (attempt > retries) throw error;
      options.report(`[id-worker] boot retry: ${error.message}; retrying (${attempt}/${retries})`);
    } finally {
      clearTimeout(timer);
    }
  }
}
