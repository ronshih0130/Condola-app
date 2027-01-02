import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { createHash, randomBytes } from "node:crypto";
import type { Client } from "pg";
import { pristineWizardUserOn } from "./line/invite-join";
import { joinStateOn } from "./join-records";
import { cancelledEmailOn, joinEmailTakenKey } from "./join-email";
import { authEmailTaken, mintedLoginEmail, mintPortalLoginEmail, portalLoginEmail } from "./portal-login";
import { writeAudit } from "./audit";
import { maybe, one, openClient, query, tx } from "./db";
import { FlowError, isDbTimeout, logServerError } from "./errors";
import { sameId } from "@/lib/portal-page";
import { attemptKey, attemptLocked, noteAttempt } from "./invite-attempts";
import { produceNotificationEvent } from "./notification-event-producers";
import { publicSiteOrigin } from "./signup-gotrue";
import { assertStaff, type Session } from "./types";
import { lockFreshLeaseTarget } from "./lease-target";
import { leaseHoldsHomeSql } from "./lease-last-day";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { admitFreshLeaseAncestry } from "./record-archive-admission";
import { normalizePhone } from "./lease-rules";
import { maskInviteEmail } from "../lib/invite-mask";
import { lockPortalCotenantFlagOn, portalTenantPartyAllowedOn, lockRoomInviteFlagOn, roomInviteFlagSql } from "./portal-tenant-gate";

// Ordinary invites only. Signing references are bound to sign_by by bindPortalInviteForSigning and the DB guard.
export const PORTAL_INVITE_DAYS = 7;

const APP_HOSTS = new Set(["app.condola.app", "staging.condola.app"]);

/** Preview deploys of the staging worker. The star is the PR id. */
const PREVIEW_HOST = /^pr-[a-z0-9-]*-condola-staging\.condola\.workers\.dev$/;

/** Email guesses on one link. An office shares an IP, so that limit is higher. */
export const PORTAL_TOKEN_ATTEMPT_LIMIT = 5;
export const PORTAL_IP_ATTEMPT_LIMIT = 20;

/**
 * A contact with no free inbox still gets a link. Issuing the link does not
 * create or bind a login. The accept page asks for an email when none is stored.
 * A minted address, if an older link still has one, is never shown.
 */
export const MINTED_LOGIN_HOST = "demo.condola.local";

export function newInviteToken() {
  return randomBytes(32).toString("base64url");
}

export function inviteTokenBytes(token: string) {
  return Buffer.from(token, "base64url").length;
}

export function hashInviteToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export { mintedLoginEmail };

/** Blank a minted address so a page cannot render it. */
export function portalInviteDisplayEmail(email: string) {
  return mintedLoginEmail(email) ? "" : email;
}

/**
 * Address the invitee will sign in with.
 * A minted login falls back to the contact email when that one is real.
 */
export function portalShownEmail(loginEmail: string | null, contactEmail: string | null) {
  const login = (loginEmail ?? "").trim();
  if (login && !mintedLoginEmail(login)) return login;
  const contact = (contactEmail ?? "").trim();
  if (contact && !mintedLoginEmail(contact)) return contact;
  return "";
}

/** Contact email to provision. Null means there is no real address, so mint one. */
export function inviteStoredEmail(contactEmail: string | null) {
  const stored = (contactEmail ?? "").trim().toLowerCase();
  if (!stored || mintedLoginEmail(stored)) return null;
  return stored;
}

/**
 * An allowed request host wins, so a PR preview copies its own host instead
 * of CONDOLA_SITE_URL. Production always copies https://app.condola.app.
 * Anything else falls back to the configured app URL. Loopback is only for
 * local tests with no site URL and no CONDOLA_ENV.
 */
export function portalInviteOrigin(requestOrigin: string) {
  const configured = httpsAppOrigin(process.env.CONDOLA_SITE_URL || "");
  const name = process.env.CONDOLA_ENV?.trim().toLowerCase();
  if (name === "production" || configured === "https://app.condola.app") return "https://app.condola.app";
  const fromRequest = allowedInviteOrigin(requestOrigin);
  if (fromRequest) return fromRequest;
  if (configured) return configured;
  if (name === "staging" || name === "staging-real") return "https://staging.condola.app";
  const loopback = loopbackOrigin(requestOrigin);
  if (loopback) return loopback;
  return publicSiteOrigin(requestOrigin);
}

function allowedInviteOrigin(value: string) {
  const first = value.split(",")[0]?.trim() ?? "";
  if (!first) return null;
  try {
    const url = new URL(first.includes("://") ? first : `https://${first}`);
    if (url.username || url.password) return null;
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const host = url.hostname.toLowerCase();
    if (host !== "app.condola.app" && host !== "staging.condola.app" && !PREVIEW_HOST.test(host)) return null;
    return `https://${host}`;
  } catch {
    return null;
  }
}

