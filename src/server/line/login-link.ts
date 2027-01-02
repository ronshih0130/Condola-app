import { companyTodaySql } from "../paid-date";
import { acceptInviteEmailCode, emailCodeViewOn } from "./invite-email-code";
import { joinCompanyOn, inviteFlowSeconds, inviteJoinBranchOn, contactRoleSql, hereAlreadyOn, lineInviteJoinOn, mintedWizardJoinOn, ownerCannotJoinOn, staffAccountOn, type JoinAccount, type JoinView } from "./invite-join";
import { portalTenantPartyAllowedOn, roomInviteTargetSql, roomInviteTargetAllowedOn } from "../portal-tenant-gate";
import { lineHandoffBrandOn, mintLiffHandoffOn, recordPhoneMintOn } from "./invite-handoff";
import { buildLiffFlowPath, unifiedChannelOn, type LiffMode } from "./liff-url";
import { openPhoneAttempt, phoneSlot, phoneTicksSeconds, sealPhoneAttempt, sealPhoneReturn, type PhoneTicks } from "./phone-return";
import { lineAuthorizationUrl } from "./oauth-authorize";
import { brandV2Enabled } from "../brand-v2";
import { inviteBrandV3 } from "../invite-brand";
import { finishVendorFlowOn, vendorOwnAccountOn, vendorScopeOn } from "./vendor-scope";
import { vendorLinkEnabledOn } from "../vendor-repair";
import { hashVendorToken, vendorTokenAcceptable } from "../vendor-repair-rules";
import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { withClient } from "../db";
import { requireEffectivePerm } from "../b017-custom-role-governance";
import { FlowError } from "../errors";
import { createSessionOn, normalizeEmail, provisionAcceptedLogin, type RequestMeta } from "../auth";
import { appendConsentOn, buildStoredConsent, consentCoversCurrent, writeConsentSql, type StoredConsent } from "../consent";
import { hashInviteToken, lockPortalContact, mintedLoginEmail, portalShownEmail, readPortalTokenForSigning } from "../portal-invite";
import { JOIN_GATE_SQLSTATE } from "../join-records";
import { acceptedInviteLandingOn } from "../signing-invite";
import { lockActive } from "../lockout";
import { HOLD_LIMIT, lockPersonOn } from "../person-lock";
import { shownTerms } from "../shown-terms";
import { requireShownTerms } from "./line-terms";
import { clearSecondStep, countingSecondStep, reserveSecondStep, secondStepCounted, SecondStepUncounted } from "../second-step-limit";
import { verifyTotp } from "../totp";
import { readLineConfig } from "./config";
import type { SecretResolver } from "./webhook";
import { providerUserHash } from "./identity-hash";
import { finishAfterResponse } from "../after-response";
import { linePermissions } from "../../lib/line-permissions";
import { rememberVerifiedRecipientOn } from "./recipient";
import { applyFriendshipOn, askFriendship, createLineFriendship, friendCheckOn, friendPromptOn, pageFriendship, type LineFriendship } from "./friend-check";
import { decryptRecipient, encryptRecipient } from "./recipient-crypto";
import { equalHash, JoinByEmailError, lineHash, LineError, rejectLine, returnPath, type LinePersona, verifyLoginToken } from "./login-token";
import { transactionSettings } from "../tx-settings";

export const randomProof = () => randomBytes(32).toString("base64url");
export type BrowserProof = { browser: string; csrf: string; phoneSlot?: string };
export type LineFlow = {
 id: string; flow_hash: string; kind: "login" | "invite" | "bind" | "unlink" | "esign_identity"; persona: LinePersona;
 org_id: string; contact_id: string | null; invitation_id: string | null; invitation_hash: string | null;
 user_id: string | null; line_channel_id: string; browser_hash: string; csrf_hash: string;
 state_hash: string; nonce_hash: string; pkce_hash: string | null; oauth_started_at: Date | null;
 entry_unified?: boolean; entry_show_switch?: boolean; entry_identity_id?: string | null;
 b041_owner_id?: string | null; b041_owner_generation?: string | null;
 expires_at: Date; consumed_at: Date | null; verified_hash: string | null; attempts: number; return_path: string;
};
/** Every LineFlow column. The one-use return seal is left out on purpose: only recoverPhoneInvite reads it. */
export const lineFlowColumns = ["id", "flow_hash", "kind", "persona", "org_id", "contact_id", "invitation_id", "invitation_hash",
 "user_id", "line_channel_id", "browser_hash", "csrf_hash", "state_hash", "nonce_hash", "pkce_hash", "oauth_started_at",
 "entry_unified", "entry_show_switch", "entry_identity_id", "b041_owner_id", "b041_owner_generation",
 "expires_at", "consumed_at", "verified_hash", "attempts", "return_path"] as const satisfies readonly (keyof LineFlow)[];
const flowColumns = lineFlowColumns.join(","), prefixedFlowColumns = lineFlowColumns.map(name => "f." + name).join(",");
export type Channel = { mode: LiffMode; id: string; login_channel_id: string; login_channel_secret_ref: string; line_provider_id: string; liff_id: string | null; tenant_config_verified_at: Date | null };
type Invite = { id: string; org_id: string; contact_id: string; kind: LinePersona; code_hash: string;
 status: string; expires_at: Date; email: string | null; lease_id: string | null };
type Account = { id: string; email: string; email_confirmed_at: Date | null; has_password: boolean; matches: boolean };
/** `shownTerms` comes with `portalConsent`: checksums of the texts the page showed. */
export type AuthInput = { email?: string; password?: string; secondFactor?: string; sessionToken?: string; shownTerms?: string };

/** Uses the existing local DB auth/provisioning helpers. No GoTrue or provider calls. */
export async function lineTransaction<T>(fn: (c: Client) => Promise<T>): Promise<T> {
 return countingSecondStep(use => withClient(async c => {
  use(c);
  try {
   await c.query("BEGIN");
   await c.query(`SELECT ${transactionSettings()}`);
   await c.query("SET LOCAL statement_timeout='8s'");
   await c.query("SET LOCAL lock_timeout='3s'");
   const result = await fn(c);
   await c.query("COMMIT"); return result;
  } catch (error) {
   await c.query("ROLLBACK").catch(() => {});
   if (error instanceof LineError || error instanceof SecondStepUncounted) throw error;
   const db = error as { code?: string; message?: string };
   if (db.code === "P0033" && ["not_found", "identity_conflict", "already_consumed", "consent_required"].includes(db.message ?? "")) {
    throw new LineError(db.message === "not_found" ? 404 : db.message === "consent_required" ? 403 : 409, db.message!);
   }
   // PLT-77: a contact that cannot be joined again answers like any dead invitation.
   if (db.code === JOIN_GATE_SQLSTATE) throw new LineError(404, "not_found");
   if (db.code === "23505" || db.code === "23514") throw new LineError(409, "identity_conflict");
   throw new LineError(503, "line_unavailable");
  }
 }), (userId, step) => withClient(c => reserveSecondStep(c, userId, step)).catch(() => rejectLine(503, "line_unavailable")));
}
export async function channelOn(c: Client, orgId: string, persona: LinePersona, legacy = false): Promise<Channel> {
 if (!readLineConfig().platformEnabled) rejectLine(404, "not_found");
 const row = (await c.query<Channel>(`SELECT ch.id,ch.login_channel_id,ch.login_channel_secret_ref,ch.line_provider_id,ch.tenant_config_verified_at,
  CASE WHEN NOT $3 AND app.b033_unified_enabled($1) THEN ch.liff_id ELSE
   CASE $2 WHEN 'tenant' THEN ch.liff_id_tenant WHEN 'owner' THEN ch.liff_id_owner WHEN 'vendor' THEN ch.liff_id_vendor END END AS liff_id,
  CASE WHEN NOT $3 AND app.b033_unified_enabled($1) THEN 'unified' ELSE 'legacy' END AS mode
  FROM line_channels ch WHERE app.b033_portal_enabled($1,$2) AND ch.id=app.b033_selected_channel($1) FOR SHARE OF ch`, [orgId, persona, legacy])).rows[0];
 if (!row) rejectLine(404, "not_found");
 if (!row.tenant_config_verified_at || !row.login_channel_id || !row.login_channel_secret_ref) rejectLine(503, "line_unavailable");
 if (row.mode === "unified" && !row.liff_id) rejectLine(503, "line_unavailable");
 return row;
}
/** The session row is held (`hold`) only by those who start or end no session, or who hold the person already (person-lock.ts). */
export async function sessionOn(c: Client, token?: string, recent = false, hold = true) {
 if (!token) return null;
 const row = (await c.query<{ id: string; user_id: string }>(`SELECT s.id,s.user_id FROM auth_sessions s
  JOIN auth.users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
  AND u.email_confirmed_at IS NOT NULL AND (NOT $2 OR EXISTS (
   SELECT 1 FROM app.b033_line_stepups r LEFT JOIN user_mfa m ON m.user_id=u.id
   WHERE r.session_id=s.id AND r.authenticated_at>clock_timestamp()-interval '10 minutes'
    AND r.authenticated_at<=clock_timestamp()
    AND r.credential_hash=encode(digest(u.encrypted_password||coalesce(m.totp_secret,'')||coalesce(m.enabled,false)::text,'sha256'),'hex')
    AND (r.mfa_verified OR (NOT coalesce(m.enabled,false) AND NOT EXISTS (
     SELECT 1 FROM org_members om JOIN organizations o ON o.id=om.org_id
     WHERE om.user_id=u.id AND om.status='active' AND o.settings->>'require_2fa'='true')))
  ))${hold ? " FOR SHARE OF s" : ""}`, [lineHash(token), recent])).rows[0];
 return row ?? null;
}
export async function inviteOn(c: Client, id: string, hash: string): Promise<Invite> {
 const i = (await c.query<Invite>("SELECT * FROM invitations WHERE id=$1 AND code_hash=$2 FOR UPDATE", [id, hash])).rows[0];
 if (!i || !["tenant", "owner"].includes(i.kind) || i.status === "revoked") rejectLine(404, "not_found");
 if (i.status === "accepted") rejectLine(409, "already_consumed");
 if (i.status !== "pending" || i.expires_at.getTime() <= Date.now()) rejectLine(410, "invite_expired");
 const attempt = (await c.query("SELECT locked_until FROM portal_invite_attempts WHERE ip=$1", [`token:${hash}`])).rows[0];
 if (lockActive(attempt?.locked_until ?? null, new Date())) rejectLine(429, "rate_limited");
 return i;
}
export async function flowOn(c: Client, handle: string, proof: BrowserProof, lock = false, renderExpiredJoin = false): Promise<LineFlow> {
 const f = await flowRowOn(c, handle, lock);
 if (!browserMatches(f, proof)) rejectLine(404, "not_found");
 return checkFlowOn(c, f, proof, renderExpiredJoin);
}
function browserMatches(f: LineFlow, proof: BrowserProof) {
 return equalHash(proof.browser, f.browser_hash) && equalHash(proof.csrf, f.csrf_hash);
}
async function flowRowOn(c: Client, handle: string, lock: boolean) {
 const f = (await c.query<LineFlow>(`SELECT ${flowColumns} FROM app.b033_line_flows WHERE flow_hash=$1${lock ? " FOR UPDATE" : ""}`, [lineHash(handle)])).rows[0];
 if (!f || f.kind === "esign_identity" || !f.org_id) rejectLine(404, "not_found");
 return f;
}
/** PLT-74-AC5: LINE was turned off for owners while their card is open. The browser that holds the attempt gets the company's
 * sentence, and nothing is written. Where the company has no LINE at all, the answer stays "not found". */
