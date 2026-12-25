import type { Locale } from "../i18n";
import { brandV3TenantHomeCopy } from "../i18n/lanes/brand-v3-tenant-home";
import { electricityPeriodLabel, periodKey } from "../lib/bill-period";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import type { TenantBillDetail } from "./b090-tenant-bill-detail";
import { tx } from "./db";
import { logServerError } from "./errors";
import { isUuid } from "./repair-rules";
import { TENANT_HISTORY_CONTEXT_SQL as ctx, TENANT_HISTORY_PARTY_SQL as party, tenantHistorySessionValid } from "./tenant-payment-history";
import { safeMinor, sumMinor } from "./tenant-payment-history-rules";
import type { Session } from "./types";
import { isEvenDaysText } from "./utility-post";

/** Electricity on an open bill: the bill's month, and the days that were used. */
export type BilledElectricity = { month: string; amountMinor: number; start: string; end: string };

/** Read only for the Brand 3.0 bill, apart from the shared payment history (PR-043), and as the tenant: the lines of the bills they see there. */
export async function tenantBilledElectricity(input: Session, leaseId: string): Promise<BilledElectricity[]> {
  const s = await guardEffectiveSession(input, null);
  if (!tenantHistorySessionValid(s) || !isUuid(leaseId)) return [];
  return tx(s.userId, c => withEffectiveAuthority(c, s, null, async () => {
    const { rows } = await c.query<{ month: string; amount: string; description: string; start: string; end: string }>(
      `SELECT to_char(coalesce(i.period_start,i.due_date),'YYYY-MM') AS month,il.amount_minor::text AS amount,il.description,lower(il.service_period)::text AS start,(upper(il.service_period)-1)::text AS "end"
         FROM public.leases l JOIN public.organizations o ON o.id=l.org_id
         JOIN public.invoices i ON i.org_id=l.org_id AND i.lease_id=l.id AND i.status IN ('open','partially_paid')
         JOIN public.invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='utility' AND il.amount_minor>0 AND NOT isempty(il.service_period)
        WHERE ${ctx} AND l.org_id=$1::uuid AND l.id=$6::uuid AND ${party} ORDER BY lower(il.service_period),i.id,il.line_no`,
      [s.orgId, s.userId, s.sessionId, s.liveOrgId, s.environment, leaseId]);
    // A tenant of only some days of the bill has them in the line's own text already (MGT-208-AC4).
    return rows.flatMap(row => (isEvenDaysText(row.description) ? [] : [{ month: row.month, amountMinor: safeMinor(row.amount), start: row.start, end: row.end }]));
  }), { orgId: s.orgId, environment: s.environment }, { isolation: "repeatable read", readOnly: true });
}

/** MGT-198-AC4c: electricity of any period but one calendar month stands on its own line with its days. The amounts stay the same. */
export function namedByDays(rows: TenantBillDetail["rows"], billed: BilledElectricity[], locale: Locale): TenantBillDetail["rows"] {
  const name = brandV3TenantHomeCopy(locale).charges.utility, utility = locale === "en" ? name.toLowerCase() : name;
  return rows.flatMap(row => {
    if (row.key !== "utility" || row.text) return [row];
    const texts = new Map<string, number>();
    for (const line of billed) if (line.month === row.month && periodKey(line).includes("/")) {
      const text = electricityPeriodLabel(line, utility, locale);
      texts.set(text, sumMinor([texts.get(text) ?? 0, line.amountMinor]));
    }
    const rest = row.amountMinor - sumMinor([...texts.values()]);
    // Read a moment later than the bill: when the two don't fit, the bill stands as it is.
    if (!texts.size || rest < 0) return [row];
    return [...(rest > 0 ? [{ ...row, amountMinor: rest }] : []), ...Array.from(texts, ([text, amountMinor]) => ({ ...row, amountMinor, text }))];
  });
}

/** The bill with the days of its electricity. Without an answer the amounts still stand, under 「電費」. */
export async function withElectricityDays(detail: TenantBillDetail | undefined, session: Session, leaseId: string, read = tenantBilledElectricity): Promise<TenantBillDetail | undefined> {
  if (!detail?.rows.some(row => row.key === "utility" && !row.text)) return detail;
  try {
    return { ...detail, rows: namedByDays(detail.rows, await read(session, leaseId), session.locale) };
  } catch (error) {
    logServerError("tenant_electricity_days", error);
    return detail;
  }
}