export function portalInviteUrl(requestOrigin: string, token: string) {
  return `${portalInviteOrigin(requestOrigin)}/accept/${encodeURIComponent(token)}`;
}

function httpsAppOrigin(value: string) {
  const raw = value.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (!APP_HOSTS.has(host)) return null;
    return `https://${host}`;
  } catch {
    return null;
  }
}

function loopbackOrigin(value: string) {
  const raw = value.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (host !== "localhost" && host !== "127.0.0.1") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Per-token counter. The raw token is not stored; the key is its SHA-256 hex. */
function tokenAttemptKey(token: string) {
  return `token:${hashInviteToken(token)}`;
}

export async function inviteAttemptLocked(ip: string | null) {
  return attemptLocked(attemptKey(ip));
}

export async function noteBadInvite(ip: string | null) {
  await noteAttempt(attemptKey(ip), PORTAL_IP_ATTEMPT_LIMIT);
}

export async function tokenInviteLocked(token: string) {
  return attemptLocked(tokenAttemptKey(token));
}

export async function noteTokenInviteAttempt(token: string) {
  await noteAttempt(tokenAttemptKey(token), PORTAL_TOKEN_ATTEMPT_LIMIT);
}

// S2B-LOCK (MGT-160 / PLT-56). The former token namespace stays reserved.
// The contact lock still uses the canonical UUID.
export const INVITE_TOKEN_LOCK_NS = 50051;
export const INVITE_CONTACT_LOCK_NS = 50052;
const contactLockKey = "$1::integer, hashtext('portal-invite:' || $2::uuid::text)";
export async function lockPortalContact(client: Client, contactId: string) {
  await client.query(`SELECT pg_advisory_xact_lock(${contactLockKey})`,
    [INVITE_CONTACT_LOCK_NS, contactId]);
}

export function inviteClaimKey(token: string) {
  return `accept:${hashInviteToken(token)}`;
}

// UTC and all six fractional digits keep the mark identical across connections,
// independent of TimeZone and DateStyle. It stays text through the round trip.
const claimMark = "to_char(locked_until AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS')";
const takeClaim = `INSERT INTO portal_invite_attempts AS a (ip, failed_count, locked_until, updated_at)
  VALUES ($1, 0, clock_timestamp() + interval '20 seconds', clock_timestamp())
  ON CONFLICT (ip) DO UPDATE SET
    locked_until = clock_timestamp() + interval '20 seconds', updated_at = clock_timestamp()
  WHERE a.locked_until IS NULL OR a.locked_until <= clock_timestamp()
  RETURNING ${claimMark} AS mark`;
const dropClaim = `DELETE FROM portal_invite_attempts WHERE ip = $1 AND ${claimMark} = $2`;

const CLAIM_WAIT_MS = 8000;
function claimTimeout() {
  return Object.assign(new Error("Invitation claim timeout"), { code: "55P03" });
}

function remainingMs(deadline: number) {
  const ms = Math.ceil(deadline - performance.now());
  if (ms <= 0) throw claimTimeout();
  return Math.min(ms, CLAIM_WAIT_MS);
}

// Only the claim write or removal runs between the local timeouts and COMMIT.
async function claimStatement(sql: string, params: string[], deadline?: number) {
  const options = deadline === undefined ? undefined : { connectTimeoutMs: remainingMs(deadline) };
  const { client, end } = await openClient(options).catch(error => {
    if (deadline !== undefined && (performance.now() >= deadline ||
        (error instanceof Error && /connection timeout|timeout expired/i.test(error.message)))) throw claimTimeout();
    throw error;
  });
  try {
    await client.query("BEGIN");
    if (deadline === undefined) {
      await client.query("SET LOCAL lock_timeout = '8s'");
      await client.query("SET LOCAL statement_timeout = '8s'");
    } else {
      await client.query(`SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true)`,
        [`${remainingMs(deadline)}ms`]);
    }
    const result = await client.query<{ mark: string }>(sql, params);
    if (deadline !== undefined) remainingMs(deadline);
    await client.query("COMMIT");
    return result.rows[0]?.mark;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await end();
  }
}

async function waitForClaim(key: string) {
  // Only the retry budget uses elapsed time. PostgreSQL decides when the claim expires.
  const deadline = performance.now() + CLAIM_WAIT_MS;
  for (;;) {
    const mark = await claimStatement(takeClaim, [key], deadline);
    if (mark) return mark;
    const wait = Math.min(250, remainingMs(deadline));
    await new Promise(resolve => setTimeout(resolve, wait));
  }
}

export async function withInviteLock<T>(token: string, fn: () => Promise<T>): Promise<T> {
  const key = inviteClaimKey(token);
  const mark = await waitForClaim(key);
  try {
    return await fn();
  } finally {
    try {
      await claimStatement(dropClaim, [key, mark]);
    } catch (error) {
      logServerError("invite.claim-release", error);
    }
  }
}

export async function portalLoginReady(userId: string | null) {
  if (!userId) return false;
  const row = await query<{ ready: boolean }>(
    `SELECT (encrypted_password IS NOT NULL AND btrim(encrypted_password) <> '') AS ready
       FROM auth.users WHERE id = $1`,
    [userId],
  );
  return row.rows[0]?.ready === true;
}

type ContactLogin = {
  id: string;
  user_id: string | null;
  display_name: string;
  email: string | null;
  phone_e164: string | null;
  is_owner: boolean;
  is_tenant: boolean;
};

/** Also for join-email, so that the reviewed role SQL stays in this file (line-source-guard.test.ts). */
export async function setPortalRole(client: Pick<Client, "query">, role: "authenticated" | "service_role") {
  await client.query(role === "authenticated" ? `SET LOCAL ROLE authenticated` : `SET LOCAL ROLE service_role`);
}

async function readLogin(client: Client, userId: string) {
  await client.query(`RESET ROLE`);
  try {
    return await one<{ email: string; ready: boolean }>(
      client,
      `SELECT email::text AS email,
              (encrypted_password IS NOT NULL AND btrim(encrypted_password) <> '') AS ready
         FROM auth.users WHERE id = $1`,
      [userId],
    );
  } finally {
    await setPortalRole(client, "authenticated");
  }
}

export async function withServiceRole<T>(client: Client, fn: () => Promise<T>, restore: "authenticated" | "reset") {
  await client.query(`RESET ROLE`);
  await setPortalRole(client, "service_role");
  let failed = false;
  try {
    return await fn();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await client.query(restore === "authenticated" ? `SET LOCAL ROLE authenticated` : `RESET ROLE`);
    } catch (error) {
      // A SQL refusal aborts the transaction: SET/RESET then raises 25P02.
      // Keep the original SQLSTATE for tx's rollback/mapDbError boundary.
      // Cleanup failure after success still fails closed and rolls back.
      if (!failed) throw error;
    }
  }
}

