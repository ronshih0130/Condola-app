import { cookieName, SESSION_COOKIE, CHALLENGE_COOKIE } from "@/lib/cookie-names";
import { handoverBeforeDeactivate } from "./b073-offboarding";
import { guardEffectiveSession, requireEffectivePerm } from "./b017-custom-role-governance";
import { createHash, randomBytes } from "node:crypto";
import type { Client } from "pg";
import { finishAfterResponse } from "./after-response";
import { writeAudit } from "./audit";
import { appendConsentOn, buildStoredConsent, writeConsent, writeConsentSql } from "./consent";
import { isJoinGateRefusal } from "./join-records";
import { teamInviteBlocked } from "./consent-gate";
import { query, withClient } from "./db";
import { insertLineSessionOn, insertMintContextOn, pickMintContextOn, type MintContext, type MintPick } from "./b041-session-context";
import { holdMail, mailLimited, mailReady, SERVICE_EMAIL, sendMail, spendHeldSlot, type MailHold } from "./mail";
import { accountMail } from "./b129-email-copy";
import { accountBrandV3 } from "./b129-account-brand";
import { consumePasswordReset } from "./reset-limit";
import { classifyPasswordGrant, gotrueVerifyBody, parseGenerateLink, parseGotrueUserId, passwordResetUrl } from "./signup-gotrue";
import { lineLoginEnabled } from "./demo";
import { errorLogFields, FlowError, mapDbError } from "./errors";
import { LOCKOUT_LIMIT, lockActive, nextFailure } from "./lockout";
import { passwordAcceptable } from "./password";
import { answerInTime, connectionLost, dropSetUpsOn, dropStepsOn, endSessionsOn, HAS_PASSWORD, HOLD_LIMIT, lockPersonOn, MAY_RESET, PERSON_MARK, SIGN_IN_LOCK_WAIT, SignInAgain, tryAgain } from "./person-lock";
import { resetSettlesOn, signupPasswordOpen, signupPasswordOpenOn } from "./signup-proof";
import { authEmailTaken } from "./portal-login";
import { portalTenantPartyAllowedOn, roomInviteTargetSql, roomInviteTargetAllowedOn } from "./portal-tenant-gate";
import {
  deletePortalInviteSecret,
  hashInviteToken,
  lockPortalContact,
  inviteAttemptLocked,
  mintedLoginEmail,
  noteBadInvite,
  noteTokenInviteAttempt,
  portalShownEmail,
  purgePortalInviteSecrets,
  tokenInviteLocked,
  withInviteLock,
} from "./portal-invite";
import { assertSeatAvailableOn, lockSeatOrganization } from "./seats";
import { clearSecondStep, releaseSecondStep, reserveSecondStep } from "./second-step-limit";
import { inviteBrandV3 } from "./invite-brand";
import { joinCodeFits, markEmailProvedOn, spendJoinCodeOn, type JoinInvitation, type JoinProof } from "./join-code";
import { losesPortalOn, noPasswordAnswerOn, pristineWizardUserOn, staffAccountOn, unusedAccountOn } from "./line/invite-join";
import { acceptedInviteLanding } from "./signing-invite";
import { assertTeamInvitesAllowed, teamInvitesAllowedForOrg } from "./team-invites";

export { hashInviteToken } from "./portal-invite";
import { changeCustomRoleMember } from "./b017-custom-role-governance";
import { assertPerm, can, PERMS } from "./perms";
import { appCookieOptions } from "./public-origin";
import { privacyFromSettings, type OwnerPrivacy } from "./privacy";
import { backupCodes, acceptSecondFactor, otpauthUrl, randomBase32 } from "./totp";
import type { OrgRole, Session } from "./types";
import { requireOrgScope } from "./org-guard";
import { transactionSettings } from "./tx-settings";

export { SESSION_COOKIE, CHALLENGE_COOKIE };

const RESET_MINUTES = 60;
const INVITE_DAYS = 7;

export type RequestMeta = { ua: string | null; ip: string | null };

export type SignInStep = { ok: false; step: "2fa" | "enroll"; challengeId: string; error?: never };

export type SignInResult =
  | { ok: true; token: string; remember: boolean; destination?: "firm" | "vendor" }
  | { ok: false; error: "invalid" | "locked" | "disabled" | "unconfirmed" | "unavailable" }
  | (SignInStep & { secret?: string; otpauth?: string; destination?: "firm" | "vendor" });

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function newToken() {
  return randomBytes(32).toString("base64url");
}

