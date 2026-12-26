import { query } from "./db";
import { lockActive, LOCKOUT_MS } from "./lockout";

export function attemptKey(ip: string | null) {
  const value = (ip || "unknown").trim().slice(0, 128);
  return value || "unknown";
}

export async function attemptLocked(key: string) {
  const row = await query<{ locked_until: Date | null }>(
    `SELECT locked_until FROM portal_invite_attempts WHERE ip = $1`,
    [key],
  );
  return lockActive(row.rows[0]?.locked_until ?? null, new Date());
}

export async function noteAttempt(key: string, limit: number) {
  // The conflict row is locked before the condition and the new count are evaluated.
  // A non-null lock that passes the condition has ended, so this is failure one.
  const count = "CASE WHEN a.locked_until IS NULL THEN a.failed_count + 1 ELSE 1 END";
  const until = "clock_timestamp() + $3::int * interval '1 millisecond'";
  await query(
    `INSERT INTO portal_invite_attempts AS a (ip, failed_count, locked_until, updated_at)
     VALUES ($1, 1, CASE WHEN 1 >= $2::int THEN ${until} END, clock_timestamp())
     ON CONFLICT (ip) DO UPDATE SET
       failed_count = ${count},
       locked_until = CASE WHEN (${count}) >= $2 THEN ${until} END,
       updated_at = clock_timestamp()
     WHERE a.locked_until IS NULL OR a.locked_until <= clock_timestamp()`,
    [key, limit, LOCKOUT_MS],
  );
}