async function ownerJoinClosedOn(c: Client, f: LineFlow, error: unknown): Promise<never> {
 if (error instanceof LineError && error.code === "not_found" && f.kind === "invite" && f.persona === "owner" && readLineConfig().platformEnabled) {
  const now = (await c.query<{ line: boolean; owner: boolean }>("SELECT app.b033_line_enabled($1) AS line,app.b033_portal_enabled($1,'owner') AS owner", [f.org_id])).rows[0];
  if (now?.line === true && now.owner !== true) rejectLine(409, "contact_company", await joinCompanyOn(c, f.org_id));
 }
 throw error;
}
async function checkFlowOn(c: Client, f: LineFlow, proof: Pick<BrowserProof, "phoneSlot">, renderExpiredJoin = false) {
 const ch = await channelOn(c, f.org_id, f.persona).catch(error => ownerJoinClosedOn(c, f, error));
 if (ch.id !== f.line_channel_id) rejectLine(404, "not_found");
 if (proof.phoneSlot && (f.kind !== "invite" || !f.entry_unified || ch.mode !== "unified"
  || !f.oauth_started_at || !f.state_hash.startsWith(proof.phoneSlot) || !await lineInviteJoinOn(c, f.org_id, f.persona)
  || !await lineHandoffBrandOn(c, f.org_id))) rejectLine(404, "not_found");
 // B101 OFF must stop before OAuth start, attempt admission, verification or writes.
 if (f.return_path === "/v/link" && !(await c.query("SELECT app.b101_enabled($1,$2) enabled", [f.org_id, brandV2Enabled()])).rows[0].enabled) rejectLine(404, "not_found");
 const renderJoin = renderExpiredJoin && f.kind === "invite" && await lineInviteJoinOn(c, f.org_id, f.persona);
 if (f.consumed_at && !renderJoin) rejectLine(409, "already_consumed");
 if (f.expires_at.getTime() <= Date.now() && !renderJoin) rejectLine(410, "flow_expired");
 if (f.attempts > 5 && !renderJoin) rejectLine(429, "rate_limited");
 return f;
}
/** Durable admission is separate from the business transaction, so failed credentials cannot reset the budget.
 * Gating is checked before admission writes. All callers hold the platform/org gate until commit. */
export async function admit(c: Client, scope: string, limit = 30) {
 const r = await c.query(`INSERT INTO app.b033_line_limits(key_hash,attempts,reset_at)
  VALUES($1,1,now()+interval '15 minutes') ON CONFLICT(key_hash) DO UPDATE
  SET attempts=CASE WHEN b033_line_limits.reset_at<=now() THEN 1 ELSE b033_line_limits.attempts+1 END,
   reset_at=CASE WHEN b033_line_limits.reset_at<=now() THEN now()+interval '15 minutes' ELSE b033_line_limits.reset_at END
  WHERE b033_line_limits.reset_at<=now() OR b033_line_limits.attempts<$2 RETURNING attempts`, [lineHash(scope), limit]);
 if (!r.rows[0]) rejectLine(429, "rate_limited");
}
type CreateLineFlowInput = { purpose: Exclude<LineFlow["kind"], "esign_identity">; inviteToken?: string; orgId?: string; contactId?: string;
 persona?: LinePersona; returnPath?: string; sessionToken?: string; jobToken?: string; vendorMatch?: string; handoff?: string };
