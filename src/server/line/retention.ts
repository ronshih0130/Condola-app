import { svc } from "../db";
import { logServerError } from "../errors";

export type LineRecords = { events: number; dangers: number; reports: number };
type Expire = (limit: number) => Promise<{ due: LineRecords; gone: LineRecords }>;
const BATCH = 500, ROUNDS = 20;

const expire: Expire = limit => svc(null, async c => (await c.query("SELECT app.line_records_expire($1) v", [limit])).rows[0].v);

/**
 * LINE's event log and the helper's danger records are kept 90 days (Ron 2026-12-22), in production as well.
 * Once a night, after the ID-photo purge. Without the Worker setting LINE_RECORDS_DELETE=true it only counts and logs
 * the numbers. With it, it counts, then deletes in small batches, each in its own transaction.
 * What is left after 20 batches waits for the next night. Never throws. Logs counts only.
 */
export async function expireLineRecords(env: Record<string, string | undefined> = process.env, run: Expire = expire): Promise<void> {
  if (env.CONDOLA_ENV !== "staging" && env.CONDOLA_ENV !== "production") return;
  const gone: LineRecords = { events: 0, dangers: 0, reports: 0 };
  let due: LineRecords | null = null;
  try {
    due = (await run(0)).due;
    // Logged on every such night, also when nothing is old: a missing line means that the count did not run.
    if (env.LINE_RECORDS_DELETE !== "true") return console.info("line_records_90_days", JSON.stringify({ due, deleting: false }));
    if (!due.events && !due.dangers && !due.reports) return;
    for (let round = 0; round < ROUNDS; round++) {
      const batch = (await run(BATCH)).gone;
      for (const kind of ["events", "dangers", "reports"] as const) gone[kind] += batch[kind];
      if (Math.max(batch.events, batch.dangers, batch.reports) < BATCH) break;
    }
  } catch (error) { logServerError("line_records_90_days", error); }
  // Also after a failure: the batches before it are gone.
  if (due) console.info("line_records_90_days", JSON.stringify({ due, gone }));
}