export function normalizeEmail(value: string) {
  const trimmed = value.trim().toLowerCase();
  const at = trimmed.indexOf("@");
  if (at <= 0 || at !== trimmed.lastIndexOf("@")) return null;
  // application/x-www-form-urlencoded turns "+" into a space. A local-part cannot contain spaces.
  const local = trimmed.slice(0, at).replaceAll(/\s+/g, "+");
  const domain = trimmed.slice(at + 1).trim();
  const email = `${local}@${domain}`;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function cookieBase() {
  return appCookieOptions();
}

export function sessionCookie(token: string, remember: boolean) {
  return {
    name: cookieName(SESSION_COOKIE),
    value: token,
    options: remember ? { ...cookieBase(), maxAge: 60 * 60 * 24 * 30 } : cookieBase(),
  };
}

export function challengeCookie(id: string) {
  return { name: cookieName(CHALLENGE_COOKIE), value: id, options: { ...cookieBase(), maxAge: 60 * 10 } };
}

export function startSignInStep(
  jar: Awaited<ReturnType<typeof import("next/headers").cookies>>,
  result: Pick<SignInStep, "challengeId" | "step">,
  next = "",
) {
  // /login redirects an already signed-in browser before rendering the challenge.
  const current = cookieName(SESSION_COOKIE);
  if (jar.get(current)) jar.set(current, "", appCookieOptions({ maxAge: 0 }));
  const cookie = challengeCookie(result.challengeId);
  jar.set(cookie.name, cookie.value, cookie.options);
  return `/login?step=${result.step}${next ? `&next=${encodeURIComponent(next)}` : ""}`;
}

function supabaseUrl() {
  return process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
}

async function localPasswordCheck(email: string, password: string): Promise<string | "unconfirmed" | null> {
  const result = await query<{ id: string; email_confirmed_at: Date | null }>(
    `SELECT id::text AS id, email_confirmed_at FROM auth.users
      WHERE lower(email) = lower($1)
        AND encrypted_password IS NOT NULL
        AND encrypted_password = crypt($2, encrypted_password)`,
    [email, password],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (!row.email_confirmed_at) return "unconfirmed";
  return row.id;
}

export async function verifyPassword(email: string, password: string): Promise<string | "unconfirmed" | "unavailable" | null> {
  const answer = await checkPassword(email, password);
  if (answer === null || answer === "unconfirmed" || answer === "unavailable") return answer;
  // MGT-159: confirmed with the mail provider only. The sign-up's own confirmation settles the password first.
  return await signupPasswordOpen(answer) ? "unconfirmed" : answer;
}

async function checkPassword(email: string, password: string): Promise<string | "unconfirmed" | "unavailable" | null> {
  const url = supabaseUrl();
  const anon = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  if (url && anon) {
    let remote: ReturnType<typeof classifyPasswordGrant> = "unavailable", status: number | null = null;
    try {
      const response = await fetch(`${url.replace(/\/$/, "")}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: { apikey: anon, "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      status = response.status;
      const body = await response.json().catch(() => ({}));
      remote = classifyPasswordGrant(response.status, body);
    } catch {
      remote = "unavailable";
    }
    if (typeof remote === "object") return remote.userId;
    // Only that it happened and the service's status (null: no answer). Never who signs in, nor what the service said.
    if (remote === "unavailable") console.warn("password check: the sign-in service gave no usable answer, the app's own check was used", { status });
    const local = await localPasswordCheck(email, password);
    if (remote === "unconfirmed" || local === "unconfirmed") return "unconfirmed";
    if (remote === "unavailable" && typeof local === "string") return local;
    return null;
  }
  return localPasswordCheck(email, password);
}

export async function setUserPassword(userId: string, password: string, email?: string): Promise<"ok" | "emailTaken"> {
  const url = supabaseUrl();
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  const nextEmail = email?.trim() ? email.trim().toLowerCase() : "";
  if (url && service) {
    try {
      const payload: { password: string; email?: string; email_confirm?: boolean } = { password };
      if (nextEmail) {
        payload.email = nextEmail;
        payload.email_confirm = true;
      }
      const response = await fetch(`${url.replace(/\/$/, "")}/auth/v1/admin/users/${userId}`, {
        method: "PUT",
        headers: {
          apikey: service,
          Authorization: `Bearer ${service}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      if (response.ok) return "ok";
      if (nextEmail) {
        const body = await response.text();
        if (response.status === 422 || response.status === 409 || /already been registered|email_exists|duplicate key/i.test(body)) {
          return "emailTaken";
        }
      }
    } catch {
      // Sign-in reads auth.users. A missing admin API still has to set that row.
    }
  }
  try {
    if (nextEmail) {
      await query(
        `UPDATE auth.users
            SET email = $2,
                encrypted_password = crypt($3, gen_salt('bf')),
                email_confirmed_at = coalesce(email_confirmed_at, now()),
                updated_at = now()
          WHERE id = $1`,
        [userId, nextEmail, password],
      );
    } else {
      await query(
        `UPDATE auth.users SET encrypted_password = crypt($2, gen_salt('bf')), updated_at = now() WHERE id = $1`,
        [userId, password],
      );
    }
  } catch (error) {
    if (nextEmail && authEmailTaken(error)) return "emailTaken";
    throw error;
  }
  return "ok";
}

async function primaryOrg(userId: string, client?: Pick<Client, "query">) {
  const read = <T extends Record<string, unknown>>(sql: string, args: unknown[]) => client ? client.query<T>(sql, args) : query<T>(sql, args);
  const member = await read<{ org_id: string }>(
    `SELECT org_id::text FROM org_members WHERE user_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1`,
    [userId],
  );
  if (member.rows[0]) return member.rows[0].org_id;
  const contact = await read<{ org_id: string }>(
    `SELECT org_id::text FROM contacts WHERE user_id = $1 AND archived_at IS NULL ORDER BY created_at LIMIT 1`,
    [userId],
  );
  return contact.rows[0]?.org_id ?? null;
}

async function failureState(email: string, now = new Date()) {
  const row = await query<{ failed_count: number; locked_until: Date | null }>(
    `SELECT failed_count, locked_until FROM auth_login_attempts WHERE email = $1`,
    [email],
  );
  const current = row.rows[0];
  if (current && lockActive(current.locked_until, now)) {
    return { locked: true as const, failedCount: current.failed_count };
  }
  const base = current && current.locked_until && !lockActive(current.locked_until, now) ? 0 : (current?.failed_count ?? 0);
  const next = nextFailure(base, now);
  await query(
    `INSERT INTO auth_login_attempts (email, failed_count, locked_until, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (email) DO UPDATE
       SET failed_count = EXCLUDED.failed_count, locked_until = EXCLUDED.locked_until, updated_at = now()`,
    [email, next.failedCount, next.lockedUntil],
  );
  return { locked: next.locked, failedCount: next.failedCount };
}

async function clearFailures(email: string) {
  await query(`DELETE FROM auth_login_attempts WHERE email = $1`, [email]);
}

async function accessState(userId: string, client?: Pick<Client, "query">) {
  const read = <T extends Record<string, unknown>>(sql: string, args: unknown[]) => client ? client.query<T>(sql, args) : query<T>(sql, args);
  const members = await read<{ status: string }>(
    `SELECT status::text FROM org_members WHERE user_id = $1`,
    [userId],
  );
  const activeMember = members.rows.some((row) => row.status === "active");
  const suspended = members.rows.some((row) => row.status === "suspended");
  if (activeMember) return "active" as const;
  if (suspended) return "disabled" as const;
  // Reuse the existing access lookup: OFF adds no connection/transaction and
  // never references a B-026 function (including before its migration exists).
  const portal = await read<{ portal: boolean; vendor_enabled: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM contacts WHERE user_id = $1 AND archived_at IS NULL AND (is_tenant OR is_owner)) AS portal,
            coalesce((SELECT value->'enabled'='true'::jsonb AND jsonb_typeof(value->'allowed_org_ids')='array'
                      AND jsonb_array_length(CASE WHEN jsonb_typeof(value->'allowed_org_ids')='array'
                        THEN value->'allowed_org_ids' ELSE '[]'::jsonb END)>0
                      FROM platform_settings WHERE key='vendor_account'),false) AS vendor_enabled`,
    [userId],
  );
  return portal.rows[0]?.portal ? "portal" as const : portal.rows[0]?.vendor_enabled ? "vendor_candidate" as const : "none" as const;
}

const FIRM_REQUIRES_MFA = `SELECT coalesce(bool_or(coalesce(o.settings->>'require_2fa', 'false') = 'true'), false) AS required
       FROM org_members m JOIN organizations o ON o.id = m.org_id
      WHERE m.user_id = $1 AND m.status = 'active'`;
async function firmRequiresMfa(userId: string) {
  const row = await query<{ required: boolean }>(FIRM_REQUIRES_MFA, [userId]);
  return Boolean(row.rows[0]?.required);
}

async function mfaRow(userId: string) {
  const row = await query<{ totp_secret: string | null; enabled: boolean; backup_code_hashes: string[] }>(
    `SELECT totp_secret, enabled, backup_code_hashes FROM user_mfa WHERE user_id = $1`,
    [userId],
  );
  return row.rows[0] ?? null;
}

/**
 * Existing cookie session insertion, optionally participating in an invitation transaction.
 * B-041 S-a2.4 (PLT-34, DESIGN-r3 §5): the protected session context is written on the same client, so the
 * session and its context commit or roll back together. Shadow mode: nothing consults the context yet.
 * Scope amendment (Ron, review r1 #2: 「Accept it (Recommended)」): a minted staff context makes the merged S-a2.1
 * status trigger end that company's staff-context sessions on a DIRECT-SQL suspension too (MGT-154-AC5, DESIGN-r3
 * §8.2). App suspension paths already revoke every session of the person, so app users see no difference.
 */
export async function createSessionOn(client: Pick<Client, "query">, userId: string, remember: boolean, meta: RequestMeta, context: MintContext = {},
  options: MintOptions = {}) {
  const token = newToken();
  await lockPersonOn(client, userId);
  const pick = options.pick !== undefined ? options.pick : await pickMintContextOn(client, userId, context);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO auth_sessions (user_id, token_hash, user_agent, ip, expires_at)
     VALUES ($1, $2, $3, $4, coalesce($6::timestamptz, now() + make_interval(hours => $5))) RETURNING id::text`,
    [userId, sha256(token), meta.ua?.slice(0, 300) ?? null, meta.ip, remember ? 24 * 30 : 12, options.expiresAt ?? null],
  );
  // B-041 S-a2.5: the LINE projection (with the proof's lineage) precedes the context in the same transaction.
  if (context.lineage?.method === "line") await insertLineSessionOn(client, inserted.rows[0].id, context.lineage);
  await insertMintContextOn(client, inserted.rows[0].id, userId, pick);
  return token;
}

/**
 * B-041 S-a2.5. `pick`: a context already chosen (and its member row locked) earlier in the caller's transaction.
 * `expiresAt`: a rotation keeps the superseded session's expiry, so the person's sign-in lifetime is unchanged.
 */
export type MintOptions = { pick?: MintPick | null; expiresAt?: Date };

/**
 * What a sign-in read before it took the person's lock and reads again under it. `mark`: the password it checked.
 * `member`: the person may sign in at all (not only suspended memberships).
 */
export type ReliedOn = { mark?: string; member?: boolean };

/** One transaction that starts a session or a second step: bounded waits, the person first, then what it relied on. */
async function signInTx<T>(userId: string, relied: ReliedOn, run: (client: Client) => Promise<T>): Promise<T> {
  return inTx(async (client) => {
    await client.query(`SET LOCAL lock_timeout = '${SIGN_IN_LOCK_WAIT}'`);
    await lockPersonOn(client, userId, relied.mark);
    if (relied.member && await accessState(userId, client) === "disabled") throw new SignInAgain();
    return run(client);
  });
}

/** A session without a second step: whether one is asked for is read again under the person's lock. */
export async function createSession(userId: string, remember: boolean, meta: RequestMeta, context: MintContext = {}, relied: ReliedOn = {}) {
  const token = await signInTx(userId, relied, async (client) => {
    const step = (await client.query<{ on: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM user_mfa WHERE user_id = $1 AND enabled) OR (${FIRM_REQUIRES_MFA}) AS on`, [userId])).rows[0];
    if (step?.on) throw new SignInAgain();
    // The session and its context (if there is a valid one to write) commit together.
    return createSessionOn(client, userId, remember, meta, context);
  });
  await writeAudit(await primaryOrg(userId), userId, "sign_in", { remember });
  return token;
}

/**
 * B-041 S-a2.5 (DESIGN-r3 §4 "MFA lineage", §10 MFA/session): the first factor's method provenance, fixed when the
 * challenge opens (app.auth_challenge_lineage_guard makes it immutable). `null`: no method to record (demo sign-in,
 * the signed-in settings enrolment); completing such a challenge writes no context, and never guesses Email.
 * A LINE challenge names its verified flow and the active owner at the proof generation.
 */
export type ChallengeLineage = { method: "email"; invitationId?: string } | { method: "line"; flowId: string; ownerId: string; ownerGeneration: string } | null;

type SignInContext = MintContext & ReliedOn & { invitationId?: string };

function challengeLineage(context: SignInContext): ChallengeLineage {
  const lineage = context.lineage ?? { method: "email" as const };
  if (lineage.method === "email") return { method: "email", invitationId: context.invitationId };
  if (lineage.method === "line" && lineage.flowId && lineage.ownerId && lineage.ownerGeneration) {
    return { method: "line", flowId: lineage.flowId, ownerId: lineage.ownerId, ownerGeneration: lineage.ownerGeneration };
  }
  return null;
}

// Invitation cookies bind a random nonce and the accepted invitation to one row.
// Reserve a distinct UUID version for these keys. Ordinary challenges use gen_random_uuid().
function invitationChallengeKey(handle: string) {
  const hash = sha256(handle);
  return hash.slice(0, 12) + "8" + hash.slice(13, 32);
}

function challengeReference(handle: string) {
  if (/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/.test(handle)) return { id: handle };
  const invite = /^[\w-]{43}\.([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/.exec(handle);
  return invite ? { id: invitationChallengeKey(handle), invitationId: invite[1] } : null;
}

async function openChallenge(userId: string, purpose: "2fa" | "enroll", remember: boolean, secret?: string, lineage: ChallengeLineage = null, relied: ReliedOn = {}) {
  return signInTx(userId, relied, (client) => openChallengeOn(client, userId, purpose, remember, secret, lineage));
}
async function openChallengeOn(client: Client, userId: string, purpose: "2fa" | "enroll", remember: boolean, secret: string | undefined, lineage: ChallengeLineage) {
  if (lineage?.method === "email" && lineage.invitationId) {
    const handle = `${newToken()}.${lineage.invitationId}`;
    await client.query(
      `INSERT INTO auth_challenges (id, user_id, purpose, remember, totp_secret, expires_at, b041_auth_method)
       VALUES ($1, $2, $3, $4, $5, now() + interval '10 minutes', 'email')`,
      [invitationChallengeKey(handle), userId, purpose, remember, secret ?? null],
    );
    return handle;
  }
  const line = lineage?.method === "line" ? lineage : null;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO auth_challenges (user_id, purpose, remember, totp_secret, expires_at, b041_auth_method, b041_owner_id, b041_owner_generation, b041_flow_id)
     VALUES ($1, $2, $3, $4, now() + interval '10 minutes', $5, $6::uuid, $7::bigint, $8::uuid) RETURNING id::text`,
    [userId, purpose, remember, secret ?? null, lineage?.method ?? null, line?.ownerId ?? null, line?.ownerGeneration ?? null, line?.flowId ?? null],
  );
  return inserted.rows[0].id;
}

export async function signIn(emailRaw: string, password: string, remember: boolean, meta: RequestMeta): Promise<SignInResult> {
  const email = normalizeEmail(emailRaw);
  if (!email || !password) {
    return { ok: false, error: "invalid" };
  }
  const existing = await query<{ failed_count: number; locked_until: Date | null }>(
    `SELECT failed_count, locked_until FROM auth_login_attempts WHERE email = $1`,
    [email],
  );
  if (existing.rows[0] && lockActive(existing.rows[0].locked_until, new Date())) {
    return { ok: false, error: "locked" };
  }
  const mark = await passwordMark(email);
  const userId = await verifyPassword(email, password);
  if (userId === "unconfirmed") return { ok: false, error: "unconfirmed" };
  if (userId === "unavailable") return { ok: false, error: "unavailable" };
  if (!userId) {
    const failed = await failureState(email);
    return { ok: false, error: failed.locked || failed.failedCount >= LOCKOUT_LIMIT ? "locked" : "invalid" };
  }
  await clearFailures(email);
  return continueSignIn(userId, email, remember, meta, {}, mark);
}

/** The password of this address as it is before it is checked. No account: a mark that fits none. */
async function passwordMark(email: string) {
  const row = await query<{ mark: string }>(`SELECT ${PERSON_MARK} AS mark FROM auth.users WHERE lower(email) = lower($1)`, [email]);
  return row.rows[0]?.mark ?? "";
}

/** person-lock.ts: this sign-in ends with "please try again". Only that and why, never who. */
function logSignInAgain(error: unknown) {
  console.warn("sign-in: ended with try again", { reason: error instanceof SignInAgain ? error.reason : connectionLost(error) ? "connection lost" : "account busy" });
}

async function continueSignIn(userId: string, email: string, remember: boolean, meta: RequestMeta, context: MintContext = {}, mark?: string): Promise<SignInResult> {
  const state = await accessState(userId);
  const access = state === "vendor_candidate" ? "none" : state;
  if (access === "disabled") return { ok: false, error: "disabled" };
  const vendor = state === "vendor_candidate" && await (await import("./vendor-accounts")).vendorAccountLoginAccess(userId);
  const firm = access === "none" && !vendor;
  const destination = firm ? { destination: "firm" as const } : vendor ? { destination: "vendor" as const } : {};
  const relied = { mark, member: true };
  try {
    const challenge = await signInChallenge(userId, email, remember, { ...context, ...relied });
    if (challenge) return { ...challenge, ...destination };
    const token = await createSession(userId, remember, meta, context, relied);
    return { ok: true, token, remember, ...destination };
  } catch (error) {
    if (!tryAgain(error)) throw error;
    logSignInAgain(error);
    return { ok: false, error: "unavailable" };
  }
}

/** After first-factor proof and any new membership commit, before creating a session. */
export async function signInChallenge(userId: string, email: string, remember: boolean, context: SignInContext = {}):
  Promise<(SignInStep & { secret?: string; otpauth?: string }) | null> {
  const factor = await mfaRow(userId);
  if (factor?.enabled) {
    const challengeId = await openChallenge(userId, "2fa", remember, undefined, challengeLineage(context), context);
    return { ok: false, step: "2fa", challengeId };
  }
  if (await firmRequiresMfa(userId)) {
    const secret = randomBase32();
    const profile = await query<{ email: string }>(`SELECT email FROM auth.users WHERE id = $1`, [userId]);
    const challengeId = await openChallenge(userId, "enroll", remember, secret, challengeLineage(context), context);
    return {
      ok: false,
      step: "enroll",
      challengeId,
      secret,
      otpauth: otpauthUrl(secret, profile.rows[0]?.email ?? email),
    };
  }
  return null;
}

/** Demo LINE Login: signs in the linked member. Does not call LINE. */
export async function signInWithLine(meta: RequestMeta): Promise<SignInResult> {
  if (!lineLoginEnabled()) return { ok: false, error: "invalid" };
  const linked = await query<{ id: string; email: string }>(
    `SELECT u.id::text AS id, u.email
       FROM profiles p
       JOIN auth.users u ON u.id = p.id
       JOIN org_members m ON m.user_id = p.id AND m.status = 'active'
      WHERE p.line_linked = true
      ORDER BY m.created_at
      LIMIT 1`,
  );
  const person = linked.rows[0];
  if (!person) return { ok: false, error: "invalid" };
  await writeAudit(await primaryOrg(person.id), person.id, "line_sign_in", {});
  // B-041 S-a2.4: demo-only sign-in (not production); it records no auth method, so no context.
  return continueSignIn(person.id, person.email, true, meta, { lineage: { method: "none" } });
}

/** With `userId`, only that person's own challenge is read. */
export async function peekChallenge(id: string, userId?: string) {
  const ref = challengeReference(id);
  if (!ref) return null;
  const row = await loadChallenge(ref.id);
  if (!row || (userId !== undefined && row.user_id !== userId)) return null;
  if (row.purpose === "enroll" && row.totp_secret) {
    return { purpose: row.purpose, secret: row.totp_secret, otpauth: otpauthUrl(row.totp_secret, row.email) };
  }
  return { purpose: row.purpose, secret: null as string | null, otpauth: null as string | null };
}

async function loadChallenge(id: string) {
  const row = await query<{
    id: string;
    user_id: string;
    purpose: "2fa" | "enroll";
    remember: boolean;
    totp_secret: string | null;
    email: string;
  }>(
    `SELECT c.id::text, c.user_id::text, c.purpose, c.remember, c.totp_secret, u.email
       FROM auth_challenges c JOIN auth.users u ON u.id = c.user_id
      WHERE c.id = $1 AND c.expires_at > now()`,
    [id],
  );
  return row.rows[0] ?? null;
}

type ChallengeRow = {
  id: string;
  user_id: string;
  purpose: "2fa" | "enroll";
  remember: boolean;
  totp_secret: string | null;
  method: "email" | "line" | "google" | null;
  owner_id: string | null;
  owner_generation: string | null;
  flow_id: string | null;
  flow_hash: string | null;
  flow_channel: string | null;
  flow_persona: "tenant" | "owner" | "vendor" | null;
  flow_org: string | null;
  flow_method: "email" | "line" | "google" | null;
  flow_owner_id: string | null;
  flow_owner_generation: string | null;
};

async function challengeOn(client: Pick<Client, "query">, id: string, lock: boolean) {
  const row = await client.query<ChallengeRow>(
    `SELECT c.id::text, c.user_id::text, c.purpose, c.remember, c.totp_secret,
            c.b041_auth_method AS method, c.b041_owner_id::text AS owner_id, c.b041_owner_generation::text AS owner_generation,
            c.b041_flow_id::text AS flow_id, f.verified_hash AS flow_hash, f.line_channel_id::text AS flow_channel,
            f.persona AS flow_persona, f.org_id::text AS flow_org, f.b041_auth_method AS flow_method,
            f.b041_owner_id::text AS flow_owner_id, f.b041_owner_generation::text AS flow_owner_generation
       FROM auth_challenges c LEFT JOIN app.b033_line_flows f ON f.id = c.b041_flow_id
      WHERE c.id = $1 AND c.expires_at > now()${lock ? " FOR UPDATE OF c" : ""}`,
    [id],
  );
  return row.rows[0] ?? null;
}

const sameLineage = (a: ChallengeRow, b: ChallengeRow) =>
  a.user_id === b.user_id && a.method === b.method && a.owner_id === b.owner_id && a.owner_generation === b.owner_generation
  && a.flow_id === b.flow_id && a.flow_hash === b.flow_hash && a.flow_method === b.flow_method && a.flow_owner_id === b.flow_owner_id
  && a.flow_owner_generation === b.flow_owner_generation && a.flow_org === b.flow_org && a.flow_persona === b.flow_persona;

/** B-041 S-a2.5: a LINE challenge is bound to its verified flow's own, non-null LINE proof lineage (never the current owner's). */
const flowProvesChallenge = (c: ChallengeRow) =>
  c.method === "line" && c.flow_method === "line" && c.flow_owner_id !== null && c.flow_owner_generation !== null
  && c.flow_owner_id === c.owner_id && c.flow_owner_generation === c.owner_generation;

const inviteHome = { tenant: "/t", owner: "/o/statements", team_member: "/auth/continue" } as const;

/**
 * B-041 S-a2.5 (DESIGN-r3 §4 "MFA lineage", §10 MFA/session; the B-075 S2 gate). One transaction, in the order of
 * person-lock.ts: for a LINE challenge its LINE account first (canonical provider lock, owner, identity, link), then the
 * person, then the challenge, read again. Choose the context (its member row locked), verify the
 * code under the user_mfa row lock, consume a backup code, recheck a LINE proof (the challenge still equals its
 * flow's stamped lineage; that owner active at that generation; the identity linked; the flow's company/persona portal
 * link live and mapped to this principal), consume the challenge, enrol, mint the session with the challenge's lineage (Email stays
 * Email; a LINE challenge writes its LINE projection; no recorded method writes no context), and audit. Any refusal
 * or error rolls all of it back: no session, the challenge and backup code unconsumed. A concurrent second
 * completion waits on the challenge row and then finds it gone. Results for Email users are unchanged.
 * The attempt is reserved for the person before that transaction (second-step-limit.ts). While the person has to
 * wait, no code is read, right or wrong: the answer is "locked", and the challenge and backup codes stay as they are.
 */
export async function completeSecondFactor(handle: string, code: string, meta: RequestMeta):
  Promise<SignInResult & { backupCodes?: string[]; inviteDestination?: string; inviteOrgId?: string }> {
  const ref = challengeReference(handle);
  if (!ref) return { ok: false, error: "invalid" };
  const challengeId = ref.id;
  const done = await withClient(client => answerInTime(client, async () => {
    const peek = await challengeOn(client, challengeId, false);
    if (!peek) return null;
    if (!await reserveSecondStep(client, peek.user_id, peek.purpose)) return "locked" as const;
    let codeRead = false;
    const refuse = async () => {
      await client.query("ROLLBACK");
      if (!codeRead) await releaseSecondStep(client, peek.user_id, peek.purpose);
      return null;
    };
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL lock_timeout = '${SIGN_IN_LOCK_WAIT}'`);
      const userId = peek.user_id;
      let line: MintContext | null = null;
      if (peek.method === "line") {
        if (!peek.flow_hash || !flowProvesChallenge(peek)) return refuse();
        await client.query("SELECT app.lock_line_owner('line',$1)", [peek.flow_hash]);
        // Retirement, a generation change, an unlinked identity, an unlinked portal link or a changed contact mapping
        // since the first factor: no session (fail closed). Same canonical -> owner -> identity -> link order as the
        // LINE sign-in (sessionFromFlowOn) and portal unlink (identity FOR UPDATE -> link), so an unlink that commits
        // first is seen here, and one that starts later waits for this transaction.
        const owner = await client.query(
          `SELECT 1 FROM app.line_identity_owners o WHERE o.id=$1::uuid AND o.provider_namespace='line'
             AND o.provider_user_hash=$2 AND o.state='active' AND o.generation=$3::bigint
             AND o.principal_snapshot=$4::uuid AND o.live_user_id=$4::uuid FOR SHARE`,
          [peek.owner_id, peek.flow_hash, peek.owner_generation, userId],
        );
        const identity = await client.query<{ id: string }>(
          `SELECT id::text FROM app.b033_line_identities WHERE line_channel_id=$1::uuid AND provider_user_hash=$2
             AND user_id=$3::uuid AND status='linked' AND unlinked_at IS NULL FOR SHARE`,
          [peek.flow_channel, peek.flow_hash, userId],
        );
        if (!owner.rows[0] || !identity.rows[0] || !peek.flow_id || !peek.flow_persona || !peek.flow_org) return refuse();
        // The applicable portal link: the flow's company/persona, live, and still mapped to this principal.
        const link = await client.query(
          `SELECT l.id FROM line_account_links l WHERE l.login_identity_id=$1::uuid AND l.org_id=$2::uuid AND l.persona=$3
             AND l.status='linked' AND l.unlinked_at IS NULL AND app.b033_contact_user(l.org_id,l.contact_id,l.persona)=$4::uuid FOR SHARE`,
          [identity.rows[0].id, peek.flow_org, peek.flow_persona, userId],
        );
        if (!link.rows[0]) return refuse();
        line = {
          lineage: { method: "line", identityId: identity.rows[0].id, flowId: peek.flow_id, ownerId: peek.owner_id, ownerGeneration: peek.owner_generation },
          hint: { role: peek.flow_persona, orgId: peek.flow_org },
        };
      }
      await lockPersonOn(client, userId);
      const challenge = await challengeOn(client, challengeId, true);
      if (!challenge || !sameLineage(peek, challenge) || (line && !flowProvesChallenge(challenge))) return refuse();
      let inviteDestination: string | undefined, inviteOrgId: string | undefined;
      let context: MintContext = line ?? { lineage: { method: "none" } };
      if (challenge.method === "email") context = {};
      if (ref.invitationId) {
        if (challenge.method !== "email") return refuse();
        const invite = (await client.query<{ kind: keyof typeof inviteHome; org_id: string }>(
          `SELECT kind, org_id FROM invitations WHERE id=$1 AND accepted_by=$2 AND status='accepted'
             AND kind IN ('team_member','owner','tenant')`, [ref.invitationId, userId],
        )).rows[0];
        if (!invite) return refuse();
        inviteDestination = inviteHome[invite.kind];
        if (invite.kind !== "team_member") inviteOrgId = invite.org_id;
        context.hint = { role: invite.kind === "team_member" ? "staff" : invite.kind, orgId: invite.org_id };
      }
      const pick = await pickMintContextOn(client, userId, context);
      if (ref.invitationId && !pick) return refuse();
      codeRead = true;
      if (challenge.purpose === "2fa") {
        const factor = (await client.query<{ totp_secret: string | null; backup_code_hashes: string[] }>(
          `SELECT totp_secret, backup_code_hashes FROM user_mfa WHERE user_id = $1 FOR UPDATE`, [userId])).rows[0] ?? null;
        const totpOk = acceptSecondFactor(factor?.totp_secret, code);
        const backup = sha256(code.trim().toUpperCase());
        const backupOk = !totpOk && Boolean(factor?.backup_code_hashes.includes(backup));
        if (!totpOk && !backupOk) return refuse();
        if (backupOk) {
          await client.query(
            `UPDATE user_mfa SET backup_code_hashes = array_remove(backup_code_hashes, $2), updated_at = now() WHERE user_id = $1`,
            [userId, backup],
          );
        }
      } else if (!acceptSecondFactor(challenge.totp_secret, code)) {
        return refuse();
      }
      await client.query(`DELETE FROM auth_challenges WHERE id = $1`, [challenge.id]);
      let codes: string[] | undefined;
      if (challenge.purpose === "enroll" && challenge.totp_secret) {
        codes = backupCodes();
        await client.query(
          `INSERT INTO user_mfa (user_id, totp_secret, enabled, backup_code_hashes, confirmed_at)
           VALUES ($1, $2, true, $3, now())
           ON CONFLICT (user_id) DO UPDATE
             SET totp_secret = EXCLUDED.totp_secret, enabled = true, backup_code_hashes = EXCLUDED.backup_code_hashes,
                 confirmed_at = now(), updated_at = now()`,
          [userId, challenge.totp_secret, codes.map((item) => sha256(item))],
        );
        await writeAudit(await primaryOrg(userId, client), userId, "mfa_enabled", {}, client);
      }
      const token = await createSessionOn(client, userId, challenge.remember, meta, context, { pick });
      await writeAudit(await primaryOrg(userId, client), userId, "sign_in", { remember: challenge.remember }, client);
      await clearSecondStep(client, userId, challenge.purpose);
      await client.query("COMMIT");
      return { token, remember: challenge.remember, codes, inviteDestination, inviteOrgId, userId };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (!tryAgain(error)) throw error;
      if (!codeRead) await withClient((other) => releaseSecondStep(other, peek.user_id, peek.purpose));
      logSignInAgain(error);
      return "again" as const;
    }
  })).catch((error) => {
    if (!tryAgain(error)) throw error;
    logSignInAgain(error);
    return "again" as const;
  });
  if (done === "locked") return { ok: false, error: "locked" };
  if (done === "again") return { ok: false, error: "unavailable" };
  if (!done) return { ok: false, error: "invalid" };
  // OWN-37-AC4: worked out again from the accepted invitation, so a signing that closed meanwhile is not the landing.
  const inviteDestination = (done.inviteDestination && ref.invitationId
    && await acceptedInviteLanding(ref.invitationId, done.userId)) || done.inviteDestination;
  return { ok: true, token: done.token, remember: done.remember, backupCodes: done.codes,
    ...(inviteDestination ? { inviteDestination } : {}), ...(done.inviteOrgId ? { inviteOrgId: done.inviteOrgId } : {}) };
}

async function sandboxOnlyAccount(email: string) {
  if (!process.env.DATABASE_URL) return false;
  try {
    const row = await query<{ live: boolean | null; sandbox: boolean | null }>(
      `SELECT bool_or(o.environment = 'live') AS live,
              bool_or(o.environment = 'sandbox') AS sandbox
         FROM auth.users u
         LEFT JOIN org_members m ON m.user_id = u.id AND m.status = 'active'
         LEFT JOIN organizations o ON o.id = m.org_id
        WHERE lower(u.email::text) = lower($1)
        GROUP BY u.id`,
      [email],
    );
    const found = row.rows[0];
    return Boolean(found && found.sandbox === true && found.live !== true);
  } catch (error) {
    console.error("password reset org", error instanceof Error ? error.message : "failed");
    return false;
  }
}

async function logPasswordReset(email: string, userId: string, messageId: string) {
  const id = userId || (await query<{ id: string }>(`SELECT id::text AS id FROM auth.users WHERE lower(email::text) = lower($1)`, [email])).rows[0]?.id || "";
  if (!id) return;
  try {
    const org = await query<{ id: string }>(
      `SELECT m.org_id::text AS id
         FROM org_members m
         JOIN organizations o ON o.id = m.org_id
        WHERE m.user_id = $1 AND m.status = 'active' AND o.environment = 'live'
        ORDER BY m.created_at
        LIMIT 1`,
      [id],
    );
    await query(
      `INSERT INTO email_log (org_id, kind, target_id, threshold, message_id)
       VALUES ($1, 'password_reset', $2, 0, $3)`,
      [org.rows[0]?.id ?? null, id, messageId],
    );
  } catch (error) {
    console.error("email_log", error instanceof Error ? error.message : "failed");
  }
}

async function deliverResetLink(email: string, link: string, userId: string, held?: MailHold) {
  const rendered = accountMail("reset", link, await accountBrandV3(userId));
  if (!rendered) return;
  const message = {
    to: email,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    replyTo: SERVICE_EMAIL,
  };
  spendHeldSlot(message, held);
  const sent = await sendMail(message, "password_reset");
  if (sent.ok) await logPasswordReset(email, userId, sent.messageId);
}

/** POST the recovery token. GET must not call this. A local reset token is minted only after GoTrue accepts it. */
export async function verifyRecoveryTokenHash(tokenHash: string) {
  const url = supabaseUrl();
  const anon = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  const hash = tokenHash.trim();
  if (!url || !anon || !hash) return { ok: false as const, error: "expired" as const };
  const response = await fetch(`${url.replace(/\/$/, "")}/auth/v1/verify`, {
    method: "POST",
    headers: { apikey: anon, "Content-Type": "application/json" },
    body: JSON.stringify(gotrueVerifyBody("recovery", hash)),
  });
  if (!response.ok) return { ok: false as const, error: "expired" as const };
  const user = parseGotrueUserId(await response.json().catch(() => ({})));
  if (!user) return { ok: false as const, error: "expired" as const };
  const token = newToken();
  await query(
    `INSERT INTO auth_password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))`,
    [user.id, sha256(token), RESET_MINUTES],
  );
  return { ok: true as const, token };
}

/** The account that may set a new password: it has one, or its person proved this address with our code. Any other account
 * signs in with LINE or joins with its invitation, so it is treated like an address without an account. A failed read
 * sends nothing. */
async function resettableAccount(email: string) {
  try {
    const row = await query<{ id: string }>(
      `SELECT u.id::text AS id FROM auth.users u WHERE lower(u.email::text) = lower($1) AND ${MAY_RESET}`,
      [email],
    );
    if (!row.rows[0]) return null;
    if (await sandboxOnlyAccount(email)) {
      console.warn("password reset skipped: sandbox org");
      return null;
    }
    return row.rows[0].id;
  } catch (error) {
    console.error("password reset account", error instanceof Error ? error.message : "failed");
    return null;
  }
}

/** Admin generate_link does not send. The message goes out through our mail module. Never throws: a missing address,
 * a failed call and a sent message all look the same to the caller. */
async function sendRecoveryLink(url: string, service: string, email: string, requestOrigin: string, held?: MailHold) {
  try {
    if (!await resettableAccount(email)) return;
    const response = await fetch(`${url.replace(/\/$/, "")}/auth/v1/admin/generate_link`, {
      method: "POST",
      headers: {
        apikey: service,
        Authorization: `Bearer ${service}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "recovery",
        email,
        options: { redirect_to: passwordResetUrl(requestOrigin) },
      }),
    });
    const link = response.ok ? parseGenerateLink(await response.json().catch(() => ({}))) : null;
    if (!link) return;
    const landing = new URL(passwordResetUrl(requestOrigin));
    landing.searchParams.set("token_hash", link.hashedToken);
    landing.searchParams.set("type", "recovery");
    await deliverResetLink(email, landing.toString(), link.userId, held);
  } catch (error) {
    console.error("password reset", error instanceof Error ? error.message : "failed");
  }
}

