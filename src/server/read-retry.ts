import type { SvcOptions } from "./db";
import { FlowError, logServerError, sqlStateForLog } from "./errors";

export function sqlDenied(error: unknown): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === "42501" || e?.cause?.code === "42501";
}

// Only for the three read-only owner snapshots. Each call repeats admission
// and opens a whole new transaction after svc has finished rolling back.
const backoffMs = [25, 75];
export async function readOwnerSnapshot<T>(
  tag: string, read: (options: SvcOptions) => Promise<T>,
): Promise<T | { state: "forbidden" | "unavailable" }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read({ isolation: "repeatable read", errorLog: "caller" });
    } catch (error) {
      if (sqlDenied(error) || (error instanceof FlowError && error.key === "errors.forbidden")) return { state: "forbidden" };
      const code = sqlStateForLog(error);
      if (attempt >= backoffMs.length || (code !== "40001" && code !== "40P01")) {
        logServerError(tag, error);
        return { state: "unavailable" };
      }
      // Downward jitter keeps the combined delay at or below 100 ms.
      const delay = backoffMs[attempt] - Math.floor(Math.random() * 10);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}
