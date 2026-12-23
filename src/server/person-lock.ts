import { createHash } from "node:crypto";
import type { Client } from "pg";

/**
 * One lock order for whoever starts a session and whoever ends one. It is written down here only.
 *
 *   1. What the request itself is about, where there is such a thing: the switches that let it in (read FOR SHARE),
 *      an invitation with its flow, a LINE account (its canonical lock, then owner, identity, link), the contact.
 *   2. THE PERSON: their row in auth.users, through this file.
 *   3. The company: organizations, org_members, the session's company context.
 *   4. Sessions: auth_sessions.
 *   5. Two-step rows: auth_challenges, user_mfa.
 *
 * Nobody who starts or ends a session locks 3, 4 or 5 before holding 2. So for one person these run one after the
 * other: an ending sees every session that was started before it, and a session that starts after it reads again, under
 * the lock, what it relies on (the password, an open second step, the membership, the session it comes from).
 *
 * The lock is FOR NO KEY UPDATE. It excludes every other holder of this lock, FOR UPDATE and any change to the row,
 * but not the foreign-key check of an insert that names the person. Ordinary requests hold their own session row while
 * they write such rows, so FOR UPDATE here could wait for them while they wait for it. (Joining by LINE holds the row
 * FOR UPDATE at the same place in the order: it also checks that no other row names the person.)
 *
 * Every statement that takes the row also sets HOLD_LIMIT: when nothing comes from the app for that long, the database
 * ends the transaction, and the row is free again with nothing changed. So nothing outside the database is asked while
 * the row is held; LINE has answered before. That includes an UPDATE of the row, and a database function that takes it
 * (person-lock.test.ts finds both).
 */
type Sql = Pick<Client, "query">;

/** How long a sign-in waits for the person's row, or for any other lock, before it answers "please try again". */
export const SIGN_IN_LOCK_WAIT = "3s";

/**
 * For the select list of every statement that takes the row. True: for this transaction only. The connection has its
 * old value again after the commit or the rollback, because the pooler gives it to somebody else.
 */
export const HOLD_LIMIT = `set_config('idle_in_transaction_session_timeout', '5s', true) AS hold_limit`;
/** The longest the app waits for one of these transactions. A little longer than HOLD_LIMIT. */
const ANSWER_WAIT_MS = 6000;

/** The account has a password. */
export const HAS_PASSWORD = `coalesce(btrim(encrypted_password),'')<>''`;
/** Who may reset, for a query that calls auth.users `u`: whoever has a password, and whoever joined with LINE and entered
 * our code from the mail to this very address (PLT-59). With another address since then, the code proves nothing. */
export const MAY_RESET = `(coalesce(btrim(u.encrypted_password),'')<>'' OR EXISTS (SELECT 1 FROM app.plt59_email_codes c
  WHERE c.user_id = u.id AND c.consumed_at IS NOT NULL AND c.email_hash = encode(sha256(convert_to(u.email::text,'UTF8')),'hex')))`;
/** The password as it is now, as a digest. Read together with (or before) checking a password, compared under the lock. */
export const PERSON_MARK = `encode(sha256(convert_to(coalesce(encrypted_password,''),'UTF8')),'hex')`;
export const markOf = (encryptedPassword: string | null | undefined) =>
  createHash("sha256").update(encryptedPassword ?? "").digest("hex");

/**
 * What a sign-in relied on is no longer so, or its connection is gone. It carries the code of a lock that was not free: the answer is the same.
 * `reason` is for the log: one of these two fixed words, never the error it stands for.
 */
export class SignInAgain extends Error {
  readonly code = "55P03";
  constructor(readonly reason: "changed meanwhile" | "connection lost" = "changed meanwhile") { super("sign in again"); this.name = "SignInAgain"; }
}

/** The connection is gone, for one because the database ended it (HOLD_LIMIT). The next operation opens a new one. */
export function connectionLost(error: unknown) {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return ["25P03", "57P01", "ECONNRESET", "EPIPE"].includes(String(code ?? ""))
    || /Connection terminated|not queryable|socket has been closed/i.test(String(message ?? ""));
}

/** The database was busy with this person, or what the sign-in relied on has changed: "please try again". */
export function tryAgain(error: unknown) {
  return ["55P03", "57014", "40P01"].includes(String((error as { code?: unknown } | null)?.code ?? "")) || connectionLost(error);
}

/**
 * Runs a transaction that asks nothing but this connection, for at most ANSWER_WAIT_MS. Then the connection is closed
 * for good, and whatever waits for it fails with "please try again": a line that went silent never says so itself.
 */
export async function answerInTime<T>(client: Client, work: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => {
    client.connection.emit("end");
    try { client.connection.stream.destroy(); } catch { /* It is closed already. */ }
  }, ANSWER_WAIT_MS);
  try {
    return await work();
  } catch (error) {
    throw connectionLost(error) ? new SignInAgain("connection lost") : error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Takes the person's row for the rest of the transaction. `mark`: the password must still be the one that was checked.
 * A transaction that runs as another role (svc, tx) takes it in its `first` step.
 */
export async function lockPersonOn(client: Sql, userId: string, mark?: string): Promise<void> {
  const person = (await client.query<{ mark: string }>(
    `SELECT ${HOLD_LIMIT}, ${PERSON_MARK} AS mark FROM auth.users WHERE id = $1::uuid FOR NO KEY UPDATE`, [userId])).rows[0];
  if (mark !== undefined && person?.mark !== mark) throw new SignInAgain();
}

/** Everything of this person that waits for a code: open two-step set-ups and sign-ins at their second step. */
export const dropStepsOn = (client: Sql, userId: string) =>
  client.query(`DELETE FROM public.auth_challenges WHERE user_id = $1`, [userId]);
/** The open two-step set-ups only. */
export const dropSetUpsOn = (client: Sql, userId: string) =>
  client.query(`DELETE FROM public.auth_challenges WHERE user_id = $1 AND purpose = 'enroll'`, [userId]);

/**
 * Ends the person's sessions (all, or all but `keep`) together with everything that waits for a code, in the caller's
 * transaction.
 */
export async function endSessionsOn(client: Sql, userId: string, keep: string | null = null) {
  await lockPersonOn(client, userId);
  await client.query(
    `UPDATE auth_sessions SET revoked_at = now()
      WHERE user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [userId, keep],
  );
  await dropStepsOn(client, userId);
}