export async function requestPasswordReset(emailRaw: string, requestOrigin = "", meta: { ip?: string | null } = {}) {
  const email = normalizeEmail(emailRaw);
  if (!email) return { token: null as string | null };
  if (!(await consumePasswordReset(email, meta.ip))) {
    console.warn("password reset rate limited");
    return { token: null };
  }
  // Where a daily limit applies, take the slot before any account is looked up. An address without an account costs
  // one too, and nothing is given back: otherwise the answer after the last slot would tell whether the account exists.
  let held: MailHold | undefined;
  if (mailLimited() && (await mailReady()).ok) {
    const slot = await holdMail([email], "password_reset");
    if (slot === "limit") return { token: null, limited: true as const };
    if (typeof slot === "object") held = slot;
  }
  const url = supabaseUrl();
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (url && service) {
    // After the answer on Workers: how long it takes does not tell whether the address has an account.
    await finishAfterResponse(sendRecoveryLink(url, service, email, requestOrigin, held));
    return { token: null };
  }
  const userId = await resettableAccount(email);
  if (!userId) return { token: null };
  const token = newToken();
  await query(
    `INSERT INTO auth_password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))`,
    [userId, sha256(token), RESET_MINUTES],
  );
  await writeAudit(await primaryOrg(userId), userId, "password_reset_requested", {});
  const link = `${passwordResetUrl(requestOrigin)}/${encodeURIComponent(token)}`;
  try {
    await deliverResetLink(email, link, userId, held);
  } catch (error) {
    console.error("password reset", error instanceof Error ? error.message : "failed");
  }
  return { token };
}

