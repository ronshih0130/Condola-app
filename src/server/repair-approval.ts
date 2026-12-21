import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
/**
 * B-013 shared state; B-021 flag-gated production readers and owner decisions.
 */
import { createHash } from "node:crypto";
import { maybe, svc, withClient } from "./db";
import { FlowError } from "./errors";
import { produceNotificationEvent, type NotificationSourceKind } from "./notification-event-producers";
import {
  assertAppointment,
  assertDecision,
  assertEmergency,
  assertEstimate,
  assertIdentifiers,
  stableJson,
  timestamp,
  type AppointmentTimes,
  type EvidenceRef,
  type Minor,
  type Time,
} from "./repair-approval-rules";
import { hashVendorToken, vendorTokenAcceptable } from "./vendor-repair-rules";
import type { Session } from "./types";
import { assertEnhancedVendorMutation } from "./vendor-repair";

export type ApprovalResult = { status: string; [key: string]: unknown };

function jsonResult(value: unknown): ApprovalResult {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || typeof (parsed as ApprovalResult).status !== "string") {
    throw new FlowError("errors.required");
  }
  return parsed as ApprovalResult;
}

function payloadHash(session: Session, operation: string, payload: unknown): Buffer {
  return createHash("sha256").update(stableJson({
    orgId: session.orgId,
    operation,
    payload,
  }), "utf8").digest();
}

/** Flags and current authorization are checked atomically inside each gateway. */
async function run<T>(
  session: Session,
  sql: string,
  params: unknown[],
  parse: (value: unknown) => T,
  notify?: (result: T) => [NotificationSourceKind, unknown] | null,
): Promise<T> {
  session = await guardEffectiveSession(session, "tickets.update");
  assertIdentifiers(session.userId, session.orgId, session.sessionId);
  return svc(session.userId, async (client) => {
    const row = await maybe<{ r: unknown }>(client, sql, params);
    if (!row) throw new FlowError("errors.notFound");
    const result = parse(row.r);
    // B-028 package 2: the recorded repair source as a durable event on this transaction.
    const source = notify?.(result);
    if (source && typeof source[1] === "string") {
      // S3 BLK-MAC-24: the mutator's lock_timeout is function-scoped; bound the
      // producer and the COMMIT that follow it the same way (55P03 on timeout).
      await client.query("SET LOCAL lock_timeout = '3s'");
      await produceNotificationEvent(client, session.orgId, source[0], source[1]);
    }
    return result;
  });
}
const recorded = (kind: NotificationSourceKind, key: string) => (result: ApprovalResult): [NotificationSourceKind, unknown] | null =>
  result.status === "recorded" ? [kind, result[key]] : null;

/**
 * B-028 package 4: session mutators bind the same selected environment / live-org
 * tuple as the readers; the gateway re-validates it and the request principal.
 */
function sessionContext(session: Session): [string, string, string, string] {
  assertIdentifiers(session.liveOrgId);
  if (!["live", "sandbox"].includes(session.environment)) throw new FlowError("errors.forbidden");
  return [session.orgId, session.liveOrgId, session.environment, session.sessionId];
}

export type SubmitEstimateInput = {
  requestId: string;
  ticketId: string;
  expectedHeadId: string | null;
  amountMinor: Minor;
  currency: string;
  minorUnit: number;
  workScope: string;
  evidence: EvidenceRef[];
};

export function submitEstimate(session: Session, input: SubmitEstimateInput): Promise<ApprovalResult> {
  assertIdentifiers(input.requestId, input.ticketId);
  if (input.expectedHeadId !== null) assertIdentifiers(input.expectedHeadId);
  assertEstimate(input);
  const payload = {
    ticketId: input.ticketId,
    expectedHeadId: input.expectedHeadId,
    amountMinor: input.amountMinor.toString(),
    currency: input.currency,
    minorUnit: input.minorUnit,
    workScope: input.workScope.trim(),
    evidence: input.evidence,
  };
  return run(session,
    "SELECT app.b013_submit_estimate($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9::text,$10::smallint,$11::text,$12::jsonb,$13::bytea) AS r",
    [...sessionContext(session), input.requestId, payload.ticketId, payload.expectedHeadId,
      payload.amountMinor, payload.currency, payload.minorUnit, payload.workScope,
      stableJson(payload.evidence), payloadHash(session, "submit", payload)],
    jsonResult, (result) => (result.requires_owner_decision === true ? recorded("repair_estimate_version", "version_id")(result) : null));
}

