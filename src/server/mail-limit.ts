import { createHash } from "node:crypto";
import { resolveConnectionString, svc } from "./db";
import { formatTaipeiDate } from "./time";

// One bucket per environment database, independent of Worker, sender, org and recipient.
// This namespace never overlaps the per-flow scopes used by LINE admit().
export const MAIL_DAILY_KEY = createHash("sha256").update("mail:daily").digest("hex");

/** "full" only when the counter itself refused: today has fewer than `count` slots left. "over": no day has that many. */
export type MailSlots = "ok" | "full" | "over" | "failed";

/** All `count` slots or none. */
export async function reserveMailSlot(until: number, count = 1): Promise<boolean> {
  return await takeMailSlots(until, count) === "ok";
}

export async function takeMailSlots(until: number, count = 1): Promise<MailSlots> {
  if (!Number.isInteger(count) || count < 1) return "failed";
  const raw = process.env.MAIL_DAILY_LIMIT;
  if (typeof raw !== "string" || !/^[1-9]\d{0,2}$/.test(raw) || Number(raw) > 200 || !resolveConnectionString()?.trim()) return "failed";
  const limit = Number(raw);
  if (count > limit) return "over";
  const day = formatTaipeiDate(new Date(Date.now()));
  // svc always connects independently, even inside signing transactions. Only
  // this row is locked, and COMMIT completes before the provider can be called.
  const attempts = await svc(null, async client => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    const result = await client.query<{ attempts: number }>(
      `INSERT INTO app.b033_line_limits AS bucket (key_hash, attempts, reset_at)
       SELECT $1, $5::int, ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Taipei'
       WHERE $5::int BETWEEN 1 AND $2::int AND $3::date = (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date
         AND statement_timestamp() < $4::timestamptz
       ON CONFLICT (key_hash) DO UPDATE SET
         attempts = CASE WHEN bucket.reset_at < EXCLUDED.reset_at THEN $5::int ELSE bucket.attempts + $5::int END,
         reset_at = EXCLUDED.reset_at
       WHERE clock_timestamp() < LEAST(EXCLUDED.reset_at, $4::timestamptz)
         AND (bucket.reset_at < EXCLUDED.reset_at
           OR (bucket.reset_at = EXCLUDED.reset_at AND bucket.attempts BETWEEN 0 AND $2::int - $5::int))
       RETURNING attempts`, [MAIL_DAILY_KEY, limit, day, new Date(until).toISOString(), count]);
    return result.rows.length === 1 ? result.rows[0].attempts : null;
  }, { errorLog: "caller" });
  // Never reuse a reservation that crossed midnight or expired while waiting.
  const now = Date.now();
  if (now >= until || day !== formatTaipeiDate(new Date(now))) return "failed";
  if (attempts === null) return "full";
  return Number.isInteger(attempts) && attempts >= count && attempts <= limit ? "ok" : "failed";
}

/** Give back slots of `day` whose Email never reached a provider. The caller returns only its own, once, so the count
 * never falls below what was sent. A day that has passed is left alone. */
export async function returnMailSlots(day: string, count: number): Promise<void> {
  await svc(null, async client => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query(`UPDATE app.b033_line_limits SET attempts = attempts - $3::int
      WHERE key_hash = $1 AND reset_at = ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Taipei' AND attempts >= $3::int`, [MAIL_DAILY_KEY, day, count]);
  }, { errorLog: "caller" });
}