/** Check the new password before a recovery token is consumed. */
export async function completePasswordReset(input: {
  token?: string;
  tokenHash?: string;
  type?: string;
  password: string;
  confirm: string;
}) {
  if (input.password !== input.confirm) return { ok: false as const, error: "mismatch" as const };
  if (!passwordAcceptable(input.password)) return { ok: false as const, error: "weak" as const };
  let token = (input.token ?? "").trim(), proves: string | null | undefined, mailed: string | null | undefined;
  if (!token) {
    if ((input.type ?? "").trim() !== "recovery" || !(input.tokenHash ?? "").trim()) {
      return { ok: false as const, error: "expired" as const };
    }
    // Before the provider spends the link: it would also count this as a sign-in.
    if ((await describeRecoveryHash(input.tokenHash ?? "", "recovery")) !== "ready") return { ok: false as const, error: "expired" as const };
    // Also before: the provider confirms the address when it takes the link.
    const link = (await query<{ email: string; proves: boolean }>(`SELECT lower(email::text) AS email, ${MAIL_PROVES} AS proves FROM auth.users WHERE recovery_token = $1`,
      [(input.tokenHash ?? "").trim()])).rows[0];
    proves = link?.proves ? link.email : null;
    // For a sign-up the first mail to the address is enough: a change of the address ends the links before it (dropResets).
    mailed = link?.email ?? null;
    const verified = await verifyRecoveryTokenHash(input.tokenHash ?? "");
    if (!verified.ok) return { ok: false as const, error: "expired" as const };
    token = verified.token;
  }
  return resetPassword(token, input.password, input.confirm, proves, mailed);
}

/** PLT-81-AC11: whoever opens the link of a reset mail has that mailbox. Only for an account that had a password, and whose
 * address was confirmed before: such an address no longer changes, so the mail went to the one the account has now. */
const MAIL_PROVES = `(${HAS_PASSWORD} AND email_confirmed_at IS NOT NULL)`;

/** A link of ours that may still be used. A failed read refuses it like an old link; only the log tells them apart. */
async function openReset(token: string) {
  try {
    const row = await query<{ user_id: string; expires_at: Date; used_at: Date | null; may_reset: boolean; proves: string | null }>(
      `SELECT user_id::text, expires_at, used_at, (SELECT lower(u.email::text) FROM auth.users u WHERE u.id = user_id AND ${MAIL_PROVES}) AS proves,
              EXISTS (SELECT 1 FROM auth.users u WHERE u.id = user_id AND ${MAY_RESET}) AS may_reset
         FROM auth_password_resets WHERE token_hash = $1`,
      [sha256(token)],
    );
    const reset = row.rows[0];
    return reset?.may_reset && !reset.used_at && reset.expires_at.getTime() > Date.now() ? reset : null;
  } catch (error) {
    console.error("reset link", error instanceof Error ? error.message : "failed");
    return null;
  }
}

export async function resetPassword(token: string, password: string, confirm: string, provesBefore?: string | null, mailedTo?: string | null) {
  if (password !== confirm) return { ok: false as const, error: "mismatch" as const };
  if (!passwordAcceptable(password)) return { ok: false as const, error: "weak" as const };
  const reset = await openReset(token);
  if (!reset) return { ok: false as const, error: "expired" as const };
  await setUserPassword(reset.user_id, password);
  const proved = provesBefore === undefined ? reset.proves : provesBefore;
  const mailed = mailedTo ?? proved;
  if (mailed) await withClient((client) => resetSettlesOn(client, reset.user_id, mailed));
  if (proved) {
    try { await withClient((client) => markEmailProvedOn(client, reset.user_id, proved)); }
    catch (error) { console.error("proved address", error instanceof Error ? error.name : "failed"); }
  }
  await query(`UPDATE auth_password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`, [reset.user_id]);
  const account = await query<{ email: string }>(`SELECT email FROM auth.users WHERE id = $1`, [reset.user_id]);
  if (account.rows[0]?.email) await clearFailures(account.rows[0].email);
  const othersEnded = await finishPassword("password_reset", reset.user_id, () => primaryOrg(reset.user_id));
  return { ok: true as const, othersEnded };
}

export async function describeReset(token: string) {
  return await openReset(token) ? "ready" as const : "expired" as const;
}

/** A recovery hash is ready only while its sent time is inside the 60-minute window. */
export function recoverySentAtStatus(sentAt: Date | null | undefined, now = Date.now()): "ready" | "expired" {
  if (!sentAt || Number.isNaN(sentAt.getTime())) return "expired";
  if (sentAt.getTime() + RESET_MINUTES * 60_000 <= now) return "expired";
  return "ready";
}

/**
 * Read whether a GoTrue recovery link is still unused. This does not call
 * /verify, so opening the page does not consume the token.
 * `missing` means that store is not present or has no row.
 */
async function readRecoverySentAt(sql: string, hash: string, now: number): Promise<"ready" | "expired" | "missing"> {
  try {
    const row = await query<{ sent_at: Date | null; may_reset: boolean }>(sql, [hash]);
    if (!row.rows[0]) return "missing";
    if (!row.rows[0].may_reset) return "expired";
    return recoverySentAtStatus(row.rows[0].sent_at, now);
  } catch (error) {
    console.error("recovery link", error instanceof Error ? error.message : "failed");
    return "expired";
  }
}

/** Server-side check for /reset?token_hash. Invalid, used, and expired links are `expired`. */
export async function describeRecoveryHash(tokenHash: string, type: string, now = Date.now()): Promise<"ready" | "expired"> {
  const hash = tokenHash.trim();
  if (!hash || type.trim().toLowerCase() !== "recovery") return "expired";
  if (!process.env.DATABASE_URL) return "expired";
  const fromUser = await readRecoverySentAt(
    `SELECT recovery_sent_at AS sent_at, ${MAY_RESET} AS may_reset FROM auth.users u WHERE recovery_token = $1 AND recovery_token <> ''`,
    hash,
    now,
  );
  if (fromUser !== "missing") return fromUser;
  const fromToken = await readRecoverySentAt(
    `SELECT coalesce(u.recovery_sent_at, t.created_at AT TIME ZONE 'UTC') AS sent_at, ${MAY_RESET} AS may_reset
       FROM auth.one_time_tokens t
       JOIN auth.users u ON u.id = t.user_id
      WHERE t.token_hash = $1 AND t.token_type::text = 'recovery_token'`,
    hash,
    now,
  );
  if (fromToken !== "missing") return fromToken;
  return "expired";
}

const TEAM_ROLES = new Set<OrgRole>(["admin", "manager", "accountant", "maintenance"]);

async function assertLastAdmin(orgId: string, userId: string, nextRole: OrgRole | null) {
  const row = await query<{ id: string; n: string }>(
    `SELECT user_id::text AS id, count(*) OVER ()::text AS n
       FROM org_members WHERE org_id = $1 AND role = 'admin' AND status = 'active'`,
    [orgId],
  );
  const admins = row.rows;
  const isAdmin = admins.some((admin) => admin.id === userId);
  const count = admins.length;
  if (isAdmin && count <= 1 && nextRole !== "admin") throw new FlowError("errors.lastAdmin");
}

function assertTeamAdmin(session: Session) {
  if (session.kind !== "staff" || session.role !== "admin" || (session.customRole && !can(session, "team.manage"))) throw new FlowError("errors.forbidden");
}

/** The name typed for a colleague, as it is stored with the invitation: at most 100 characters, "" when none was typed. */
function invitedName(raw: string) {
  return Array.from(raw.trim()).slice(0, 100).join("").trim();
}

