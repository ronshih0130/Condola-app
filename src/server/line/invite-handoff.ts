import { rememberVerifiedRecipientOn } from "./recipient";
import { createHmac } from "node:crypto";
import type { Client } from "pg";
import { inviteBrandV3 } from "../invite-brand";
import { contactRoleSql, lineInviteJoinOn } from "./invite-join";
import { buildLiffHandoffUrl } from "./liff-url";
import { admit, channelOn, createLineFlowOn, flowOn, inviteOn, lineTransaction, randomProof, verifyFlowOn, refreshVerifiedRecipientOn, type BrowserProof } from "./login-link";
import { LineError, lineHash, equalHash, rejectLine, verifyLoginToken } from "./login-token";
import { providerUserHash, type SecretResolver } from "./webhook";
import type { EntryAdmission } from "./entry";

/** The PLT-59 handoff HMAC needs ESIGN_EMAIL_SECRET (≥32 bytes); without it no handoff can be minted. */
export function handoffSecretReady(env: { ESIGN_EMAIL_SECRET?: string } = { ESIGN_EMAIL_SECRET: process.env.ESIGN_EMAIL_SECRET }) {
 return Buffer.byteLength(env.ESIGN_EMAIL_SECRET ?? "") >= 32;
}
export function handoffHash(code: string) {
 if (!/^[A-Za-z0-9_-]{43}$/.test(code)) rejectLine(400, "invalid_request");
 const secret = process.env.ESIGN_EMAIL_SECRET ?? "";
 if (!handoffSecretReady()) rejectLine(503, "line_unavailable");
 return createHmac("sha256", secret).update(JSON.stringify(["condola-plt59-liff-handoff-v1", code])).digest("hex");
}
export async function lineHandoffBrandOn(c: Client, orgId: string) {
 const flags = (await c.query("SELECT feature_flags->'brand_v2' v2,feature_flags->'brand_v3' v3 FROM organizations WHERE id=$1 FOR SHARE", [orgId])).rows[0];
 return !!flags && inviteBrandV3(flags);
}
/** createLineFlowOn has already locked the invitation and admitted the browser. */
type MintScope = { orgId: string; invitationId: string; flowId: string };
async function mintScopeOn(c: Client, input: MintScope) {
 const scope = [input.orgId, input.invitationId];
 const count = (await c.query("SELECT count(*)::int n FROM app.plt59_liff_handoffs WHERE org_id=$1 AND invitation_id=$2 AND minted_at>clock_timestamp()-interval '1 hour'", scope)).rows[0].n;
 return { scope, count };
}
/** PLT-75 shares the rolling invitation budget under the same invitation lock.
 * Record an already void entry with no redeemable code. No outstanding LIFF or OAuth attempt is invalidated. */
export async function recordPhoneMintOn(c: Client, input: MintScope) {
 const { scope, count } = await mintScopeOn(c, input);
 // Every page load and foreground refresh prepares an attempt, pressed or not. Two scans, two browsers and a
 // few returns need about ten, so a phone stops later than LIFF. The page then says to wait or use Email.
 if (count >= 16) rejectLine(429, "line_paused");
 await c.query(`INSERT INTO app.plt59_liff_handoffs(code_hash,org_id,invitation_id,mint_flow_id,voided_at)
  VALUES($1,$2,$3,$4,clock_timestamp())`, [handoffHash(randomProof()), ...scope, input.flowId]);
}
export async function mintLiffHandoffOn(c: Client, input: MintScope & { liffId: string }) {
 const { scope, count } = await mintScopeOn(c, input);
 if (count >= 10) rejectLine(429, "line_paused");
 const code = randomProof(), hash = handoffHash(code), url = buildLiffHandoffUrl(input.liffId, code);
 await c.query("UPDATE app.plt59_liff_handoffs SET voided_at=clock_timestamp() WHERE org_id=$1 AND invitation_id=$2 AND used_at IS NULL AND voided_at IS NULL", scope);
 await c.query(`INSERT INTO app.plt59_liff_handoffs(code_hash,org_id,invitation_id,mint_flow_id,minted_at,expires_at)
  VALUES($1,$2,$3,$4,statement_timestamp(),statement_timestamp()+interval '15 minutes')`, [hash, ...scope, input.flowId]);
 // The consumed mint flow is also an existing-table routing marker. Its HMAC
 // is not a lineHash(handle), so it cannot be opened as an ordinary flow.
 // This resolves scope before handoff-table access even in mixed ON/OFF orgs.
 await c.query("UPDATE app.b033_line_flows SET consumed_at=now(),flow_hash=$2 WHERE id=$1", [input.flowId, hash]);
 return url;
}
type Handoff = { org_id: string; invitation_id: string; used_at: Date | null; used_subject_hash: string | null;
 redeemed_flow_id: string | null; voided_at: Date | null; restarted_at: Date | null; expires_at: Date;
 recovery_subject_hash: string | null; recovery_browser_hash: string | null; recovery_csrf_hash: string | null };
