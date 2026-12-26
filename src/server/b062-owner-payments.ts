import { guardEffectiveSession } from "./b017-custom-role-governance";
import { isOwnerPaymentPersona, ownerPaymentsEnabled, pendingReportsOn, reportPreview, rejectionVersion } from "./b062-owner-payment-context";
import { confirmPayment, rejectOwnerPayment, dbCodeOf } from "./domain";
import type { Client } from "pg";
import { tx } from "./db";
import { FlowError } from "./errors";
import { recordedQuestionOn } from "./one-transfer";
import type { PaymentAllocation } from "./payment-allocation";
import { onlyRentLines } from "./tenant-monthly-due-rules";
import { ownerElevated } from "./payment-result-events";
import { paymentSpacesOn, shownTenant, type PaymentSpace } from "./owner-report-space";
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

/** Which of these bills hold more than rent. Only for bills that belong to a payment this owner may read. */
async function moreThanRentOn(elevated: Client, orgId: string, invoiceIds: string[]): Promise<Set<string>> {
  if (!invoiceIds.length) return new Set();
  const bills = (await elevated.query<{ id: string; lines: { chargeType: string; amountMinor: string }[] }>(
    `SELECT invoice_id::text AS id, jsonb_agg(jsonb_build_object('chargeType',charge_type,'amountMinor',amount_minor::text)) AS lines
       FROM public.invoice_lines WHERE org_id=$1 AND invoice_id=ANY($2::uuid[]) GROUP BY invoice_id`, [orgId, invoiceIds])).rows;
  return new Set(bills.filter(bill => !onlyRentLines(bill.lines)).map(bill => bill.id));
}

/** `opened`: the payment whose drawer is open. Its row alone carries the tenant's name (OWN-38-AC11). */
export async function ownerPendingPayments(input: Session, paymentId: string | null = null, opened: string | null = paymentId) {
  const s = await guardEffectiveSession(input,null);
  if (!isOwnerPaymentPersona(s) || !(await ownerPaymentsEnabled(s))) return {state:"forbidden"} as const;
  if (paymentId !== null && !isUuid(paymentId)) return {state:"forbidden"} as const;
  try {
    let spaces = new Map<string,PaymentSpace>();
    const listed = await tx(s.userId,async c => {
      const snapshots = await pendingReportsOn(c,s,paymentId);
      // MGT-226-AC8: an owner doesn't see payments that staff recorded by hand. So only the question leaves the server role:
      // which payments it is about, as a value that names none, and who recorded them. No amount, date or month.
      let moreThanRent = new Set<string>();
      spaces = new Map(); // A repeated transaction starts over.
      const questions = !snapshots.length ? new Map<string,{shown:string;company:string}>() : await ownerElevated(c,s,async elevated => {
        moreThanRent = await moreThanRentOn(elevated,s.orgId,snapshots.flatMap(({invoices}) => invoices.map(invoice => invoice.id)));
        spaces = await paymentSpacesOn(elevated,s.orgId,snapshots.map(({report}) => report.id));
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
        const bills = preview?.plan.map(part => part.invoiceId).filter(bill => moreThanRent.has(bill)) ?? [];
        // OWN-38-AC11: beside the report, never in it: the report is what the versions of an open panel are made of.
        const space = spaces.get(id)?.space;
        return {id,property,...(space ? {space} : {}),amountMinor,currency,paidOn,last5,preview,...(bills.length ? {moreThanRent:bills} : {}),...(recorded ? {recorded} : {}), rejectionVersion: rejectionVersion(snapshot)};
      });
      return rows;
    }, requireOrgScope(s),{isolation:"repeatable read",readOnly:true});
    const tenant = opened === null ? undefined : await shownTenant(s,spaces.get(opened));
    return {state:"ready",rows: listed.map((row): typeof row & { tenant?: string } => tenant && row.id === opened ? {...row,tenant} : row)} as const;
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
  /** OWN-38-AC11: the unit or room, as in 我的物件. */ space?: string;
  /** It paid a bill with more than rent on it. */
  moreThanRent?: true;
};

export async function ownerPaymentRecords(input: Session) {
  const s = await guardEffectiveSession(input, null);
  if (!isOwnerPaymentPersona(s) || !await ownerPaymentsEnabled(s)) return null;
  try {
    return await tx(s.userId, async c => {
      const records = (await c.query<OwnerPaymentRecord>("SELECT * FROM app.b062_payment_records($1,$2,$3,$4)",
        [s.orgId,s.liveOrgId,s.environment,s.sessionId])).rows;
      if (!records.length) return records;
      const { mixed, spaces } = await ownerElevated(c, s, async elevated => {
        const paid = (await elevated.query<{ payment: string; bill: string }>(
          "SELECT payment_id::text AS payment,invoice_id::text AS bill FROM public.payment_allocations WHERE org_id=$1 AND payment_id=ANY($2::uuid[])",
          [s.orgId, records.map(record => record.id)])).rows;
        const moreThanRent = await moreThanRentOn(elevated, s.orgId, [...new Set(paid.map(part => part.bill))]);
        return { mixed: new Set(paid.filter(part => moreThanRent.has(part.bill)).map(part => part.payment)),
          spaces: await paymentSpacesOn(elevated, s.orgId, records.map(record => record.id)) };
      });
      return records.map(record => {
        const space = spaces.get(record.id)?.space;
        return { ...record, ...(space ? { space } : {}), ...(mixed.has(record.id) ? { moreThanRent: true as const } : {}) };
      });
    }, requireOrgScope(s), {readOnly:true});
  } catch { return null; }
}
