/** MGT-172 AC7-AC10: durable create receipt and one delivery claim per invitation.
 * The signing transaction never calls a provider. Mail I/O runs only after the
 * signing version and its invitation reference have committed. No raw email or
 * link is ever persisted in these receipt tables. Unknown outcomes never replay. */
import { propertyTargetsSql, propertyLeaseStatusSql } from "../property-occupancy";
import type { Client } from "pg";
import type { Connection } from "./repo";
import type { Session } from "../types";
import { svc } from "../db";
import { guardEffectiveSession, withEffectiveAuthority, assertCustomAuthorityOn } from "../b017-custom-role-governance";
import { assertCurrentArchiveCaller } from "../record-archive-caller";
import { roomInviteEnabledForOrg } from "../room-invite";
import { roomInviteEnabledOn, lockRoomInviteFlagOn } from "../portal-tenant-gate";
import { maskInviteEmail } from "../../lib/invite-mask";
import { inviteStoredEmail, portalInviteUrl, readPortalTokenForSigning } from "../portal-invite";
import { deliveryPlan, SANDBOX_NOT_SENT } from "../outbound";
import { writeAudit } from "../audit";
import { FlowError, logServerError } from "../errors";
import { management, esignEnabled, EsignDenied, EsignUnavailable, requireEsign, requireEsignOrganization, requireManagement } from "./access";
import { dispatchMail3, renderMail3, signingMailDeadline3, MailDispatchError3, type MailOptions3 } from "./mail-v3";
import type { MailMessage } from "../mail";

export type CreateDeliveryState = "link" | "queued" | "sending" | "accepted" | "rejected" | "unknown" | "paused";
export type CreateSigningState = "email" | "link" | "notified" | "send_failed" | "unavailable";
export type CreateSigningResult = { state: CreateSigningState; versionId?: string; invitations?: { invitationId: string; state: CreateDeliveryState }[] };
type Receipt = { case_id: string | null; version_id: string | null; joined_count: number; input_digest:string; started_at:Date|null; outcome:CreateSigningState|null };
type Delivery = { invitationId: string; state: CreateDeliveryState };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** createLease provisions a wizard login even before it is joined. User_id
 * alone is not activation evidence. SQL alias is supplied only by server code. */
export function joinedContactSql(c: string) {
  return `app.mgt172_contact_joined(${c}.org_id,${c}.id)`;
}

// MGT-158-AC17 / MGT-188-AC4: a signer has joined only when there is a sign-in for that person. A lease gives its tenant
// a login before they join, so a login alone would send them a link they can't open. The form, the invitation
// preflight and the lease-locked send all use this same decision.
export const signingJoinedSql = joinedContactSql("c");

export async function createSigningReceiptOn(c: Connection, orgId: string, leaseId: string, requestId: string, inputDigest:string) {
  await c.query(`INSERT INTO app.mgt172_create_signing(org_id,lease_id,request_id,input_digest,started_at) VALUES($1,$2,$3,$4,clock_timestamp())`, [orgId,leaseId,requestId,inputDigest]);
}

export async function readCreateSigningOn(c: Connection, orgId: string, leaseId: string, requestId: string, lock = false): Promise<Receipt | null> {
  if (!await (lock ? lockRoomInviteFlagOn(c,orgId) : roomInviteEnabledOn(c,orgId))) return null;
  return (await c.query<Receipt>(`SELECT case_id::text,version_id::text,joined_count,input_digest,started_at,outcome FROM app.mgt172_create_signing
    WHERE org_id=$1 AND lease_id=$2 AND request_id=$3 ${lock ? "FOR UPDATE" : ""}`, [orgId,leaseId,requestId])).rows[0] ?? null;
}