export type DecideEstimateInput = {
  requestId: string;
  versionId: string;
  decision: string;
  reason?: string | null;
};

export function decideEstimate(session: Session, input: DecideEstimateInput): Promise<ApprovalResult> {
  assertIdentifiers(input.requestId, input.versionId);
  assertDecision(input);
  const payload = {
    versionId: input.versionId,
    decision: input.decision,
    reason: input.reason == null ? null : input.reason.trim(),
  };
  return run(session,
    "SELECT app.b013_decide_estimate($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::text,$8::text,$9::bytea) AS r",
    [...sessionContext(session), input.requestId, payload.versionId, payload.decision,
      payload.reason, payloadHash(session, "decision", payload)],
    jsonResult, recorded("repair_decision", "decision_id"));
}

export type AuthorizeEmergencyInput = {
  requestId: string;
  versionId: string;
  category: string;
  reason: string;
  photos: EvidenceRef[];
};

export function authorizeEmergency(session: Session, input: AuthorizeEmergencyInput): Promise<ApprovalResult> {
  assertIdentifiers(input.requestId, input.versionId);
  assertEmergency({
    isAdmin: session.kind === "staff" && session.role === "admin",
    category: input.category,
    reason: input.reason,
    photos: input.photos,
  });
  const payload = {
    versionId: input.versionId,
    category: input.category,
    reason: input.reason.trim(),
    photos: input.photos,
  };
  return run(session,
    "SELECT app.b013_authorize_emergency($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::text,$8::text,$9::jsonb,$10::bytea) AS r",
    [...sessionContext(session), input.requestId, payload.versionId, payload.category,
      payload.reason, stableJson(payload.photos), payloadHash(session, "emergency", payload)],
    jsonResult, recorded("repair_outbox", "event_id"));
}

export type RecordAppointmentInput = AppointmentTimes & {
  requestId: string;
  versionId: string;
  vendorJobId: string;
};

export function recordAppointment(session: Session, input: RecordAppointmentInput): Promise<ApprovalResult> {
  assertIdentifiers(input.requestId, input.versionId, input.vendorJobId);
  assertAppointment(input);
  const payload = {
    versionId: input.versionId,
    vendorJobId: input.vendorJobId,
    eventKind: input.eventKind,
    proposedStart: input.proposedStart == null ? null : timestamp(input.proposedStart),
    proposedEnd: input.proposedEnd == null ? null : timestamp(input.proposedEnd),
    confirmedStart: input.confirmedStart == null ? null : timestamp(input.confirmedStart),
    confirmedEnd: input.confirmedEnd == null ? null : timestamp(input.confirmedEnd),
    ...(input.reason == null ? {} : { reason: input.reason.trim() }),
  };
  return run(session,
    "SELECT app.b013_record_appointment($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::text,$9::timestamptz,$10::timestamptz,$11::timestamptz,$12::timestamptz,$13::bytea,$14::text) AS r",
    [...sessionContext(session), input.requestId, payload.versionId, payload.vendorJobId,
      payload.eventKind, payload.proposedStart, payload.proposedEnd, payload.confirmedStart,
      payload.confirmedEnd, payloadHash(session, "appointment", payload), payload.reason ?? null],
    jsonResult);
}

export type VendorAppointmentInput = RecordAppointmentInput & { orgId: string };
/** Trusted server policy from the existing organization flag read, never request JSON. */
export type VendorAppointmentCredential = ({ token: string } | { tokenHash: string }) & { enhanced: boolean };