type FlowEntry = { identityId?: string; showSwitch?: boolean; phoneInvite?: boolean };
type CreatedLineFlow = { handoffUrl?: string; joinRecovery: boolean; cookieMaxAge?: number; mode: LiffMode; flow: string; expiresAt: string; persona: LinePersona; liffId: string | null };
export async function createLineFlow(input: CreateLineFlowInput, proof: BrowserProof, entry?: FlowEntry) {
 if (!["login", "bind", "invite", "unlink"].includes(input.purpose)) rejectLine(404, "not_found");
 return lineTransaction(c => createLineFlowOn(c, input, proof, entry));
}
/** Shared transaction body; the pinned invite hash is server-only, never an HTTP field. */
export async function createLineFlowOn(c: Client, input: CreateLineFlowInput, proof: BrowserProof, entry?: FlowEntry, pinnedInvite?: { id: string; hash: string; orgId: string }): Promise<CreatedLineFlow> {
  if (!["login", "bind", "invite", "unlink"].includes(input.purpose)) rejectLine(404, "not_found");
  if (!readLineConfig().platformEnabled) rejectLine(404, "not_found");
  let org = input.orgId, contact = input.contactId ?? null, persona = input.persona, invitation: Invite | undefined;
  let job: Awaited<ReturnType<typeof vendorScopeOn>> | undefined;
  if (input.jobToken !== undefined) {
   if (input.purpose !== "login" || input.persona !== "vendor" || !vendorTokenAcceptable(input.jobToken)
    || input.contactId || input.inviteToken || input.returnPath) rejectLine(404, "not_found");
   // Resolve only the org before gating; invalid/foreign hints never reveal channel health.
   const pinned = (await c.query("SELECT org_id FROM repair_vendor_jobs WHERE token_hash=$1", [hashVendorToken(input.jobToken)])).rows[0];
   if (!pinned || org && org !== pinned.org_id) rejectLine(404, "not_found");
   org = pinned.org_id;
   await channelOn(c, org!, "vendor");
   job = await vendorScopeOn(c, hashVendorToken(input.jobToken), org);
  }
  if (input.purpose === "invite") {
   const hash = pinnedInvite?.hash ?? hashInviteToken(input.inviteToken ?? "");
   invitation = (await c.query<Invite>("SELECT * FROM invitations WHERE code_hash=$1", [hash])).rows[0];
   if (pinnedInvite && (invitation?.id !== pinnedInvite.id || invitation.org_id !== pinnedInvite.orgId)) rejectLine(404, "not_found");
   if (!invitation || !["tenant", "owner"].includes(invitation.kind)) rejectLine(404, "not_found");
   org = invitation.org_id; contact = invitation.contact_id; persona = invitation.kind;
  }
  if (!org || !persona) rejectLine(404, "not_found");
  const ch = await channelOn(c, org, persona);
  // VEN-33: from a job page the vendor connects this LINE for messages, or opens their page 「通知」 with it.
  const jobPurpose = job && ["connect", "settings"].includes(input.vendorMatch ?? "") ? input.vendorMatch : null;
  if (input.vendorMatch !== undefined) {
   if (!jobPurpose && input.vendorMatch !== "true" || input.purpose !== "login" || persona !== "vendor" || input.contactId || input.inviteToken || input.returnPath
    || !(await c.query("SELECT app.b101_enabled($1,$2) enabled", [org, brandV2Enabled()])).rows[0].enabled) rejectLine(404, "not_found");
   if (jobPurpose && !(await c.query('SELECT app.ven33_messages_on($1) AS "on"', [org])).rows[0].on) rejectLine(404, "not_found");
  }
  if (invitation) {
   invitation = await inviteOn(c, invitation.id, invitation.code_hash);
   if (invitation.kind === "tenant" && !await portalTenantPartyAllowedOn(c, invitation.org_id, invitation.lease_id, invitation.contact_id, true, undefined, invitation.id))
    rejectLine(404, "not_found");
  }
  let user: string | null = null;
  if (input.purpose === "bind" || input.purpose === "unlink") {
   const session = await sessionOn(c, input.sessionToken, true);
   if (!session) rejectLine(401, "reauth_required");
   user = session.user_id;
   if (!contact || (await c.query("SELECT app.b033_contact_user($1,$2,$3) AS id", [org, contact, persona])).rows[0].id !== user) rejectLine(404, "not_found");
  }
  // A login hint carries no authority over a contact. The verified identity selects owned links later.
  if (input.purpose === "login") contact = null;
  const next = input.vendorMatch ? "/v/link" : returnPath(persona, input.returnPath);
  const joinEnabled = input.purpose === "invite" && await lineInviteJoinOn(c, org, persona);
  const handoffEnabled = input.handoff === "true" && !!invitation && joinEnabled && ch.mode === "unified" && !!ch.liff_id && await lineHandoffBrandOn(c, org);
  if (entry?.phoneInvite && (!handoffEnabled || (await unifiedChannelOn(c))?.id !== ch.id)) rejectLine(404, "not_found");
  await admit(c, `create-org:${org}`, 100);
  await admit(c, `create:${org}:${proof.browser}`, 20);
  const flow = randomProof();
  const ttl = inviteFlowSeconds(input.purpose, persona, joinEnabled);
  const result = await c.query<{ id: string; expires_at: Date }>(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,
   state_hash,nonce_hash,expires_at,org_id,contact_id,invitation_id,invitation_hash,user_id,browser_hash,csrf_hash,return_path)
   VALUES($1,$2,$3,$4,$5,$6,now()+($15::int * interval '1 second'),$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id,expires_at`,
   [lineHash(flow), input.purpose, ch.id, persona, lineHash(randomProof()), lineHash(randomProof()), org, contact,
    invitation?.id ?? null, invitation?.code_hash ?? null, user, lineHash(proof.browser), lineHash(proof.csrf), next, ttl]);
  if (job && input.vendorMatch) await c.query(`INSERT INTO app.b035_vendor_flows(flow_id,job_id,token_hash,b101_contact_id,ven33_purpose)
   SELECT $1,id,$3,vendor_contact_id,$4 FROM repair_vendor_jobs WHERE id=$2`,
   [result.rows[0].id, job.job_id, hashVendorToken(input.jobToken!), jobPurpose]);
  else if (job) await c.query("INSERT INTO app.b035_vendor_flows(flow_id,job_id,token_hash) VALUES($1,$2,$3)",
   [result.rows[0].id, job.job_id, hashVendorToken(input.jobToken!)]);
  if (ch.mode === "unified") await c.query("UPDATE app.b033_line_flows SET entry_unified=true,entry_identity_id=$2,entry_show_switch=$3 WHERE id=$1",
   [result.rows[0].id, entry?.identityId ?? null, entry?.showSwitch === true]);
  let handoffUrl: string | undefined;
  if (handoffEnabled && invitation && ch.liff_id) {
   const scope = { orgId: org, invitationId: invitation.id, flowId: result.rows[0].id };
   if (entry?.phoneInvite) await recordPhoneMintOn(c, scope);
   else handoffUrl = await mintLiffHandoffOn(c, { ...scope, liffId: ch.liff_id });
  }
  return { ...(handoffUrl ? { handoffUrl } : {}), joinRecovery: joinEnabled, ...(joinEnabled ? { cookieMaxAge: ttl } : {}), mode: ch.mode, flow, expiresAt: result.rows[0].expires_at.toISOString(), persona, liffId: ch.liff_id };
}
// MGT-160-AC10 / MGT-177-AC9. OAuth start and attempt admission already hold the flow.
// Never wait for the invitation in reverse order. Callback and acceptance
// still take the invitation lock first and revalidate through inviteOn.
async function checkInviteFlowOn(c: Client, f: LineFlow) {
 if (f.kind !== "invite") return;
 const invite = (await c.query<{status: string; lease_id: string | null}>(
  "SELECT status,lease_id FROM invitations WHERE id=$1 AND code_hash=$2 AND org_id=$3 AND contact_id=$4 AND kind=$5",
  [f.invitation_id, f.invitation_hash, f.org_id, f.contact_id, f.persona])).rows[0];
 if (!invite || invite.status === "revoked") rejectLine(404, "not_found");
 return invite;
}
export async function admitFlow(handle: string, proof: BrowserProof) {
 return lineTransaction(async c => admitFlowOn(c, await flowOn(c, handle, proof, true), proof));
}
async function admitFlowOn(c: Client, f: LineFlow, proof: BrowserProof) {
  const invited = await checkInviteFlowOn(c, f);
  if (f.attempts >= 5) rejectLine(429, "rate_limited");
  if (invited && f.persona === "tenant" && (!f.contact_id ||
    !await portalTenantPartyAllowedOn(c, f.org_id, invited.lease_id, f.contact_id, false, undefined, f.invitation_id))) rejectLine(404, "not_found");
  await admit(c, `exchange:${f.org_id}:${proof.browser}`);
  if (f.invitation_hash) await admit(c, `invite:${f.invitation_hash}`, 5);
  const contactUser = f.contact_id ? (await c.query("SELECT app.b033_contact_user($1,$2,$3) AS id", [f.org_id, f.contact_id, f.persona])).rows[0].id : null;
  if (contactUser) await admit(c, `credentials:${contactUser}`, 10);
  await c.query("UPDATE app.b033_line_flows SET attempts=attempts+1 WHERE id=$1", [f.id]);
}
// Request-local only: never persist a raw subject on a pending flow or expose it
// through a returned flow object. Between LINE's answer and the join, two requests of one
// browser, it travels sealed in that browser's own cookie: sealSubject and restoreSubjectOn.
const verifiedSubjects = new WeakMap<LineFlow, { subject: string; providerId: string; identityPepper: string }>();
export async function refreshVerifiedRecipientOn(c: Client, f: LineFlow) {
 const verified = verifiedSubjects.get(f);
 if (!verified) return;
 verifiedSubjects.delete(f);
 await rememberVerifiedRecipientOn(c, {
  ...verified, orgId: f.org_id, channelId: f.line_channel_id, contactId: f.contact_id, persona: f.persona,
 });
}
/** Sealed as the stored address is, bound to this provider and this person. Without the key there is nothing to carry. */
async function sealSubject(f: LineFlow) {
 const verified = verifiedSubjects.get(f);
 return verified && f.verified_hash ? await encryptRecipient(verified.subject, { providerId: verified.providerId, providerUserHash: f.verified_hash }) : null;
}
/** A seal that is missing, damaged or of another person changes nothing: the join goes on as without it. */
export async function restoreSubjectOn(c: Client, f: LineFlow, sealed: string | undefined, resolve: SecretResolver) {
 if (!sealed || !f.verified_hash || verifiedSubjects.has(f)) return;
 const ch = await channelOn(c, f.org_id, f.persona);
 const subject = await decryptRecipient(sealed, { providerId: ch.line_provider_id, providerUserHash: f.verified_hash });
 const secrets = subject ? await resolve(ch.login_channel_secret_ref) : null;
 if (!subject || !secrets?.identityPepper || providerUserHash(ch.line_provider_id, subject, secrets.identityPepper) !== f.verified_hash) return;
 verifiedSubjects.set(f, { subject, providerId: ch.line_provider_id, identityPepper: secrets.identityPepper });
}

export async function verifyFlowOn(c: Client, f: LineFlow, idToken: string, resolve: SecretResolver, oauth = false) {
 if (f.kind === "esign_identity") rejectLine(404, "not_found");
 const ch = await channelOn(c, f.org_id, f.persona);
 const secrets = await resolve(ch.login_channel_secret_ref);
 if (!secrets?.secret || !secrets.identityPepper) rejectLine(503, "line_unavailable");
 if (!oauth && f.oauth_started_at) rejectLine(400, "invalid_request");
 const sub = await verifyLoginToken(idToken, secrets.secret, ch.login_channel_id, oauth ? f.nonce_hash : undefined);
 const hash = providerUserHash(ch.line_provider_id, sub, secrets.identityPepper);
 if (f.verified_hash && f.verified_hash !== hash) rejectLine(409, "identity_conflict");
 await c.query("UPDATE app.b033_line_flows SET verified_hash=$2,verified_at=now() WHERE id=$1", [f.id, hash]);
 f.verified_hash = hash;
 verifiedSubjects.set(f, { subject: sub, providerId: ch.line_provider_id, identityPepper: secrets.identityPepper });
 return hash;
}
export async function credentialsOn(c: Client, userId: string, input: AuthInput, requirePassword = true, opts: { linkedLine?: boolean; namePassword?: boolean } = {}) {
 const account = (await c.query<Account>(`SELECT id,email,email_confirmed_at,
  encrypted_password IS NOT NULL AND encrypted_password<>'' AS has_password,
  encrypted_password=crypt($2,encrypted_password) AS matches,${HOLD_LIMIT} FROM auth.users WHERE id=$1 FOR NO KEY UPDATE`, [userId, input.password ?? ""])).rows[0];
 const attempts = (await c.query("SELECT locked_until FROM auth_login_attempts WHERE email=(SELECT email FROM auth.users WHERE id=$1)", [userId])).rows[0];
 // Ron 12/06: a linked LINE identity is a valid sign-in on its own (any one or more of email+password, email code, LINE, Google).
 // PLT-74-AC9: only somebody who is signed in, and only about their own password. While they are locked out, no password is named.
 if (opts.namePassword && account?.has_password && !account.matches && account.email_confirmed_at && !mintedLoginEmail(account.email)
  && !lockActive(attempts?.locked_until ?? null, new Date())) rejectLine(401, "password_wrong");
 const linkedMinted = opts.linkedLine && !requirePassword && mintedLoginEmail(account?.email ?? "");
 if (!account || (!linkedMinted && (!account.email_confirmed_at || mintedLoginEmail(account.email))) || lockActive(attempts?.locked_until ?? null, new Date())
  || (requirePassword && (!account.has_password || !account.matches))) rejectLine(401, "reauth_required");
 const mfa = (await c.query("SELECT * FROM user_mfa WHERE user_id=$1 FOR UPDATE", [userId])).rows[0];
 const required = (await c.query(`SELECT EXISTS(SELECT 1 FROM org_members m JOIN organizations o ON o.id=m.org_id
  WHERE m.user_id=$1 AND m.status='active' AND o.settings->>'require_2fa'='true') AS yes`, [userId])).rows[0].yes;
 if (mfa?.enabled || required) {
  if (!mfa?.enabled || !mfa.totp_secret || !input.secondFactor) rejectLine(401, "reauth_required");
  // One count per person with the web sign-in. While they wait, no code is read.
  if (!secondStepCounted(c, userId, "2fa")) rejectLine(429, "rate_limited");
  if (!verifyTotp(mfa.totp_secret, input.secondFactor)) rejectLine(401, "reauth_required");
  await clearSecondStep(c, userId, "2fa");
 }
 return { ...account, mfaVerified: Boolean(mfa?.enabled || required) };
}
/** Only explicit password + required MFA verification can create recent-auth evidence. */
export async function stepUpLine(input: AuthInput & { orgId: string; persona: LinePersona }) {
 // Persist failed-attempt admission even when credential verification rolls back.
 await lineTransaction(async c => {
  await channelOn(c, input.orgId, input.persona);
  const session = await sessionOn(c, input.sessionToken);
  if (!session) rejectLine(401, "reauth_required");
  await admit(c, `stepup:${session.user_id}`, 10);
 });
 return lineTransaction(async c => {
  await channelOn(c, input.orgId, input.persona);
  const seen = await sessionOn(c, input.sessionToken, false, false);
  if (!seen) rejectLine(401, "reauth_required");
  const account = await credentialsOn(c, seen.user_id, input, true, { namePassword: true });
  const session = await sessionOn(c, input.sessionToken);
  if (!session) rejectLine(401, "reauth_required");
  await c.query(`INSERT INTO app.b033_line_stepups(session_id,authenticated_at,mfa_verified,credential_hash)
   SELECT $1,clock_timestamp(),$3,encode(digest(u.encrypted_password||coalesce(m.totp_secret,'')||coalesce(m.enabled,false)::text,'sha256'),'hex')
   FROM auth.users u LEFT JOIN user_mfa m ON m.user_id=u.id WHERE u.id=$2
   ON CONFLICT(session_id) DO UPDATE SET authenticated_at=excluded.authenticated_at,
    mfa_verified=excluded.mfa_verified,credential_hash=excluded.credential_hash`, [session.id, session.user_id, account.mfaVerified]);
  return { status: "reauthenticated" };
 });
}
export async function consentNextOn(c: Client, userId: string, f: Pick<LineFlow, "persona" | "return_path">) {
 const record = (await c.query<StoredConsent>(`SELECT accepted_at::text,terms_version,privacy_version,source
  FROM public.consents WHERE user_id=$1 ORDER BY recorded_at DESC,id DESC LIMIT 1`, [userId])).rows[0] ?? null;
 if (consentCoversCurrent(record)) return f.return_path;
 return `${f.persona === "vendor" ? "/consent" : "/consent/portal"}?next=${encodeURIComponent(f.return_path)}`;
}
/** B-005 S1 (PLT-56-AC7): a LINE invite join that still needs the portal terms keeps the 3.0 invite marker when the
 * invitation's org has effective brand_v3. The flag row is read only in that consent-needed case (Ron PR-074: v2 is
 * internal only); the consent page re-checks the session org before showing the 3.0 card. */
export async function inviteConsentNextOn(c: Client, userId: string, f: Pick<LineFlow, "persona" | "return_path" | "org_id">) {
 const next = await consentNextOn(c, userId, f);
 if (f.persona === "vendor" || !next.startsWith("/consent/portal?")) return next;
 const flags = (await c.query<{ v2: unknown; v3: unknown }>(
  "SELECT feature_flags -> 'brand_v2' AS v2, feature_flags -> 'brand_v3' AS v3 FROM public.organizations WHERE id = $1", [f.org_id])).rows[0];
 return flags && inviteBrandV3({ v2: flags.v2, v3: flags.v3 }) ? `${next}&v=3` : next;
}
async function auditOn(c: Client, f: LineFlow, userId: string, event: string, linkId?: string) {
 await c.query(`INSERT INTO audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES($1,$2,'app','b033_line_events',$3,'insert',$4,$5::jsonb)`,
  [f.org_id, userId, linkId ?? f.id, event, JSON.stringify({ persona: f.persona, ...(linkId ? { linkId } : {}) })]);
}
/** Preference persistence is advisory; its own refusals (e.g. a unified-entry rollout race) must not poison
 * the sign-in transaction. B-041 S-a2.3: a lock or statement timeout, a deadlock, a serialization failure or
 * an owner-gate identity_conflict is NOT advisory: it fails the whole sign-in transaction (retryable 503, or
 * the opaque 409), so the session/identity projection is never silently skipped by a lock failure. */
const REMEMBER_FATAL = new Set(["55P03", "57014", "40P01", "40001"]);
async function rememberLineSessionOn(c: Client, token: string, flow: string, identity: string) {
 await c.query("SAVEPOINT line_last_used");
 try {
  await c.query("SELECT app.b033_liff_remember($1,$2,$3)", [lineHash(token), flow, identity]);
 } catch (error) {
  await c.query("ROLLBACK TO SAVEPOINT line_last_used");
  const db = error as { code?: string; message?: string };
  if (REMEMBER_FATAL.has(db.code ?? "") || (db.code === "P0033" && db.message === "identity_conflict")) throw error;
  console.error("line_last_used_write_skipped");
 } finally {
  await c.query("RELEASE SAVEPOINT line_last_used");
 }
}
/**
 * B-041 S-a2.5 (DESIGN-r3 §4 "MFA lineage", §10 MFA/session): may this same-user session carry the LINE sign-in
 * of flow `f`? Only a LINE session (it has the b033_line_sessions projection) whose lineage is the flow's proof
 * lineage, whose context (if any) is an unrevoked LINE context for the flow's persona/company at that lineage, and,
 * when the provider identity has an owner row, only while that owner is active at the proof generation. An Email
 * session (no projection, or an Email context) never becomes an untracked LINE login. The caller holds the canonical
 * provider lock, so the owner state read here is stable.
 */
async function reusableLineSessionOn(c: Client, sessionId: string, f: LineFlow, userId: string) {
 const owner = f.b041_owner_id ?? null, generation = owner ? f.b041_owner_generation ?? null : null;
 return (await c.query<{ reusable: boolean; expires_at: Date }>(`SELECT s.expires_at,
   EXISTS(SELECT 1 FROM app.b033_line_sessions ls WHERE ls.session_id=s.id
     AND ls.b041_auth_method IS NOT DISTINCT FROM (CASE WHEN $3::uuid IS NULL THEN NULL ELSE 'line' END)
     AND ls.b041_owner_id IS NOT DISTINCT FROM $3::uuid AND ls.b041_owner_generation IS NOT DISTINCT FROM $4::bigint)
   AND NOT EXISTS(SELECT 1 FROM app.session_contexts x WHERE x.session_id=s.id AND NOT (x.revoked_at IS NULL AND x.auth_method='line'
     AND x.active_role=$5 AND x.org_id=$6::uuid AND x.owner_id IS NOT DISTINCT FROM $3::uuid AND x.owner_generation IS NOT DISTINCT FROM $4::bigint))
   AND (NOT EXISTS(SELECT 1 FROM app.line_identity_owners o WHERE o.provider_namespace='line' AND o.provider_user_hash=$2)
     OR EXISTS(SELECT 1 FROM app.line_identity_owners o WHERE o.provider_namespace='line' AND o.provider_user_hash=$2 AND o.id=$3::uuid
       AND o.state='active' AND o.generation=$4::bigint AND o.principal_snapshot=$7::uuid AND o.live_user_id=$7::uuid)) AS reusable
  FROM auth_sessions s WHERE s.id=$1::uuid`, [sessionId, f.verified_hash, owner, generation, f.persona, f.org_id, userId])).rows[0];
}
/** The canonical lock of a LINE account. It comes before its identity row and before the person (person-lock.ts). */
export const lockLineAccountOn = (c: Client, hash: string) => c.query("SELECT app.lock_line_owner('line',$1)", [hash]);
export async function lineSessionOn(c: Client, f: LineFlow, userId: string, identityId: string, meta: RequestMeta, sessionToken?: string) {
 if (f.kind === "esign_identity") rejectLine(404, "not_found");
 await lockPersonOn(c, userId);
 const existing = await sessionOn(c, sessionToken);
 if (existing && existing.user_id !== userId) rejectLine(409, "account_mismatch");
 // Reuse a valid same-user LINE session across entry and QR/invite paths. Never mint a second one.
 const current = existing ? await reusableLineSessionOn(c, existing.id, f, userId) : null;
 if (current?.reusable) {
  if (f.entry_unified) await rememberLineSessionOn(c, sessionToken!, f.id, identityId);
  return sessionToken!;
 }
 // B-041 S-a2.4/S-a2.5: the verified LINE flow names the persona/company and carries the proof's owner lineage (none
 // while owner adoption is OFF: no context). The projection is written with that lineage; an owner row without it
 // fails closed (P0033, app.line_session_lineage_guard).
 // S-a2.5: a same-user Email session (or a LINE session of another lineage or context) is ROTATED, never reused: a new
 // LINE session with the superseded session's expiry (the sign-in lifetime is unchanged), the superseded session's
 // recent step-up evidence carried over (the person keeps what they proved in this browser), then the superseded
 // context and session revoked; the caller replaces the browser cookie with the returned token.
 const token = await createSessionOn(c, userId, false, meta, {
  lineage: { method: "line", identityId, flowId: f.id, ownerId: f.b041_owner_id ?? null, ownerGeneration: f.b041_owner_generation ?? null },
  hint: { role: f.persona, orgId: f.org_id },
 }, existing ? { expiresAt: current!.expires_at } : {});
 if (existing) {
  await c.query(`INSERT INTO app.b033_line_stepups(session_id,authenticated_at,mfa_verified,credential_hash)
   SELECT s.id,u.authenticated_at,u.mfa_verified,u.credential_hash FROM app.b033_line_stepups u
   JOIN auth_sessions s ON s.token_hash=$2 WHERE u.session_id=$1::uuid`, [existing.id, lineHash(token)]);
  await c.query("UPDATE app.session_contexts SET revoked_at=now(), revision=revision+1 WHERE session_id=$1::uuid AND revoked_at IS NULL", [existing.id]);
  await c.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1::uuid AND revoked_at IS NULL", [existing.id]);
 }
 await auditOn(c, f, userId, "line_sign_in");
 if (f.entry_unified) await rememberLineSessionOn(c, token, f.id, identityId);
 return token;
}
export async function sessionFromFlowOn(c: Client, f: LineFlow, meta: RequestMeta, auth: AuthInput) {
 if (f.kind === "esign_identity") rejectLine(404, "not_found");
 if (f.return_path === "/v/link") {
  // B101 only accepts the existing OAuth state/nonce/PKCE path; no bare LIFF ID-token binding.
  const own = await vendorOwnAccountOn(c, f, true);
  await c.query("SAVEPOINT vendor_match");
  const result = (await c.query<{ result: { userId: string; identityId: string } }>(
   `SELECT ${HOLD_LIMIT}, app.b101_match($1,$2) result`, [f.id, brandV2Enabled()])).rows[0].result;
  // The vendor has an account: they sign in to it first. Nothing is connected, and this visit to LINE is over.
  if (own && !(await sessionOn(c, auth.sessionToken, false, false))) {
   await c.query("ROLLBACK TO SAVEPOINT vendor_match");
   await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]);
   return { next: "/login?next=%2Fvendor-account" };
  }
  await credentialsOn(c, result.userId, auth, false);
  const existing = await sessionOn(c, auth.sessionToken);
  if (own ? existing?.user_id !== result.userId : existing && existing.user_id !== result.userId) rejectLine(409, "account_mismatch");
  const review = async (action: "list" | "skip") => (await c.query<{ result: { jobs: unknown[]; userId: string; identityId: string; orgId: string } }>(
   `SELECT ${HOLD_LIMIT}, app.b101_review($1,$2,$3,NULL) result`, [f.id, brandV2Enabled(), action])).rows[0].result;
  const signedIn = async (who: { userId: string; identityId: string; orgId: string }) => {
   const token = await lineSessionOn(c, f, who.userId, who.identityId, meta, auth.sessionToken);
   // B026 portal path. B-063: /vendor-account itself is the workbench (V-HOME) when it is open for that org.
   return { next: await consentNextOn(c, who.userId, { persona: "vendor", return_path: "/vendor-account" }), token, orgId: who.orgId, persona: f.persona };
  };
  // VEN-01: while the company's vendor_link is not in effect there is no list to confirm: the vendor is signed in and nothing
  // is linked. b101_match holds the company's and the list's rows, so the answer cannot change before this transaction ends.
  if (!(await vendorLinkEnabledOn(c, f.org_id))) return signedIn({ ...result, orgId: f.org_id });
  // VEN-15-AC3/AC4: ANY sign-in (first or repeat) with open, not-yet-linked jobs shows V-LINK; nothing is linked and
  // no session is issued until the vendor confirms there (POST /v/link).
  if ((await review("list")).jobs.length) return { next: "/v/link" };
  // Zero candidates: nothing was shown, so nothing is confirmed. "skip" writes no job link or line_confirmed event.
  const closed = await review("skip");
  return signedIn(closed);
 }
 const job = await finishVendorFlowOn(c, f);
 if (job) return job;
 // B-041 S-a2.3: canonical provider/hash lock BEFORE the identity row (canonical -> identity, as app.b033_link);
 // lineSessionOn's b033_liff_remember then only re-enters it.
 if (f.verified_hash) await lockLineAccountOn(c, f.verified_hash);
 const ident = (await c.query(`SELECT * FROM app.b033_line_identities WHERE line_channel_id=$1 AND provider_user_hash=$2 FOR UPDATE`,
  [f.line_channel_id, f.verified_hash])).rows[0];
 const link = ident && (await c.query(`SELECT l.id FROM line_account_links l WHERE l.login_identity_id=$1
  AND l.org_id=$2 AND l.persona=$3 AND l.status='linked' AND l.unlinked_at IS NULL
  AND app.b033_contact_user(l.org_id,l.contact_id,l.persona)=$4 FOR SHARE`, [ident.id, f.org_id, f.persona, ident.user_id])).rows[0];
 if (f.entry_identity_id && ident?.id !== f.entry_identity_id) rejectLine(409, "identity_conflict");
 if (!ident || ident.status !== "linked" || ident.unlinked_at || !link) return { action: "account_required" as const };
 // B101-managed identities must use V-LINK only while B101 is enabled for their org; OFF they sign in here as ordinary linked vendors.
 if (f.persona === "vendor" && (await c.query("SELECT app.b101_identity_managed($1,$2) managed", [ident.id, brandV2Enabled()])).rows[0].managed) rejectLine(404, "not_found");
 await credentialsOn(c, ident.user_id, auth, false, { linkedLine: true }); // Required second factor also applies to LINE sign-in.
 const token = await lineSessionOn(c, f, ident.user_id, ident.id, meta, auth.sessionToken);
 await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]);
 return { next: await consentNextOn(c, ident.user_id, f), token, orgId: f.org_id, persona: f.persona };
}
export async function exchangeLineSession(handle: string, proof: BrowserProof, idToken: string, resolve: SecretResolver, meta: RequestMeta, auth: AuthInput) {
 await admitFlow(handle, proof);
 return lineTransaction(async c => {
  const f = await flowOn(c, handle, proof, true);
  await verifyFlowOn(c, f, idToken, resolve);
  if (f.kind !== "login") {
   await refreshVerifiedRecipientOn(c, f);
   return { action: "account_required" as const };
  }
  const result = await sessionFromFlowOn(c, f, meta, auth);
  await refreshVerifiedRecipientOn(c, f);
  // Unknown identity is a terminal login attempt. Binding always uses a new, user-bound flow.
  if ("action" in result) await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]);
  return result;
 });
}
export async function acceptLineLink(input: AuthInput & { flow: string; idToken?: string; sealedSubject?: string; emailCode?: string; consentTextKey?: string; portalConsent?: string; orgId?: string; contactId?: string },
 proof: BrowserProof, resolve: SecretResolver, meta: RequestMeta, purpose: "invite" | "bind", ticks?: PhoneTicks) {
 // Nobody accepts a text other than the one they were shown. Compared before an attempt, a code or LINE's answer is used.
 if (purpose === "invite" && (ticks || input.portalConsent === "true")) await requireShownTerms(ticks ? ticks.shown : input.shownTerms);
 if (purpose === "invite" && !ticks) {
  const emailJoin = await acceptInviteEmailCode(input, proof, resolve, meta);
  if (emailJoin) return emailJoin;
 }
 await admitFlow(input.flow, proof);
 return lineTransaction(async c => {
  // S2B-LOCK: contact key -> invitation -> flow -> contact; downstream order unchanged.
  const peek = await flowOn(c, input.flow, proof);
  if (purpose === "invite") {
   if (!peek.contact_id || !peek.invitation_id || !peek.invitation_hash) rejectLine(404, "not_found");
   await lockPortalContact(c, peek.contact_id);
  }
  const invitation = peek.invitation_id && peek.invitation_hash ? await inviteOn(c, peek.invitation_id, peek.invitation_hash) : null;
  const f = await flowOn(c, input.flow, proof, true);
  if (purpose === "invite" && (f.contact_id !== peek.contact_id || f.org_id !== peek.org_id ||
   f.invitation_id !== peek.invitation_id || f.invitation_hash !== peek.invitation_hash)) rejectLine(404, "not_found");
  if (f.kind !== purpose || (purpose === "invite" && !invitation)) rejectLine(400, "invalid_request");
  if (input.orgId && input.orgId !== f.org_id || input.contactId && input.contactId !== f.contact_id) rejectLine(404, "not_found");
  if (input.consentTextKey !== "line.binding.v1") rejectLine(403, "consent_required");
  if (purpose === "invite" && f.persona === "tenant"
      && (!f.contact_id || !await portalTenantPartyAllowedOn(c, f.org_id, invitation?.lease_id, f.contact_id, false, undefined, invitation?.id))) rejectLine(404, "not_found");
  // One answer for everybody, with an account or without one, and nothing is written: the invitation stays open for the Email join.
  if (purpose === "invite" && !await lineInviteJoinOn(c, f.org_id, f.persona)) rejectLine(409, "contact_company", await joinCompanyOn(c, f.org_id));
  if (input.idToken) await verifyFlowOn(c, f, input.idToken, resolve);
  if (!f.verified_hash) rejectLine(401, "invalid_line_token");
  await restoreSubjectOn(c, f, input.sealedSubject, resolve);
  await lockLineAccountOn(c, f.verified_hash);
  // LINE is the login of whoever joins here. This way never asks for a password and never sets one.
  const joinedWithoutCredentials = purpose === "invite";
  let userId = f.user_id;
  // A join reads it only: lineSessionOn reads it again under the person's lock. A bind starts no session and holds it.
  const session = await sessionOn(c, input.sessionToken, purpose === "bind", purpose === "bind");
  if (purpose === "bind") {
   if (!session || session.user_id !== userId) rejectLine(401, "reauth_required");
   if ((await c.query("SELECT app.b033_contact_user($1,$2,$3) AS id", [f.org_id, f.contact_id, f.persona])).rows[0].id !== userId) rejectLine(404, "not_found");
  } else {
   if (invitation!.org_id !== f.org_id || invitation!.contact_id !== f.contact_id || invitation!.kind !== f.persona) rejectLine(404, "not_found");
   const contact = (await c.query(`SELECT c.*,u.email AS login_email FROM contacts c LEFT JOIN auth.users u ON u.id=c.user_id
    WHERE c.org_id=$1 AND c.id=$2 AND c.archived_at IS NULL
    AND ${contactRoleSql(3)} FOR UPDATE OF c`, [f.org_id, f.contact_id, f.persona])).rows[0];
   if (!contact) rejectLine(404, "not_found");
   // #324 rechecks after existing contact/invitation/flow locks and pins the party/flag for the write.
   if (f.persona === "tenant" && (!f.contact_id || !(invitation!.lease_id
     ? await portalTenantPartyAllowedOn(c, f.org_id, invitation!.lease_id, f.contact_id, true)
     : await roomInviteTargetAllowedOn(c,f.org_id,invitation!.id,f.contact_id,true)))) rejectLine(404, "not_found");
   // PLT-59 AC8 (Design hub 09f2c220): these refusals name the company.
   const refuseToCompany = async () => rejectLine(409, "contact_company", await joinCompanyOn(c, f.org_id));
   if (contact.user_id && mintedLoginEmail(contact.login_email ?? "")) {
    if (!await mintedWizardJoinOn(c, f, contact.user_id, contact.login_email, true)) await refuseToCompany();
    userId = contact.user_id;
    if (session && session.user_id !== userId) rejectLine(409, "account_mismatch");
    // Already bound to this contact's wizard principal; no email or contact update.
   } else {
    const pinnedEmail = portalShownEmail(contact.login_email, invitation!.email ?? contact.email);
    const target = normalizeEmail(pinnedEmail || "");
    if (mintedLoginEmail(target ?? "") || (!pinnedEmail && (mintedLoginEmail(invitation!.email ?? "") || mintedLoginEmail(contact.email ?? "")))) await refuseToCompany();
    if (!target) return refuseToCompany();
    if (input.email && normalizeEmail(input.email) !== target) rejectLine(409, "account_mismatch");
    const account = (await c.query<Account & JoinAccount>(`SELECT id,email,email_confirmed_at,encrypted_password IS NOT NULL AND encrypted_password<>'' AS has_password,last_sign_in_at,${HOLD_LIMIT} FROM auth.users WHERE lower(btrim(email))=lower($1) FOR UPDATE`, [target])).rows[0];
    if (contact.user_id && account && contact.user_id !== account.id) await refuseToCompany();
    await requireOwnerCanJoinOn(c, f, account?.id ?? null);
    const branch = await inviteJoinBranchOn(c, f, contact.user_id, account, pinnedEmail);
    if (account) {
     if (branch === "existing") rejectLine(401, "email_code_required");
     else if (branch === "same_line") await credentialsOn(c, account.id, input, false);
     else await c.query("UPDATE auth.users SET email_confirmed_at=coalesce(email_confirmed_at,now()) WHERE id=$1", [account.id]);
     userId = account.id;
    } else {
     // The address is the invitation's, never the LINE email claim. Nobody has proved it (PLT-81-AC11), so no password belongs to it.
     if (branch !== "new") rejectLine(401, "reauth_required");
     userId = await provisionAcceptedLogin(c, { email: target, name: contact.display_name, phone: contact.phone_e164, password: null });
     if (!userId) rejectLine(409, "account_mismatch");
    }
    if (session && session.user_id !== userId) rejectLine(409, "account_mismatch");
    if (account && await staffAccountOn(c, userId)) rejectLine(409, "staff_line", await joinCompanyOn(c, f.org_id));
    if (await hereAlreadyOn(c, f, userId)) await refuseToCompany();
    await c.query("UPDATE contacts SET user_id=$3 WHERE org_id=$1 AND id=$2 AND (user_id IS NULL OR user_id=$3)", [f.org_id, f.contact_id, userId]);
   }
  }
  if (!userId) rejectLine(401, "reauth_required");
  // Preserve existing refusals first; any tentative account/contact writes roll back on rejection.
  if (joinedWithoutCredentials && input.portalConsent !== "true") rejectLine(403, "consent_required");
  // PLT-76-AC11: ticks made before LINE join only a new account or this LINE's own, and only for this invitation.
  if (ticks && (!joinedWithoutCredentials || ticks.invite !== f.invitation_hash || ticks.at <= Date.now() - phoneTicksSeconds * 1000)) rejectLine(403, "consent_required");
  return finishInviteLinkOn(c, f, userId, invitation, input.consentTextKey, meta, input.sessionToken, joinedWithoutCredentials, ticks && new Date(ticks.at));
 });
}

/** PLT-76-AC11: this LINE account is linked to another login. Only the wording depends on it; app.b033_link still decides, under its locks. */
export async function lineLinkedToAnother(c: Client, f: Pick<LineFlow, "line_channel_id" | "verified_hash">, userId: string): Promise<boolean> {
 return !!(await c.query(`SELECT 1 FROM app.b033_line_identities
  WHERE line_channel_id=$1 AND provider_user_hash=$2 AND user_id<>$3 AND status='linked' AND unlinked_at IS NULL`, [f.line_channel_id, f.verified_hash, userId])).rows[0];
}

/** PLT-76-AC13: this LINE account signs a colleague in. */
async function staffLineOn(c: Client, f: LineFlow): Promise<boolean> {
 const owner = (await c.query<{ user_id: string }>("SELECT user_id::text FROM app.b033_line_identities WHERE line_channel_id=$1 AND provider_user_hash=$2 AND status='linked' AND unlinked_at IS NULL", [f.line_channel_id, f.verified_hash])).rows[0];
 return !!owner && staffAccountOn(c, owner.user_id);
}

/** PLT-74-AC4, PLT-76-AC13: the join and its Email code refuse with the reason that the card gives. */
export async function requireOwnerCanJoinOn(c: Client, f: LineFlow, userId: string | null) {
 if (!await ownerCannotJoinOn(c, f, userId)) return;
 const company = await joinCompanyOn(c, f.org_id);
 if (await staffLineOn(c, f)) throw new LineError(409, "staff_line", company, true);
 rejectLine(409, "contact_company", company);
}

/** PLT-59-AC10: what the login of this LINE account can do with the invitation, if both have one address. With a password it
 * joins by Email. Without one, Email would send it back to LINE, so only the company can help. `connected`: this LINE still
 * signs that login in. */
async function ownLoginOn(c: Client, f: LineFlow, invitation: Invite): Promise<{ connected: boolean; password: boolean } | null> {
 const row = (await c.query<{ login: string | null; shown: string | null; other: string; connected: boolean; password: boolean }>(`SELECT own.email AS login, coalesce($3::text,k.email) AS shown, u.email AS other,
   i.status='linked' AND i.unlinked_at IS NULL AS connected, coalesce(btrim(u.encrypted_password),'')<>'' AS password
  FROM app.b033_line_identities i JOIN auth.users u ON u.id=i.user_id, contacts k LEFT JOIN auth.users own ON own.id=k.user_id
  WHERE i.line_channel_id=$1 AND i.provider_user_hash=$2 AND k.id=$4`, [f.line_channel_id, f.verified_hash, invitation.email, invitation.contact_id])).rows[0];
 const address = normalizeEmail(portalShownEmail(row?.login ?? null, row?.shown ?? null) ?? "");
 return address && address === normalizeEmail(row!.other) ? { connected: row!.connected, password: row!.password } : null;
}

export async function finishInviteLinkOn(c: Client, f: LineFlow, userId: string, invitation: Invite | null,
 consentTextKey: string, meta: RequestMeta, sessionToken?: string, joinedWithoutCredentials = false, agreedAt?: Date) {
  // Read first: a refusal by the database ends the transaction.
  const company = invitation ? await joinCompanyOn(c, f.org_id) : "", login = invitation ? await ownLoginOn(c, f, invitation) : null;
  const byEmail = invitation && login && !login.connected && login.password
   ? new JoinByEmailError(company, await readPortalTokenForSigning(c, f.org_id, invitation.id)) : null;
  if (await lineLinkedToAnother(c, f, userId)) {
   if (login?.connected && !login.password) rejectLine(409, "contact_company", company);
   if (invitation && await staffLineOn(c, f)) throw new LineError(409, "staff_line", company, true);
   throw new LineError(409, "identity_conflict", undefined, true);
  }
  const linkId = (await c.query("SELECT app.b033_link($1,$2,$3,$4) AS id", [f.id, f.verified_hash, userId, consentTextKey]).catch((error: { code?: string; message?: string }) => {
   // The contact has another LINE account, or this one was disconnected everywhere. Opening the invitation again changes neither.
   if (invitation && error.code === "P0033" && error.message === "identity_conflict") throw byEmail ?? new LineError(409, "contact_company", company);
   throw error;
  })).rows[0].id as string;
  await applyFriendshipOn(c, f);
  await refreshVerifiedRecipientOn(c, f);
  if (invitation) {
   await c.query("UPDATE invitations SET status='accepted',accepted_by=$2,accepted_at=now() WHERE id=$1", [invitation.id, userId]);
   await c.query("DELETE FROM portal_invite_secrets WHERE invitation_id=$1", [invitation.id]);
  }
  if (joinedWithoutCredentials) {
   // Both flagged LINE acceptance branches already required explicit portal consent.
   const record = buildStoredConsent("portal", agreedAt);
   await appendConsentOn(c, userId, record);
   await writeConsentSql(userId, record, c);
  }
  await auditOn(c, f, userId, "line_link", linkId);
  const identity = (await c.query("SELECT login_identity_id FROM line_account_links WHERE id=$1", [linkId])).rows[0].login_identity_id;
  const token = Boolean(invitation) ? await lineSessionOn(c, f, userId, identity, meta, sessionToken) : undefined;
  await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]);
  // OWN-37-AC4 / TEN-60-AC8: an invitation to sign goes straight to that signing.
  const landing = invitation && await acceptedInviteLandingOn(c, invitation.id, userId);
  return { ...(joinedWithoutCredentials ? { joined: true } : {}), next: Boolean(invitation) ? await inviteConsentNextOn(c, userId, landing ? { ...f, return_path: landing } : f) : f.return_path, linkId, status: "linked", token, orgId: f.org_id, persona: f.persona };
}

/** Brand 4.0 on the pages after LINE: they follow the company of the invitation, as /accept/[token] does. Looks only, nothing else may ask it.
 * Not for a dead invitation: nothing there tells of its company, its look included (#319).
 * `hash` is the stored hash of the attempt to join. A link that carries it into LINE is stored the same way, by its own hash. */
export async function joinLookOn(c: Client, hash: string): Promise<{ brandV4?: true }> {
 const row = (await c.query<{ v2: unknown; v3: unknown; v4: unknown }>(`SELECT feature_flags->'brand_v2' AS v2,feature_flags->'brand_v3' AS v3,feature_flags->'brand_v4' AS v4
  FROM organizations WHERE id=(SELECT f.org_id FROM app.b033_line_flows f WHERE f.flow_hash=$1 AND f.kind='invite')`, [hash])).rows[0];
 return row && inviteBrandV3(row) && row.v4 === true ? { brandV4: true } : {};
}
/** PLT-59 AC0: no branch or account/2FA reads before verified_hash exists on THIS flow. */
export async function inviteJoinViewOn(c: Client, handle: string, proof: BrowserProof): Promise<JoinView> {
 const view = await inviteJoinStateOn(c, handle, proof);
 return view.lineJoin && !view.joinDead ? { ...view, ...await joinLookOn(c, lineHash(handle)) } : view;
}
async function inviteJoinStateOn(c: Client, handle: string, proof: BrowserProof): Promise<JoinView> {
 const peek = await flowOn(c, handle, proof, false, true);
 // Both LIFF entries must reject a dead invitation before projecting any
 // company or account details, including when the tenant join flag is off.
 if (peek.kind !== "invite" || (peek.persona !== "owner" && peek.persona !== "tenant")) return {};
 if (!peek.contact_id || !peek.invitation_id || !peek.invitation_hash) rejectLine(404, "not_found");
 await lockPortalContact(c, peek.contact_id);
 let invitation: Invite;
 try {
  invitation = await inviteOn(c, peek.invitation_id, peek.invitation_hash);
 } catch (error) {
  if (error instanceof LineError && ["not_found", "already_consumed", "invite_expired"].includes(error.code))
   return { lineJoin: true, joinDead: true };
  throw error;
 }
 if (invitation.org_id !== peek.org_id || invitation.contact_id !== peek.contact_id || invitation.kind !== peek.persona)
  return { lineJoin: true, joinDead: true };
 // PLT-59-AC10: the same card for everybody. It doesn't say whether an account exists.
 if (!await lineInviteJoinOn(c, peek.org_id, peek.persona)) return { lineJoin: true, joinContactCompany: true };
 if (peek.consumed_at) return { lineJoin: true, joinDead: true };
 if (peek.expires_at.getTime() <= Date.now()) return { lineJoin: true, joinExpired: true };
 if (!peek.verified_hash) return { lineJoin: true };
 const f = await flowOn(c, handle, proof, true);
 if (!f.verified_hash || f.contact_id !== peek.contact_id || f.org_id !== invitation.org_id
  || invitation.contact_id !== f.contact_id || invitation.kind !== f.persona) rejectLine(404, "not_found");
 const contact = (await c.query(`SELECT c.*,u.email AS login_email FROM contacts c LEFT JOIN auth.users u ON u.id=c.user_id
  WHERE c.org_id=$1 AND c.id=$2 AND c.archived_at IS NULL AND ${contactRoleSql(3)} FOR UPDATE OF c`, [f.org_id, f.contact_id, f.persona])).rows[0];
 if (!contact || !await invitedPlaceAllowedOn(c, f, invitation)) rejectLine(404, "not_found");
 if (mintedLoginEmail(contact.login_email ?? "")) {
  if (!await mintedWizardJoinOn(c, f, contact.user_id, contact.login_email)) return { lineJoin: true, joinContactCompany: true };
  const place = await inviteJoinPlaceOn(c, f, invitation.lease_id);
  return { lineJoin: true, joinWithoutCredentials: true, shownTerms: await shownTerms(), ...(place ? { joinIdentity: place } : {}) };
 }
 const pinned = portalShownEmail(contact.login_email, invitation.email ?? contact.email);
 const target = normalizeEmail(pinned || "");
 if (mintedLoginEmail(target ?? "") || (!pinned && (mintedLoginEmail(invitation.email ?? "") || mintedLoginEmail(contact.email ?? "")))) return { lineJoin: true, joinContactCompany: true };
 // Without an address of an account, or of a contact, LINE can't finish: the card has no field that would help.
 if (!target) return { lineJoin: true, joinContactCompany: true };
 const account = (await c.query<JoinAccount & Account>(`SELECT id,email,email_confirmed_at,encrypted_password IS NOT NULL AND encrypted_password<>'' AS has_password,last_sign_in_at,${HOLD_LIMIT}
  FROM auth.users WHERE lower(btrim(email))=lower($1) FOR UPDATE`, [target])).rows[0];
 if (contact.user_id && account?.id !== contact.user_id) return { lineJoin: true, joinContactCompany: true };
 // PLT-74-AC4: an owner reads this before anything is ticked.
 if (await ownerCannotJoinOn(c, f, account?.id ?? null)) return { lineJoin: true, joinContactCompany: true, ...(await staffLineOn(c, f) ? { joinStaffLine: true as const } : {}) };
 const branch = await inviteJoinBranchOn(c, f, contact.user_id, account, pinned);
 if (branch === "existing" && (!account?.email_confirmed_at || mintedLoginEmail(account.email))) return { lineJoin: true, joinContactCompany: true };
 const place = await inviteJoinPlaceOn(c, f, invitation.lease_id);
 return { lineJoin: true, joinWithoutCredentials: branch !== "existing", shownTerms: await shownTerms(),
  ...(branch === "existing" ? { emailCode: await emailCodeViewOn(c, f, account!) } : {}), ...(place ? { joinIdentity: place } : {}) };
}

/** A tenant's invitation needs its lease or room. An owner's hangs on the contact alone. */
export async function invitedPlaceAllowedOn(c: Client, f: Pick<LineFlow, "org_id" | "contact_id" | "persona">, invitation: Pick<Invite, "id" | "lease_id">) {
 return f.persona === "owner" || portalTenantPartyAllowedOn(c, f.org_id, invitation.lease_id, f.contact_id!, true, undefined, invitation.id);
}
export async function inviteJoinPlaceOn(c: Client, f: LineFlow, leaseId: string | null): Promise<string | string[] | undefined> {
 // PLT-74-AC1: the properties this owner has here, one that starts later included.
 if (f.persona === "owner") return (await c.query<{ name: string }>(`SELECT p.name FROM properties p
  WHERE p.org_id=$1 AND EXISTS(SELECT 1 FROM property_owners o WHERE o.org_id=p.org_id AND o.property_id=p.id AND o.owner_contact_id=$2
   AND (o.effective_to IS NULL OR o.effective_to>${companyTodaySql("$1")})) ORDER BY p.name,p.id`, [f.org_id, f.contact_id])).rows.map(row => row.name);
 if (!leaseId) return (await c.query(`SELECT concat_ws(' ',p.name,u.label,r.label) AS label
   FROM invitations i JOIN units u ON u.org_id=i.org_id
   JOIN properties p ON p.id=u.property_id AND p.org_id=u.org_id
   LEFT JOIN rooms r ON r.id=i.target_room_id AND r.org_id=u.org_id AND r.unit_id=u.id
   WHERE i.org_id=$1 AND i.id=$2 AND i.contact_id=$3 AND i.kind='tenant'
     AND (u.id=i.target_unit_id OR r.id IS NOT NULL) AND ${roomInviteTargetSql("i")}`,
   [f.org_id,f.invitation_id,f.contact_id])).rows[0]?.label;

 return (await c.query(`SELECT concat_ws(' ',p.name,u.label,r.label) AS label FROM leases l
  JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id JOIN properties p ON p.id=u.property_id AND p.org_id=l.org_id
  LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id WHERE l.org_id=$1 AND l.id=$2`, [f.org_id, leaseId])).rows[0]?.label;
}

/** PLT-75: the same create and start transactions, committed together before the anchor is published. */
export async function preparePhoneLogin(inviteToken: string, proof: BrowserProof, origin: string, retry: boolean, card = false, morePermissions = false) {
 return lineTransaction(async c => {
  const created = await createLineFlowOn(c, { purpose: "invite", inviteToken, handoff: "true" }, proof, { phoneInvite: true });
  const state = "p75_" + randomProof();
  const started = await startLineLoginOn(c, created.flow, proof, origin, { state, retry, morePermissions,
   // PLT-76-AC11: a second trip stores no seal and finishes only in its own window.
   ...(card ? {} : { seal: sealPhoneAttempt(phoneSlot(state), inviteToken) }) });
  const recovery = sealPhoneReturn(phoneSlot(state), inviteToken, Date.now(), card ? 2 : 0);
  return { ...started, state, flow: created.flow, recovery };
 });
}
export async function startLineLogin(handle: string, proof: BrowserProof, origin: string) {
 return lineTransaction(c => startLineLoginOn(c, handle, proof, origin));
}
async function startLineLoginOn(c: Client, handle: string, proof: BrowserProof, origin: string, phone?: { state: string; retry: boolean; seal?: string; morePermissions: boolean }) {
  const f = await flowOn(c, handle, proof, true);
  await checkInviteFlowOn(c, f);
  if (f.oauth_started_at || f.verified_hash) rejectLine(409, "already_consumed");
  const channel = await channelOn(c, f.org_id, f.persona);
  const state = phone?.state ?? randomProof(), nonce = randomProof(), verifier = randomProof();
  await c.query(`UPDATE app.b033_line_flows SET state_hash=$2,nonce_hash=$3,pkce_hash=$4,oauth_started_at=now(),return_seal=$5 WHERE id=$1`,
   [f.id, lineHash(state), lineHash(nonce), lineHash(verifier), phone?.seal ?? null]);
  const ttl = f.kind === "invite" && await lineInviteJoinOn(c, f.org_id, f.persona) ? 900 : undefined;
  if (phone && !ttl) rejectLine(404, "not_found");
  // A phone's invitation page checks this address itself: only a page that knows the full list gets it.
  const more = (!phone || phone.morePermissions) && await friendCheckOn(c, f.org_id);
  const joins = f.kind === "invite" || more && (await vendorJobFlowOn(c, f))?.purpose === "connect";
  return { joinRecovery: Boolean(ttl), ...(ttl ? { cookieMaxAge: ttl } : {}), url: lineAuthorizationUrl({ channelId: channel.login_channel_id,
   redirectUri: `${origin}/api/line/login/callback`, state, nonce, verifier, disableAutoLogin: phone?.retry, permissions: linePermissions(f.persona, more),
   addFriend: more && joins && await friendPromptOn(c, f.org_id) }), verifier };
}
/** PLT-75-AC7. Lock the invitation before the flow, as for acceptance. Never admit an
 * exchange, mint a flow, or expose a handle to the returning browser. One attempt at a time:
 * opening the seal also closes this attempt, and the invitation continues with a new one. */
export async function recoverPhoneInvite(state: string) {
 const hash = lineHash(state), slot = phoneSlot(state);
 return lineTransaction(async c => {
  const peek = (await c.query<LineFlow>(`SELECT ${prefixedFlowColumns} FROM app.b033_line_flows f
   JOIN invitations i ON i.id=f.invitation_id AND i.code_hash=f.invitation_hash AND i.org_id=f.org_id
    AND i.contact_id=f.contact_id AND i.kind::text=f.persona
   JOIN contacts ct ON ct.org_id=i.org_id AND ct.id=i.contact_id AND ct.archived_at IS NULL
    AND CASE i.kind WHEN 'tenant' THEN ct.is_tenant WHEN 'owner' THEN ct.is_owner ELSE false END
   WHERE f.state_hash=$1 AND f.return_seal IS NOT NULL AND f.kind='invite'
   FOR UPDATE OF i`, [hash])).rows[0];
  if (!peek?.invitation_id || !peek.invitation_hash || !peek.contact_id) return null;
  await checkFlowOn(c, peek, { phoneSlot: slot });
  if (peek.attempts >= 5 || (await unifiedChannelOn(c))?.id !== peek.line_channel_id) return null;
  // PG17 RETURNING sees the updated row. Take the ciphertext from the locked pre-image.
  const taken = (await c.query<{ return_seal: string }>(`WITH prior AS (
   SELECT id,return_seal FROM app.b033_line_flows
    WHERE state_hash=$1 AND return_seal IS NOT NULL AND kind='invite'
     AND consumed_at IS NULL AND verified_hash IS NULL AND oauth_started_at IS NOT NULL
     AND attempts<5 AND expires_at>clock_timestamp() FOR UPDATE
  ) UPDATE app.b033_line_flows f SET return_seal=NULL,consumed_at=clock_timestamp() FROM prior
   WHERE f.id=prior.id AND f.id=$2 AND f.invitation_id=$3 AND f.invitation_hash=$4
    AND f.org_id=$5 AND f.contact_id=$6 AND f.line_channel_id=$7 AND f.entry_unified AND f.expires_at>clock_timestamp()
   RETURNING prior.return_seal`, [hash, peek.id, peek.invitation_id, peek.invitation_hash, peek.org_id, peek.contact_id, peek.line_channel_id])).rows[0];
  if (!taken) return null;
  const token = openPhoneAttempt(slot, taken.return_seal);
  if (!token || hashInviteToken(token) !== peek.invitation_hash) return null;
  // A dead invitation must not restore the spent seal or the closed attempt by rolling back the transaction.
  const invite = await inviteOn(c, peek.invitation_id, peek.invitation_hash).catch(error => {
   if (error instanceof LineError) return null;
   throw error;
  });
  if (!invite || invite.kind !== peek.persona || invite.org_id !== peek.org_id || invite.contact_id !== peek.contact_id ||
   !await invitedPlaceAllowedOn(c, peek, invite)) return null;
  return Math.min(invite.expires_at.getTime(), peek.expires_at.getTime()) > Date.now() ? token : null;
 });
}

type VendorJobFlow = { purpose: "connect" | "settings"; contact_id: string; back: string };
/** VEN-33: the job page a vendor came from, and what for. Null for every other sign-in. Only the flow's own job gives the way back. */
async function vendorJobFlowOn(c: Client, f: LineFlow): Promise<VendorJobFlow | null> {
 if (f.return_path !== "/v/link") return null;
 const row = (await c.query<{ purpose: "connect" | "settings"; contact_id: string; token: string | null }>(`SELECT v.ven33_purpose AS purpose,v.b101_contact_id AS contact_id,s.token
  FROM app.b035_vendor_flows v LEFT JOIN repair_vendor_jobs j ON j.id=v.job_id AND j.org_id=$2 AND j.token_hash=v.token_hash
  LEFT JOIN repair_vendor_secrets s ON s.job_id=j.id WHERE v.flow_id=$1 AND v.ven33_purpose IS NOT NULL`, [f.id, f.org_id])).rows[0];
 return row ? { purpose: row.purpose, contact_id: row.contact_id, back: row.token ? `/v/${encodeURIComponent(row.token)}` : "/login" } : null;
}
/** VEN-33, after LINE's answer. "settings" signs in to the vendor's own existing connection. "connect" only finds out whether this LINE
 * can be connected (tried and undone) and then waits for the vendor's agreement at /v/connect: no account, no link and no address is written. */
type VendorReturn = { next: string; token?: undefined } | { next: string; token: string; orgId: string; persona: LinePersona }
 | { next: string; cookieMaxAge: number; subject: string | null };
async function vendorReturnOn(c: Client, f: LineFlow, job: VendorJobFlow, meta: RequestMeta, auth: AuthInput): Promise<VendorReturn> {
 const leave = async (next: string) => { await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]); return { next }; };
 const match = async () => (await c.query<{ result: { userId: string; identityId: string } }>(`SELECT ${HOLD_LIMIT}, app.b101_match($1,$2) result`, [f.id, brandV2Enabled()])).rows[0].result;
 if (job.purpose === "settings") {
  if (!(await c.query(`SELECT 1 FROM line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id
   WHERE l.org_id=$1 AND l.contact_id=$2 AND l.persona='vendor' AND l.status='linked' AND l.unlinked_at IS NULL
    AND i.line_channel_id=$3 AND i.provider_user_hash=$4`, [f.org_id, job.contact_id, f.line_channel_id, f.verified_hash])).rows[0]) return leave(`${job.back}?line=error`);
  const { userId, identityId } = await match();
  await credentialsOn(c, userId, auth, false);
  const token = await lineSessionOn(c, f, userId, identityId, meta, auth.sessionToken);
  await refreshVerifiedRecipientOn(c, f);
  return { next: await consentNextOn(c, userId, { persona: "vendor", return_path: "/vendor-account/notifications" }), token, orgId: f.org_id, persona: f.persona };
 }
 let refused: string | undefined;
 await c.query("SAVEPOINT vendor_connect");
 try { await match(); }
 catch (error) {
  const { code, message } = error as { code?: string; message?: string };
  if (code === "P0033" && message === "not_found") refused = job.back;
  else if (code === "P0033" || code === "23505" || code === "23514") refused = `${job.back}?line=refused`;
  else throw error;
 }
 await c.query("ROLLBACK TO SAVEPOINT vendor_connect");
 if (refused) return leave(refused);
 await c.query("UPDATE app.b033_line_flows SET expires_at=clock_timestamp()+interval '15 minutes' WHERE id=$1", [f.id]);
 return { next: "/v/connect", cookieMaxAge: 900, subject: await sealSubject(f) };
}

/** Token-endpoint exchange contract; the live implementation is createLineCodeExchange in oauth-exchange.ts. */
export type LineCodeExchange = (input: { code: string; verifier: string; redirectUri: string; channelId: string; secretRef: string;
 /** Only for a question to LINE within this sign-in. Never stored or logged. */
 onAccessToken?: (token: string) => void }) => Promise<string>;
export async function callbackLineLogin(input: { flow: string; state: string; code?: string; error?: string; verifier: string; origin: string },
 proof: BrowserProof, resolve: SecretResolver, exchange: LineCodeExchange, meta: RequestMeta, auth: AuthInput, friendship?: LineFriendship) {
 // LINE's one-time code is spent inside this transaction, so it must never run twice: no authenticator code is taken here (see lineTransaction).
 auth = { ...auth, secondFactor: undefined };
 const validOAuth = (f: LineFlow) => f.oauth_started_at && equalHash(input.state, f.state_hash) && equalHash(input.verifier, f.pkce_hash);
 if (proof.phoneSlot) {
  // Only a fully authenticated cancellation is free. Commit failed attempts
  // before rejecting, without allowing bad proof to consume or verify a flow.
  const outcome = await lineTransaction(async c => {
   const f = await flowRowOn(c, input.flow, true);
   await checkFlowOn(c, f, proof);
   // PKCE was spent at verification. A replay can only revisit this slot's confirm page.
   if (f.verified_hash) {
    if (!browserMatches(f, proof) || !equalHash(input.state, f.state_hash)) rejectLine(401, "invalid_line_token");
    return "resume";
   }
   const valid = browserMatches(f, proof) && validOAuth(f);
   if (valid && input.error) {
    await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]);
    return "cancelled";
   }
   await admitFlowOn(c, f, proof);
   return valid ? "continue" : "invalid";
  });
  if (outcome === "resume") return { next: `/liff?join=${proof.phoneSlot}` };
  if (outcome === "cancelled") return { next: "/login" };
  if (outcome === "invalid") rejectLine(401, "invalid_line_token");
 } else {
  await lineTransaction(async c => {
   if (!validOAuth(await flowOn(c, input.flow, proof))) rejectLine(401, "invalid_line_token");
  });
  await admitFlow(input.flow, proof);
 }
 // Asked after the commit and after the answer to the browser: no transaction is open, and the sign-in never waits for it.
 let ask: (() => Promise<void>) | undefined;
 const result = await lineTransaction(async c => {
  const peek = await flowOn(c, input.flow, proof);
  if (peek.invitation_id && peek.invitation_hash) await inviteOn(c, peek.invitation_id, peek.invitation_hash);
  const f = await flowOn(c, input.flow, proof, true);
  if (!validOAuth(f)) rejectLine(401, "invalid_line_token");
  // Another callback may have completed between admission and this lock.
  if (proof.phoneSlot && f.verified_hash) return { next: `/liff?join=${proof.phoneSlot}` };
  if (proof.phoneSlot && !input.code) rejectLine(401, "invalid_line_token");
  const job = await vendorJobFlowOn(c, f);
  // Pressed cancel in LINE: the job is as it was.
  if (input.error && job) { await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]); return { next: job.back }; }
  if (input.error && f.return_path === "/v/link") rejectLine(401, "invalid_line_token");
  if (input.error) { await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]); return { next: "/login" }; }
  if (!input.code || f.verified_hash) rejectLine(409, "already_consumed");
  const ch = await channelOn(c, f.org_id, f.persona);
  let accessToken = "";
  const idToken = await exchange({ onAccessToken: token => { accessToken = token; }, code: input.code, verifier: input.verifier, redirectUri: `${input.origin}/api/line/login/callback`,
   channelId: ch.login_channel_id, secretRef: ch.login_channel_secret_ref });
  const hash = await verifyFlowOn(c, f, idToken, resolve, true), checked = await friendCheckOn(c, f.org_id);
  if (checked && accessToken) {
   const verified = verifiedSubjects.get(f)!;
   ask = () => askFriendship(friendship ?? createLineFriendship(), accessToken, f.id, hash, tx => rememberVerifiedRecipientOn(tx, {
    ...verified, orgId: f.org_id, channelId: f.line_channel_id, contactId: f.contact_id, persona: f.persona }));
  }
  if (f.kind !== "login") {
   const subject = checked ? await sealSubject(f) : null;
   await refreshVerifiedRecipientOn(c, f);
   if (proof.phoneSlot) {
    // The invitation and flow are locked. Recheck both deadlines after provider I/O.
    const renewed = await c.query<{ ttl: number }>(`WITH stamp AS (SELECT clock_timestamp() AS t)
     UPDATE app.b033_line_flows f SET expires_at=least(stamp.t+interval '15 minutes',i.expires_at)
     FROM invitations i, stamp WHERE f.id=$1 AND f.consumed_at IS NULL AND f.expires_at>stamp.t
      AND i.id=f.invitation_id AND i.org_id=f.org_id AND i.code_hash=f.invitation_hash
      AND i.status='pending' AND i.expires_at>stamp.t
     RETURNING floor(extract(epoch FROM f.expires_at-stamp.t))::int AS ttl`, [f.id]);
    const ttl = renewed.rows[0]?.ttl;
    if (!ttl || ttl < 1) rejectLine(410, "flow_expired");
    return { next: `/liff?join=${proof.phoneSlot}`, cookieMaxAge: ttl, subject };
   }
   return { next: buildLiffFlowPath(f.persona, input.flow, ch.mode), subject };
  }
  if (job) return vendorReturnOn(c, f, job, meta, auth);
  const result = await sessionFromFlowOn(c, f, meta, auth);
  await refreshVerifiedRecipientOn(c, f);
  if ("action" in result) { await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]); return { next: "/login" }; }
  return result;
 });
 if (ask) await finishAfterResponse(ask());
 return result;
}
/** How old the page's answer may be when it leaves the page, in milliseconds. */
const PAGE_ANSWER_MAX_AGE = 10_000;
/** The age the page sends: whole milliseconds since it asked LINE. Null: missing, negative, unreadable or too old. */
export const pageAnswerAge = (value: unknown) => typeof value === "string" && /^[0-9]{1,5}$/.test(value) && Number(value) <= PAGE_ANSWER_MAX_AGE ? Number(value) : null;
/** PLT-55. The page inside LINE asked LINE whether this person has added the official account, and sends yes or no with
 * the ID token. Checked against the sign-in that this browser holds; any doubt means nothing is written, and the page
 * is told nothing. LINE's keys are fetched and the answer is written without an open transaction. */
export async function reportFriendship(handle: string, proof: BrowserProof, idToken: string, friend: boolean, age: number, resolve: SecretResolver) {
 const known = await lineTransaction(async c => {
  const f = await flowRowOn(c, handle, false);
  if (!browserMatches(f, proof) || !f.verified_hash || !await friendCheckOn(c, f.org_id)) return null;
  const ch = await channelOn(c, f.org_id, f.persona);
  if (ch.id !== f.line_channel_id) return null;
  // The answer counts from a minute before the page asked: its way here takes time, and an event that LINE reported since then must stay.
  const { at } = (await c.query<{ at: Date }>("SELECT clock_timestamp()-$1*interval '1 millisecond'-interval '1 minute' AS at", [age])).rows[0];
  return { f, ch, at };
 });
 if (!known) return;
 const { f, ch } = known, secrets = await resolve(ch.login_channel_secret_ref);
 if (!secrets?.secret || !secrets.identityPepper) return;
 const subject = await verifyLoginToken(idToken, secrets.secret, ch.login_channel_id);
 if (providerUserHash(ch.line_provider_id, subject, secrets.identityPepper) !== f.verified_hash) return;
 await pageFriendship({ flow: f.id, identityHash: f.verified_hash, friend, checkedAt: known.at }, c => rememberVerifiedRecipientOn(c, {
  subject, providerId: ch.line_provider_id, identityPepper: secrets.identityPepper, orgId: f.org_id, channelId: ch.id, contactId: f.contact_id, persona: f.persona }));
}
export async function listLineLinks(sessionToken?: string) {
 return lineTransaction(async c => {
  if (!readLineConfig().platformEnabled) rejectLine(404, "not_found");
  const session = await sessionOn(c, sessionToken);
  if (!session) rejectLine(401, "reauth_required");
  // Identity ownership retains access to historical links after account reassignment.
  // Current contact mappings authorize binding/login/push, not listing or self-unlink.
  const rows = (await c.query(`SELECT l.id,l.org_id AS "orgId",l.persona,l.login_identity_id AS "identityId",l.status,l.is_friend AS "isFriend",l.notification_opt_in AS "notificationOptIn"
   FROM line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id
   WHERE i.user_id=$1 AND app.b033_portal_enabled(l.org_id,l.persona) ORDER BY l.id`, [session.user_id])).rows;
  if (!rows.length) {
   if ((await c.query("SELECT 1 FROM app.b033_line_identities WHERE user_id=$1 LIMIT 1", [session.user_id])).rows[0]) rejectLine(404, "not_found");
   const enabled = (await c.query(`SELECT 1 FROM contacts c CROSS JOIN (VALUES('tenant'),('owner'),('vendor')) p(persona)
    WHERE app.b033_contact_user(c.org_id,c.id,p.persona)=$1 AND app.b033_portal_enabled(c.org_id,p.persona) LIMIT 1`, [session.user_id])).rows[0];
   if (!enabled) rejectLine(404, "not_found");
  }
  return { links: rows };
 });
}
export async function unlinkLine(id: string, sessionToken: string | undefined, reason: string) {
 return lineTransaction(async c => {
  if (!readLineConfig().platformEnabled) rejectLine(404, "not_found");
  const session = await sessionOn(c, sessionToken);
  if (!session) rejectLine(401, "reauth_required");
  const link = (await c.query(`SELECT l.*,i.user_id FROM line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id
   WHERE l.id=$1`, [id])).rows[0];
  if (!link?.persona) rejectLine(404, "not_found");
  const own = link.user_id === session.user_id;
  const admin = (await c.query(`SELECT 1 FROM org_members WHERE org_id=$1 AND user_id=$2 AND status='active' AND role IN ('admin','manager')`, [link.org_id, session.user_id])).rows[0];
  if (!own && !admin) rejectLine(404, "not_found");
  await channelOn(c, link.org_id, link.persona);
  if (own && !(await sessionOn(c, sessionToken, true))) rejectLine(401, "reauth_required");
  if (!["user_request", "staff_request"].includes(reason)) rejectLine(400, "invalid_request");
  await admit(c, `unlink:${session.user_id}`);
  // Same identity-before-link order as bind and global revoke.
  await c.query("SELECT id FROM app.b033_line_identities WHERE id=$1 FOR UPDATE", [link.login_identity_id]);
  // B-017: a staff unlink manages another person's contact channel. After the business waits and
  // before the write, re-check current effective authority for the link's org (restrict-only; native
  // admin/manager hold tenants.contact, so native behaviour is unchanged). SQL holds it until COMMIT.
  if (!own) {
   try {
    await requireEffectivePerm(c, { kind: "staff", orgId: link.org_id, liveOrgId: link.org_id, userId: session.user_id, sessionId: session.id }, "tenants.contact");
   } catch (error) {
    if (error instanceof FlowError) rejectLine(404, "not_found");
    throw error;
   }
  }
  await c.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE id=$1", [id]);
  await c.query(`INSERT INTO audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,reason)
   VALUES($1,$2,'app','b033_line_events',$3,'update','line_unlink',$4)`, [link.org_id, session.user_id, id, reason]);
  return { status: "unlinked" };
 });
}
export async function revokeLineIdentity(sessionToken?: string, identityId?: string) {
 return lineTransaction(async c => {
  if (!readLineConfig().platformEnabled) rejectLine(404, "not_found");
  const seen = await sessionOn(c, sessionToken, true, false);
  if (!seen) rejectLine(401, "reauth_required");
  const accounts = (await c.query<{ hash: string }>(`SELECT DISTINCT provider_user_hash AS hash FROM app.b033_line_identities
   WHERE user_id=$1 AND status='linked' AND ($2::uuid IS NULL OR id=$2) ORDER BY 1`, [seen.user_id, identityId ?? null])).rows;
  for (const account of accounts) await lockLineAccountOn(c, account.hash);
  const identities = (await c.query(`SELECT * FROM app.b033_line_identities WHERE user_id=$1 AND status='linked'
   AND ($2::uuid IS NULL OR id=$2) ORDER BY id FOR UPDATE`, [seen.user_id, identityId ?? null])).rows;
  if (identities.length !== 1) rejectLine(404, "not_found");
  const ident = identities[0];
  const links = (await c.query("SELECT * FROM line_account_links WHERE login_identity_id=$1 FOR UPDATE", [ident.id])).rows;
  if (!links.length) rejectLine(404, "not_found");
  for (const link of links) await channelOn(c, link.org_id, link.persona);
  await lockPersonOn(c, seen.user_id);
  const session = await sessionOn(c, sessionToken, true);
  if (!session) rejectLine(401, "reauth_required");
  const recovery = (await c.query(`SELECT email FROM auth.users WHERE id=$1 AND email_confirmed_at IS NOT NULL
   AND encrypted_password IS NOT NULL AND encrypted_password<>''`, [session.user_id])).rows[0];
  if (!recovery || !normalizeEmail(recovery.email) || mintedLoginEmail(recovery.email)) rejectLine(401, "reauth_required");
  await admit(c, `revoke:${session.user_id}`);
  await c.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE login_identity_id=$1", [ident.id]);
  await c.query("UPDATE app.b033_line_identities SET status='revoked',unlinked_at=now() WHERE id=$1", [ident.id]);
  await c.query(`UPDATE auth_sessions SET revoked_at=now() WHERE id IN
   (SELECT session_id FROM app.b033_line_sessions WHERE identity_id=$1) AND revoked_at IS NULL`, [ident.id]);
  await c.query(`INSERT INTO audit_log(actor_user_id,actor_role,table_name,row_id,action,event_type)
   VALUES($1,'app','b033_line_events',$2,'update','line_identity_revoke')`, [session.user_id, ident.id]);
  return { status: "revoked" };
 });
}

/** AC5: browser-bound restart of the same invitation; never resurrect a consumed invitation. */
export async function restartInviteJoin(handle: string, proof: BrowserProof) {
 return lineTransaction(async c => {
  const peek = await flowOn(c, handle, proof, false, true);
  if (peek.kind !== "invite" || !await lineInviteJoinOn(c, peek.org_id, peek.persona)
   || !peek.contact_id || !peek.invitation_id || !peek.invitation_hash) rejectLine(404, "not_found");
  await lockPortalContact(c, peek.contact_id);
  const invitation = await inviteOn(c, peek.invitation_id, peek.invitation_hash);
  const f = await flowOn(c, handle, proof, true, true);
  if (f.consumed_at || f.expires_at.getTime() > Date.now() || invitation.org_id !== f.org_id || invitation.contact_id !== f.contact_id
   || invitation.kind !== f.persona || !await invitedPlaceAllowedOn(c, f, invitation)) rejectLine(404, "not_found");
  await admit(c, `restart:${f.org_id}:${proof.browser}`, 10);
  const next = randomProof();
  await c.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,
   expires_at,org_id,contact_id,invitation_id,invitation_hash,browser_hash,csrf_hash,return_path,entry_unified,entry_show_switch)
   VALUES($1,'invite',$2,$14,$3,$4,clock_timestamp()+interval '15 minutes',$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
   [lineHash(next),f.line_channel_id,lineHash(randomProof()),lineHash(randomProof()),f.org_id,f.contact_id,
    f.invitation_id,f.invitation_hash,f.browser_hash,f.csrf_hash,f.return_path,f.entry_unified??false,f.entry_show_switch??false,f.persona]);
  await c.query("UPDATE app.b033_line_flows SET consumed_at=clock_timestamp() WHERE id=$1", [f.id]);
  await c.query("UPDATE app.plt59_email_codes SET voided_at=clock_timestamp() WHERE flow_id=$1 AND consumed_at IS NULL", [f.id]);
  return { flow: next };
 });
}
