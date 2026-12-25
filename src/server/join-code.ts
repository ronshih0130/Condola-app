import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Client } from "pg";
import { cookieName, JOIN_CODE_COOKIE } from "@/lib/cookie-names";
import { withClient } from "./db";

/**
 * PLT-81: a new account's address is confirmed with a code. The rows are PLT-59's (app.plt59_email_codes), without a LINE
 * flow, account or subject. A code belongs to one invitation, one address and the browser that asked for it.
 *
 * Checking and using are two steps. checkJoinCode has a transaction of its own, so a wrong try counts whatever happens
 * afterwards. spendJoinCodeOn runs inside the join, so a join that fails leaves the code as it was.
 */
type Db = Pick<Client, "query">;
export type JoinInvitation = { id: string; orgId: string };
export type JoinCodeState = "code" | "code_wrong" | "code_expired" | "code_locked";
export type JoinCodeLimit = "hour" | "day";
/** The right code for this address, with the moment the boxes were ticked. */
export type JoinProof = { id: string; email: string; code: string; agreedAt: Date };

export const JOIN_CODE_TRIES = 5;
const MAILS_AN_HOUR = 5, MAILS_A_DAY = 10, SECONDS_BETWEEN = 60;

type Row = { id: string; org_id: string; invitation_id: string; email_hash: string; code_hash: string; wrong_attempts: number;
  voided_at: Date | null; consumed_at: Date | null; delivery: string; live: boolean; wait: number };
const ROW = `id::text, org_id::text, invitation_id::text, email_hash, code_hash, wrong_attempts, voided_at, consumed_at, delivery,
  expires_at > clock_timestamp() AS live,
  greatest(0, ceil(extract(epoch FROM sent_at + interval '${SECONDS_BETWEEN} seconds' - clock_timestamp())))::int AS wait`;

export const emailHash = (email: string) => createHash("sha256").update(email).digest("hex");
const secret = () => {
  const value = process.env.ESIGN_EMAIL_SECRET ?? "";
  if (Buffer.byteLength(value) < 32) throw new Error("join codes are not configured");
  return value;
};
/** Exported for tests. */
export const joinCodeHash = (row: Pick<Row, "id" | "org_id" | "invitation_id" | "email_hash">, code: string) => createHmac("sha256", secret())
  .update(JSON.stringify(["condola-plt81-email-v1", row.id, row.org_id, row.invitation_id, row.email_hash, code])).digest("hex");
const matches = (row: Row, code: string) => /^\d{6}$/.test(code)
  && timingSafeEqual(Buffer.from(joinCodeHash(row, code), "hex"), Buffer.from(row.code_hash, "hex"));

export async function inOwnTransaction<T>(run: (c: Client) => Promise<T>): Promise<T> {
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query("SET LOCAL lock_timeout = '3s'");
      await c.query("SET LOCAL statement_timeout = '8s'");
      const result = await run(c);
      await c.query("COMMIT");
      return result;
    } catch (error) {
      try { await c.query("ROLLBACK"); } catch { /* The connection is already closing. */ }
      throw error;
    }
  });
}

/** Both limits count every code to this address, of whichever invitation or company, and those for joining with LINE. */
async function budgetOn(c: Db, invitationId: string, email: string) {
  const row = (await c.query<{ hour: number; day: number; wait: number | null }>(
    `SELECT greatest(count(*) FILTER (WHERE email_hash = $2 AND recent), count(*) FILTER (WHERE invitation_id = $1 AND recent))::int AS hour,
            count(*) FILTER (WHERE email_hash = $2)::int AS day,
            ceil(extract(epoch FROM max(sent_at) FILTER (WHERE email_hash = $2 AND delivery <> 'failed')
              + interval '${SECONDS_BETWEEN} seconds' - clock_timestamp()))::int AS wait
       FROM (SELECT *, sent_at > clock_timestamp() - interval '1 hour' AS recent FROM app.plt59_email_codes
              WHERE (email_hash = $2 OR invitation_id = $1) AND sent_at > clock_timestamp() - interval '1 day') sent`,
    [invitationId, emailHash(email)])).rows[0];
  const blocked: JoinCodeLimit | null = row.day >= MAILS_A_DAY ? "day" : row.hour >= MAILS_AN_HOUR ? "hour" : null;
  return { blocked, wait: Math.max(0, row.wait ?? 0) };
}

export type Reserved = { id: string; code: string } | { blocked: JoinCodeLimit } | { wait: number } | { closed: true };

/** One mail at a time for an invitation and for an address. The new code ends the invitation's older ones. */
export async function reserveJoinCode(invitation: JoinInvitation, email: string): Promise<Reserved> {
  return inOwnTransaction(async (c) => {
    const open = await c.query(
      `SELECT 1 FROM invitations WHERE id = $1 AND org_id = $2 AND status = 'pending' AND expires_at > clock_timestamp() FOR NO KEY UPDATE`,
      [invitation.id, invitation.orgId]);
    if (!open.rows[0]) return { closed: true };
    const hash = emailHash(email);
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('plt81-address:' || $1, 0))", [hash]);
    const { blocked, wait } = await budgetOn(c, invitation.id, email);
    if (blocked) return { blocked };
    if (wait > 0) return { wait };
    const older = (await c.query<Row>(`SELECT ${ROW} FROM app.plt59_email_codes
      WHERE invitation_id = $1 AND flow_id IS NULL AND sent_at > clock_timestamp() - interval '1 hour'`, [invitation.id])).rows;
    // Six digits can come twice. A code of an older mail must not start to work again.
    let code: string;
    do { code = String(randomInt(0, 1_000_000)).padStart(6, "0"); } while (older.some((row) => matches(row, code)));
    const id = randomUUID();
    await c.query(`UPDATE app.plt59_email_codes SET voided_at = clock_timestamp()
      WHERE invitation_id = $1 AND flow_id IS NULL AND voided_at IS NULL AND consumed_at IS NULL`, [invitation.id]);
    await c.query(`INSERT INTO app.plt59_email_codes(id, org_id, invitation_id, email_hash, code_hash) VALUES ($1, $2, $3, $4, $5)`,
      [id, invitation.orgId, invitation.id, hash,
        joinCodeHash({ id, org_id: invitation.orgId, invitation_id: invitation.id, email_hash: hash }, code)]);
    return { id, code };
  });
}