export async function persistCreateSigningOn(c: Connection, orgId: string, leaseId: string, requestId: string,
  caseId: string, versionId: string, joinedCount: number, pendingIds: string[]) {
  const updated = await c.query(`UPDATE app.mgt172_create_signing SET case_id=$4, version_id=$5, joined_count=$6
    WHERE org_id=$1 AND lease_id=$2 AND request_id=$3 AND version_id IS NULL AND started_at IS NOT NULL AND outcome IS NULL`,
    [orgId,leaseId,requestId,caseId,versionId,joinedCount]);
  if (updated.rowCount !== 1) throw new EsignDenied("Signing receipt unavailable");
  const delivery = await c.query(`INSERT INTO app.mgt172_invite_delivery(org_id,lease_id,invitation_id,state)
    SELECT i.org_id,$2,i.id,CASE WHEN i.email IS NULL OR btrim(i.email::text)='' OR i.email::text LIKE '%@demo.condola.local'
      THEN 'link' ELSE 'queued' END
    FROM public.invitations i WHERE i.org_id=$1 AND i.id=ANY($3::uuid[]) AND i.signing_version_id=$4 AND i.status='pending'`,
    [orgId,leaseId,pendingIds,versionId]);
  if (delivery.rowCount !== pendingIds.length) throw new EsignDenied("Signing invitations unavailable");
}

/** Banner priority for a mixed co-tenant result: a definite failure needs attention;
 * otherwise show the sent-email/link/notified branch, never claim a paused or
 * ambiguous send succeeded. Per-invite outcomes are returned for card rendering. */
export function createSigningResult(versionId: string, joinedCount: number, invitations: Delivery[]): CreateSigningResult {
  const states = invitations.map(i => i.state);
  const state = states.includes("rejected") ? "send_failed"
    : states.some(s => ["queued","sending","unknown","paused"].includes(s)) ? "unavailable"
    : states.includes("accepted") ? "email" : states.includes("link") ? "link"
    : joinedCount > 0 ? "notified" : "unavailable";
  return { state, versionId, invitations };
}

async function staffOperation<T>(session: Session, operation: (c: Client) => Promise<T>, lockFlag = false, esignRequired = true): Promise<T> {
  session = await guardEffectiveSession(session, "leases.edit");
  requireManagement(session);
  // The room-joined read requires consent, but not the e-sign rollout.
  requireEsign(session, esignRequired ? undefined : true);
  return svc(session.userId, c => withEffectiveAuthority(c,session,"leases.edit",async () => {
    if (!await (lockFlag ? lockRoomInviteFlagOn(c,session.orgId) : roomInviteEnabledOn(c,session.orgId))) throw new EsignDenied("Signing unavailable");
    await assertCurrentArchiveCaller(c,session);
    if (esignRequired) await requireEsignOrganization(c,session,false);
    return operation(c);
  }));
}

// Spec-Change: MGT-172 — only definitely unsent or explicitly rejected deliveries
// can be retried. Give the original queued sender ten minutes to claim its work.
const STALLED_QUEUED_MINUTES = 10;
// Spec-Change: MGT-172 — Today and retry use the same scoped joins and live
// eligibility, including independent joins that leave an invitation pending.
const deliverySourceSql = `app.mgt172_invite_delivery d JOIN app.mgt172_create_signing s ON s.org_id=d.org_id AND s.lease_id=d.lease_id
  JOIN public.invitations i ON i.id=d.invitation_id AND i.org_id=d.org_id AND i.signing_version_id=s.version_id
  JOIN public.contacts ct ON ct.id=i.contact_id AND ct.org_id=i.org_id
  JOIN public.esign_versions v ON v.id=s.version_id AND v.case_id=s.case_id
  JOIN public.esign_cases ec ON ec.id=v.case_id AND ec.org_id=s.org_id AND ec.lease_id=s.lease_id
  JOIN public.leases l ON l.id=ec.lease_id AND l.org_id=ec.org_id
  JOIN public.properties p ON p.id=l.property_id AND p.org_id=l.org_id
  JOIN public.organizations o ON o.id=d.org_id`;
const liveDeliverySql = `i.status='pending' AND i.expires_at>clock_timestamp() AND ct.archived_at IS NULL
  AND NOT ${joinedContactSql("ct")}
  AND v.status IN ('sent','partially_signed') AND coalesce(v.state->>'halted','')='' AND v.sign_by>clock_timestamp()`;