export type HandoffResult = { kind: "flow"; flow: string; portal?: "owner" } | { kind: "home"; orgId: string; portal?: "owner" } |
 { kind: "expired"; company: string; restartAllowed?: boolean } | { kind: "dead" };
/** Evaluate all effective scopes, a company and the role that joins there, before touching handoff history. */
export async function handoffScopesOn(c: Client, admission: EntryAdmission) {
 const scopes: string[] = [];
 for (const scope of admission.scopes) {
  if (await lineInviteJoinOn(c, scope.org_id, scope.persona) && await lineHandoffBrandOn(c, scope.org_id)) scopes.push(`${scope.org_id}:${scope.persona}`);
 }
 return scopes;
}
/** Commit admission independently of redemption, including unmatched codes.
 * Only the existing consumed mint marker (not handoff history) resolves the org. */
async function admitHandoffRedeem(hash: string, admission: EntryAdmission) {
 await lineTransaction(async c => {
  const scopes = await handoffScopesOn(c, admission);
  if (!scopes.length) rejectLine(404, "not_found");
  const marker = (await c.query<{ org_id: string }>(`SELECT org_id FROM app.b033_line_flows
   WHERE flow_hash=$1 AND org_id::text||':'||persona=ANY($2::text[]) AND line_channel_id=$3 AND kind='invite' AND consumed_at IS NOT NULL`,
   [hash, scopes, admission.channel.id])).rows[0];
  await admit(c, `handoff-redeem-code:${hash}`, 10);
  await admit(c, marker ? `handoff-redeem-org:${marker.org_id}` : `handoff-redeem-channel:${admission.channel.id}`, 300);
 });
}
export async function redeemLiffHandoff(input: { code: string; idToken: string; restart: boolean }, proof: BrowserProof, admission: EntryAdmission, resolve: SecretResolver): Promise<HandoffResult> {
 const hash = handoffHash(input.code);
 await admitHandoffRedeem(hash, admission);
 return lineTransaction(async c => {
  const scopes = await handoffScopesOn(c, admission);
  if (!scopes.length) rejectLine(404, "not_found");
  const ch = admission.channel;
  // Scope is from the consumed mint-flow marker, never the POST. Gate its
  // own org before referencing handoff history (even when another org is ON).
  const row = (await c.query<{ id: string; org_id: string; invitation_id: string; invitation_hash: string; persona: "tenant" | "owner" }>(`SELECT id,org_id,invitation_id,invitation_hash,persona FROM app.b033_line_flows
   WHERE flow_hash=$1 AND org_id::text||':'||persona=ANY($2::text[]) AND line_channel_id=$3 AND kind='invite' AND consumed_at IS NOT NULL`, [hash, scopes, ch.id])).rows[0];
  if (!row || !row.invitation_id || !row.invitation_hash) rejectLine(404, "not_found");
  const scope = [row.org_id, row.invitation_id];
  const invite = (await c.query<{ status: string; expires_at: Date }>("SELECT status,expires_at FROM invitations WHERE org_id=$1 AND id=$2 FOR UPDATE", scope)).rows[0];
  if (!invite) rejectLine(404, "not_found");
  const owner = row.persona === "owner" ? { portal: "owner" as const } : {};
  const current = await channelOn(c, row.org_id, row.persona);
  if (current.id !== ch.id || current.mode !== "unified" || !await lineInviteJoinOn(c, row.org_id, row.persona) || !await lineHandoffBrandOn(c, row.org_id)) rejectLine(404, "not_found");
  const secret = await resolve(ch.login_channel_secret_ref);
  if (!secret?.secret || !secret.identityPepper) rejectLine(503, "line_unavailable");
  const subject = await verifyLoginToken(input.idToken, secret.secret, ch.login_channel_id);
  const subjectHash = providerUserHash(ch.line_provider_id, subject, secret.identityPepper);
  const readState = async () => (await c.query<Handoff & { in_window: boolean; expired: boolean }>(`SELECT *,expires_at<=clock_timestamp() expired,
   coalesce(used_at,expires_at)>clock_timestamp()-interval '30 minutes' in_window
   FROM app.plt59_liff_handoffs WHERE code_hash=$1 AND org_id=$2 AND invitation_id=$3 AND mint_flow_id=$4 FOR UPDATE`, [hash, ...scope, row.id])).rows[0];
  let state = await readState();
  if (!state || !await lineInviteJoinOn(c, row.org_id, row.persona)) rejectLine(404, "not_found");
  // Already joined is ordinary scoped LINE login, not a session minted from the handoff.
  if (state.used_at && state.redeemed_flow_id && state.used_subject_hash === subjectHash && !state.voided_at && (invite.status === "accepted" || invite.status === "pending" && invite.expires_at.getTime() > Date.now())) {
   const joined = (await c.query(`SELECT 1 FROM app.b033_liff_bound($1,$2) ctx
    WHERE ctx.org_id=$3 AND ctx.persona=$4 AND EXISTS (
     SELECT 1 FROM contacts ct WHERE ct.org_id=ctx.org_id AND ct.user_id=ctx.user_id AND ct.archived_at IS NULL AND ${contactRoleSql(4, "ct")}
      AND ($4='owner' OR EXISTS (SELECT 1 FROM lease_parties lp JOIN leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
       WHERE lp.org_id=ct.org_id AND lp.contact_id=ct.id AND lp.role IN ('primary','co_tenant') AND l.status='active')))`, [ch.id, subjectHash, row.org_id, row.persona])).rowCount;
   if (joined) {
    await rememberVerifiedRecipientOn(c, {
     orgId: row.org_id, channelId: ch.id, persona: row.persona, providerId: ch.line_provider_id,
     subject, identityPepper: secret.identityPepper,
    });
    return { kind: "home", orgId: row.org_id, ...owner };
   }
  }
  try {
   const i = await inviteOn(c, row.invitation_id, row.invitation_hash);
   if (i.org_id !== row.org_id || i.kind !== row.persona) rejectLine(404, "not_found");
  } catch (error) {
   if (error instanceof LineError && ["not_found", "already_consumed", "invite_expired"].includes(error.code)) return { kind: "dead" };
   throw error;
  }
  const company = (await c.query("SELECT name FROM organizations WHERE id=$1", [row.org_id])).rows[0]?.name ?? "";
  const consumed = input.restart ? null : (await c.query(`UPDATE app.plt59_liff_handoffs SET used_at=clock_timestamp(),used_subject_hash=$2
   WHERE code_hash=$1 AND used_at IS NULL AND voided_at IS NULL AND expires_at>clock_timestamp() AND org_id=$3 AND invitation_id=$4 AND mint_flow_id=$5 RETURNING code_hash`, [hash, subjectHash, ...scope, row.id])).rows[0];
  if (!consumed) {
   // Re-read the DB clock after the conditional consume, including a TTL boundary.
   state = await readState();
   if (!state) rejectLine(404, "not_found");
   const eligible = !state.voided_at && !state.restarted_at && state.in_window && (state.used_at || state.expired);
   if (input.restart && eligible && (state.recovery_subject_hash !== subjectHash || (state.used_at && state.used_subject_hash !== subjectHash) || !equalHash(proof.browser,state.recovery_browser_hash) || !equalHash(proof.csrf,state.recovery_csrf_hash))) rejectLine(403, "csrf");
   const recoverable = !state.voided_at && !state.restarted_at && state.in_window && (state.used_at ? state.used_subject_hash === subjectHash : state.expired);
   if (!recoverable) return { kind: "dead" };
   if (!input.restart) {
    // A recovery proof is tied to the browser and verified subject that rendered
    // the expired page. Same-subject reload may refresh proof, never the deadline.
    if (state.recovery_subject_hash && state.recovery_subject_hash !== subjectHash) return { kind: "dead" };
    await c.query(`UPDATE app.plt59_liff_handoffs SET recovery_subject_hash=$4,recovery_browser_hash=$5,recovery_csrf_hash=$6
     WHERE code_hash=$1 AND org_id=$2 AND invitation_id=$3`, [hash, ...scope, subjectHash, lineHash(proof.browser), lineHash(proof.csrf)]);
    return { kind: "expired", company, restartAllowed: true };
   }
   const restarted = await c.query(`UPDATE app.plt59_liff_handoffs SET restarted_at=clock_timestamp(),
    used_at=coalesce(used_at,clock_timestamp()),used_subject_hash=coalesce(used_subject_hash,$4)
    WHERE code_hash=$1 AND org_id=$2 AND invitation_id=$3 AND restarted_at IS NULL AND voided_at IS NULL
     AND coalesce(used_at,expires_at)>clock_timestamp()-interval '30 minutes'
     AND (used_at IS NOT NULL OR expires_at<=clock_timestamp()) RETURNING code_hash`, [hash, ...scope, subjectHash]);
   if (!restarted.rowCount) return { kind: "dead" };
  }
  if (input.restart) {
   await c.query(`UPDATE app.b033_line_flows SET consumed_at=now()
    WHERE id=(SELECT redeemed_flow_id FROM app.plt59_liff_handoffs WHERE code_hash=$1) AND consumed_at IS NULL`, [hash]);
   await c.query(`UPDATE app.plt59_email_codes SET voided_at=now()
    WHERE flow_id=(SELECT redeemed_flow_id FROM app.plt59_liff_handoffs WHERE code_hash=$1) AND consumed_at IS NULL AND voided_at IS NULL`, [hash]);
  }
  const flow = await createLineFlowOn(c, { purpose: "invite" }, proof, undefined, { id: row.invitation_id, hash: row.invitation_hash, orgId: row.org_id });
  const f = await flowOn(c, flow.flow, proof, true);
  // Pin verification through the original verifier; ordinary acceptance rechecks all account/contact/consent guards.
  if (await verifyFlowOn(c, f, input.idToken, resolve) !== subjectHash) rejectLine(409, "identity_conflict");
  await refreshVerifiedRecipientOn(c, f);
  await c.query("UPDATE app.plt59_liff_handoffs SET redeemed_flow_id=$2 WHERE code_hash=$1", [hash, f.id]);
  return { kind: "flow", flow: flow.flow, ...owner };
 });
}