export async function noteDelivery(id: string, delivery: "accepted" | "failed") {
  await inOwnTransaction((c) => c.query(`UPDATE app.plt59_email_codes SET delivery = $2,
    voided_at = CASE WHEN $2 = 'failed' THEN coalesce(voided_at, clock_timestamp()) ELSE voided_at END WHERE id = $1`, [id, delivery]));
}

const rowOn = async (c: Db, held: { id: string; email: string }, invitation: JoinInvitation, lock = "") => (await c.query<Row>(
  `SELECT ${ROW} FROM app.plt59_email_codes
    WHERE id = $1 AND org_id = $2 AND invitation_id = $3 AND email_hash = $4 AND flow_id IS NULL${lock}`,
  [held.id, invitation.orgId, invitation.id, emailHash(held.email)])).rows[0] as Row | undefined;
const stateOf = (row: Row | undefined): JoinCodeState => !row ? "code_expired" : row.wrong_attempts >= JOIN_CODE_TRIES ? "code_locked"
  : row.voided_at || row.consumed_at || !row.live || row.delivery === "failed" ? "code_expired" : "code";

export type JoinCodeView = { state: JoinCodeState; wait: number; blocked: JoinCodeLimit | null };
/** What the card shows for the code this browser asked for. Reads only. */
export async function readJoinCode(held: { id: string; email: string }, invitation: JoinInvitation): Promise<JoinCodeView> {
  return withClient(async (c) => ({ state: stateOf(await rowOn(c, held, invitation)), ...await budgetOn(c, invitation.id, held.email) }));
}

/** Counts a wrong try and keeps it. The fifth ends the code. */
export async function checkJoinCode(held: { id: string; email: string }, invitation: JoinInvitation, code: string): Promise<"ok" | Exclude<JoinCodeState, "code">> {
  return inOwnTransaction(async (c) => {
    const row = await rowOn(c, held, invitation, " FOR UPDATE"), state = stateOf(row);
    if (!row || state !== "code") return state as Exclude<JoinCodeState, "code">;
    if (matches(row, code)) return "ok";
    await c.query(`UPDATE app.plt59_email_codes SET wrong_attempts = wrong_attempts + 1,
      voided_at = CASE WHEN wrong_attempts + 1 >= ${JOIN_CODE_TRIES} THEN clock_timestamp() END WHERE id = $1`, [row.id]);
    return row.wrong_attempts + 1 >= JOIN_CODE_TRIES ? "code_locked" : "code_wrong";
  });
}

const fits = (row: Row | undefined, code: string) => stateOf(row) === "code" && matches(row!, code);
/** Before the answer names an account. Reads only. */
export const joinCodeFits = (proof: JoinProof, invitation: JoinInvitation) =>
  withClient(async (c) => fits(await rowOn(c, proof, invitation), proof.code));

/** Inside the join. False: the code isn't good any more, so the caller rolls back. */
export async function spendJoinCodeOn(c: Db, proof: JoinProof, invitation: JoinInvitation): Promise<boolean> {
  const row = await rowOn(c, proof, invitation, " FOR UPDATE");
  if (!row || !fits(row, proof.code)) return false;
  await c.query("UPDATE app.plt59_email_codes SET consumed_at = clock_timestamp() WHERE id = $1", [row.id]);
  return true;
}

/** PLT-81-AC11. It is about this address: with another address the hash no longer fits, and nothing is proved. */
export async function markEmailProvedOn(c: Db, userId: string, email: string) {
  await c.query(`INSERT INTO app.proved_emails(user_id, email_hash) VALUES ($1, $2)
    ON CONFLICT (user_id) DO UPDATE SET email_hash = excluded.email_hash, proved_at = clock_timestamp()`, [userId, emailHash(email)]);
}

/**
 * What the browser keeps between the two steps, sealed: which code it asked for, the address, and the texts that were
 * ticked. Never a password, never the code. /join has no token in its address, so there it keeps the token and the name.
 */
export type HeldJoinCode = { id: string; email: string; shown: string; agreedAt: number; token: string; name?: string };
export const JOIN_CODE_SECONDS = 1800;
export const STAFF_SLOT = "staff";
export const joinCodeSlot = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 24);
export const joinCodeCookie = (slot: string) => `${cookieName(JOIN_CODE_COOKIE)}_${slot}`;
const sealKey = (slot: string) => createHmac("sha256", secret()).update(`plt81-join-code-v1:${joinCodeCookie(slot)}`).digest();

export function sealJoinCode(slot: string, held: HeldJoinCode): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", sealKey(slot), iv);
  const data = cipher.update(JSON.stringify([held, Date.now() + JOIN_CODE_SECONDS * 1000]), "utf8");
  return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]).toString("base64url");
}
/** Null for anything that isn't ours, belongs to another invitation or is too old. */
export function openJoinCode(slot: string, value: string | undefined, token?: string): HeldJoinCode | null {
  if (!value || !/^[\w-]{80,3000}$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", sealKey(slot), bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(-16));
    const [held, until] = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString()) as [HeldJoinCode, number];
    return until > Date.now() && (token === undefined || held.token === token) ? held : null;
  } catch { return null; }
}