const retryableDeliverySql = `((d.state IN ('rejected','paused') OR
  (d.state='queued' AND cardinality(d.attempt_ids)=0
    AND d.updated_at < clock_timestamp() - interval '${STALLED_QUEUED_MINUTES} minutes'))
  AND ${liveDeliverySql})`;

/** MGT-175 list projection: same rejected/live scope as readInviteFailureTurns, without a second card read.
 * leaseExpr is an internal SQL column, never request input. */
export function rejectedSigningDeliverySql(leaseExpr:string) {
  return `EXISTS(SELECT 1 FROM ${deliverySourceSql} WHERE d.org_id=$1 AND d.lease_id=${leaseExpr}
    AND ${retryableDeliverySql} AND d.state='rejected')`;
}

type Claim = { message: MailMessage; email: string; locale: string; leaseId: string; versionId: string };
/** Exact invitation, current contact and live signing are derived from durable state.
 * Explicit retries claim only the eligible states above. Replays of any prior attempt
 * cannot re-send, even after a later rejection. */
async function claimDelivery(session: Session, invitationId: string, requestId: string, retry: boolean, options: MailOptions3): Promise<Claim | null> {
  return staffOperation(session, async c => {
    const row = (await c.query<{ lease_id: string; version_id: string; state: CreateDeliveryState; email: string|null; contact_email: string|null;
      locale: string; company: string; property: string; place: string; deadline: string }>(`
      SELECT d.lease_id::text,s.version_id::text,d.state,i.email::text AS email,ct.email::text AS contact_email,
        ct.locale::text,o.name AS company,p.name AS property,
        concat_ws(' ',p.name,(SELECT r.label FROM public.rooms r WHERE r.id=l.target_room_id AND r.org_id=l.org_id)) AS place,
        ((v.sign_by-interval '1 microsecond') AT TIME ZONE o.timezone)::date::text AS deadline
      FROM ${deliverySourceSql}
      WHERE d.org_id=$1 AND d.invitation_id=$2
        AND (($3::boolean AND ${retryableDeliverySql})
          OR (NOT $3::boolean AND d.state='queued' AND s.request_id=$4 AND ${liveDeliverySql}))
        AND NOT ($4::uuid=ANY(d.attempt_ids))
      FOR UPDATE OF d`, [session.orgId,invitationId,retry,requestId])).rows[0];
    if (!row) return null;
    const email = inviteStoredEmail(row.contact_email);
    // Never retarget a bearer to an unverified different login/address. Email
    // correction must use the existing contact/invitation account edit path.
    // Deliberately claim-only: Today keeps the failure visible until rotation.
    if (!email || email !== inviteStoredEmail(row.email)) return null;
    const token = await readPortalTokenForSigning(c,session.orgId,invitationId);
    if (!token) return null;
    const message = { to: email, ...renderMail3("signing", {
      company: row.company, property: row.property, place: row.place, deadline: signingMailDeadline3(row.deadline),
      url: portalInviteUrl("",token),
    }, { ...options, locale: row.locale, pending: true }) };
    const claimed = await c.query(`UPDATE app.mgt172_invite_delivery SET state='sending',updated_at=clock_timestamp(),attempt_id=$3,attempt_ids=array_append(attempt_ids,$3::uuid)
      WHERE org_id=$1 AND invitation_id=$2 AND state=$4`, [session.orgId,invitationId,requestId,row.state]);
    if (claimed.rowCount !== 1) return null;
    return { message,email,locale:row.locale,leaseId:row.lease_id,versionId:row.version_id };
  },true);
}

/** A failed preflight cannot have dispatched anything. Once the adapter starts,
 * preserve its explicit outcomes; unexpected exceptions are ambiguous. */
export async function createSigningDispatchOutcome(checkLive: () => Promise<boolean>, dispatch: () => Promise<unknown>): Promise<CreateDeliveryState> {
  try {
    if (!await checkLive()) return "paused";
  } catch {
    return "paused";
  }
  try {
    await dispatch();
    return "accepted";
  } catch (error) {
    return error instanceof MailDispatchError3 ? error.outcome : "unknown";
  }
}

