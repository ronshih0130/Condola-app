import { query } from "./db";
import { lockActive, nextFailure } from "./lockout";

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
  const now = new Date();
  const row = await query<{ failed_count: number; locked_until: Date | null }>(
    `SELECT failed_count, locked_until FROM portal_invite_attempts WHERE ip = $1`,
    [key],
  );
  const current = row.rows[0];
  if (current && lockActive(current.locked_until, now)) return;
  const base = current && current.locked_until && !lockActive(current.locked_until, now) ? 0 : (current?.failed_count ?? 0);
  const next = nextFailure(base, now, limit);
  await query(
    `INSERT INTO portal_invite_attempts (ip, failed_count, locked_until, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (ip) DO UPDATE
       SET failed_count = EXCLUDED.failed_count, locked_until = EXCLUDED.locked_until, updated_at = now()`,
    [key, next.failedCount, next.lockedUntil],
  );
}

