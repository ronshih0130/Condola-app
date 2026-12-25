import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { tx } from "./db";
import { billWithLeaseDue, readSignerLeaseBill, readTenantLeaseDue } from "./tenant-lease-due";
import { consentCoversCurrent, type StoredConsent } from "./consent";
import { logServerError } from "./errors";
import { localReminderDate } from "./reminder-foundation";
import { isUuid } from "./repair-rules";
import { historyFlagEnabled, safeMinor, summarizeBill } from "./tenant-payment-history-rules";
import { TENANT_HISTORY_CONTEXT_SQL as ctx, TENANT_HISTORY_OWN_REPORT_SQL as personal, TENANT_HISTORY_PARTY_SQL as party, tenantHistorySessionValid, tenantPaymentHistory } from "./tenant-payment-history";
import { tenantHomeFacts, tenantReportRedo, withOthersReport, withSignerBill, type TenantHomeBill, type TenantHomeFacts } from "./b090-tenant-home-rules";
import { tenantPayState } from "./b090-tenant-pay-rules";
import type { Session } from "./types";

/**
 * Brand 3.0 B-090 slice 1, RT-HOME (TEN-54-AC1): the facts behind the 首頁 sentence.
 *
 * Its own reader, called only from the brand_v3 首頁 (tenantHomeView), so the shared tenantPaymentHistory reader
 * (the legacy /t and /t/pay body) uses the same F20 lease balance projection. It reuses that reader's
 * admission rules unchanged: the same session shape, org/session context, lease-party check, tenant_payment_history
 * gate ("off" hands the page back to the existing body), stored-consent check and current-lease statuses. Read-only,
 * repeatable read, as the tenant (RLS applies). Writes nothing.
 *
 * Waiting reports are summed lease-wide with the B-087 guard's predicate (any payer on the lease, source
 * tenant_portal, status submitted), so 首頁 and the 繳款 page agree (PENDING-RON PR-042 (1) = a).
 * TEN-53-AC7 also reuses the pay page's existing TEN-51 turn read and report eligibility for the redo boolean.
 */
export type TenantHomeRead =
  | { state: "off" }
  | { state: "unavailable" }
  | { state: "ready"; bill: TenantHomeBill; facts: TenantHomeFacts; redo: boolean };

type InvoiceRow = { status: string; total: string; paid: string; settled: string; balance: string; due_on: string; period_start: string | null; issued_on: string | null; source: string; currency: string };
const unavailable = { state: "unavailable" as const }, off = { state: "off" as const };

export async function tenantHomeRead(s: Session, leaseId: string, readHistory = tenantPaymentHistory): Promise<TenantHomeRead> {
  s = await guardEffectiveSession(s, null);
  if (!tenantHistorySessionValid(s) || !isUuid(leaseId)) return unavailable;
  try {
    const home = await tx(s.userId, async c => withEffectiveAuthority(c, s, null, async () => {
      const args = [s.orgId, s.userId, s.sessionId, s.liveOrgId, s.environment, leaseId];
      const controls = await c.query<{ flags: unknown; global: unknown }>(
        `SELECT o.feature_flags flags,(SELECT value FROM public.platform_settings WHERE key='tenant_payment_history') AS global FROM public.organizations o WHERE ${ctx}`,
        args.slice(0, 5));
      if (!controls.rows[0]) return unavailable;
      if (!historyFlagEnabled(controls.rows[0].global, controls.rows[0].flags, s.orgId)) return off;
      const context = await c.query<{ status: string; currency: string; timezone: string; due_day: number | null; consent: StoredConsent | null }>(
        `SELECT l.status::text,l.currency::text,pr.timezone,l.due_day,
          (SELECT jsonb_build_object('accepted_at',z.accepted_at,'terms_version',z.terms_version,'privacy_version',z.privacy_version,'source',z.source) FROM public.consents z WHERE z.user_id=$2::uuid ORDER BY z.recorded_at DESC,z.id DESC LIMIT 1) consent
         FROM public.leases l JOIN public.organizations o ON o.id=l.org_id JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id
         WHERE ${ctx} AND l.org_id=$1::uuid AND l.id=$6::uuid AND ${party}`, args);
      const lease = context.rows[0];
      if (!lease || !consentCoversCurrent(lease.consent)) return unavailable;
      if (!["active", "pending_signature"].includes(lease.status)) return unavailable;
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
      const known = withSignerBill({ ...bill, currency: lease.currency }, facts, await readSignerLeaseBill(c, s.orgId, leaseId), today);
      // Only while reports cover the whole bill: did the reader, who signed this running lease, send one of them?
      const reader = lease.status === "active" && due.balanceMinor > 0 && due.pendingMinor >= due.balanceMinor ? (await c.query<{ signs: boolean; own: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM public.lease_parties sp JOIN public.contacts sc ON sc.org_id=sp.org_id AND sc.id=sp.contact_id WHERE sp.org_id=$1::uuid AND sp.lease_id=$3::uuid
            AND sp.role IN ('primary','co_tenant') AND sc.user_id=$2::uuid AND sc.is_tenant AND sc.archived_at IS NULL) AS signs,
          EXISTS (SELECT 1 FROM public.payments p WHERE ${personal} AND p.status='submitted') AS own`, [s.orgId, s.userId, leaseId])).rows[0] : null;
      return { state: "ready" as const, bill: known.bill, facts: reader ? withOthersReport(known.facts, due.balanceMinor, reader.signs, reader.own) : known.facts };
    }), { orgId: s.orgId, environment: s.environment }, { isolation: "repeatable read", readOnly: true });
    if (home.state !== "ready") return home;
    // TEN-53-AC7: reuse the same admitted TEN-51 turn read as 繳款, only after the home gate is ON.
    // No reason or report details leave this reader; an unavailable turn cannot establish a redo.
    // A failed turn read only hides the card; it never makes the whole 首頁 unavailable.
    let redo = false;
    try {
      const history = await readHistory(s, leaseId, { view: "current", turn: true });
      redo = history.state === "ready" && !!history.turn &&
        tenantReportRedo(history.turn.reReport, tenantPayState(home.bill, home.facts, history.lease.canReport).canReport);
    } catch (error) {
      logServerError("b090_tenant_home_redo", error);
    }
    return { ...home, redo };
  } catch (error) {
    logServerError("b090_tenant_home_read", error);
    return unavailable;
  }
}