export async function inviteMember(session: Session, input: { email: string; name: string; role: string }) {
  session = await guardEffectiveSession(session, "team.manage");
  assertTeamAdmin(session);
  assertTeamInvitesAllowed(session.orgId);
  const email = normalizeEmail(input.email);
  if (!email) throw new FlowError("errors.email");
  if (!TEAM_ROLES.has(input.role as OrgRole)) throw new FlowError("errors.required");
  const role = input.role as OrgRole;
  if (session.customRole && PERMS.some(([key]) => can(role, key) && !can(session, key))) throw new FlowError("errors.forbidden");
  const name = invitedName(input.name);
  const token = newToken();
  const issued = await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      if (session.customRole) await client.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [session.userId]);
      const organization = await lockSeatOrganization(client, session.orgId);
      if (session.environment !== "live" || organization.environment !== "live") {
        throw new FlowError("errors.teamInvitesSoon");
      }
      assertTeamInvitesAllowed(session.orgId);
      const duplicate = await client.query<{ team_invite: string | null }>(
        `SELECT NULL AS team_invite FROM profiles p JOIN org_members m ON m.user_id = p.id
          WHERE m.org_id = $1 AND lower(p.email::text) = lower($2) AND m.status <> 'removed'
         UNION ALL
         SELECT CASE WHEN kind = 'team_member' THEN id::text END FROM invitations
          WHERE org_id = $1 AND lower(email::text) = lower($2) AND status = 'pending' AND expires_at > now()`,
        [session.orgId, email],
      );
      // MGT-133-AC2a: an open staff invitation is pointed to. Any other use of the Email keeps its own message.
      const open = duplicate.rows.every((row) => row.team_invite) ? duplicate.rows[0]?.team_invite : null;
      if (open) throw new FlowError("errors.teamInviteOpen", { invitationId: open });
      if (duplicate.rows[0]) throw new FlowError("errors.emailTaken");
      await assertSeatAvailableOn(client, session.orgId, organization);
      // An expired invitation for this Email is replaced: withdrawn, or the list would show the colleague twice.
      await client.query(
        `UPDATE invitations SET status = 'revoked', invited_name = NULL
          WHERE org_id = $1 AND kind = 'team_member' AND status = 'pending' AND expires_at <= now() AND lower(email::text) = lower($2)`,
        [session.orgId, email],
      );
      const inserted = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO invitations (org_id, kind, role, email, code_hash, expires_at, invited_by, invited_name)
         VALUES ($1, 'team_member', $2::org_role, $3, $4, now() + make_interval(days => $5), $6, $7)
         RETURNING id::text, expires_at`,
        [session.orgId, role, email, sha256(token), INVITE_DAYS, session.userId, name || null],
      );
      await requireEffectivePerm(client, session, "team.manage");
      await client.query("COMMIT");
      return inserted.rows[0];
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  await writeAudit(session.orgId, session.userId, "invite_link_issued", {
    invitationId: issued.id, email, role,
  });
  return { token, email, invitationId: issued.id, expiresAt: issued.expires_at.toISOString() };
}

export async function resendInvite(session: Session, invitationId: string) {
  session = await guardEffectiveSession(session, "team.manage");
  assertTeamAdmin(session);
  assertTeamInvitesAllowed(session.orgId);
  const token = newToken();
  const issued = await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      if (session.customRole) await client.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [session.userId]);
      const organization = await lockSeatOrganization(client, session.orgId);
      if (session.environment !== "live" || organization.environment !== "live") {
        throw new FlowError("errors.teamInvitesSoon");
      }
      assertTeamInvitesAllowed(session.orgId);
      const found = await client.query<{
        org_id: string; kind: string; status: string; email: string; role: OrgRole;
        unexpired: boolean;
      }>(
        `SELECT org_id::text, kind::text, status::text, email::text, role::text,
                expires_at > clock_timestamp() AS unexpired
           FROM invitations WHERE id::text = $1 FOR UPDATE`,
        [invitationId],
      );
      const row = found.rows[0];
      if (row && row.org_id !== session.orgId) throw new FlowError("errors.forbidden");
      if (!row || row.kind !== "team_member" || row.status !== "pending" || !row.unexpired) {
        throw new FlowError("errors.teamInviteUnavailable");
      }
      if (session.customRole && PERMS.some(([key]) => can(row.role, key) && !can(session, key))) throw new FlowError("errors.forbidden");
      const updated = await client.query<{ expires_at: Date }>(
        `UPDATE invitations SET code_hash = $2, expires_at = now() + make_interval(days => $3)
          WHERE id::text = $1 RETURNING expires_at`,
        [invitationId, sha256(token), INVITE_DAYS],
      );
      await requireEffectivePerm(client, session, "team.manage");
      await client.query("COMMIT");
      return { email: row.email, role: row.role, expiresAt: updated.rows[0].expires_at.toISOString() };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  await writeAudit(session.orgId, session.userId, "invite_link_issued", {
    invitationId, email: issued.email, role: issued.role,
  });
  return { token, invitationId, email: issued.email, expiresAt: issued.expiresAt };
}

export async function revokeInvite(session: Session, invitationId: string) {
  session = await guardEffectiveSession(session, "team.manage");
  assertTeamAdmin(session);
  const updated = await query(
    `UPDATE invitations SET status = 'revoked', invited_name = NULL WHERE id = $1 AND org_id = $2 AND kind = 'team_member' AND status = 'pending'`,
    [invitationId, session.orgId],
  );
  if (updated.rowCount !== 1) throw new FlowError("errors.notFound");
  await writeAudit(session.orgId, session.userId, "invite_revoke", { invitationId });
}

export async function setMemberRole(session: Session, memberId: string, role: OrgRole) {
  session = await guardEffectiveSession(session, "team.manage");
  assertPerm(session, "team.manage");
  if (!TEAM_ROLES.has(role)) throw new FlowError("errors.required");
  if (await changeCustomRoleMember(session, memberId, { role })) {
    await writeAudit(session.orgId, session.userId, "role_change", { memberId, role });
    return;
  }
  const member = await query<{ user_id: string; role: OrgRole; is_billing_owner: boolean }>(
    `SELECT user_id::text, role::text, is_billing_owner FROM org_members WHERE id = $1 AND org_id = $2 AND status = 'active'`,
    [memberId, session.orgId],
  );
  const row = member.rows[0];
  if (!row) throw new FlowError("errors.notFound");
  if (row.is_billing_owner && role !== "admin") throw new FlowError("errors.lastAdmin");
  await assertLastAdmin(session.orgId, row.user_id, role);
  if (row.user_id === session.userId) throw new FlowError("errors.ownRole");
  await query(`UPDATE org_members SET role = $3::org_role WHERE id = $1 AND org_id = $2`, [memberId, session.orgId, role]);
  await writeAudit(session.orgId, session.userId, "role_change", { memberId, role });
}

export async function setMemberActive(session: Session, memberId: string, active: boolean, confirmed = false, handoverTarget?: string) {
  if (!session) throw new FlowError("errors.forbidden");
  session = await guardEffectiveSession(session, "team.manage");
  assertPerm(session, "team.manage");
  if (!active && !confirmed) throw new FlowError("errors.confirm");
  if (await changeCustomRoleMember(session, memberId, { active, handoverTarget })) {
    await writeAudit(session.orgId, session.userId, active ? "reactivate" : "deactivate", { memberId });
    return;
  }
  const member = await query<{ user_id: string; role: OrgRole }>(
    `SELECT user_id::text, role::text FROM org_members WHERE id = $1 AND org_id = $2`,
    [memberId, session.orgId],
  );
  const row = member.rows[0];
  if (!row) throw new FlowError("errors.notFound");
  if (!active) {
    await assertLastAdmin(session.orgId, row.user_id, null);
    if (row.user_id === session.userId) throw new FlowError("errors.ownRole");
    // B-041 S-a2.1 / MGT-154-AC5: the person first, then the member row (person-lock.ts).
    // The status write's trigger takes the principal again and cleans up A's binding/flows/staff contexts; the interim user-wide revoke (kept
    // until S-a2.9) and the audit commit in the same transaction.
    await withClient(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL lock_timeout = '3s'");
        await lockPersonOn(client, row.user_id);
        const handedOver = await handoverBeforeDeactivate(client, session, memberId, handoverTarget);
        await requireEffectivePerm(client, session, "team.manage");
        if (handedOver) await requireEffectivePerm(client, session, "tickets.update");
        await client.query(`UPDATE org_members SET status = 'suspended' WHERE id = $1 AND org_id = $2`, [memberId, session.orgId]);
        await endSessionsOn(client, row.user_id);
        await writeAudit(session.orgId, session.userId, "deactivate", { memberId }, client);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw mapDbError(error);
      }
    });
    return;
  }
  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      const organization = await lockSeatOrganization(client, session.orgId);
      const current = await client.query<{ status: string }>(
        `SELECT status::text FROM org_members WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [memberId, session.orgId],
      );
      if (!current.rows[0]) throw new FlowError("errors.notFound");
      if (current.rows[0].status !== "active") {
        await assertSeatAvailableOn(client, session.orgId, organization, false);
        await client.query(
          `UPDATE org_members SET status = 'active' WHERE id = $1 AND org_id = $2`,
          [memberId, session.orgId],
        );
      }
      await requireEffectivePerm(client, session, "team.manage");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  await writeAudit(session.orgId, session.userId, "reactivate", { memberId });
}

export type InviteKind = "team_member" | "owner" | "tenant" | "unknown";

export type InviteView =
  | { state: "ready"; kind: "team_member"; orgId: string; email: string; role: OrgRole; firm: string; inviter: string }
  | { state: "ready"; kind: "owner" | "tenant"; email: string; firm: string; collectEmail: boolean }
  | { state: "expired" | "revoked" | "used" | "invalid" | "locked" | "timeout"; kind: "team_member"; orgId?: string }
  | { state: "expired" | "revoked" | "used" | "invalid" | "locked" | "timeout"; kind: Exclude<InviteKind, "team_member"> };

function dbTimeout(error: unknown) {
  const code = typeof error === "object" && error && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  const message = error instanceof Error ? error.message : String(error);
  return (
    code === "55P03" ||
    code === "57014" ||
    /lock timeout|canceling statement due to statement timeout|statement timeout|timeout exceeded when trying to connect/i.test(message)
  );
}

/** MGT-133-AC2a: the name typed for a colleague, for the join page of an invitation that is still open. */
export async function teamInviteName(token: string): Promise<string> {
  const result = await query<{ invited_name: string | null }>(
    `SELECT invited_name FROM invitations
      WHERE code_hash = $1 AND kind = 'team_member' AND status = 'pending' AND expires_at > clock_timestamp()`,
    [hashInviteToken(token)],
  );
  return result.rows[0]?.invited_name ?? "";
}

export async function describeInvite(token: string, meta?: { ip: string | null }): Promise<InviteView> {
  return (await describeInviteForPage(token, meta)).view;
}

/**
 * B-005 S1 (PLT-56-AC1, 1124b #319): the invitation view plus page context only for a ready owner/tenant
 * invitation. All unavailable states return state and kind only, with no organization-specific context.
 * Brand flags come from the same describe SELECT; no extra statement.
 */
export type InvitePageContext = { orgId: string; firm: string; brandV3: boolean; /** Looks only, and only on top of brandV3. */ brandV4?: boolean };

export async function describeInviteForPage(
  token: string,
  meta?: { ip: string | null },
): Promise<{ view: InviteView; page: InvitePageContext | null }> {
  try {
    return await describeInviteOnce(token, meta);
  } catch (error) {
    if (dbTimeout(error)) return { view: { state: "timeout", kind: "unknown" }, page: null };
    throw error;
  }
}

