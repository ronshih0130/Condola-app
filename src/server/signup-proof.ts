import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import type { Client } from "pg";
import { query, withClient } from "./db";
import { dropStepsOn, endSessionsOn, HOLD_LIMIT } from "./person-lock";

/**
 * MGT-159: the confirmation of a sign-up asks for a password, unless this browser is the one that set it.
 *
 * The browser that signs up keeps a digest of the salted password that was stored for the account. It says nothing about
 * the password, needs no key, and stops fitting as soon as the password changes.
 */
type Db = Pick<Client, "query">;

export const SIGNUP_PROOF_SECONDS = 7 * 86400;
/** As long as the link of a reset mail: the ticket is a row of auth_password_resets. */
export const SIGNUP_PASSWORD_MINUTES = 60;

const digest = (userId: string, encrypted: string) => createHash("sha256").update(`signup-proof-v1:${userId}:${encrypted}`).digest("base64url");

export async function signupProof(userId: string): Promise<string | undefined> {
  const row = (await query<{ encrypted: string | null }>("SELECT encrypted_password AS encrypted FROM auth.users WHERE id = $1", [userId])).rows[0];
  return row?.encrypted?.trim() ? digest(userId, row.encrypted) : undefined;
}

function proofFits(proof: string | null | undefined, userId: string, encrypted: string | null) {
  if (!proof || !encrypted?.trim()) return false;
  const given = Buffer.from(proof), kept = Buffer.from(digest(userId, encrypted));
  return given.length === kept.length && timingSafeEqual(given, kept);
}

/** Whoever confirmed the address the account has now, or set a new password from a mail to it, has settled the password
 * (`u`: auth.users). An account that already works in a company has settled it too: earlier, a confirmation at the provider
 * alone wasn't noted here. */
const CONFIRMED = `SELECT 1 FROM public.funnel_events f WHERE f.user_id = u.id AND f.event_type = 'email_confirmed' AND lower(f.email) = lower(u.email)`;
const SETTLED = `(EXISTS (${CONFIRMED})
  OR (u.email_confirmed_at IS NOT NULL AND EXISTS (SELECT 1 FROM public.org_members m WHERE m.user_id = u.id AND m.status = 'active')))`;
const SIGNED_UP = `EXISTS (SELECT 1 FROM public.funnel_events f WHERE f.user_id = u.id AND f.event_type = 'signup_started')`;
/** An account that nobody has used here: no company, home, work, second factor or session. */
const UNUSED = `NOT (EXISTS (SELECT 1 FROM public.org_members m WHERE m.user_id = u.id)
  OR EXISTS (SELECT 1 FROM public.contacts c WHERE c.user_id = u.id)
  OR EXISTS (SELECT 1 FROM app.b026_vendor_accounts v WHERE v.user_id = u.id)
  OR EXISTS (SELECT 1 FROM public.user_mfa f WHERE f.user_id = u.id AND f.enabled)
  OR EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.user_id = u.id))`;

/** The confirmation of `u` asks for a password when the browser has no fitting proof. */
const ASKS = `(NOT ${SETTLED} AND (${SIGNED_UP} OR ${UNUSED}))`;

/** For the page of a confirmation link: true when this browser sets the password there. Reading it uses nothing. */
export async function signupLinkAsksPassword(link: { token?: string; tokenHash?: string }, proof: string | null | undefined): Promise<boolean> {
  const token = link.token?.trim(), tokenHash = link.tokenHash?.trim();
  if (!token && !tokenHash) return false;
  const person = (await query<{ id: string; encrypted: string | null; open: boolean }>(tokenHash
    ? `SELECT u.id::text AS id, u.encrypted_password AS encrypted, ${ASKS} AS open FROM auth.users u WHERE u.confirmation_token = $1`
    : `SELECT u.id::text AS id, u.encrypted_password AS encrypted, ${ASKS} AS open
         FROM public.signup_verifications v JOIN auth.users u ON u.id = v.user_id AND lower(u.email) = lower(v.email)
        WHERE v.token_hash = $1 AND v.used_at IS NULL AND v.expires_at > now()`,
    [tokenHash || createHash("sha256").update(token!).digest("hex")])).rows[0];
  return Boolean(person?.open) && !proofFits(proof, person.id, person.encrypted);
}