export const SIGNING_OPEN_SQL = `v.status IN ('sent','partially_signed')
        AND coalesce(v.state->>'halted','') = '' AND (v.sign_by IS NULL OR v.sign_by > clock_timestamp())`;

/** Whether people can still sign a sent file for this lease. Caller has authorized the lease and holds its row lock.
 * Signings from before 3.0 have no deadline: they stay open until finished or voided.
 * Staff cannot read the signing tables themselves, so this projects one yes/no. */
export async function leaseSigningOpenOn(client: Client, orgId: string, leaseId: string) {
  return withServiceRole(client, async () => (await client.query(
    `SELECT 1 FROM esign_cases ec JOIN esign_versions v ON v.case_id = ec.id
      WHERE ec.lease_id = $1 AND ec.org_id = $2 AND ${SIGNING_OPEN_SQL} LIMIT 1`,
    [leaseId, orgId])).rowCount !== 0, "authenticated");
}

/** Round 24 AC8/AC11: override the generic seven-day expiry only from a matching persisted signing.
 * The additive DB guard validates org/contact/role/lease and fences terminal signing races. */
export async function bindPortalInviteForSigning(client: Pick<Client, "query">, orgId: string, invitationId: string, versionId: string) {
  const row = await client.query(
    `UPDATE invitations i SET signing_version_id=v.id, expires_at=v.sign_by
       FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
      WHERE i.id=$1 AND i.org_id=$2 AND ec.org_id=i.org_id AND v.id=$3
        AND v.state->>'v3'='true' AND v.status IN ('sent','partially_signed')
        AND coalesce(v.state->>'halted','')='' AND v.sign_by > clock_timestamp()
        AND i.status='pending' AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(v.state->'pendingSigners') p
           WHERE p->>'invitationId'=i.id::text AND p->>'contactId'=i.contact_id::text
             AND p->>'role'=i.kind::text AND (i.kind='owner' OR i.lease_id=ec.lease_id))`,
    [invitationId, orgId, versionId]);
  if (row.rowCount !== 1) throw new FlowError("errors.portalRenew");
}

/** B001-S3a-mail: scoped protected-store read inside the already admitted service transaction.
 * No role changes: the caller keeps its signing transaction's service_role. Never return this token to UI/audit. */
export async function readPortalTokenForSigning(client: Pick<Client, "query">, orgId: string, invitationId: string) {
  const row = await client.query<{ token: string }>(
    `SELECT s.token FROM portal_invite_secrets s JOIN invitations i ON i.id=s.invitation_id
      WHERE i.id=$1 AND i.org_id=$2 AND i.status='pending' AND i.expires_at > clock_timestamp()`,
    [invitationId, orgId]);
  return row.rows[0]?.token ?? null;
}

async function readPortalToken(client: Client, invitationId: string) {
  return withServiceRole(
    client,
    async () => {
      const row = await maybe<{ token: string }>(
        client,
        `SELECT token FROM portal_invite_secrets WHERE invitation_id = $1`,
        [invitationId],
      );
      return row?.token ?? null;
    },
    "authenticated",
  );
}

