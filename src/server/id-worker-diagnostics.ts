// Test helper for src/server/id-worker.integration.test.ts only (CoS 2026-12-15: id-worker timeout follow-up).
// Import it BEFORE "wrangler": wrangler fixes its debug-log path when its module first loads.
// Nothing here retries or catches assertion failures; it only reports where the time went.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const WRANGLER_LOG_DIR = path.join(tmpdir(), `condola-wrangler-logs-${process.pid}`);
process.env.WRANGLER_LOG_PATH ??= WRANGLER_LOG_DIR;

/** Hides key material and connection strings (the worker vars carry the test ID-document keys). */
export function redact(text: string): string {
  return text
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "<db-url>")
    .replace(/\b[0-9a-f]{32,}\b/gi, "<hex>")
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "<token>");
}

/** The last `lines` lines of the newest wrangler log, redacted; a note when wrangler wrote none. */
export function wranglerLogTail(lines = 80, dir = process.env.WRANGLER_LOG_PATH ?? WRANGLER_LOG_DIR): string {
  if (!existsSync(dir)) return "(no wrangler log written)";
  const logs = readdirSync(dir)
    .filter((name) => name.endsWith(".log"))
    .map((name) => ({ file: path.join(dir, name), at: statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  if (!logs.length) return "(no wrangler log written)";
  return redact(readFileSync(logs[0].file, "utf8").split("\n").slice(-lines).join("\n"));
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

/** Calls `onFire` once after `ms` unless cancelled. The timer is unref'd so it never keeps the process alive. */
export function watchdog(ms: number, onFire: () => void): () => void {
  const timer = setTimeout(onFire, ms);
  timer.unref();
  return () => clearTimeout(timer);
}
