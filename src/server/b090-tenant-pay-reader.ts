import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { tx } from "./db";
import { billWithLeaseDue, readSignerLeaseBill, readTenantLeaseDue } from "./tenant-lease-due";
import { consentCoversCurrent, type StoredConsent } from "./consent";
import { logServerError } from "./errors";
import { localReminderDate } from "./reminder-foundation";
import { readReminderBill, readSignerReminderBill, type ReminderBill } from "./reminder-bill";
import { isUuid } from "./repair-rules";
import { sameReportsOf } from "./same-payment-reader";
import { historyFlagEnabled, safeMinor, summarizeBill } from "./tenant-payment-history-rules";
import {
  TENANT_HISTORY_CONTEXT_SQL as ctx, TENANT_HISTORY_OWN_REPORT_SQL as personal, TENANT_HISTORY_PARTY_SQL as party, tenantHistorySessionValid,
} from "./tenant-payment-history";
import { tenantHomeFacts, withOthersReport, withSignerBill, type TenantHomeBill, type TenantHomeFacts } from "./b090-tenant-home-rules";
import { billMonths, OWN_PENDING_LIMIT, PAY_ENDED_MONTHS, PAY_HISTORY_MONTHS, PAY_MONTH_REPORTS, payMonthFacts, stoppedBills, type PayMonthReportRow, type PayMonthRow, type TenantPayFacts } from "./b090-tenant-pay-rules";
import type { Session } from "./types";

/**
 * Brand 3.0 B-090 slice 2, RT-PAY / RT-REPORT (TEN-52, TEN-53): the facts behind the 繳款 page and the 回報已繳 form.
 *
 * Its own reader, called only from the brand_v3 繳款 page (tenantPayView), so the shared tenantPaymentHistory reader
 * (the legacy /t/pay body) uses the shared F20 lease balance projection (PENDING-RON PR-043). It reuses that
 * reader's admission rules unchanged: the same session shape, org/session context, lease-party check, own-report scope,
 * tenant_payment_history gate ("off" hands the page back to the existing body), stored-consent check and current-lease
 * statuses. Read-only, repeatable read, as the tenant (RLS applies). Writes nothing.
 *
 * - the bill and the 首頁 facts, with the lease's waiting reports summed lease-wide by the B-087 guard's own predicate
 *   (any payer on the lease, source tenant_portal, status submitted), so the form's maximum is what the server accepts;
 * - the caller's own newest stored 帳號末五碼 on this lease (never a co-tenant's);
 * - the property's local date (the 匯款日期 default);
 * - 「之前的繳款」 (TEN-52-AC3): every payment that counts, and every one of the caller's own reports, under the month of the
 *   BILL (app.tenant_lease_payments, which decides what this tenant may see: a roommate's is an amount and a month only).
 *   Complete per-month aggregates in SQL, the newest PAY_HISTORY_MONTHS months, plus at most PAY_MONTH_REPORTS rows each.
 */
export type TenantPayRead =
  | { state: "off" }
  | { state: "unavailable" }
  | { state: "ready"; bill: TenantHomeBill; facts: TenantHomeFacts; pay: TenantPayFacts; /** TEN-68-AC1 */ named?: ReminderBill };

type InvoiceRow = { status: string; total: string; paid: string; settled: string; balance: string; due_on: string; period_start: string | null; issued_on: string | null; source: string; currency: string };
const unavailable = { state: "unavailable" as const }, off = { state: "off" as const };

/**
 * `ended` (TEN-59-AC1): the same facts for a lease that has ended, never for a current one, and the other way round.
 * `invoice` (TEN-68-AC1): the bill that a rent reminder's link names; nothing is read for it on any other way to the page.
 */