/** Server-only capability caller. The gateway validates every supplied scope ID. */
export function recordVendorAppointment(
  credential: VendorAppointmentCredential,
  input: VendorAppointmentInput,
): Promise<ApprovalResult> {
  assertIdentifiers(input.orgId, input.requestId, input.versionId, input.vendorJobId);
  assertAppointment(input);
  if (input.eventKind === "company_confirmed") throw new FlowError("errors.forbidden");
  let tokenHash: string;
  if ("token" in credential) {
    if (!vendorTokenAcceptable(credential.token)) throw new FlowError("errors.forbidden");
    tokenHash = hashVendorToken(credential.token);
  } else {
    tokenHash = credential.tokenHash;
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) throw new FlowError("errors.forbidden");
  }
  const payload = {
    orgId: input.orgId,
    vendorJobId: input.vendorJobId,
    versionId: input.versionId,
    eventKind: input.eventKind,
    proposedStart: input.proposedStart == null ? null : timestamp(input.proposedStart),
    proposedEnd: input.proposedEnd == null ? null : timestamp(input.proposedEnd),
    confirmedStart: input.confirmedStart == null ? null : timestamp(input.confirmedStart),
    confirmedEnd: input.confirmedEnd == null ? null : timestamp(input.confirmedEnd),
    reason: input.reason == null ? null : input.reason.trim(),
  };
  const digest = createHash("sha256").update(stableJson({
    operation: "appointment", principal: "vendor", payload,
  }), "utf8").digest();
  return svc(null, async (client) => {
    await assertEnhancedVendorMutation(client, payload.orgId, payload.vendorJobId, tokenHash, credential.enhanced, input.requestId);
    const row = await maybe<{ r: unknown }>(client,
      "SELECT app.b013_record_vendor_appointment($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::text,$7::timestamptz,$8::timestamptz,$9::timestamptz,$10::timestamptz,$11::text,$12::bytea) AS r",
      [payload.orgId, payload.vendorJobId, tokenHash, input.requestId, payload.versionId,
        payload.eventKind, payload.proposedStart, payload.proposedEnd, payload.confirmedStart,
        payload.confirmedEnd, payload.reason, digest]);
    if (!row) throw new FlowError("errors.notFound");
    return jsonResult(row.r);
  });
}

/** Trusted scheduler entrypoint; the gateway owns due checks and deduplication. */
export function emitReminder(
  session: Session,
  input: { versionId: string; now: Time },
): Promise<ApprovalResult> {
  assertIdentifiers(input.versionId);
  return run(session,
    "SELECT app.b013_emit_reminder($1::uuid,$2::uuid,$3::timestamptz) AS r",
    [session.orgId, input.versionId, timestamp(input.now)],
    jsonResult);
}

export function dispatchAllowed(session: Session, input: { versionId: string }): Promise<boolean> {
  assertIdentifiers(input.versionId);
  return run(session,
    "SELECT app.b013_dispatch_allowed($1::uuid,$2::uuid) AS r",
    [session.orgId, input.versionId],
    (value) => {
      if (typeof value !== "boolean") throw new FlowError("errors.required");
      return value;
    });
}

export type ApprovalMoney = {
  version_id: string; version_no: string; amount_minor: string;
  currency: string; minor_unit: number; captured_threshold_minor: string;
  submitted_at: string;
};
export type OwnerPendingRow = ApprovalMoney & {
  ticket_id: string; property_id: string; threshold_source: string;
  work_scope: string; evidence_snapshot: { id: string }[];
  has_emergency: boolean; reminder_intent_at: string | null;
};
export type OwnerHistoryRow = ApprovalMoney & {
  requires_owner_decision: boolean; decision: string | null;
  decided_at: string | null; decision_reason: string | null;
  emergency_category: string | null; emergency_reason: string | null;
  emergency_photo_refs: { id: string }[];
  emergency_notice_intent_at: string | null; is_current: boolean;
};
export type ManagerApprovalRow = OwnerHistoryRow & {
  threshold_source: string; submitted_by: string; decided_by: string | null;
  appointment_event_kind: string | null; appointment_occurred_at: string | null;
  reminder_intent_at: string | null;
};

function approvalRows<T>(value: unknown): T[] {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) throw new FlowError("errors.required");
  return parsed as T[];
}