async function deliver(session: Session, invitationId: string, requestId: string, retry: boolean, options: MailOptions3 = {}) {
  const claim = await claimDelivery(session,invitationId,requestId,retry,options);
  if (!claim) return;
  const state = await createSigningDispatchOutcome(
    async () => staffOperation(session, async c=>(await c.query(`SELECT 1
      FROM app.mgt172_invite_delivery d JOIN public.invitations i ON i.id=d.invitation_id AND i.org_id=d.org_id
      JOIN public.contacts ct ON ct.id=i.contact_id AND ct.org_id=i.org_id
      JOIN public.esign_versions v ON v.id=i.signing_version_id
      WHERE d.org_id=$1 AND d.invitation_id=$2 AND d.attempt_id=$3 AND d.state='sending'
        AND i.signing_version_id=$4 AND i.status='pending' AND i.expires_at>clock_timestamp()
        AND ct.archived_at IS NULL AND NOT ${joinedContactSql("ct")} AND ct.email=$5 AND i.email=$5
        AND v.status IN ('sent','partially_signed') AND coalesce(v.state->>'halted','')='' AND v.sign_by>clock_timestamp()`,
      [session.orgId,invitationId,requestId,claim.versionId,claim.email])).rowCount===1),
    // Existing approved TEN-60-AC11 provider adapter and capture/timeout semantics.
    () => dispatchMail3(session,"signing",claim.message,{...options, locale:claim.locale,pending:true}),
  );
  // Settle a claim even if the org flag or caller changed during provider I/O.
  // No new send can occur from this transaction. Audit only masked metadata.
  await svc(session.userId, async c => {
    const updated = await c.query(`UPDATE app.mgt172_invite_delivery SET state=$4,updated_at=clock_timestamp()
      WHERE org_id=$1 AND invitation_id=$2 AND attempt_id=$3 AND state='sending'`,[session.orgId,invitationId,requestId,state]);
    if (updated.rowCount === 1) await writeAudit(session.orgId,session.userId,"mgt172_invite_delivery",{
      invitationId, leaseId:claim.leaseId, versionId:claim.versionId, state, email:maskInviteEmail(claim.email),
    },c);
  });
}

/** Only the original claimed attempt may deliver queued recipients. Replay
 * reads the recorded refusal or current version/delivery summary without writes. */
export async function deliverCreateSigning(session: Session, leaseId: string, requestId: string, digest: string,
  replay: boolean, options: MailOptions3 = {}): Promise<CreateSigningResult> {
  if (!replay) {
    const pending = await staffOperation(session, async c => {
      const receipt = await readCreateSigningOn(c,session.orgId,leaseId,requestId);
      if (!receipt?.version_id || receipt.input_digest !== digest || receipt.outcome !== null) return [];
      return (await c.query<{id:string}>(`SELECT invitation_id::text AS id FROM app.mgt172_invite_delivery
        WHERE org_id=$1 AND lease_id=$2 AND state='queued' ORDER BY invitation_id`,[session.orgId,leaseId])).rows;
    });
    for (const row of pending) await deliver(session,row.id,requestId,false,options);
  }
  return staffOperation(session, async c => {
    const receipt = await readCreateSigningOn(c,session.orgId,leaseId,requestId);
    if (!receipt || receipt.input_digest !== digest) return {state:"unavailable"};
    if (!receipt.version_id) return {state:receipt.outcome ?? "unavailable"};
    const {rows} = await c.query<Delivery>(`SELECT d.invitation_id::text AS "invitationId",d.state FROM app.mgt172_invite_delivery d
      JOIN public.invitations i ON i.id=d.invitation_id AND i.org_id=d.org_id
      WHERE d.org_id=$1 AND d.lease_id=$2 ORDER BY d.invitation_id`,[session.orgId,leaseId]);
    return createSigningResult(receipt.version_id,receipt.joined_count,rows);
  });
}

