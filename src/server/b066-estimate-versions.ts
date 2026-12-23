import { brandV3EnabledForOrg } from "./brand-v3";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { can } from "./perms";
import { repairApprovalPanelPolicy } from "./repair-approval";
import { managerVendorEstimates, vendorEstimateContext } from "./vendor-estimates";
import {
  blockedReturn, vendorCaseEstimate, vendorCaseReportReady, vendorCaseRevision, vendorCaseStage,
  type CaseRevision, type VendorCase,
} from "./b105-vendor-case";
import { estimateDay, isReturned, parseManagerEstimateRows, parseVendorEstimateView, type ManagerEstimateRow, type VendorEstimateView } from "../lib/b066-estimate";
import { formatEstimateAmount } from "../lib/b066-estimate-money";
import type { Session } from "./types";

/**
 * B-066 (VF-2) server side. Reads only, through the existing service-only gateways that the migration
 * 20261121180000 changed in place; no new write path and nothing outbound.
 */

/** The vendor's own versions for this token (VEN-19-AC2, AC7). null: estimates OFF. Throws on a malformed read. */
export async function loadVendorEstimateView(token: string): Promise<VendorEstimateView | null> {
  const raw = await vendorEstimateContext(token);
  return raw === null ? null : parseVendorEstimateView(raw);
}

/** RV-JOB presentation of this job's estimate; data the client view renders without formatting it again. */
export type CaseEstimateView =
  | { kind: "fill" }
  | { kind: "approved" }
  | { kind: "returned"; state: "rejected" | "more_information"; reason: string | null; jobVersionNo: number; amount: string; day: string };

export type CaseEstimateProps = { estimate: CaseEstimateView | null; revision: CaseRevision | null; waitVersion: number | null;
  completion: CaseCompletion | null };

/** What still holds 「回報完工」 back, by the rules of app.b097_vendor_complete; null: nothing this read can see. */
export type CompletionNeed = "photo" | "pending_approval" | "rejected" | "more_information";
export type CaseCompletion = { need: CompletionNeed | null };

/**
 * VEN-26-AC5 / MGT-206-AC1: on every accepted open job. Only a missing 處理後 photo or an estimate that doesn't allow the
 * work holds it back; never a 處理前 photo or a visit time. Not in this read: an estimate from another job (refused on
 * sending) and that an old upload without a phase reads as 處理後 (the completion page still asks for a photo).
 */
export function vendorCaseCompletion(value: VendorCase): CaseCompletion | null {
  const stage = vendorCaseStage(value);
  if (stage === "owner_wait") return { need: "pending_approval" };
  if (stage !== "open") return null;
  if (blockedReturn(value.estimate)) return { need: value.estimate!.state as "rejected" | "more_information" };
  return { need: value.photos.some(photo => photo.phase === "after") ? null : "photo" };
}

/**
 * B-066 props for VendorCaseView (VEN-19-AC1, AC8, AC10, AC11; MGT-123-AC6). The 看估價 link in RV-JOB-WAIT names
 * this job's own version number; when the waiting head is another job's, the link (and the revision) are omitted.
 */
export function b066CaseProps(value: VendorCase): CaseEstimateProps {
  const report = vendorCaseReportReady(value);
  const kind = vendorCaseEstimate(value, report);
  const own = value.estimate !== null && value.estimate.isCurrent ? value.estimate : null;
  let estimate: CaseEstimateView | null = null;
  if (kind === "returned" && own && blockedReturn(own) && isReturned(own.state)) {
    estimate = { kind, state: own.state as "rejected" | "more_information", reason: own.returnReason, jobVersionNo: own.jobVersionNo,
      amount: formatEstimateAmount(own.amountMinor, own.currency, own.minorUnit), day: estimateDay(own.submittedAt, own.timezone) };
  } else if (kind === "fill" || kind === "approved") estimate = { kind };
  const waiting = vendorCaseStage(value) === "owner_wait" && value.estimates;
  const waitVersion = waiting ? (own && own.state === "pending_approval" ? own.jobVersionNo : null) : value.ownerWaitVersion;
  return { estimate, revision: vendorCaseRevision(value), waitVersion, completion: vendorCaseCompletion(value) };
}

export type TicketEstimatesV3 = { state: "off" } | { state: "ready"; rows: ManagerEstimateRow[] } | { state: "unavailable" };

/**
 * m-est (MGT-123-AC1, AC5…AC7), read only. Gate (CEO 2026-11-21 16:55 PST): effective brand_v3 plus the existing
 * estimate/approval permissions, i.e. the same effective-permission check as the manager estimate reader (staff
 * admin/manager with effective tickets.update) and the existing approvals + estimates policy. vendor_job_v3 plays
 * no part. A gate that is not met, or a gate check that throws, is "off": the page keeps today's v2 panel.
 */
export async function loadTicketEstimatesV3(session: Session, ticketId: string, deps = {
  brandV3: brandV3EnabledForOrg, guard: guardEffectiveSession, policy: repairApprovalPanelPolicy, read: managerVendorEstimates,
}): Promise<TicketEstimatesV3> {
  let admitted = session;
  try {
    if (session.kind !== "staff" || (session.role !== "admin" && session.role !== "manager")) return { state: "off" };
    if (!(await deps.brandV3(session.orgId))) return { state: "off" };
    admitted = await deps.guard(session, "tickets.update");
    if (!can(admitted, "tickets.update")) return { state: "off" };
    const policy = await deps.policy(session.orgId, true);
    if (!policy.approvals || !policy.estimates) return { state: "off" };
  } catch {
    return { state: "off" };
  }
  try {
    return { state: "ready", rows: parseManagerEstimateRows(await deps.read(session, ticketId)) };
  } catch {
    return { state: "unavailable" };
  }
}