export async function savePortalInviteSecret(client: Client, invitationId: string, token: string) {
  await withServiceRole(
    client,
    () => client.query(`INSERT INTO portal_invite_secrets (invitation_id, token) VALUES ($1, $2)`, [invitationId, token]),
    "authenticated",
  );
}

/** Drop secrets whose invitation is no longer a live pending link. */
export async function purgePortalInviteSecrets(client: Client, restore: "authenticated" | "reset") {
  await withServiceRole(client, () => client.query(`SELECT app.purge_portal_invite_secrets()`), restore);
}

/** Drop the raw token after accept. Revoke and expiry use the invitation trigger and the purge above. */
export async function deletePortalInviteSecret(client: Client, invitationId: string) {
  await withServiceRole(
    client,
    () => client.query(`DELETE FROM portal_invite_secrets WHERE invitation_id = $1`, [invitationId]),
    "reset",
  );
}

type ContactInvite = { id: string; kind: "owner" | "tenant" };
const correction = { owner: "owner_contact_corrected", tenant: "tenant_contact_corrected" };

// Rotation clears pending rows. A correction retires only the live rows we locked.
function revokePendingOn(client: Client, orgId: string, contactId: string, invite: ContactInvite | null) {
  const scope = !invite ? "kind IN ('owner', 'tenant')" : invite.kind === "tenant" ? "kind = 'tenant' AND id = $3" : "kind = 'owner' AND id = $3";
  return client.query(
    `UPDATE invitations SET status = 'revoked'
      WHERE org_id = $1 AND contact_id = $2 AND status = 'pending' AND ${scope}`,
    invite ? [orgId, contactId, invite.id] : [orgId, contactId],
  );
}

/** Same prefix as issuePortalInvite, acceptPortalInvite and acceptLineLink.
 * The advisory key also covers the no-row case. Never take it after locking
 * the contact with a blocking wait. LINE locks its flow between the invitation and the contact. */
export async function lockContactInvitesOn(client: Client, orgId: string, contactId: string, mode: "wait" | "nowait" = "wait") {
  if (mode === "nowait") {
    // B-015 already holds the contact row. On contention abort the entire
    // directory edit as busy, never wait in reverse order behind a join.
    const { locked } = await one<{ locked: boolean }>(client,
      `SELECT pg_try_advisory_xact_lock(${contactLockKey}) AS locked`,
      [INVITE_CONTACT_LOCK_NS, contactId]);
    if (!locked) throw Object.assign(new Error("Contact invitation busy"), { code: "55P03" });
  } else await lockPortalContact(client, contactId);
  return (await client.query<ContactInvite>(
    `SELECT id::text, kind::text FROM invitations
      WHERE org_id = $1 AND contact_id = $2 AND kind IN ('owner','tenant')
        AND status = 'pending' AND expires_at > clock_timestamp()
      ORDER BY id FOR UPDATE${mode === "nowait" ? " NOWAIT" : ""}`,
    [orgId, contactId])).rows;
}

/** MGT-160-AC10 / MGT-177-AC9. Caller holds the invitation and contact locks.
 * A provisioned login may still be unused. Signing's joined predicate includes LINE. */
export async function withdrawContactInvitesOn(client: Client, orgId: string, contactId: string, pending: ContactInvite[],
  role: "authenticated" | "service_role", canVoidSigning: boolean) {
  if (!pending.length) return false;
  const withdraw = async () => {
    if ((await one<{ joined: boolean }>(client,
      "SELECT app.mgt172_contact_joined($1,$2) AS joined", [orgId, contactId])).joined) return false;
    const prior = await maybe<{ reason: string | null }>(client, "SELECT current_setting('app.change_reason', true) AS reason");
    for (const invite of pending) {
      const { kind } = invite;
      await client.query("SELECT set_config('app.change_reason',$1,true)", [correction[kind]]);
      try {
        const revoked = await revokePendingOn(client, orgId, contactId, invite);
        if (revoked.rowCount !== 1) throw new FlowError("errors.portalRenew");
      } catch (error) {
        // Only the signing guard's refusal is final. Other errors keep their SQLSTATE.
        if ((error as { code?: string } | null)?.code === "23514" && error instanceof Error &&
          error.message === "Signing invitation cannot rotate while signing is open")
          throw new FlowError(`errors.${kind}SigningOpen${canVoidSigning ? "" : "AskAdmin"}`);
        throw error;
      }
    }
    await client.query("SELECT set_config('app.change_reason',$1,true)", [prior?.reason ?? ""]);
    return true;
  };
  return role === "service_role" ? withdraw() : withServiceRole(client, withdraw, "authenticated");
}

/** MGT-177-AC9. Both callers hold the scoped contact and invitation locks.
 * Use the connection role as in acceptance. Neither the login nor availability
 * leaves this transaction. Any failure rolls the entire correction back. */