/** AC10 retry is independent of B005 MGT-160 resend accounting. */
export async function retryCreateSigningMail(session: Session, input: { invitationId: string; requestId: string }, options: MailOptions3 = {}) {
  session = await guardEffectiveSession(session, "leases.edit");
  if(session.kind!=="staff" || !["admin","manager"].includes(session.role??"") || !await roomInviteEnabledForOrg(session.orgId))
    throw new EsignDenied("Signing unavailable");
  if (!uuid.test(input.invitationId) || !uuid.test(input.requestId)) throw new EsignDenied("Signing unavailable");
  await deliver(session,input.invitationId,input.requestId,true,options);
  return staffOperation(session,async c => (await c.query<{state:CreateDeliveryState}>(`SELECT state FROM app.mgt172_invite_delivery
    WHERE org_id=$1 AND invitation_id=$2`,[session.orgId,input.invitationId])).rows[0]?.state ?? null);
}

/** Card adapter: no delivery lookup before current staff and feature admission. */
export async function readCreateSigningDelivery(session: Session, invitationId: string) {
  session = await guardEffectiveSession(session, "leases.edit");
  if(session.kind!=="staff" || !["admin","manager"].includes(session.role??"") || !await roomInviteEnabledForOrg(session.orgId)) return null;
  if (!uuid.test(invitationId)) return null;
  try {
    return await staffOperation(session,async c => (await c.query<{state:CreateDeliveryState}>(`SELECT state FROM app.mgt172_invite_delivery
      WHERE org_id=$1 AND invitation_id=$2`,[session.orgId,invitationId])).rows[0]?.state ?? null);
  } catch { return null; }
}

export type InviteFailureTurn = { invitationId:string; leaseId:string; name:string; failedAt:string; kind:"invite_send_failed" };
export type InviteFailureTurns = {state:"ready"; rows:InviteFailureTurn[]} | {state:"off"|"unavailable"};
type InviteFailureRow={invitationId:string;leaseId:string;name:string;failedAt:Date};
export const inviteFailureTurn=(row:InviteFailureRow):InviteFailureTurn=>({...row,failedAt:row.failedAt.toISOString(),kind:"invite_send_failed"});
export async function readInviteFailureTurns(session:Session, propertyId?:string):Promise<InviteFailureTurns> {
  // Spec-Change: MGT-172 — OFF and local permission denial precede authority/business reads.
  if (!management(session) || !esignEnabled()) return {state:"off"};
  try {
    if (!await roomInviteEnabledForOrg(session.orgId, "throw")) return {state:"off"}; // MGT-193-AC1: a failed lookup is not "off"
    return await staffOperation(session,async c=>{
      const {rows}=await c.query<InviteFailureRow>(inviteFailuresSql(!!propertyId),propertyId ? [session.orgId,propertyId] : [session.orgId]);
      return {state:"ready" as const,rows:rows.map(inviteFailureTurn)};
    });
  } catch(error) {
    if (error instanceof EsignDenied || error instanceof EsignUnavailable ||
      (error instanceof FlowError && ["errors.forbidden","errors.notFound"].includes(error.key))) return {state:"off"};
    logServerError("mgt172_invite_failure_turns", error); // MGT-193-AC1: this failure was silent
    return {state:"unavailable"};
  }
}
/** $1 org, and $2 the property for one property's list. */
export const inviteFailuresSql=(propertyId=false)=>`
        SELECT d.invitation_id::text AS "invitationId",d.lease_id::text AS "leaseId",ct.display_name AS name,d.updated_at AS "failedAt"
        FROM ${deliverySourceSql}${propertyId ? ` JOIN (${propertyTargetsSql("$1","$2::uuid")}) t ON ${propertyLeaseStatusSql("$1","$2::uuid","id")}=l.id::text` : ""}
        WHERE d.org_id=$1 AND ${retryableDeliverySql}${propertyId ? " AND l.property_id=$2::uuid AND d.state='rejected'" : ""}
        ORDER BY d.updated_at,${propertyId ? "t.unit_label,t.label,t.id," : ""}d.invitation_id LIMIT 50`;