async function describeInviteOnce(
  token: string,
  meta?: { ip: string | null },
): Promise<{ view: InviteView; page: InvitePageContext | null }> {
  const bare = (view: InviteView) => ({ view, page: null });
  if (await tokenInviteLocked(token)) return bare({ state: "locked", kind: "unknown" });
  if (meta && (await inviteAttemptLocked(meta.ip))) return bare({ state: "locked", kind: "unknown" });
  const row = await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL statement_timeout = '8s'`);
      await purgePortalInviteSecrets(client, "reset");
      const result = await client.query<{
        status: string;
        expires_at: Date;
        unexpired: boolean;
        kind: string;
        email: string | null;
        contact_email: string | null;
        org_id: string;
        environment: string;
        role: OrgRole | null;
        firm: string;
        inviter: string | null;
        brand_v2: unknown;
        brand_v3: unknown;
        brand_v4: unknown;
      }>(
        `SELECT i.status::text, i.expires_at, i.expires_at > clock_timestamp() AS unexpired,
                i.kind::text, i.email::text, c.email::text AS contact_email,
                i.org_id::text AS org_id, o.environment::text, i.role::text, o.name AS firm, p.display_name AS inviter,
                o.feature_flags -> 'brand_v4' AS brand_v4,
                o.feature_flags -> 'brand_v2' AS brand_v2, o.feature_flags -> 'brand_v3' AS brand_v3
           FROM invitations i
           JOIN organizations o ON o.id = i.org_id
           LEFT JOIN contacts c ON c.id = i.contact_id AND c.org_id = i.org_id
           LEFT JOIN profiles p ON p.id = i.invited_by
          WHERE i.code_hash = $1`,
        [hashInviteToken(token)],
      );
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is already closing.
      }
      throw error;
    }
  });
  const invite = row.rows[0];
  const kind: InviteKind =
    invite?.kind === "team_member" || invite?.kind === "owner" || invite?.kind === "tenant" ? invite.kind : "unknown";
  const reject = (state: "expired" | "revoked" | "used" | "invalid", badKind: InviteKind) => {
    if (badKind === "team_member") return bare({ state: "invalid", kind: badKind });
    return bare({ state, kind: badKind } as InviteView);
  };
  if (!invite) return reject("invalid", "unknown");
  if (kind === "team_member" && (
    invite.environment !== "live" || !teamInvitesAllowedForOrg(invite.org_id)
  )) return reject("invalid", kind);
  if (invite.status === "accepted") return reject("used", kind);
  if (invite.status === "revoked") return reject("revoked", kind);
  if (invite.status !== "pending" ||
      (kind === "team_member" ? !invite.unexpired : invite.expires_at.getTime() <= Date.now())) {
    return reject("expired", kind);
  }
  if (kind === "team_member" && invite.role && invite.email) {
    return bare({ state: "ready", kind, orgId: invite.org_id, email: invite.email, role: invite.role, firm: invite.firm, inviter: invite.inviter ?? "" });
  }
  if (kind === "owner" || kind === "tenant") {
    const email = portalShownEmail(invite.email, invite.contact_email);
    const page: InvitePageContext = { orgId: invite.org_id, firm: invite.firm,
      ...(invite.brand_v4 === true ? { brandV4: true } : {}),
      brandV3: inviteBrandV3({ v2: invite.brand_v2, v3: invite.brand_v3 }) };
    return { view: { state: "ready", kind, email, firm: invite.firm, collectEmail: email === "" }, page };
  }
  return reject("invalid", kind);
}

/** Hosted team logins must be provisioned by GoTrue, including identities and tokens. */
export async function upsertInvitedUser(client: Client, email: string, name: string, password: string) {
  const existing = await client.query<{ id: string; has_password: boolean; matches: boolean; claimed?: boolean }>(
    `SELECT id::text,
            (encrypted_password IS NOT NULL AND btrim(encrypted_password) <> '') AS has_password,
            (encrypted_password IS NOT NULL AND encrypted_password = crypt($2, encrypted_password)) AS matches,
            (EXISTS (SELECT 1 FROM contacts c WHERE c.user_id = u.id)
              OR EXISTS (SELECT 1 FROM org_members m WHERE m.user_id = u.id)) AS claimed
       FROM auth.users u WHERE lower(email) = lower($1)`,
    [email, password],
  );
  const account = existing.rows[0];
  // Like portal acceptance, never replace an established password.
  if (account?.has_password && !account.matches) return null;
  // The admin holds the raw link, so it proves nothing about an existing login.
  // A login without a password that already serves a contact or a firm is
  // someone else's account waiting for its own invite; never give it a password here.
  if (account && !account.has_password && account.claimed) return null;

  let id = account?.id ?? "";
  const url = supabaseUrl();
  if (url && !account?.has_password) {
    const service = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
    if (!service) throw new Error("Invite login provisioning unavailable");
    const response = await fetch(
      `${url.replace(/\/$/, "")}/auth/v1/admin/users${id ? `/${encodeURIComponent(id)}` : ""}`,
      {
        method: id ? "PUT" : "POST",
        headers: {
          apikey: service,
          Authorization: `Bearer ${service}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email, password, email_confirm: true }),
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!response.ok) throw new Error("Invite login provisioning unavailable");
    const user = parseGotrueUserId(await response.json().catch(() => ({})));
    if (!user || (id && user.id !== id)) throw new Error("Invite login provisioning unavailable");
    id = user.id;
  } else if (!url && !account?.has_password) {
    // The local Postgres stub has no GoTrue service.
    if (id) {
      await client.query(
        `UPDATE auth.users
            SET encrypted_password = crypt($2, gen_salt('bf')),
                email_confirmed_at = coalesce(email_confirmed_at, now()),
                updated_at = now()
          WHERE id = $1 RETURNING ${HOLD_LIMIT}`,
        [id, password],
      );
    } else {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data, role, aud)
         VALUES (gen_random_uuid(), $1, crypt($2, gen_salt('bf')), now(), $3::jsonb, 'authenticated', 'authenticated')
         RETURNING id::text`,
        [email, password, JSON.stringify({ name })],
      );
      id = inserted.rows[0].id;
    }
  }
  await client.query(
    `INSERT INTO profiles (id, display_name, email, locale) VALUES ($1, $2, $3, 'zh-TW')
     ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, email = EXCLUDED.email`,
    [id, name, email],
  );
  return id;
}

async function notePortalReject(token: string, ip: string | null) {
  await query(`SELECT crypt($1, gen_salt('bf'))`, ["portal-email"]);
  await noteTokenInviteAttempt(token);
  await noteBadInvite(ip);
}

function portalBindError(error: unknown) {
  if (dbTimeout(error) || connectionLost(error)) return "timeout" as const;
  const message = error instanceof Error ? error.message : String(error);
  if (/contacts_org_user_(owner|tenant)_uniq|contacts_org_user_uniq/i.test(message)) return "bound" as const;
  if (authEmailTaken(error)) return "auth" as const;
  return null;
}

/** Insert-only login provisioning in one savepoint. PLT-59 passes null for a passwordless LINE account. */
export async function provisionAcceptedLogin(
  client: Client,
  input: { email: string; name: string; phone: string | null; password: string | null },
) {
  await client.query(`SAVEPOINT portal_accept_user`);
  try {
    await client.query(`SET LOCAL ROLE service_role`);
    const user = await client.query<{ id: string }>(
      `SELECT app.provision_portal_user($1, $2, $3) AS id`,
      [input.email, input.name, input.phone],
    );
    await client.query(`RESET ROLE`);
    await client.query(
      `UPDATE auth.users
          SET encrypted_password = CASE WHEN $2::text IS NULL THEN NULL ELSE crypt($2, gen_salt('bf')) END,
              email_confirmed_at = coalesce(email_confirmed_at, now()),
              updated_at = now()
        WHERE id = $1`,
      [user.rows[0].id, input.password],
    );
    await client.query(`RELEASE SAVEPOINT portal_accept_user`);
    return user.rows[0].id;
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT portal_accept_user`);
    await client.query(`RESET ROLE`);
    if (authEmailTaken(error)) return null;
    throw error;
  }
}

/** The open invitation with its contact, for the code and for the join. */
async function pendingPortalInvite(token: string, kind: "owner" | "tenant") {
  const pendingFor = (roomTarget = false) => query<{
    id: string;
    org_id: string;
    contact_id: string;
    lease_id: string | null;
    user_id: string | null;
    login_email: string | null;
    contact_email: string | null;
    display_name: string;
    phone_e164: string | null;
  }>(
    `SELECT i.id::text, i.org_id::text, i.contact_id::text, i.lease_id::text, c.user_id::text AS user_id,
            u.email::text AS login_email, c.email::text AS contact_email, c.display_name, c.phone_e164
       FROM invitations i
       JOIN contacts c ON c.id = i.contact_id AND c.org_id = i.org_id
       LEFT JOIN auth.users u ON u.id = c.user_id
      WHERE i.code_hash = $1 AND i.kind = $2::invitation_kind
        AND i.status = 'pending' AND i.expires_at > now()
        AND c.archived_at IS NULL
        AND CASE i.kind WHEN 'owner' THEN c.is_owner WHEN 'tenant' THEN c.is_tenant AND ${roomTarget ? roomInviteTargetSql("i") : `EXISTS (
          SELECT 1 FROM lease_parties lp JOIN organizations o ON o.id=lp.org_id
           WHERE lp.org_id = i.org_id AND lp.contact_id = i.contact_id AND lp.lease_id = i.lease_id
             AND (lp.role='primary' OR (lp.role='co_tenant' AND o.feature_flags->'cotenant_portal_invite'='true'::jsonb))
        )`} ELSE false END`,
    [hashInviteToken(token), kind],
  );
  const pending = await pendingFor();
  return pending.rows[0] ?? (kind === "tenant" ? (await pendingFor(true)).rows[0] : undefined);
}