export async function tenantPayRead(s: Session, leaseId: string, ended = false, invoice?: string): Promise<TenantPayRead> {
  s = await guardEffectiveSession(s, null);
  if (!tenantHistorySessionValid(s) || !isUuid(leaseId)) return unavailable;
  try {
    return await tx(s.userId, async c => withEffectiveAuthority(c, s, null, async () => {
      const args = [s.orgId, s.userId, s.sessionId, s.liveOrgId, s.environment, leaseId];
      const controls = await c.query<{ flags: unknown; global: unknown }>(
        `SELECT o.feature_flags flags,(SELECT value FROM public.platform_settings WHERE key='tenant_payment_history') AS global FROM public.organizations o WHERE ${ctx}`,
        args.slice(0, 5));
      if (!controls.rows[0]) return unavailable;
      if (!historyFlagEnabled(controls.rows[0].global, controls.rows[0].flags, s.orgId)) return off;
      const context = await c.query<{ status: string; currency: string; timezone: string; due_day: number | null; signs: boolean; consent: StoredConsent | null }>(
        `SELECT l.status::text,l.currency::text,pr.timezone,l.due_day,
          EXISTS (SELECT 1 FROM public.lease_parties sp JOIN public.contacts sc ON sc.org_id=sp.org_id AND sc.id=sp.contact_id WHERE sp.org_id=l.org_id AND sp.lease_id=l.id
            AND sp.role IN ('primary','co_tenant') AND sc.user_id=$2::uuid AND sc.is_tenant AND sc.archived_at IS NULL) AS signs,
          (SELECT jsonb_build_object('accepted_at',z.accepted_at,'terms_version',z.terms_version,'privacy_version',z.privacy_version,'source',z.source) FROM public.consents z WHERE z.user_id=$2::uuid ORDER BY z.recorded_at DESC,z.id DESC LIMIT 1) consent
         FROM public.leases l JOIN public.organizations o ON o.id=l.org_id JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id
         WHERE ${ctx} AND l.org_id=$1::uuid AND l.id=$6::uuid AND ${party}`, args);
      const lease = context.rows[0];
      if (!lease || !consentCoversCurrent(lease.consent)) return unavailable;
      if (!(ended ? ["ended"] : ["active", "pending_signature"]).includes(lease.status)) return unavailable;
      // After the end the payment page is for the people who signed (CoS, 2026-12-23).
      if (ended && !lease.signs) return unavailable;
      const invoices = await c.query<InvoiceRow>(
        `SELECT status::text,total_minor::text total,paid_minor::text paid,deposit_settled_minor::text settled,balance_minor::text balance,due_date::text due_on,period_start::text period_start,issue_date::text issued_on,source,currency::text
         FROM public.invoices WHERE org_id=$1::uuid AND lease_id=$2::uuid ORDER BY due_date,period_start,id`, [s.orgId, leaseId]);
      if (invoices.rows.some(i => i.currency !== lease.currency)) return unavailable;
      const now = new Date(), today = localReminderDate(now, lease.timezone);
      const visibleBill = summarizeBill(lease.status, invoices.rows.map(i => ({ status: i.status, total: safeMinor(i.total), paid: safeMinor(i.paid), settled: safeMinor(i.settled), balance: safeMinor(i.balance), dueOn: i.due_on })), lease.timezone, now);
      const due = await readTenantLeaseDue(c, s.orgId, leaseId);
      const bill = billWithLeaseDue(visibleBill, due);
      const facts = tenantHomeFacts(
        invoices.rows.map(i => ({ status: i.status, balance: safeMinor(i.balance), dueOn: i.due_on, periodStart: i.period_start, issuedOn: i.issued_on, dueDay: lease.due_day, source: i.source })),
        today, due.pendingMinor);
      if (visibleBill.balanceMinor !== due.balanceMinor) facts.leaseTotalOnly = true;
      const signerBill = lease.signs ? await readSignerLeaseBill(c, s.orgId, leaseId) : null;
      const last = await c.query<{ last5: string }>(
        `SELECT p.payer_account_last5::text last5 FROM public.payments p WHERE ${personal} AND p.payer_account_last5 ~ '^[0-9]{5}$' ORDER BY p.submitted_at DESC,p.id DESC LIMIT 1`,
        [s.orgId, s.userId, leaseId]);
      // MGT-226-AC6: a report closed as a payment that was already recorded reads as 'recorded', and as 'reversed' once that
      // payment was taken back. Neither has a reason.
      const same = await sameReportsOf(c, s.orgId, leaseId, s.userId), sameIds = (undone: boolean) => same.filter(r => r.undone === undone).map(r => r.id);
      const listed = (closed: string, undone: string) => `WITH listed AS (SELECT t.payment_id AS id,t.kind,CASE WHEN t.payment_id=ANY(${closed}::uuid[]) THEN 'recorded' WHEN t.payment_id=ANY(${undone}::uuid[]) THEN 'reversed' ELSE t.status END AS status,
        t.amount_minor,t.currency,t.paid_on,t.submitted_at,CASE WHEN t.payment_id=ANY(${closed}::uuid[]||${undone}::uuid[]) THEN NULL ELSE t.reason END AS rejected_reason,to_char(t.month,'YYYY-MM') AS ym FROM app.tenant_lease_payments($1::uuid,$2::uuid) t)`;
      // A roommate's payment has no day: last in its month.
      const order = "o.paid_on DESC NULLS LAST,o.submitted_at DESC NULLS LAST,o.id DESC NULLS LAST,o.amount_minor DESC";
      const most = ended ? PAY_ENDED_MONTHS : PAY_HISTORY_MONTHS;
      // One month more than shown is read only to know that older months exist.
      const months = await c.query<PayMonthRow>(
        `${listed("$4", "$5")},months AS (SELECT ym FROM listed GROUP BY ym ORDER BY ym DESC LIMIT $3)
         SELECT o.ym,count(*)::int AS n,count(DISTINCT o.currency)::int AS currencies,coalesce(sum(o.amount_minor) FILTER (WHERE o.status IN ('submitted','confirmed')),0)::text AS counted,
          bool_or(o.status='submitted') AS any_submitted,bool_or(o.status='confirmed') AS any_confirmed,(array_agg(o.status ORDER BY ${order}))[1] AS newest_status,
          (array_agg(o.amount_minor::text ORDER BY ${order}))[1] AS newest_amount,(array_agg(o.currency ORDER BY ${order}))[1] AS currency,
          (array_agg(o.rejected_reason ORDER BY ${order}) FILTER (WHERE o.status='rejected'))[1] AS newest_reason,
          (array_agg(o.status ORDER BY ${order}) FILTER (WHERE o.status NOT IN ('withdrawn','replaced','recorded')))[1] AS newest_live_status,
          (array_agg(o.amount_minor::text ORDER BY ${order}) FILTER (WHERE o.status NOT IN ('withdrawn','replaced','recorded')))[1] AS newest_live_amount
         FROM listed o JOIN months m ON m.ym=o.ym GROUP BY o.ym ORDER BY o.ym DESC`,
        [s.orgId, leaseId, most + 1, sameIds(false), sameIds(true)]);
      const shown = months.rows.slice(0, most);
      // Waiting reports are never the ones left out: 修改／撤回 stands on them.
      const rows = shown.length ? await c.query<PayMonthReportRow>(
        `${listed("$5", "$6")} SELECT x.id::text,x.kind,x.status,x.amount_minor::text AS amount,x.currency,x.paid_on::text AS paid_on,x.rejected_reason,x.ym
         FROM (SELECT o.*,row_number() OVER (PARTITION BY o.ym ORDER BY ${order}) AS rn,row_number() OVER (PARTITION BY o.ym ORDER BY o.status='submitted' DESC,${order}) AS keep
               FROM listed o WHERE o.ym=ANY($3::text[])) x WHERE x.keep<=$4 ORDER BY x.ym DESC,x.rn`,
        [s.orgId, leaseId, shown.map(m => m.ym), PAY_MONTH_REPORTS, sameIds(false), sameIds(true)]) : { rows: [] as PayMonthReportRow[] };
      const history = payMonthFacts(shown, rows.rows, new Map(same.map(r => [r.id, r.amountMinor])));
      if (!history) return unavailable;
      // B-117 TEN-53-AC8: the caller's own waiting reports, for 修改／撤回 and the edit prefill (the actions are gated).
      const pending = await c.query<{ id: string; amount: string; currency: string; paid_on: string; last5: string | null; reference: string | null }>(
        `SELECT p.id::text,p.amount_minor::text amount,p.currency::text,p.paid_on::text,p.payer_account_last5::text last5,p.reference
         FROM public.payments p WHERE ${personal} AND p.status='submitted' ORDER BY p.submitted_at DESC,p.id DESC LIMIT $4`,
        [s.orgId, s.userId, leaseId, OWN_PENDING_LIMIT]);
      // B-117 (PR-061 a): the TEN-51 「輪到你・重新回報」 reason, read directly (never from a paged history list that
      // withdrawn rows could fill): the lease's newest refused tenant report, when it is the caller's own.
      const refused = due.canReReport ? await c.query<{ reason: string | null }>(
        `SELECT p.rejected_reason AS reason FROM public.payments p WHERE ${personal}
           AND p.status='rejected' ORDER BY p.submitted_at DESC,p.id DESC LIMIT 1`,
        [s.orgId, s.userId, leaseId]) : { rows: [] };
      // For the people who signed: somebody who only lives there sees their own payments and the total due, no bill.
      const stopped = lease.signs ? stoppedBills(invoices.rows.map(i => ({ status: i.status, settled: safeMinor(i.settled), balance: safeMinor(i.balance), dueOn: i.due_on, periodStart: i.period_start }))) : [];
      const known = withSignerBill({ ...bill, currency: lease.currency }, facts, signerBill, today);
      const named = !invoice || !isUuid(invoice) || !lease.signs || lease.status !== "active" ? null
        : known.facts.signerBill ? await readSignerReminderBill(c, s.orgId, leaseId, invoice)
          : facts.leaseTotalOnly ? null : await readReminderBill(c, s.orgId, leaseId, invoice);
      return {
        state: "ready" as const, bill: known.bill, facts: withOthersReport(known.facts, due.balanceMinor, lease.signs && lease.status === "active", pending.rows.length > 0),
        pay: { lastLast5: last.rows[0]?.last5 ?? null, today, months: history, ...(!lease.signs && { ownOnly: true }), olderMonths: months.rows.length > most,
          ownPending: pending.rows.map(r => ({ id: r.id, amountMinor: safeMinor(r.amount), currency: r.currency, paidOn: r.paid_on, last5: r.last5, reference: r.reference })),
          billMonths: billMonths(invoices.rows.map(i => ({ status: i.status, total: safeMinor(i.total), settled: safeMinor(i.settled), balance: safeMinor(i.balance), dueOn: i.due_on, periodStart: i.period_start })), today),
          ...(stopped.length > 0 && { stopped }),
          redoReason: refused.rows[0]?.reason ?? null, ...(ended ? { canReReport: due.canReReport } : {}) },
        ...(named && { named }),
      };
    }), { orgId: s.orgId, environment: s.environment }, { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    logServerError("b090_tenant_pay_read", error);
    return unavailable;
  }
}