function readApprovals<T>(
  session: Session,
  gateway: "b013_owner_pending" | "b013_owner_history" | "b013_manager_view",
  ticketId?: string,
  homeDetails = false,
): Promise<T[]> {
  assertIdentifiers(session.liveOrgId);
  if (!["live", "sandbox"].includes(session.environment)) throw new FlowError("errors.forbidden");
  if (ticketId !== undefined) assertIdentifiers(ticketId);
  // Decimal strings avoid JSON/JavaScript precision loss for PostgreSQL bigint.
  const args = ticketId === undefined ? "$1::uuid,$2::uuid,$3::text,$4::uuid"
    : "$1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid";
  const sql = "SELECT coalesce(jsonb_agg(to_jsonb(r) || jsonb_build_object("
    + "'version_no',r.version_no::text,'amount_minor',r.amount_minor::text,"
    + "'captured_threshold_minor',r.captured_threshold_minor::text)"
    + (homeDetails ? " || jsonb_build_object('property_name',p.name,'item',t.title,'vendor_name',vc.display_name)" : "")
    + " ORDER BY r.submitted_at DESC,r.version_id),'[]'::jsonb) AS r FROM app."
    + gateway + "(" + args + ") r"
    + (homeDetails ? " LEFT JOIN public.maintenance_tickets t ON t.id=r.ticket_id AND t.org_id=$1 AND t.property_id=r.property_id"
      + " LEFT JOIN public.properties p ON p.id=r.property_id AND p.org_id=$1"
      + " LEFT JOIN public.contacts vc ON vc.org_id=t.org_id AND vc.id=t.assigned_vendor_contact_id"
      // `run` reads with the service role, and the gateway admits by the estimate snapshot's designated owner.
      // The home projection reads CURRENT property/ticket fields, so it also requires the owner's current
      // property_owners authority (the ownerPropertyScope rule, bound to this session's user): a property whose
      // authorization ended is dropped here, never decorated with its current name, ticket title or vendor.
      // Dates are organization-local, the same rule as the B-013 gateways (PR-015), so this cannot hide a row they admit.
      + " WHERE EXISTS (SELECT 1 FROM public.property_owners hpo JOIN public.contacts hc ON hc.id=hpo.owner_contact_id AND hc.org_id=hpo.org_id"
      + " JOIN public.organizations ho ON ho.id=hpo.org_id"
      + " WHERE hpo.org_id=$1 AND hpo.property_id=r.property_id AND hc.user_id=$5 AND hc.is_owner AND hc.archived_at IS NULL"
      + " AND hpo.effective_from<=(clock_timestamp() AT TIME ZONE ho.timezone)::date"
      + " AND (hpo.effective_to IS NULL OR hpo.effective_to>(clock_timestamp() AT TIME ZONE ho.timezone)::date))" : "");
  const params: unknown[] = [session.orgId, session.liveOrgId, session.environment, session.sessionId];
  if (ticketId !== undefined) params.push(ticketId);
  if (homeDetails) { if (ticketId !== undefined) throw new Error("homeDetails reads the pending list only"); params.push(session.userId); }
  return run(session, sql, params, approvalRows<T>);
}

/** v3 owner home presentation fields, joined only to rows admitted by the existing owner gateway.
 * No private repair comments are projected as a management explanation. */
export type OwnerPendingHomeRow = OwnerPendingRow & {
  property_name: string; item: string; vendor_name: string | null;
  management_explanation?: string | null;
};
/** The admission rule of app.b013_actor, read as a boolean for this session's own user only: an active org
 * member, or an owner contact with a current owner authority on a non-archived property (org-local dates).
 * The owner home uses it before the pending gateway: an owner with no current property has nothing to approve,
 * while b013_actor refuses that owner with 42501, which the home could only show as a load failure.
 * Read with the service role, as `run` reads, so RLS can never make an admitted owner look unadmitted. */
export const APPROVAL_ACTOR_ADMITTED_SQL = `SELECT EXISTS (
   SELECT 1 FROM public.org_members m WHERE m.org_id=$1 AND m.user_id=$2 AND m.status::text='active'
 ) OR EXISTS (
   SELECT 1 FROM public.property_owners po
   JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
   JOIN public.properties pr ON pr.org_id=po.org_id AND pr.id=po.property_id
   JOIN public.organizations o ON o.id=po.org_id
   WHERE po.org_id=$1 AND c.user_id=$2 AND c.is_owner AND c.archived_at IS NULL AND pr.archived_at IS NULL
     AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
     AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date)
 ) AS admitted`;