export async function correctWizardLoginOn(client: Client, orgId: string, contactId: string, userId: string,
  contactEmail: string | null, environment: "live" | "sandbox", role: "authenticated" | "service_role") {
  await client.query("RESET ROLE");
  const mode = role === "service_role" ? "nowait" : "wait";
  if (await pristineWizardUserOn(client, userId, contactId, false, mode)) {
    const { used } = await one<{ used: boolean }>(client,
      `SELECT app.mgt172_contact_joined($1,$2)
          OR EXISTS (SELECT 1 FROM invitations WHERE accepted_by=$3 AND status='accepted')
          OR EXISTS (SELECT 1 FROM auth_sessions WHERE user_id=$3)
          OR EXISTS (SELECT 1 FROM line_account_links WHERE org_id=$1 AND contact_id=$2 AND status='linked') AS used`,
      [orgId, contactId, userId]);
    if (used === false) {
      const email = portalLoginEmail({ environment, contactEmail: inviteStoredEmail(contactEmail), emailTaken: false });
      await replaceWizardEmail(client, userId, email);
    }
  }
  await setPortalRole(client, role);
}

async function replaceWizardEmail(client: Client, userId: string, email: string | null) {
  const update = (address: string) => client.query(
    `UPDATE auth.users SET email=$2, updated_at=now(), recovery_token='', confirmation_token='',
       email_change='', email_change_token_new='', email_change_token_current='', email_change_confirm_status=0,
       reauthentication_token='' WHERE id=$1`, [userId, address]);
  if (email) {
    // Same case-insensitive lock and check as app.provision_portal_user.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [email]);
    const taken = await maybe(client, "SELECT 1 FROM auth.users WHERE lower(email)=$1 AND id<>$2 LIMIT 1", [email,userId]);
    if (taken) email = null;
  }
  if (email) {
    await client.query("SAVEPOINT correct_login");
    try {
      await update(email);
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT correct_login");
      if (!authEmailTaken(error)) throw error;
      email = null;
    }
    await client.query("RELEASE SAVEPOINT correct_login");
  }
  if (!email) {
    email = mintPortalLoginEmail();
    await update(email);
  }
  const profile = await client.query("UPDATE profiles SET email=$2 WHERE id=$1", [userId,email]);
  if (profile.rowCount !== 1) throw new FlowError("errors.notFound");
  // Local resets are keyed only by user ID. GoTrue also keeps a separate
  // token table on newer installations (absent in the local auth stub).
  await client.query("UPDATE auth_password_resets SET used_at=now() WHERE user_id=$1 AND used_at IS NULL", [userId]);
  if ((await one<{ present: boolean }>(client,"SELECT to_regclass('auth.one_time_tokens') IS NOT NULL AS present")).present)
    await client.query("DELETE FROM auth.one_time_tokens WHERE user_id=$1", [userId]);
}

/** Only after reading the active contact under the page's authority. Return
 * no ledger details. A newer invitation supersedes a correction on reload. */
export async function contactInviteStatusOn(client: Client, orgId: string, contactId: string, role: "authenticated" | "service_role") {
  const read = () => maybe<{ joined: boolean; kind: ContactInvite["kind"]; open: boolean; withdrawn: boolean; href: string | null }>(client,
    `SELECT app.mgt172_contact_joined($1,$2) AS joined, latest.kind::text,
            latest.status='pending' AND latest.expires_at > clock_timestamp() AS open,
            coalesce('/m/leases/'||latest.lease_id, '/m/rooms/'||latest.target_room_id, '/m/units/'||latest.target_unit_id) AS href,
            EXISTS (SELECT 1 FROM audit_log a WHERE a.org_id=$1 AND a.table_name='invitations' AND a.row_id=latest.id::text
              AND latest.status='revoked' AND a.action='update'
              AND a.reason=CASE latest.kind WHEN 'tenant' THEN $3 ELSE $4 END
              AND a.old_row->>'status'='pending' AND a.new_row->>'status'='revoked') AS withdrawn
       FROM (
         SELECT id,kind,status,expires_at,lease_id,target_room_id,target_unit_id FROM invitations
          WHERE org_id=$1 AND contact_id=$2 AND kind IN ('owner','tenant')
          ORDER BY (status='pending' AND expires_at > now()) DESC,created_at DESC,id DESC LIMIT 1
       ) latest`, [orgId, contactId, correction.tenant, correction.owner]);
  return role === "service_role" ? read() : withServiceRole(client, read, "authenticated");
}

type PendingInviteScope = { kind: string; lease_id: string | null; target_room_id?: string | null; target_unit_id?: string | null };

/** MGT-160-AC9 / MGT-172 AC5: a live pending invite belongs to one role and scope.
 * Used by the issuer under its locks, and by read-only create-signing preflight. */
