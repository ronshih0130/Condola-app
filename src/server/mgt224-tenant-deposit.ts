import { asService } from "./b109b-run-split";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import type { TenantBillDetail } from "./b090-tenant-bill-detail";
import { tx } from "./db";
import { logServerError } from "./errors";
import { isUuid } from "./repair-rules";
import { TENANT_HISTORY_CONTEXT_SQL as ctx, TENANT_HISTORY_PARTY_SQL as party, tenantHistorySessionValid } from "./tenant-payment-history";
import { safeMinor } from "./tenant-payment-history-rules";
import type { Session } from "./types";

/** MGT-224-AC2: the deposit on an open bill is only the rest; the other part was paid before the signing. */
export type DepositRest = { paidMinor: number; restMinor: number };

/** MGT-158-AC18: somebody who lives there without signing reads their own payments and what is due, not what a signer paid before. */
const signer = `EXISTS (SELECT 1 FROM public.lease_parties sp JOIN public.contacts sc ON sc.org_id=sp.org_id AND sc.id=sp.contact_id
  WHERE sp.org_id=l.org_id AND sp.lease_id=l.id AND sp.role IN ('primary','co_tenant') AND sc.user_id=$2::uuid AND sc.is_tenant AND sc.archived_at IS NULL)`;

/** Read only for the Brand 3.0 bill, apart from the shared payment history (PR-043). The tenant sees the bill through their own
 * access first; the database then tells a signer only how much of the deposit was paid before it. */
export async function tenantDepositRest(input: Session, leaseId: string): Promise<DepositRest | undefined> {
  const s = await guardEffectiveSession(input, null);
  if (!tenantHistorySessionValid(s) || !isUuid(leaseId)) return;
  return tx(s.userId, c => withEffectiveAuthority(c, s, null, async () => {
    const bills = (await c.query<{ id: string; rest: string }>(
      `SELECT i.id::text,sum(il.amount_minor)::text AS rest FROM public.leases l JOIN public.organizations o ON o.id=l.org_id
         JOIN public.invoices i ON i.org_id=l.org_id AND i.lease_id=l.id AND i.status IN ('open','partially_paid')
         JOIN public.invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='deposit'
        WHERE ${ctx} AND l.org_id=$1::uuid AND l.id=$6::uuid AND ${party} AND ${signer} GROUP BY i.id`,
      [s.orgId, s.userId, s.sessionId, s.liveOrgId, s.environment, leaseId])).rows;
    if (bills.length !== 1) return;
    const paid = (await asService(c, () => c.query<{ amount: string }>(
      "SELECT amount_minor::text AS amount FROM app.mgt224_paid_before($1::uuid,ARRAY[$2::uuid])", [s.orgId, bills[0].id]))).rows[0];
    return paid && { paidMinor: safeMinor(paid.amount), restMinor: safeMinor(bills[0].rest) };
  }), { orgId: s.orgId, environment: s.environment }, { isolation: "repeatable read", readOnly: true });
}

/** The bill with its explanation. Without an answer the amounts still stand, only the sentence is missing. While somebody else
 * reported all of it, nothing asks the reader for money (MGT-204-AC7a), and this sentence says what is due. */
export async function withDepositRest(detail: TenantBillDetail | undefined, session: Session, leaseId: string, read = tenantDepositRest): Promise<TenantBillDetail | undefined> {
  if (!detail || detail.othersReport || !detail.rows.some(row => row.key === "deposit")) return detail;
  try {
    const depositRest = await read(session, leaseId);
    return depositRest ? { ...detail, depositRest } : detail;
  } catch (error) {
    logServerError("mgt224_tenant_deposit", error);
    return detail;
  }
}