/** The existing lease_to_sign LINE capture/skip plan (domain.ts queueDemoNotice),
 * now tied to the joined signer and version rather than a pre-signing lease.
 * No new LINE transport or outbound authorization. The e-sign bell is separate. */
export async function queueJoinedSigningNoticeOn(c:Connection,session:Session,leaseId:string,versionId:string,contactId:string,userId:string) {
  requireManagement(session);
  await assertCustomAuthorityOn(c, session, "leases.edit");
  const plan=deliveryPlan(session.environment);
  const row=(await c.query<{id:string}>(`INSERT INTO public.notifications
      (org_id,event_type,template_key,recipient_contact_id,recipient_user_id,lease_id,locale,payload,dedupe_key,status)
    SELECT ct.org_id,'lease_to_sign','notifications.lease_to_sign',ct.id,ct.user_id,$2,ct.locale,'{"demo":true}'::jsonb,$5,'queued'
      FROM public.contacts ct JOIN public.lease_parties lp ON lp.org_id=ct.org_id AND lp.contact_id=ct.id
      WHERE ct.org_id=$1 AND lp.lease_id=$2 AND ct.id=$3 AND ct.user_id=$4 AND ct.archived_at IS NULL
        AND lp.role IN ('primary','co_tenant')
    ON CONFLICT(org_id,dedupe_key) DO NOTHING RETURNING id`,
    [session.orgId,leaseId,contactId,userId,`lease_to_sign:${leaseId}:${versionId}:${contactId}`])).rows[0];
  if(!row)return;
  await c.query(`INSERT INTO public.deliveries
      (org_id,notification_id,channel,recipient_contact_id,recipient_user_id,status,provider,counts_toward_quota,error)
      VALUES($1,$2,'line',$3,$4,$5,$6,false,$7)`,
    [session.orgId,row.id,contactId,userId,plan.status,plan.provider,plan.error]);
  if(plan.error===SANDBOX_NOT_SENT) await writeAudit(session.orgId,userId,"notice_not_sent",{channel:"line",leaseId,note:plan.error},c);
}

/** Read adapter for the existing MGT-160 lease card. A LINE-only joined contact
 * is already joined even without a ready password; pending states stay explicit. */
export async function readCreateSigningCardFacts(session:Session,contactId:string,invitationId?:string) {
  try {
    return await staffOperation(session,async c=>{
      const joined = (await c.query<{joined:boolean}>(`SELECT app.mgt172_contact_joined($1,$2) AS joined`,
        [session.orgId,contactId])).rows[0]?.joined === true;
      if (!invitationId) return {joined,delivery:null};
      // Delivery facts remain e-sign-gated; joined status is a room-invite fact.
      try {
        requireEsign(session);
        await requireEsignOrganization(c,session,false);
      } catch (error) {
        if (error instanceof EsignUnavailable) return {joined,delivery:null};
        throw error;
      }
      const delivery = (await c.query<{state:CreateDeliveryState}>(`SELECT d.state FROM app.mgt172_invite_delivery d
        JOIN public.invitations i ON i.id=d.invitation_id AND i.org_id=d.org_id
        WHERE d.org_id=$1 AND i.contact_id=$2 AND i.id=$3`,[session.orgId,contactId,invitationId])).rows[0]?.state ?? null;
      return {joined,delivery};
    },false,false);
  }catch{return null;}
}

// MGT-172 AC7–AC9: read the settled create receipt for the just-created lease.
// Query parameters are navigation hints only, not evidence of successful delivery.
export async function readCreateSigningBannerState(session: Session, leaseId: string): Promise<CreateSigningState | null> {
  if (!management(session) || !esignEnabled() || !await roomInviteEnabledForOrg(session.orgId) || !uuid.test(leaseId)) return null;
  try {
    return await staffOperation(session, async c => (await c.query<{outcome:CreateSigningState|null}>(
      "SELECT outcome FROM app.mgt172_create_signing WHERE org_id=$1 AND lease_id=$2 AND settled_at IS NOT NULL",
      [session.orgId,leaseId])).rows[0]?.outcome ?? null);
  } catch { return null; }
}