async function acceptPortalInvite(
  token: string,
  password: string,
  meta: RequestMeta,
  kind: "owner" | "tenant",
  emailRaw: string,
  sessionEmail: string,
  signInOnly = false,
  proof: JoinProof | null = null,
) {
  const row = await pendingPortalInvite(token, kind);
  if (!row) return { ok: false as const, error: "invalid" as const, kind };

  let target = portalShownEmail(row.login_email, row.contact_email);
  if (!target) {
    const chosen = normalizeEmail(emailRaw);
    if (!chosen || mintedLoginEmail(chosen)) {
      await notePortalReject(token, meta.ip);
      return { ok: false as const, error: "email" as const, kind };
    }
    target = chosen;
  }
  // PLT-81: the code was for the address of then.
  if (proof && target.trim().toLowerCase() !== proof.email) return { ok: false as const, error: "code_expired" as const, kind };

  const signedIn = sessionEmail.trim().toLowerCase();
  if (signedIn && signedIn !== target.trim().toLowerCase()) {
    return { ok: false as const, error: "account" as const, kind };
  }

  const account = await query<{ id: string; has_password: boolean; matches: boolean; mark: string }>(
    `SELECT id::text AS id,
            (encrypted_password IS NOT NULL AND btrim(encrypted_password) <> '') AS has_password,
            (encrypted_password IS NOT NULL AND encrypted_password = crypt($2, encrypted_password)) AS matches,
            ${PERSON_MARK} AS mark
       FROM auth.users
      WHERE lower(email) = lower($1)`,
    [target, password],
  );
  const existing = account.rows[0];
  // MGT-159: as at sign-in, a sign-up that nobody confirmed doesn't sign in here either.
  if (existing?.matches && await signupPasswordOpen(existing.id)) existing.matches = false;
  // PLT-81-AC8: the mailbox is theirs, so they may know that it has an account. The typed password never replaces the old one.
  if (proof && existing && (existing.has_password || existing.id !== row.user_id)) {
    if (!(await joinCodeFits(proof, { id: row.id, orgId: row.org_id }))) return { ok: false as const, error: "code_expired" as const, kind };
    if (await withClient((client) => staffAccountOn(client, existing.id))) return { ok: false as const, error: "staff_account" as const, kind };
    return { ok: false as const, error: existing.has_password ? "exists" as const
      : await withClient((client) => noPasswordAnswerOn(client, target, kind, row.org_id, row.contact_id)), kind };
  }
  if (existing?.has_password && !existing.matches) {
    await notePortalReject(token, meta.ip);
    return { ok: false as const, error: "auth" as const, kind };
  }
  // Staff choose the contact email and hold the raw link, so the link proves
  // nothing about an existing login. A login without a password may get its
  // first password only from an invite issued for that same login.
  if (existing && !existing.has_password && existing.id !== row.user_id) {
    await notePortalReject(token, meta.ip);
    return { ok: false as const, error: "auth" as const, kind };
  }
  const passwordVerified = Boolean(existing?.has_password && existing.matches);
  // B-005 S1 (PLT-56-AC6) 「登入並加入」: sign-in join never creates or first-sets a login. Without an existing
  // account whose password matched, it fails with the same "auth" answer and counter as a wrong password,
  // so the response does not reveal whether the account exists.
  if (signInOnly && !passwordVerified) {
    await notePortalReject(token, meta.ip);
    return { ok: false as const, error: "auth" as const, kind };
  }

  let saved: { userId: string; mark?: string } | { conflict: true } | { refused: "code_expired" | "exists" | "line" | "company" | "staff_account" } | null = null;
  try {
    saved = await withClient(async (client) => {
      try {
        await client.query("BEGIN");
        await client.query(`SELECT ${transactionSettings()}`);
        await client.query(`SET LOCAL statement_timeout = '8s'`);
        await client.query(`SET LOCAL lock_timeout = '3s'`);
        // S2B-G6 / S2B-LOCK (MGT-160 / PLT-56; PR-090 a): all orgs.
        await lockPortalContact(client, row.contact_id);
        const invite = await client.query<{ lease_id: string | null; expires_at: Date }>(
          `SELECT lease_id::text, expires_at FROM invitations WHERE id = $1 AND code_hash = $2
             AND org_id = $3 AND contact_id = $4 AND kind = $5::invitation_kind
             AND status = 'pending' AND expires_at > clock_timestamp() FOR UPDATE`,
          [row.id, hashInviteToken(token), row.org_id, row.contact_id, kind],
        );
        if (!invite.rows[0] || invite.rows[0].expires_at.getTime() <= Date.now()) {
          await client.query("ROLLBACK");
          return null;
        }
        const contact = (await client.query<{ user_id: string | null; display_name: string; phone_e164: string | null; email: string | null }>(
          `SELECT user_id::text, display_name, phone_e164, email::text FROM contacts
            WHERE id = $1 AND org_id = $2 AND archived_at IS NULL
              AND CASE $3 WHEN 'owner' THEN is_owner WHEN 'tenant' THEN is_tenant ELSE false END
            FOR NO KEY UPDATE`, [row.contact_id, row.org_id, kind],
        )).rows[0];
        // A changed binding is not authority to overwrite a different login.
        if (!contact || contact.user_id !== row.user_id) {
          await client.query("ROLLBACK");
          return null;
        }
        if (kind === "tenant") {
          if (!(invite.rows[0].lease_id
            ? await portalTenantPartyAllowedOn(client, row.org_id, invite.rows[0].lease_id, row.contact_id, true)
            : await roomInviteTargetAllowedOn(client,row.org_id,row.id,row.contact_id,true))) {
            await client.query("ROLLBACK");
            return null;
          }
        }
        if (proof) {
          const shown = portalShownEmail(row.login_email, contact.email);
          if ((shown && shown.toLowerCase() !== proof.email) || !(await spendJoinCodeOn(client, proof, { id: row.id, orgId: row.org_id }))) {
            await client.query("ROLLBACK");
            return { refused: "code_expired" as const };
          }
        }
        let userId = existing?.id ?? contact.user_id ?? "";
        if (!userId) {
          const created = await provisionAcceptedLogin(client, {
            email: target,
            name: contact.display_name,
            phone: contact.phone_e164,
            password,
          });
          if (!created) {
            await client.query("ROLLBACK");
            // Somebody made the account meanwhile: the next press finds it.
            return proof ? { refused: "exists" as const } : { conflict: true as const };
          }
          userId = created;
        } else if (signInOnly && passwordVerified && await staffAccountOn(client, userId)) {
          // Only for who has the password, and before anything is written: the link stays good.
          await client.query("ROLLBACK");
          return { refused: "staff_account" as const };
        } else if (!passwordVerified) {
          // Lock the login and recheck it here: a password set since the lookup, or one
          // the lookup never saw (no account matched the shown email), is never replaced.
          const login = await client.query<{ has_password: boolean }>(
            `SELECT (encrypted_password IS NOT NULL AND btrim(encrypted_password) <> '') AS has_password, ${HOLD_LIMIT}
               FROM auth.users WHERE id = $1 FOR UPDATE`,
            [userId],
          );
          // Without its password, a login that already serves another contact is not rewritten or rebound.
          const elsewhere = await client.query(
            `SELECT 1 FROM contacts WHERE user_id = $1 AND id <> $2 LIMIT 1 FOR SHARE NOWAIT`,
            [userId, row.contact_id],
          );
          if (!login.rows[0] || login.rows[0].has_password || elsewhere.rows[0]) {
            await client.query("ROLLBACK");
            return proof ? { refused: login.rows[0]?.has_password ? "exists" as const : await noPasswordAnswerOn(client, target, kind, row.org_id, row.contact_id) } : { conflict: true as const };
          }
          // PLT-81-AC8: a first password only for the unused account that was made for this contact, not for one that
          // somebody uses already, for one with LINE. A new link for the same contact changes nothing about that.
          if (!(await pristineWizardUserOn(client, userId, row.contact_id))) {
            await client.query("ROLLBACK");
            return proof ? { refused: await noPasswordAnswerOn(client, target, kind, row.org_id, row.contact_id) } : { conflict: true as const };
          }
          await client.query(
            `UPDATE auth.users
                SET email = $2,
                    encrypted_password = crypt($3, gen_salt('bf')),
                    email_confirmed_at = coalesce(email_confirmed_at, now()),
                    updated_at = now()
              WHERE id = $1`,
            [userId, target, password],
          );
          await client.query(`UPDATE profiles SET email = $2 WHERE id = $1`, [userId, target]);
        }
        const bound = await client.query(
          `UPDATE contacts
              SET user_id = $2,
                  email = CASE
                    WHEN email IS NULL OR lower(email::text) LIKE '%@demo.condola.local' THEN $3
                    ELSE email
                  END,
                  updated_at = now()
            WHERE id = $1
              AND org_id = $4
              AND (user_id IS NULL OR user_id = $2 OR user_id = $5)`,
          [row.contact_id, userId, target, row.org_id, contact.user_id],
        );
        if (bound.rowCount !== 1) {
          await client.query("ROLLBACK");
          return null;
        }
        await client.query(
          `UPDATE invitations SET email = $2, status = 'accepted', accepted_by = $3, accepted_at = now() WHERE id = $1`,
          [row.id, target, userId],
        );
        await deletePortalInviteSecret(client, row.id);
        // PLT-81-AC4: account, address, consent and the used code are saved together, or none of them.
        if (proof) await saveProvedJoinOn(client, userId, proof, "portal");
        // The password that was checked, or the one that has just been set.
        const mark = passwordVerified ? existing.mark
          : (await client.query<{ mark: string }>(`SELECT ${PERSON_MARK} AS mark FROM auth.users WHERE id = $1`, [userId])).rows[0]?.mark;
        await client.query("COMMIT");
        return { userId, mark };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    });
  } catch (error) {
    const bind = portalBindError(error);
    if (bind === "timeout") return { ok: false as const, error: "timeout" as const, kind };
    if (bind === "auth") {
      await notePortalReject(token, meta.ip);
      return { ok: false as const, error: bind, kind };
    }
    if (bind === "bound") return { ok: false as const, error: "bound" as const, kind };
    if (isJoinGateRefusal(error)) return { ok: false as const, error: "invalid" as const, kind };
    console.error("portal accept failed", error);
    return { ok: false as const, error: "failed" as const, kind };
  }
  if (saved && "conflict" in saved) {
    await notePortalReject(token, meta.ip);
    return { ok: false as const, error: "auth" as const, kind };
  }
  if (saved && "refused" in saved) return { ok: false as const, error: saved.refused, kind };
  if (!saved || !("userId" in saved)) return { ok: false as const, error: "invalid" as const, kind };
  await writeAudit(row.org_id, saved.userId, "portal_invite_accept", {
    kind,
    contactId: row.contact_id,
    invitationId: row.id,
    ...(proof ? { emailCode: true } : {}),
  });
  // B-041 S-a2.4: the accepted invitation is the server-verified evidence for this session's context.
  // OWN-37-AC4 / TEN-60-AC8: an invitation to sign goes straight to that signing.
  const destination = await acceptedInviteLanding(row.id, saved.userId) ?? inviteHome[kind];
  const challenge = await signInChallenge(saved.userId, target, true, { invitationId: row.id, mark: saved.mark });
  if (challenge) return { ...challenge, kind, destination };
  const sessionToken = await createSession(saved.userId, true, meta, { hint: { role: kind, orgId: row.org_id } }, { mark: saved.mark });
  return {
    ok: true as const,
    token: sessionToken,
    role: null,
    kind,
    destination,
    orgId: row.org_id,
  };
}

export async function acceptInvite(
  token: string,
  name: string,
  password: string,
  confirm: string,
  meta: RequestMeta,
  emailRaw = "",
  sessionEmail = "",
  consent = false,
  signInOnly = false,
  proof: JoinProof | null = null,
) {
  try {
    return await withInviteLock(token, () => acceptInviteOnce(token, name, password, confirm, meta, emailRaw, sessionEmail, consent, signInOnly, proof));
  } catch (error) {
    if (dbTimeout(error)) return { ok: false as const, error: "timeout" as const, kind: "unknown" as const };
    throw error;
  }
}

async function acceptInviteOnce(
  token: string,
  name: string,
  password: string,
  confirm: string,
  meta: RequestMeta,
  emailRaw = "",
  sessionEmail = "",
  consent = false,
  signInOnly = false,
  proof: JoinProof | null = null,
) {
  const { view, page } = await describeInviteForPage(token, meta);
  if (view.state !== "ready") return { ok: false as const, error: view.state, kind: view.kind };
  if (teamInviteBlocked(view.kind, consent)) {
    return { ok: false as const, error: "consent" as const, kind: "team_member" as const };
  }
  if (view.kind === "owner" || view.kind === "tenant") {
    if (!passwordAcceptable(password)) return { ok: false as const, error: "weak" as const, kind: view.kind };
    // PLT-81: the company decides, whichever form was sent. The answer is the same for every address.
    if (page?.brandV3 === true && !signInOnly && !proof) return { ok: false as const, error: "code" as const, kind: view.kind };
    return acceptPortalInvite(token, password, meta, view.kind, emailRaw, sessionEmail, signInOnly, proof);
  }
  if (password !== confirm) return { ok: false as const, error: "mismatch" as const, kind: view.kind };
  if (!passwordAcceptable(password)) return { ok: false as const, error: "weak" as const, kind: view.kind };
  if (!name.trim()) return { ok: false as const, error: "required" as const, kind: "team_member" as const };
  return acceptTeamInvite(null, token, name, password, meta, sessionEmail, proof);
}

async function saveProvedJoinOn(client: Client, userId: string, proof: JoinProof, source: "portal" | "invite") {
  const record = buildStoredConsent(source, proof.agreedAt);
  await appendConsentOn(client, userId, record);
  await writeConsentSql(userId, record, client);
  await markEmailProvedOn(client, userId, proof.email);
}

export type JoinTarget = { ok: true; kind: "owner" | "tenant" | "team_member"; invitation: JoinInvitation; firm: string; email: string }
  | { ok: false; error: "email" | "account" | "closed" };

/**
 * PLT-81: where the code goes. Null when the company doesn't use codes (2.0). It never looks whether the address has an
 * account, so the answer is the same for every address.
 */
export async function joinTarget(token: string, emailRaw: string, sessionEmail: string, meta: RequestMeta): Promise<JoinTarget | null> {
  const { view, page } = await describeInviteForPage(token, meta);
  if (view.state !== "ready") return { ok: false, error: "closed" };
  const other = (email: string) => Boolean(sessionEmail.trim()) && normalizeEmail(sessionEmail) !== normalizeEmail(email);
  if (view.kind === "team_member") {
    const email = normalizeEmail(view.email);
    const row = (await query<{ id: string }>(`SELECT id::text FROM invitations WHERE code_hash = $1 AND kind = 'team_member'`, [hashInviteToken(token)])).rows[0];
    if (!email || !row) return { ok: false, error: "closed" };
    return other(email) ? { ok: false, error: "account" }
      : { ok: true, kind: view.kind, invitation: { id: row.id, orgId: view.orgId }, firm: view.firm, email };
  }
  if (page?.brandV3 !== true) return null;
  const row = await pendingPortalInvite(token, view.kind);
  if (!row) return { ok: false, error: "closed" };
  const email = normalizeEmail(portalShownEmail(row.login_email, row.contact_email) || emailRaw);
  if (!email || mintedLoginEmail(email)) {
    await notePortalReject(token, meta.ip);
    return { ok: false, error: "email" };
  }
  return other(email) ? { ok: false, error: "account" }
    : { ok: true, kind: view.kind, invitation: { id: row.id, orgId: row.org_id }, firm: view.firm, email };
}

/** Keep provisioning and invitation consumption in the same acceptance transaction. */
export async function acceptTeamInvite(
  client: Client | null,
  token: string,
  name: string,
  password: string,
  meta: RequestMeta,
  sessionEmail = "",
  proof: JoinProof | null = null,
) {
  // A request owns its client only through COMMIT. Callers supplying a client retain ownership.
  const save = (c: Client) => saveTeamInviteOn(c, token, name, password, sessionEmail, proof);
  const saved = client ? await save(client) : await withClient(save);
  if (!saved.ok) return saved;
  return finishTeamInvite(saved, meta, proof);
}

async function saveTeamInviteOn(
  client: Client,
  token: string,
  name: string,
  password: string,
  sessionEmail: string,
  proof: JoinProof | null,
) {
  const unavailable = {
    ok: false as const, error: "errors.teamInviteUnavailable" as const, kind: "team_member" as const,
  };
  try {
    await client.query("BEGIN");
    // Discover the organization without taking an invitation lock. Every seat
    // increase locks the organization first; the token is rechecked afterward.
    const candidate = await client.query<{ org_id: string }>(
      `SELECT org_id::text FROM invitations WHERE code_hash = $1 AND kind = 'team_member'`,
      [sha256(token)],
    );
    if (!candidate.rows[0]) {
      await client.query("ROLLBACK");
      return unavailable;
    }
    const organization = await lockSeatOrganization(client, candidate.rows[0].org_id);
    const invite = await client.query<{
      id: string; org_id: string; role: OrgRole; email: string;
      code_hash: string; status: string; unexpired: boolean;
    }>(
      `SELECT id::text, org_id::text, role::text, email::text, code_hash,
              status::text, expires_at > clock_timestamp() AS unexpired
         FROM invitations WHERE code_hash = $1 AND kind = 'team_member' FOR UPDATE`,
      [sha256(token)],
    );
    const row = invite.rows[0];
    if (!row || row.org_id !== candidate.rows[0].org_id || row.code_hash !== sha256(token) ||
        row.status !== "pending" || !row.unexpired || !TEAM_ROLES.has(row.role) ||
        !normalizeEmail(row.email) || organization.environment !== "live" ||
        !teamInvitesAllowedForOrg(row.org_id)) {
      await client.query("ROLLBACK");
      return unavailable;
    }
    if (sessionEmail && normalizeEmail(sessionEmail) !== normalizeEmail(row.email)) {
      await client.query("ROLLBACK");
      return { ok: false as const, error: "account" as const, kind: "team_member" as const };
    }
    await assertSeatAvailableOn(client, row.org_id, organization, false);
    const passwordNow = async () => (await client.query<{ id: string; has: boolean; mark: string }>(
      `SELECT id::text, coalesce(btrim(encrypted_password), '') <> '' AS has, ${PERSON_MARK} AS mark FROM auth.users WHERE lower(email) = lower($1)`, [row.email])).rows[0];
    const before = await passwordNow();
    // PLT-76-AC13: a tenant or an owner who signs in with LINE hears the same as one with a password.
    const answerWithoutPassword = async (id: string) => {
      const answer = await noPasswordAnswerOn(client, row.email, "team_member", row.org_id);
      return answer === "line" && await losesPortalOn(client, id) ? "portal_account" as const : answer;
    };
    // PLT-81-AC10: a new account comes with a code. Before the sign-in service is asked, because it keeps what it makes.
    // The code comes first: only who has it hears about an account. A refusal rolls back, so the code stays good.
    const refused = proof
      ? normalizeEmail(row.email) !== proof.email || !(await spendJoinCodeOn(client, proof, { id: row.id, orgId: row.org_id })) ? "code_expired" as const
        : before?.has ? await losesPortalOn(client, before.id) ? "portal_account" as const : "exists" as const
        : before && !(await unusedAccountOn(client, row.email)) ? await answerWithoutPassword(before.id) : null
      : before?.has ? null : "code" as const;
    if (refused) {
      await client.query("ROLLBACK");
      return { ok: false as const, error: refused, kind: "team_member" as const };
    }
    let userId: string | null;
    try {
      // GoTrue commits independently. On a later rollback, retry requires the
      // created account's password and leaves the invitation available.
      userId = await upsertInvitedUser(client, row.email, name.trim(), password);
    } catch {
      await client.query("ROLLBACK");
      return { ok: false as const, error: "failed" as const, kind: "team_member" as const };
    }
    // MGT-159: as at sign-in, a sign-up that nobody confirmed doesn't sign in here either.
    if (!userId || before?.has && await signupPasswordOpenOn(client, userId)) {
      await client.query("ROLLBACK");
      return { ok: false as const, error: "auth" as const, kind: "team_member" as const };
    }
    if (before?.has && await losesPortalOn(client, userId)) {
      await client.query("ROLLBACK");
      return { ok: false as const, error: "portal_account" as const, kind: "team_member" as const };
    }
    // The password that is checked here, or the one that has just been set.
    const relied = { mark: (before?.has ? before : await passwordNow())?.mark, member: true };
    const member = await client.query(
      `SELECT status::text FROM org_members WHERE org_id = $1 AND user_id = $2`,
      [row.org_id, userId],
    );
    if (member.rows[0]?.status === "active") {
      await client.query("ROLLBACK");
      return unavailable;
    }
    if (member.rows[0]) {
      await client.query(
        `UPDATE org_members SET role = $3::org_role, status = 'active' WHERE org_id = $1 AND user_id = $2`,
        [row.org_id, userId, row.role],
      );
    } else {
      await client.query(
        `INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, $3::org_role, 'active')`,
        [row.org_id, userId, row.role],
      );
    }
    await client.query(
      `UPDATE invitations SET status = 'accepted', accepted_by = $2, accepted_at = now(), invited_name = NULL WHERE id = $1`,
      [row.id, userId],
    );
    if (proof) await saveProvedJoinOn(client, userId, proof, "invite");
    await client.query("COMMIT");
    return { ok: true as const, row, userId, relied };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error instanceof FlowError && error.key === "errors.seatLimit") {
      return { ok: false as const, error: "errors.seatLimit" as const, kind: "team_member" as const };
    }
    throw error;
  }
}

