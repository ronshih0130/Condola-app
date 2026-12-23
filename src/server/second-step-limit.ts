import { createHash } from "node:crypto";
import type { Client } from "pg";
import { LOCKOUT_LIMIT, LOCKOUT_MS } from "./lockout";

/**
 * PLT-34. Limit on second-step codes, counted per person across sign-ins and devices.
 * Same numbers as the password step (lockout.ts): 5 wrong codes, then a 15-minute wait that ends by itself.
 * A count that is not added to for 15 minutes starts over.
 *
 * An attempt is reserved before the code is read, by one statement that decides and counts under the row lock.
 * Call reserve and release outside any transaction: the count then stands whatever happens to the sign-in.
 * Rows live in app.b033_line_limits (server-only, keyed by a hash).
 */
type Db = Pick<Client, "query">;
/** The stored factor (authenticator or backup code) and switching the step on are counted separately. */
export type SecondStep = "2fa" | "enroll";

export function secondStepKey(userId: string, step: SecondStep) {
  return createHash("sha256").update(`second-step:${step}:${userId}`).digest("hex");
}

/** False while the person has to wait; the wait is not extended. */
export async function reserveSecondStep(db: Db, userId: string, step: SecondStep) {
  const reserved = await db.query(
    `INSERT INTO app.b033_line_limits (key_hash, attempts, reset_at)
     VALUES ($1, 1, now() + make_interval(secs => $3))
     ON CONFLICT (key_hash) DO UPDATE
       SET attempts = CASE WHEN b033_line_limits.reset_at <= now() THEN 1 ELSE b033_line_limits.attempts + 1 END,
           reset_at = EXCLUDED.reset_at
     WHERE b033_line_limits.reset_at <= now() OR b033_line_limits.attempts < $2
     RETURNING attempts`,
    [secondStepKey(userId, step), LOCKOUT_LIMIT, LOCKOUT_MS / 1000],
  );
  return reserved.rows.length === 1;
}

/** Thrown inside a transaction by secondStepCounted: the attempt has to be counted before the code is read. */
export class SecondStepUncounted extends Error {
  constructor(readonly userId: string, readonly step: SecondStep) { super("second step not counted yet"); }
}
const answers = new WeakMap<object, Map<string, boolean>>();

/** For a check inside a transaction that may roll back: may the code be read? Only inside countingSecondStep. */
export function secondStepCounted(db: Db, userId: string, step: SecondStep) {
  const answer = answers.get(db)?.get(secondStepKey(userId, step));
  if (answer === undefined) throw new SecondStepUncounted(userId, step);
  return answer;
}

/**
 * Runs a transaction that may ask secondStepCounted. The first question ends the transaction and gives its connection back; the attempt
 * is counted on its own, and the transaction runs once more from the start with the answer. Counting on a second connection while the
 * first is held would make enough simultaneous sign-ins wait for each other. Until the question, `run` may only do what a rollback undoes.
 * `count` must reserve on a connection of its own (reserveSecondStep).
 */
export async function countingSecondStep<T>(run: (use: (db: Db) => void) => Promise<T>,
  count: (userId: string, step: SecondStep) => Promise<boolean>): Promise<T> {
  const given = new Map<string, boolean>();
  for (;;) {
    try {
      return await run(db => { answers.set(db, given); });
    } catch (error) {
      if (!(error instanceof SecondStepUncounted)) throw error;
      const key = secondStepKey(error.userId, error.step);
      if (given.has(key)) throw error;
      given.set(key, await count(error.userId, error.step));
    }
  }
}

/** Give back a reservation whose code was never read. */
export async function releaseSecondStep(db: Db, userId: string, step: SecondStep) {
  await db.query(
    `UPDATE app.b033_line_limits SET attempts = greatest(attempts - 1, 0) WHERE key_hash = $1`,
    [secondStepKey(userId, step)],
  );
}

/** A right code starts the count over. Run it with the change the code allows, so both commit together. */
export async function clearSecondStep(db: Db, userId: string, step: SecondStep) {
  await db.query(`UPDATE app.b033_line_limits SET attempts = 0 WHERE key_hash = $1`, [secondStepKey(userId, step)]);
}