export async function approvalActorAdmitted(input: Session): Promise<boolean> {
  const session = await guardEffectiveSession(input, null);
  assertIdentifiers(session.userId, session.orgId);
  return svc(session.userId, async (client) =>
    (await maybe<{ admitted: boolean }>(client, APPROVAL_ACTOR_ADMITTED_SQL, [session.orgId, session.userId]))?.admitted === true);
}

export function ownerPending(session: Session): Promise<OwnerPendingRow[]>;
export function ownerPending(session: Session, options: { homeDetails: true }): Promise<OwnerPendingHomeRow[]>;
export function ownerPending(session: Session, options?: { homeDetails: true }): Promise<OwnerPendingRow[]> {
  return readApprovals(session, "b013_owner_pending", undefined, options?.homeDetails);
}
export function ownerHistory(session: Session, input: { ticketId: string }): Promise<OwnerHistoryRow[]> {
  return readApprovals(session, "b013_owner_history", input.ticketId);
}
export function managerApprovalView(session: Session, input: { ticketId: string }): Promise<ManagerApprovalRow[]> {
  return readApprovals(session, "b013_manager_view", input.ticketId);
}

/** One bounded round trip, only requested tickets, retaining the manager gateway's authorization.
 * Current rows only: no estimate history or amounts are sent to the list renderer. */
export type ManagerApprovalListRow = Pick<ManagerApprovalRow, "is_current" | "requires_owner_decision" | "decision"> & { ticket_id: string };
export const MANAGER_APPROVAL_LIST_MAX = 1000;
export function managerApprovalList(session: Session, input: { ticketIds: string[] }): Promise<ManagerApprovalListRow[]> {
  assertIdentifiers(session.liveOrgId);
  if (!["live", "sandbox"].includes(session.environment)) throw new FlowError("errors.forbidden");
  const ids = [...new Set(input.ticketIds)];
  if (ids.length > MANAGER_APPROVAL_LIST_MAX) throw new FlowError("errors.required");
  ids.forEach(id => assertIdentifiers(id));
  if (!ids.length) return Promise.resolve([]);
  return run(session, MANAGER_APPROVAL_LIST_SQL,
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, ids], approvalRows<ManagerApprovalListRow>);
}
export const MANAGER_APPROVAL_LIST_SQL = `SELECT coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) AS r
 FROM (SELECT ids.ticket_id, r.is_current, r.requires_owner_decision, r.decision
 FROM unnest($5::uuid[]) AS ids(ticket_id)
 CROSS JOIN LATERAL app.b013_manager_view($1::uuid,$2::uuid,$3::text,$4::uuid,ids.ticket_id) r
 WHERE r.is_current) a`;

/** Rendering hint only. Gateways independently recheck the registered control. */
export async function repairApprovalsEnabled(orgId: string): Promise<boolean> {
  return (await repairApprovalPanelPolicy(orgId)).approvals;
}

export async function repairApprovalPanelPolicy(orgId: string, includeVendorEstimates = false) {
  assertIdentifiers(orgId);
  return withClient(async (client) => {
    const row = await maybe<{ enabled: boolean; estimates?: boolean }>(client,
      "SELECT coalesce((SELECT o.feature_flags->'repair_approvals'='true'::jsonb"
      + " AND f.value->'enabled'='true'::jsonb"
      + " AND jsonb_typeof(f.value->'allowed_org_ids')='array'"
      + " AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)"
      + " FROM public.organizations o CROSS JOIN public.platform_settings f"
      + " WHERE o.id=$1::uuid AND f.key='repair_approvals'),false) AS enabled"
      + (includeVendorEstimates ? ", coalesce((SELECT o.feature_flags->'vendor_estimates'='true'::jsonb"
        + " AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'"
        + " AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)"
        + " AND coalesce(o.feature_flags->>'vendor_dispatch','') IS DISTINCT FROM 'false'"
        + " AND (o.environment='sandbox' OR o.plan_tier='beta')"
        + " FROM public.organizations o CROSS JOIN public.platform_settings f"
        + " WHERE o.id=$1::uuid AND f.key='vendor_estimates'),false) AS estimates" : ""), [orgId]);
    return { approvals: row?.enabled === true, estimates: row?.enabled === true && row?.estimates === true };
  });
}
