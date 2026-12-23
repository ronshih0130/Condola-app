import { guardEffectiveSession } from "./b017-custom-role-governance";
import { isOwnerPaymentPersona, ownerPaymentsEnabled, pendingReportsOn, reportPreview, rejectionVersion } from "./b062-owner-payment-context";
import { confirmPayment, rejectOwnerPayment, dbCodeOf } from "./domain";
import { tx } from "./db";
import { FlowError } from "./errors";
import { recordedQuestionOn } from "./one-transfer";
import type { PaymentAllocation } from "./payment-allocation";
import { ownerElevated } from "./payment-result-events";
import { requireOrgScope } from "./org-guard";
import { isUuid } from "./repair-rules";
import { reasonLength, REJECT_REASON_MAX } from "./b169-paths";
import type { Session } from "./types";

export type OwnerPaymentResult = { ok: true } | { ok: false; reason: "required" | "too_long" | "changed" | "duplicate" | "recorded" | "failed" };
export const OWNER_PAYMENT_CHANGED = "此筆已有變動，請重新整理後查看。";
export const OWNER_PAYMENT_DUPLICATE = "此筆已確認，無法重複操作。";

function fields(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string,unknown> : {};
}
export function validateOwnerPayment(input: unknown, action: "confirm" | "reject") {
  const f = fields(input);
  if (typeof f.paymentId !== "string" || !isUuid(f.paymentId)) return {ok:false,reason:"failed"} as const;
  if (action === "confirm") {
    if (typeof f.version !== "string" || !/^[a-f0-9]{64}$/.test(f.version)) return {ok:false,reason:"changed"} as const;
    return {ok:true,paymentId:f.paymentId,version:f.version} as const;
  }
  if (typeof f.reason !== "string" || !f.reason.trim()) return {ok:false,reason:"required"} as const;
  const reason = f.reason.trim();
  if (reasonLength(reason)>REJECT_REASON_MAX) return {ok:false,reason:"too_long"} as const;
  return {ok:true,paymentId:f.paymentId,reason} as const;
}
type Deps = { enabled?: typeof ownerPaymentsEnabled; confirm?: typeof confirmPayment; reject?: typeof rejectOwnerPayment };

export async function ownerPendingPayments(input: Session, paymentId: string | null = null) {
  const s = await guardEffectiveSession(input,null);
  if (!isOwnerPaymentPersona(s) || !(await ownerPaymentsEnabled(s))) return {state:"forbidden"} as const;
  if (paymentId !== null && !isUuid(paymentId)) return {state:"forbidden"} as const;
  try {
    return await tx(s.userId,async c => {
      const snapshots = await pendingReportsOn(c,s,paymentId);
      // MGT-226-AC8: an owner doesn't see payments that staff recorded by hand. So only the question leaves the server role:
      // which payments it is about, as a value that names none, and who recorded them. No amount, date or month.
      const questions = !snapshots.length ? new Map<string,{shown:string;company:string}>() : await ownerElevated(c,s,async elevated => {
        const found = new Map<string,{shown:string;company:string}>();
        for (const {report,invoices} of snapshots) {
          const question = await recordedQuestionOn(elevated,s.orgId,{id:report.id,amount_minor:report.amountMinor},invoices);
          if (question) found.set(report.id,{shown:question.shown,company:question.company});
        }
        return found;
      });
      const rows = snapshots.map(snapshot => {
        const { id,property,amountMinor,currency,paidOn,last5 } = snapshot.report;
        // Insufficient outstanding balance may still be rejected, but must
        // never present an allocation preview that can be confirmed.
        let preview: { version: string; plan: (Pick<PaymentAllocation,"invoiceId"|"periodStart"> & Partial<PaymentAllocation>)[] } | null = null;
        try { preview=reportPreview(snapshot); } catch { /* changed / unallocatable */ }
        const recorded = questions.get(id);
        // What is left of each bill would tell the recorded amount: 12,000 reported and 11,985 recorded leaves 15 and 11,985.
        if (recorded && preview) preview = {version:preview.version,plan:preview.plan.map(({invoiceId,periodStart}) => ({invoiceId,periodStart}))};
        return {id,property,amountMinor,currency,paidOn,last5,preview,...(recorded ? {recorded} : {}), rejectionVersion: rejectionVersion(snapshot)};
      });
      return {state:"ready",rows} as const;
    }, requireOrgScope(s),{isolation:"repeatable read",readOnly:true});
  } catch { return {state:"unavailable"} as const; }
}

export async function decideOwnerPayment(input: Session, action: "confirm" | "reject", body: unknown, deps: Deps = {}): Promise<OwnerPaymentResult> {
  const s = await guardEffectiveSession(input,null);
  if (!isOwnerPaymentPersona(s) || !(await (deps.enabled ?? ownerPaymentsEnabled)(s).catch(() => false))) return {ok:false,reason:"failed"};
  const parsed = validateOwnerPayment(body,action);
  if (!parsed.ok) return parsed;
  try {
    if ("version" in parsed) {
      const shown = fields(body).recordedShown;
      await (deps.confirm ?? confirmPayment)(s,parsed.paymentId,{ownerPreviewVersion:parsed.version,...(typeof shown === "string" ? {recordedShown:shown} : {})});
    }
    else {
      const witness = fields(body).rejectionVersion;
      if (witness !== undefined) {
        if (typeof witness !== "string" || !/^[a-f0-9]{64}$/.test(witness)) return {ok:false,reason:"changed"};
        await (deps.reject ?? rejectOwnerPayment)(s,parsed.paymentId,parsed.reason,witness);
      } else await (deps.reject ?? rejectOwnerPayment)(s,parsed.paymentId,parsed.reason);
    }
    return {ok:true};
  } catch (e) {
    if (dbCodeOf(e) === "42501") return {ok:false,reason:"changed"};
    if (e instanceof FlowError) {
      if (e.key === "errors.paymentMaybeRecorded") return {ok:false,reason:"recorded"}; // MGT-226-AC8
      if (e.key === "errors.paymentState" && action === "confirm") return {ok:false,reason:"duplicate"};
      if (["errors.paymentChangedByTenant","errors.notFound","errors.forbidden","errors.amountTooHigh","errors.noInvoice"].includes(e.key)) return {ok:false,reason:"changed"};
    }
    return {ok:false,reason:"failed"};
  }
}

export type OwnerPaymentRecord = {
  id: string; property: string; amount_minor: string; currency: string; months: string[];
  actor_role: string | null; actor_name: string | null; confirmed_at: string;
};

export async function ownerPaymentRecords(input: Session) {
  const s = await guardEffectiveSession(input, null);
  if (!isOwnerPaymentPersona(s) || !await ownerPaymentsEnabled(s)) return null;
  try {
    return await tx(s.userId, async c => (await c.query<OwnerPaymentRecord>(
      "SELECT * FROM app.b062_payment_records($1,$2,$3,$4)",
      [s.orgId,s.liveOrgId,s.environment,s.sessionId])).rows, requireOrgScope(s), {readOnly:true});
  } catch { return null; }
}