async function finishTeamInvite(
  { row, userId, relied }: Extract<Awaited<ReturnType<typeof saveTeamInviteOn>>, { ok: true }>,
  meta: RequestMeta,
  proof: JoinProof | null,
) {
  try {
    if (!proof) await writeConsent(userId, "invite");
  } catch (error) {
    console.error("invite consent", error instanceof Error ? error.message : "failed");
    return { ok: false as const, error: "consent" as const, kind: "team_member" as const };
  }
  await writeAudit(row.org_id, userId, "invite_accept", { role: row.role });
  // B-041 S-a2.4: the accepted team invitation is the evidence for this session's staff context.
  const challenge = await signInChallenge(userId, row.email, true, { invitationId: row.id, ...relied });
  if (challenge) return { ...challenge, kind: "team_member" as const };
  const sessionToken = await createSession(userId, true, meta, { hint: { role: "staff", orgId: row.org_id } }, relied);
  return { ok: true as const, token: sessionToken, role: row.role, kind: "team_member" as const };
}

export async function listSessions(userId: string) {
  const result = await query<{
    id: string;
    user_agent: string | null;
    ip: string | null;
    last_active_at: Date;
    created_at: Date;
  }>(
    `SELECT id::text, user_agent, ip, last_active_at, created_at
       FROM auth_sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
      ORDER BY last_active_at DESC`,
    [userId],
  );
  return result.rows;
}

async function inTx<T>(run: (client: Client) => Promise<T>, statementLimit?: typeof SIGN_OUT_LIMIT): Promise<T> {
  return withClient((client) => answerInTime(client, async () => {
    await client.query("BEGIN");
    try {
      if (statementLimit) await client.query(`SET LOCAL statement_timeout = '${statementLimit}'`);
      const result = await run(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }));
}

/**
 * The end of a password change or reset. The password is already the new one here, so nothing below may say otherwise:
 * the sessions end now, or at a second try on a new connection. False: they didn't, and the caller says so. The audit
 * entry says the same.
 */
async function finishPassword(event: "password_change" | "password_reset", userId: string, orgId: () => Promise<string | null>, keep: string | null = null) {
  const end = () => inTx((client) => endSessionsOn(client, userId, keep)).then(() => true);
  const othersEnded = await end().catch(end).catch((error) => {
    console.error("sessions after a new password", errorLogFields(error));
    return false;
  });
  const audit = async () => writeAudit(await orgId(), userId, event, othersEnded ? {} : { other_sessions_ended: false });
  if (othersEnded) await audit();
  else await audit().catch((error) => console.error("audit after a new password", errorLogFields(error)));
  return othersEnded;
}

export async function revokeSession(userId: string, sessionId: string) {
  await inTx(async (client) => {
    await lockPersonOn(client, userId);
    const own = await client.query(
      `UPDATE auth_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [sessionId, userId],
    );
    if (own.rowCount) await dropSetUpsOn(client, userId);
  });
  await writeAudit(await primaryOrg(userId), userId, "sign_out", { sessionId });
}

/** Signing out never keeps the person waiting: a statement that takes longer than this is given up. */
const SIGN_OUT_LIMIT = "2s";
/** The longest a person waits for the whole of it, whatever the connection does. */
const SIGN_OUT_WAIT_MS = 4000;
function signOutTx<T>(run: (client: Client) => Promise<T>) {
  return inTx(run, SIGN_OUT_LIMIT);
}

export async function revokeAllSessions(userId: string) {
  await signOutTx((client) => endSessionsOn(client, userId));
  try {
    await signOutTx((client) => client.query(`SELECT app.end_auth_sessions($1::uuid)`, [userId]));
  } catch (error) {
    const code =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string" &&
      /^[0-9A-Z]{5}$/.test(error.code)
        ? error.code
        : "unknown";
    console.error("AUTH_HOSTED_REVOKE_FAILED", { code });
  }
  try {
    await signOutTx(async (client) => writeAudit(await primaryOrg(userId, client), userId, "sign_out", { scope: "all" }, client));
  } catch (error) {
    console.error("sign_out audit", error);
  }
}

async function endSessionOf(token: string): Promise<void> {
  try {
    const own = await signOutTx(async (client) => {
      const whose = (await client.query<{ user_id: string }>(
        `SELECT user_id::text FROM auth_sessions WHERE token_hash = $1 AND revoked_at IS NULL`, [sha256(token)])).rows[0];
      if (!whose) return undefined;
      await lockPersonOn(client, whose.user_id);
      const ended = (await client.query<{ user_id: string; valid: boolean }>(
        `UPDATE auth_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL
         RETURNING user_id::text, expires_at > now() AS valid`,
        [sha256(token)],
      )).rows[0];
      if (ended?.valid) await dropStepsOn(client, ended.user_id);
      return ended;
    });
    if (own?.valid) await revokeAllSessions(own.user_id);
  } catch (error) {
    console.error("sign out", error);
  }
}
/**
 * Signing out needs the session cookie and nothing else: no role, membership or company is read. The cookie's own
 * session ends first; if it was still valid, the person's other sessions end too. Never throws and never waits long,
 * so the caller can always clear the cookies and go to the sign-in page: the database gives a statement up after
 * SIGN_OUT_LIMIT, and a connection that gives no answer at all is waited for SIGN_OUT_WAIT_MS. Work that is not done
 * by then goes on behind the answer.
 */
export async function endSession(token: string | undefined): Promise<void> {
  if (!token) return;
  const work = endSessionOf(token);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = await Promise.race([
    work.then(() => false),
    new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), SIGN_OUT_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  if (late) void finishAfterResponse(work);
}

export async function revokeOtherSessions(userId: string, currentSessionId: string) {
  await inTx((client) => endSessionsOn(client, userId, currentSessionId));
  await writeAudit(await primaryOrg(userId), userId, "sign_out_others", {});
}

/** Changes the password. `othersEnded`: whether the person's other devices are signed out. */
export async function changePassword(session: Session, current: string, password: string, confirm: string) {
  if (password !== confirm) throw new FlowError("errors.mismatch");
  if (!passwordAcceptable(password)) throw new FlowError("errors.weakPassword");
  const email = session.email;
  const userId = await verifyPassword(email, current);
  if (userId !== session.userId) throw new FlowError("errors.authInvalid");
  await setUserPassword(session.userId, password);
  return { othersEnded: await finishPassword("password_change", session.userId, async () => session.orgId, session.sessionId) };
}

export async function beginMfa(session: Session) {
  const required = await firmRequiresMfa(session.userId);
  const factor = await mfaRow(session.userId);
  if (factor?.enabled && required) throw new FlowError("errors.mfaRequired");
  const secret = randomBase32();
  // Opened only while this session is valid, under the person's lock: ending the session and this cannot pass each other.
  const opened = await inTx(async (client) => {
    await lockPersonOn(client, session.userId);
    return client.query<{ id: string }>(
      `INSERT INTO auth_challenges (user_id, purpose, remember, totp_secret, expires_at)
       SELECT s.user_id, 'enroll', true, $3, now() + interval '10 minutes'
         FROM auth_sessions s
        WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND s.expires_at > now()
       RETURNING id::text`,
      [session.sessionId, session.userId, secret],
    );
  });
  if (!opened.rows[0]) throw new FlowError("errors.authInvalid");
  return { challengeId: opened.rows[0].id, secret, otpauth: otpauthUrl(secret, session.email) };
}

export async function confirmMfa(session: Session, handle: string, code: string) {
  const challengeId = challengeReference(handle)?.id;
  if (!challengeId) throw new FlowError("errors.authInvalid");
  const challenge = await loadChallenge(challengeId);
  if (!challenge || challenge.user_id !== session.userId || challenge.purpose !== "enroll" || !challenge.totp_secret) {
    throw new FlowError("errors.authInvalid");
  }
  if (!await withClient(client => reserveSecondStep(client, session.userId, "enroll"))) throw new FlowError("errors.secondStepWait");
  if (!acceptSecondFactor(challenge.totp_secret, code)) throw new FlowError("errors.authInvalid");
  const codes = backupCodes();
  // One statement: the set-up is used up and switched on together, so one that has just been removed changes nothing.
  const enabled = await inTx(async (client) => {
    await lockPersonOn(client, session.userId);
    return client.query(
      `WITH used AS (
         DELETE FROM public.auth_challenges WHERE id = $1 AND user_id = $2 AND purpose = 'enroll' RETURNING user_id, totp_secret
       )
       INSERT INTO user_mfa (user_id, totp_secret, enabled, backup_code_hashes, confirmed_at)
       SELECT user_id, totp_secret, true, $3, now() FROM used
       ON CONFLICT (user_id) DO UPDATE
         SET totp_secret = EXCLUDED.totp_secret, enabled = true, backup_code_hashes = EXCLUDED.backup_code_hashes,
             confirmed_at = now(), updated_at = now()`,
      [challengeId, session.userId, codes.map((item) => sha256(item))],
    );
  });
  if (enabled.rowCount === 0) throw new FlowError("errors.authInvalid");
  // The step is on and the codes must reach the person, so a failed clean-up is not an error here.
  await withClient(client => clearSecondStep(client, session.userId, "enroll")).catch(() => {});
  await writeAudit(session.orgId, session.userId, "mfa_enabled", {});
  return codes;
}

export async function disableMfa(session: Session) {
  if (await firmRequiresMfa(session.userId)) throw new FlowError("errors.mfaRequired");
  await query(
    `UPDATE user_mfa SET enabled = false, totp_secret = NULL, backup_code_hashes = '{}', updated_at = now() WHERE user_id = $1`,
    [session.userId],
  );
  await writeAudit(session.orgId, session.userId, "mfa_disabled", {});
}

export async function setRequireMfa(session: Session, required: boolean) {
  session = await guardEffectiveSession(session, "settings.edit");
  assertPerm(session, "settings.edit");
  const { tx } = await import("./db");
  await tx(session.userId, async (client) => {
    await requireEffectivePerm(client, session, "settings.edit");
    await client.query(
      `UPDATE organizations
          SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{require_2fa}', to_jsonb($2::boolean), true)
        WHERE id = $1`,
      [session.orgId, required],
    );
  }, requireOrgScope(session));
  await writeAudit(session.orgId, session.userId, "require_2fa", { required });
}

export async function ownerPrivacy(orgId: string): Promise<OwnerPrivacy & { name: string }> {
  const row = await query<{ settings: unknown; name: string }>(
    `SELECT settings, name FROM organizations WHERE id = $1`,
    [orgId],
  );
  return { ...privacyFromSettings(row.rows[0]?.settings ?? null), name: row.rows[0]?.name ?? "" };
}

export async function setOwnerPrivacy(session: Session, input: OwnerPrivacy) {
  session = await guardEffectiveSession(session, "settings.edit");
  assertPerm(session, "settings.edit");
  const { tx } = await import("./db");
  await tx(session.userId, async (client) => {
    await requireEffectivePerm(client, session, "settings.edit");
    await client.query(
      `UPDATE organizations
          SET settings = jsonb_set(
                jsonb_set(coalesce(settings, '{}'::jsonb), '{show_tenant_name}', to_jsonb($2::boolean), true),
                '{show_tenant_phone}', to_jsonb($3::boolean), true)
        WHERE id = $1`,
      [session.orgId, input.showName, input.showPhone],
    );
  }, requireOrgScope(session));
  await writeAudit(session.orgId, session.userId, "owner_privacy", input);
}

export async function tenantDisplayNames(orgId: string) {
  const rows = await query<{ display_name: string }>(
    `SELECT display_name FROM contacts WHERE org_id = $1 AND is_tenant AND archived_at IS NULL`,
    [orgId],
  );
  return rows.rows.map((row) => row.display_name);
}

export async function mfaStatus(userId: string) {
  const factor = await mfaRow(userId);
  return { enabled: Boolean(factor?.enabled), required: await firmRequiresMfa(userId) };
}

export { sha256 };
