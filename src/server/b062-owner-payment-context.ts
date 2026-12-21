import { createHash } from "node:crypto";
import type { Client } from "pg";
import { svc } from "./db";
import { FlowError } from "./errors";
import { planPaymentAllocation, type AllocationInvoice } from "./payment-allocation";
import type { Session } from "./types";
import { isUuid } from "./repair-rules";

export const B062_FLAG = "owner_proxy_confirm";

export function isOwnerPaymentPersona(s: Session): boolean {
  return s.kind === "owner" && s.role === null && !s.needsSandbox && isUuid(s.sessionId)
    && isUuid(s.orgId) && isUuid(s.liveOrgId)
    && (s.environment === "live" ? s.orgId === s.liveOrgId : s.environment === "sandbox" && s.orgId !== s.liveOrgId);
}

/** The item gate reads metadata only, fails closed, and requires M176, B010 and center. */
export async function ownerPaymentsEnabled(s: Session): Promise<boolean> {
  try {
    return (await svc(s.userId, async c => (await c.query<{ enabled: boolean }>(
      "SELECT app.b062_ready($1) AS enabled", [s.orgId])).rows[0]?.enabled)) === true;
  } catch { return false; }
}
export type PendingReportSnapshot = {
  report: { id: string; propertyId: string; property: string; leaseId: string; amountMinor: string;
    currency: string; paidOn: string; last5: string | null; updatedAt: string; collectorId: string; accountId: string | null };
  invoices: AllocationInvoice[];
};

/** SQL owns scope; no caller supplies an org other than the canonical session. */
export async function pendingReportsOn(c: Client, s: Session, paymentId: string | null): Promise<PendingReportSnapshot[]> {
  return (await c.query<PendingReportSnapshot>("SELECT report,invoices FROM app.b062_pending_reports($1,$2,$3,$4,$5)",
    [s.orgId,s.liveOrgId,s.environment,s.sessionId,paymentId])).rows;
}

/** The witness is not an authorization token. It binds the displayed report,
 * collector and every eligible invoice input, including bills not consumed. */
export function reportPreview(snapshot: PendingReportSnapshot) {
  const { report, invoices } = snapshot;
  const plan = planPaymentAllocation(report.amountMinor, invoices);
  const version = createHash("sha256").update(JSON.stringify([
    report.id,report.leaseId,report.propertyId,report.amountMinor,report.currency,report.paidOn,report.last5,
    report.updatedAt,report.collectorId,report.accountId,
    invoices.map(i => [i.id,i.balance_minor,i.period_start ?? null]),plan,
  ])).digest("hex");
  return { version, plan };
}

/** Authenticated-only, revalidates the item/dependencies and exact collector
 * while retaining their locks through the caller's outer transaction. */
export async function lockOwnerDecision(c: Client, s: Session, paymentId: string): Promise<string> {
  if (!isOwnerPaymentPersona(s)) throw new FlowError("errors.forbidden");
  const row = (await c.query<{ lease_id: string | null }>(
    "SELECT app.b062_lock_decision($1,$2,$3,$4,$5)::text AS lease_id", [s.orgId,s.liveOrgId,s.environment,s.sessionId,paymentId])).rows[0];
  if (!row?.lease_id) throw new FlowError("errors.notFound");
  return row.lease_id;
}

/** Same report and collector witness even when a payment cannot be allocated. */
export function rejectionVersion(snapshot: PendingReportSnapshot) {
  const { report, invoices } = snapshot;
  return createHash("sha256").update(JSON.stringify([report, invoices])).digest("hex");
}