export function pendingPortalInviteConflict(pending: PendingInviteScope, input: {
  kind: "owner" | "tenant"; leaseId?: string; targetId?: string; rotate?: boolean;
}) {
  const target = input.targetId;
  const sameTarget = target !== undefined && sameId(pending.target_room_id ?? pending.target_unit_id ?? "", target);
  if (target === undefined && pending.kind === "tenant" && pending.lease_id === null) return true;
  if (target !== undefined && (pending.kind !== "tenant" || !sameTarget)) return true;
  if (input.rotate) return false;
  const sameLease = target !== undefined ? sameTarget : input.kind === "owner" || sameId(pending.lease_id || "", input.leaseId || "");
  return pending.kind !== input.kind || !sameLease;
}

export async function issuePortalInvite(
  session: Session,
  input: { kind: "owner" | "tenant"; contactId: string; pageId: string; leaseId?: string; targetId?: string; roomContact?: {name:string;phone:string;email:string}; rotate?: boolean; signing?: boolean; signingLeaseId?: string; tenantPage?: boolean; qrInviteId?: string },
  requestOrigin: string,
) {
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  const roomTarget = input.kind === "tenant" && !input.leaseId && input.targetId !== undefined;
  if ((!input.contactId && !(roomTarget && input.roomContact)) || !input.pageId) throw new FlowError("errors.required");
  if (input.kind === "tenant" && !input.leaseId && !roomTarget) throw new FlowError("errors.required");
  if (roomTarget) {
    // Missing/failed flag lookup returns the old no-lease error, without
    // reading a contact or target or entering a write transaction.
    const enabled = await query<{enabled:boolean}>(`SELECT ${roomInviteFlagSql("$1::uuid")} AS enabled`,[session.orgId])
      .then(result=>result.rows[0]?.enabled===true,()=>false);
    if (!enabled) throw new FlowError("errors.required");
  }
  // Reject before any lock or revoke. A stale page must not touch another contact.
  if (input.kind === "owner" && !sameId(input.pageId, input.contactId)) throw new FlowError("errors.portalMismatch");
  if (input.kind === "tenant" && !roomTarget && !sameId(input.pageId, input.leaseId || "")) throw new FlowError("errors.portalMismatch");
  const issued = await tx(
    session.userId,
    async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
      try {
        // One pending invite per contact. The lock is only for this contact.
        // A global secret purge here scanned invitations and held the lock for
        // several seconds, so the copy button waited with no feedback. Expired
        // secrets for this contact are removed when its pending row is revoked.
        // Opening a link still runs the purge.
        await client.query(`SET LOCAL lock_timeout = '1s'`);
        await client.query(`SET LOCAL statement_timeout = '2s'`);
        // MGT-190: serialize lease-scoped issuance before contact/invitation locks.
        const signingLease = input.kind === "tenant" ? input.leaseId : input.signingLeaseId;
        // A missing or foreign lease keeps its own error below.
        if (signingLease && (await maybe<{ cancelled: boolean }>(client,
          "SELECT status='cancelled' AS cancelled FROM leases WHERE org_id=$1 AND id=$2 FOR SHARE", [session.orgId, signingLease]))?.cancelled)
          throw new FlowError("errors.portalMismatch");
        let target: Awaited<ReturnType<typeof lockFreshLeaseTarget>> | null = null;
        if (roomTarget) {
          if (!await withServiceRole(client,()=>lockRoomInviteFlagOn(client,session.orgId),"authenticated")) throw new FlowError("errors.required");
          if (typeof input.targetId !== "string" || !sameId(input.pageId, input.targetId)) throw new FlowError("errors.portalMismatch");
          // Same initial advisory/ancestry order as createLease; serialize vacancy with fresh creates.
          await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`lease:${input.targetId}`]);
          await assertCurrentArchiveCaller(client, session);
          await admitFreshLeaseAncestry(client, session.orgId, input.targetId);
          target = await lockFreshLeaseTarget(client, session.orgId, input.targetId);
          const occupied = await maybe<{ id: string }>(client,
            `SELECT l.id FROM leases l WHERE l.org_id=$1 AND ${leaseHoldsHomeSql("l")}
              AND (l.target_room_id=$2 OR l.target_unit_id=$3 OR ($4='whole_unit' AND l.unit_id=$3)) LIMIT 1`,
            [session.orgId, target.kind === "room" ? target.id : null, target.unit_id, target.kind]);
          if (occupied) throw new FlowError("errors.portalMismatch");
          await assertCurrentArchiveCaller(client, session);
        }
        let contactId = input.contactId;
        if (target && !contactId && input.roomContact) {
          const {name,phone,email} = input.roomContact;
          const contactName = typeof name === "string" ? name.trim() : "";
          const contactPhone = typeof phone === "string" ? normalizePhone(phone) : null;
          const contactEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
          if (!contactName || !contactPhone) throw new FlowError("errors.required");
          if (contactEmail && (!contactEmail.includes("@") || mintedLoginEmail(contactEmail))) throw new FlowError("errors.email");
          if (contactEmail && await maybe(client,`SELECT id FROM contacts WHERE org_id=$1 AND is_tenant
            AND archived_at IS NULL AND email=$2 LIMIT 1`,[session.orgId,contactEmail])) throw new FlowError("errors.tenantExists");
          contactId = (await one<{id:string}>(client,`INSERT INTO contacts(org_id,is_tenant,display_name,email,phone_e164,locale,preferred_channel)
            VALUES($1,true,$2,$3,$4,$5,'line') RETURNING id`,[session.orgId,contactName,contactEmail||null,contactPhone,session.locale])).id;
        }
        await lockPortalContact(client, contactId);
        // Lock even expired pending rows: rotation revokes those too.
        const lockedPending = await maybe<{ id: string; email: string | null; kind: string; lease_id: string | null; target_room_id?: string | null; target_unit_id?: string | null; live: boolean }>(
          client,
          `SELECT id::text, email::text AS email, kind::text, lease_id::text AS lease_id${target ? ", target_room_id::text, target_unit_id::text" : ""}, expires_at > now() AS live
             FROM invitations
            WHERE org_id = $1 AND contact_id = $2 AND status = 'pending'
              AND kind IN ('owner', 'tenant') FOR UPDATE`,
          [session.orgId, contactId],
        );
        const pending = lockedPending?.live ? lockedPending : null;
        // A stale QR button may only display its original, still-live invitation.
        if (input.qrInviteId !== undefined && (input.rotate || !pending || pending.id !== input.qrInviteId))
          throw new FlowError("errors.portalRenew");
        const contact = await maybe<ContactLogin>(
          client,
          `SELECT id::text, user_id::text AS user_id, display_name, email::text AS email, phone_e164,
                  is_owner, is_tenant
             FROM contacts
            WHERE id = $1 AND org_id = $2 AND archived_at IS NULL
            FOR NO KEY UPDATE`,
          [contactId, session.orgId],
        );
        if (!contact) throw new FlowError("errors.notFound");
        if (!sameId(contact.id, contactId)) throw new FlowError("errors.portalMismatch");
        if (input.kind === "owner" && (!contact.is_owner || !sameId(contact.id, input.pageId))) {
          throw new FlowError("errors.portalMismatch");
        }
        // Asked for from a lease's signing: only a current owner of that lease's property (the same rule as the signers).
        if (input.kind === "owner" && input.signingLeaseId && !await maybe(client, `SELECT 1 FROM leases l
            JOIN organizations o ON o.id=l.org_id JOIN property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id
           WHERE l.org_id=$1 AND l.id=$2 AND po.owner_contact_id=$3
             AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
             AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date) LIMIT 1`,
          [session.orgId, input.signingLeaseId, contact.id])) throw new FlowError("errors.portalMismatch");
        if (input.kind === "tenant" && !contact.is_tenant) throw new FlowError("errors.notFound");
        // PLT-77-AC9: closed while a cancelled join's messages, ID or reported payments are on this contact.
        const join = await withServiceRole(client, () => joinStateOn(client, session.orgId, contact.id), "authenticated");
        if (!join || join.inviteClosed) throw new FlowError("errors.joinInviteClosed");
        // PLT-77-AC4: a signing mails this address by itself. A link that staff copy goes only where they send it.
        if (input.signing && join.cancellations.length && await withServiceRole(client, () => cancelledEmailOn(client, session.orgId, contact.id), "authenticated"))
          throw new FlowError(joinEmailTakenKey(input.kind));
        if (input.kind === "tenant" && !target) {
          // #324: primary remains eligible; co-tenant requires its own strict opt-in.
          // The authenticated party lock remains under RLS. Only the known
          // organization's boolean opt-in lock uses the existing bounded service-role
          // helper, then restores authenticated before any subsequent business query.
          if (!await portalTenantPartyAllowedOn(client, session.orgId, input.leaseId, contact.id, true,
            () => withServiceRole(client, () => lockPortalCotenantFlagOn(client, session.orgId), "authenticated")))
            throw new FlowError("errors.portalMismatch");
        }
        if (input.tenantPage && target && !await maybe(client,`SELECT 1 FROM invitations
          WHERE org_id=$1 AND contact_id=$2 AND kind='tenant' AND lease_id IS NULL
            AND (target_room_id=$3 OR target_unit_id=$3) LIMIT 1`,[session.orgId,contact.id,target.id]))
          throw new FlowError("errors.portalMismatch");
        const login = contact.user_id ? await readLogin(client, contact.user_id) : null;
        const contactEmail = inviteStoredEmail(contact.email);
        // Never substitute a tenant's private login for a blank staff-visible contact.
        const loginEmail = !contact.is_tenant && login?.email && !mintedLoginEmail(login.email) ? login.email : null;
        const shown = portalShownEmail(contactEmail, loginEmail);
        // A ready login with no live invite has already accepted. A pending invite,
        // including one stored before the secret table existed, can still be copied.
        if (login?.ready && !pending) return { activated: true as const, contactId: contact.id };
        // AC5: tenant-page rotation must still match the pending scope. Passing false
        // disables the legacy rotate bypass; input.rotate still controls same-target rotation.
        if (pending && pendingPortalInviteConflict(pending, {kind:input.kind,leaseId:input.leaseId,targetId:target?.id,rotate:input.tenantPage ? false : input.rotate}))
          throw new FlowError("errors.portalRenew");
        // LINE alone can join only through an unused login. A lease gives its tenant one; a tenant without an Email who has none,
        // because there is no lease yet (MGT-177-AC2) or a cancelled join took it away (PLT-77-AC4), gets the same here.
        // Before the link is handed out again, so that copying an earlier one is enough.
        if (input.kind === "tenant" && !contact.user_id && !contactEmail)
          await withServiceRole(client, () => client.query(
            `UPDATE contacts SET user_id=app.provision_portal_user($3,$4,$5) WHERE org_id=$1 AND id=$2 AND user_id IS NULL`,
            [session.orgId, contact.id, mintPortalLoginEmail(), contact.display_name, contact.phone_e164]), "authenticated");
        if (!input.rotate && pending) {
          const token = await readPortalToken(client, pending.id);
          if (token) {
            return {
              activated: false as const,
              reused: true as const,
              token,
              email: contact.is_tenant ? shown : portalShownEmail(pending.email, contact.email),
              name: contact.display_name,
              invitationId: pending.id,
              contactId: contact.id,
            };
          }
        }
        if (input.qrInviteId !== undefined) throw new FlowError("errors.portalRenew");
        await withServiceRole(client, () => revokePendingOn(client, session.orgId, contact.id, null), "authenticated");
        const token = newInviteToken();
        const row = await one<{ id: string }>(
          client,
          `INSERT INTO invitations (
             org_id, kind, contact_id, lease_id, email, phone_e164, code_hash, status, expires_at, invited_by${target ? ", target_room_id, target_unit_id" : ""}
           ) VALUES (
             $1, $2::invitation_kind, $3, $4, $5, $6, $7, 'pending', now() + make_interval(days => $8), $9${target ? ", $10, $11" : ""}
           ) RETURNING id::text`,
          [
            session.orgId,
            input.kind,
            contact.id,
            input.kind === "tenant" ? input.leaseId : null,
            contactEmail ?? loginEmail,
            contact.phone_e164,
            hashInviteToken(token),
            PORTAL_INVITE_DAYS,
            session.userId,
            ...(target ? [target.kind === "room" ? target.id : null, target.kind === "whole_unit" ? target.id : null] : []),
          ],
        );
        await savePortalInviteSecret(client, row.id, token);
        const notification: { eventId: string | null } = { eventId: null };
        // R42 copy/regenerate of a room link is link-only; initial room invitation and lease issuance retain their existing behavior.
        if (!input.signing && !(roomTarget && input.tenantPage)) await produceNotificationEvent(client, session.orgId, "invitation", row.id).then(eventId => {
          notification.eventId = eventId;
        });
        return {
          activated: false as const,
          reused: false as const,
          eventId: notification.eventId,
          token,
          email: shown,
          name: contact.display_name,
          invitationId: row.id,
          contactId: contact.id,
        };
      } catch (error) {
        if (error instanceof FlowError) throw error;
        if (isDbTimeout(error)) throw new FlowError("errors.portalTimeout");
        throw error;
      }
    }),
    { orgId: session.orgId, environment: session.environment },
  );
  if (issued.activated) return { activated: true as const, contactId: issued.contactId };
  if (!issued.reused) {
    await writeAudit(session.orgId, session.userId, "portal_invite", {
      kind: input.kind,
      contactId: issued.contactId,
      invitationId: issued.invitationId,
      ...(input.leaseId ? { leaseId: input.leaseId } : {}),
      ...(roomTarget ? { targetId: input.targetId, email: maskInviteEmail(issued.email) } : {}),
    });
  }
  // AC2: read the durable delivery status after commit. The status gateway
  // takes rollout locks; it must not abort the invitation's write transaction.
  let emailQueued = false;
  if (roomTarget && issued.email && "eventId" in issued && issued.eventId) {
    try {
      const { deliveryStatus } = await import("./notification-delivery");
      const counts = await deliveryStatus(session.orgId, "b028_event", issued.eventId);
      // An already processed attempt is still proof that an enqueue occurred.
      emailQueued = Object.values(counts).some(count => count > 0);
    } catch { /* No confirmed enqueue, no success toast. The invite is durable. */ }
  }
  return {
    activated: false as const,
    ...(roomTarget ? { emailQueued } : {}),
    email: issued.email,
    name: issued.name,
    url: portalInviteUrl(requestOrigin, issued.token),
    token: issued.token,
    contactId: issued.contactId,
  };
}