/** A sign-up whose confirmation hasn't come through here yet, also when the mail provider has already confirmed the address. */
const OPEN = `SELECT (${SIGNED_UP} AND NOT ${SETTLED}) AS open FROM auth.users u WHERE u.id = $1`;
export async function signupPasswordOpen(userId: string): Promise<boolean> {
  return Boolean((await query<{ open: boolean }>(OPEN, [userId])).rows[0]?.open);
}
export async function signupPasswordOpenOn(client: Db, userId: string): Promise<boolean> {
  return Boolean((await client.query<{ open: boolean }>(OPEN, [userId])).rows[0]?.open);
}

/** The mail of a reset went to `email`, and its link has set the password. For a sign-up that is as good as the confirmation. */
export async function resetSettlesOn(client: Db, userId: string, email: string) {
  await client.query(`INSERT INTO public.funnel_events (event_type, user_id, email, detail)
    SELECT 'email_confirmed', u.id, $2, '{"via":"reset"}'::jsonb FROM auth.users u WHERE u.id = $1 AND ${SIGNED_UP} AND NOT ${SETTLED}`, [userId, email]);
}

/** A change of address asks first: links of a reset, ours and the provider's, went to the address before. */
export async function dropResets(userId: string) {
  await query("UPDATE public.auth_password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [userId]);
  await query(`UPDATE auth.users SET recovery_token = '' WHERE id = $1 AND recovery_token <> '' RETURNING ${HOLD_LIMIT}`, [userId]);
  // The provider's own table of links, which older versions and the local stand-in don't have.
  if ((await query<{ present: boolean }>("SELECT to_regclass('auth.one_time_tokens') IS NOT NULL AS present")).rows[0]?.present) {
    await query("DELETE FROM auth.one_time_tokens WHERE user_id = $1 AND token_type::text = 'recovery_token'", [userId]);
  }
}

/** The provider's answer to a change of address is missing: whatever the address before has opened, ends. */
export async function changeUnknown(userId: string) {
  await dropResets(userId);
  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      await endSessionsOn(client, userId);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

/** The provider says that the new address is confirmed. Unless its own confirmation came through here, that was about the
 * address before. */
export async function closeMovedOn(client: Db, userId: string) {
  const own = (await client.query(`SELECT 1 FROM auth.users u WHERE u.id = $1 AND EXISTS (${CONFIRMED} AND f.detail->>'via' IS NULL)`, [userId])).rows[0];
  if (!own) await closePasswordOn(client, userId);
}

/** Nobody knows the stored password any more. */
const dropPasswordOn = (client: Db, userId: string) =>
  client.query(`UPDATE auth.users SET encrypted_password = crypt($2, gen_salt('bf')), updated_at = now() WHERE id = $1 RETURNING ${HOLD_LIMIT}`,
    [userId, randomBytes(32).toString("base64url")]);

/** Before the account gets a company: whoever is signed in without that password, for one with LINE, doesn't take it along. */
export async function dropOpenPasswordOn(client: Db, userId: string) {
  if (await signupPasswordOpenOn(client, userId)) await dropPasswordOn(client, userId);
}

/** The stored password is gone, with every session, waiting step, second factor and open link of the account. */
export async function closePasswordOn(client: Db, userId: string) {
  await dropPasswordOn(client, userId);
  await endSessionsOn(client, userId);
  await dropStepsOn(client, userId);
  await client.query("DELETE FROM public.user_mfa WHERE user_id = $1", [userId]);
  await client.query("UPDATE public.auth_password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [userId]);
  await client.query("UPDATE public.signup_verifications SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [userId]);
}

/**
 * Inside the confirmation of `email`, before it is written down. Null: the password stays. Undefined: the account has another
 * address by now. Otherwise the password is closed, and the ticket lets this browser set a new one.
 */
export async function settlePasswordOn(client: Db, userId: string, email: string, proof: string | null | undefined): Promise<string | null | undefined> {
  const person = (await client.query<{ encrypted: string | null; open: boolean }>(
    `SELECT ${HOLD_LIMIT}, u.encrypted_password AS encrypted, ${ASKS} AS open
       FROM auth.users u WHERE u.id = $1::uuid AND lower(u.email) = lower($2) FOR NO KEY UPDATE OF u`, [userId, email])).rows[0];
  if (!person) return undefined;
  if (!person.open || proofFits(proof, userId, person.encrypted)) return null;
  await closePasswordOn(client, userId);
  const ticket = randomBytes(32).toString("base64url");
  await client.query("INSERT INTO public.auth_password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))",
    [userId, createHash("sha256").update(ticket).digest("hex"), SIGNUP_PASSWORD_MINUTES]);
  return ticket;
}
