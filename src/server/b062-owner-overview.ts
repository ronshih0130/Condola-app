import { ownerPrivacy } from "./auth";
import { admit, sqlDenied, type Deps as UnitDeps } from "./b092-owner-units";
import { query, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * B-062 O-HOME summary row and O-OVW 總覽 money cards (OWN-27-AC1…AC3, AC6, AC7). One owner-scoped read under RLS
 * (the authenticated role: owner_invoice_read on invoices, owner_lease_read / owner_unit_read on the space, the
 * owner_lease_tenants definer view for the tenant name), plus the session-org pin, the current-owner predicate on the
 * organization's own date (PR-015, as b092: is_owner, not archived, effective that day) and, per property, only invoice periods from the
 * month this owner's current ownership began: a previous owner's months are never shown. brand_v3 gates it (b092
 * admission: P-OWN-E only; a staff session, so P-OWN-S, is forbidden before any read). Read-only, no migration.
 *
 * 已確認繳款 / 收入 are confirmed allocations against an invoice period month (invoices.paid_minor is maintained from
 * confirmed allocations only), as the manager's 「已確認繳款」 counts them (3a spec r4 §8 note 2; void and written-off
 * bills excluded, as rentRoll). Months are on each property's own date (PLT-54, as b092). 逾期未繳 is an open or
 * partly paid bill with a balance whose due date has passed on the property's date (b3-money-month, b092).
 */
export type OwnerOverdueRow = {
  invoiceId: string; propertyId: string; property: string; space: string; tenant: string | null;
  month: string; currency: string; outstandingMinor: string; dueDate: string;
};
export type OwnerMoneyAmount = { currency: string; minor: string };
export type OwnerMoney = {
  /** The latest property-local month of the owner's authorised properties (YYYY-MM), or null with no property. */
  month: string | null;
  /** Currencies of the authorised properties and of their bills, sorted. */
  currencies: string[];
  /** This month's confirmed payments per currency. */
  confirmed: OwnerMoneyAmount[];
  /** Confirmed receipts per invoice-period month and currency, the current month and the five before it. */
  receipts: (OwnerMoneyAmount & { month: string })[];
  overdue: OwnerOverdueRow[];
};
export type OwnerMoneyResult = { state: "off" | "forbidden" | "unavailable" } | { state: "ready"; money: OwnerMoney };
export type Deps = Pick<UnitDeps, "v3"> & {
  transaction?: typeof tx; privacy?: (orgId: string) => Promise<{ showName: boolean }>; orgToday?: (orgId: string) => Promise<string>;
};

/** PR-015: ownership is judged on the organization's own date (b092 does the same inside its gateway). */
async function organizationToday(orgId: string): Promise<string> {
  const day = (await query<{ d: string }>("SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text d FROM organizations WHERE id = $1", [orgId])).rows[0]?.d;
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Missing organization date");
  return day;
}

const MONEY_SQL = `WITH owned AS MATERIALIZED (
  SELECT p.id, p.name, p.currency::text currency,
   (clock_timestamp() AT TIME ZONE p.timezone)::date today,
   date_trunc('month', clock_timestamp() AT TIME ZONE p.timezone)::date month0,
   (SELECT date_trunc('month', min(po.effective_from))::date FROM property_owners po
     JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
     WHERE po.org_id=p.org_id AND po.property_id=p.id AND c.user_id=auth.uid() AND c.is_owner AND c.archived_at IS NULL
      AND po.effective_from<=$3::date AND (po.effective_to IS NULL OR po.effective_to>$3::date)) since
  FROM properties p
  WHERE p.org_id=$1 AND p.archived_at IS NULL
 ), mine AS MATERIALIZED (
  -- Only properties with a current ownership of this actor (since is that ownership's first month).
  SELECT * FROM owned WHERE since IS NOT NULL
 ), bills AS MATERIALIZED (
  SELECT i.id, i.lease_id, o.id property_id, o.name property, i.currency::text currency, i.status::text status,
   i.total_minor, i.paid_minor, i.balance_minor, i.due_date, date_trunc('month', i.period_start)::date m, o.month0, o.today
  FROM mine o JOIN invoices i ON i.org_id=$1 AND i.property_id=o.id
  WHERE i.status NOT IN ('draft','void','written_off') AND i.period_start IS NOT NULL
   AND date_trunc('month', i.period_start)::date >= o.since
 ), overdue AS (
  SELECT b.*, CASE WHEN r.id IS NULL THEN u.label ELSE u.label || ' ' || r.label END AS space, t.tenant_name
  FROM bills b
  JOIN leases l ON l.id=b.lease_id AND l.org_id=$1 AND l.property_id=b.property_id
  JOIN units u ON u.id=l.unit_id AND u.org_id=$1
  LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=$1
  LEFT JOIN LATERAL (
   SELECT olt.tenant_name FROM owner_lease_tenants olt
   WHERE olt.lease_id=b.lease_id AND olt.org_id=$1 AND olt.tenant_role='primary' ORDER BY olt.tenant_contact_id LIMIT 1
  ) t ON true
  WHERE b.status IN ('open','partially_paid') AND b.total_minor > 0 AND b.balance_minor > 0 AND b.due_date < b.today
 )
 SELECT jsonb_build_object(
  'month', (SELECT to_char(max(month0),'YYYY-MM') FROM mine),
  'currencies', (SELECT coalesce(jsonb_agg(c ORDER BY c),'[]'::jsonb) FROM (SELECT currency c FROM mine UNION SELECT currency FROM bills) x),
  'confirmed', (SELECT coalesce(jsonb_agg(jsonb_build_object('currency',currency,'minor',minor::text) ORDER BY currency),'[]'::jsonb)
    FROM (SELECT currency, sum(paid_minor) AS minor FROM bills WHERE m=month0 GROUP BY currency) x),
  'receipts', (SELECT coalesce(jsonb_agg(jsonb_build_object('month',month,'currency',currency,'minor',minor::text) ORDER BY month, currency),'[]'::jsonb)
    FROM (SELECT to_char(m,'YYYY-MM') AS month, currency, sum(paid_minor) AS minor FROM bills
      WHERE m BETWEEN (month0 - interval '5 months')::date AND month0 GROUP BY 1, 2) x),
  'overdue', (SELECT coalesce(jsonb_agg(jsonb_build_object('invoiceId',id,'propertyId',property_id,'property',property,'space',space,
      'tenant',CASE WHEN $2::boolean THEN tenant_name END,'month',to_char(m,'YYYY-MM'),'currency',currency,
      'outstandingMinor',balance_minor::text,'dueDate',to_char(due_date,'YYYY-MM-DD'))
    ORDER BY due_date, property, space, id),'[]'::jsonb) FROM overdue)
 ) AS result`;

const str = (v: unknown): v is string => typeof v === "string";
const month = (v: unknown): v is string => str(v) && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const currency = (v: unknown): v is string => str(v) && /^[A-Z]{3}$/.test(v);
const minor = (v: unknown): v is string => str(v) && /^(0|[1-9][0-9]{0,18})$/.test(v);
const exact = (v: unknown, keys: string[]) => Boolean(v) && typeof v === "object" && Object.keys(v as object).sort().join() === [...keys].sort().join();

/** Strict parse: any unexpected shape (an extra field, say) is a read failure, never a guessed figure. */
export function parseOwnerMoney(value: unknown): OwnerMoney {
  const v = value as Record<string, unknown> | null;
  if (!exact(v, ["confirmed", "currencies", "month", "overdue", "receipts"])) throw new Error("Invalid owner money");
  const { month: m, currencies, confirmed, receipts, overdue } = v as Record<string, unknown>;
  if (!(m === null || month(m)) || !Array.isArray(currencies) || !currencies.every(currency)
    || !Array.isArray(confirmed) || !Array.isArray(receipts) || !Array.isArray(overdue)) throw new Error("Invalid owner money");
  for (const row of confirmed) if (!exact(row, ["currency", "minor"]) || !currency(row.currency) || !minor(row.minor)) throw new Error("Invalid confirmed row");
  for (const row of receipts) if (!exact(row, ["currency", "minor", "month"]) || !currency(row.currency) || !minor(row.minor) || !month(row.month)) throw new Error("Invalid receipt row");
  for (const row of overdue as Record<string, unknown>[]) {
    if (!exact(row, ["currency", "dueDate", "invoiceId", "month", "outstandingMinor", "property", "propertyId", "space", "tenant"])
      || !(str(row.invoiceId) && isUuid(row.invoiceId)) || !(str(row.propertyId) && isUuid(row.propertyId)) || !str(row.property) || !str(row.space)
      || !(row.tenant === null || str(row.tenant)) || !month(row.month) || !currency(row.currency)
      || !minor(row.outstandingMinor) || row.outstandingMinor === "0" || !(str(row.dueDate) && /^\d{4}-\d{2}-\d{2}$/.test(row.dueDate)))
      throw new Error("Invalid overdue row");
  }
  if (m === null && (confirmed.length || receipts.length || overdue.length)) throw new Error("Invalid owner money");
  return v as unknown as OwnerMoney;
}

/** O-HOME / O-OVW money for the signed-in owner; unauthorised properties and other owners' months are absent. */
export async function ownerMoney(input: Session, deps: Deps = {}): Promise<OwnerMoneyResult> {
  try {
    const session = await admit(input, { v3: deps.v3 });
    if ("state" in session) return session;
    const { showName } = await (deps.privacy ?? ownerPrivacy)(session.orgId);
    const day = await (deps.orgToday ?? organizationToday)(session.orgId);
    return await (deps.transaction ?? tx)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      const row = (await client.query<{ result: unknown }>(MONEY_SQL, [session.orgId, showName === true, day])).rows[0];
      return { state: "ready" as const, money: parseOwnerMoney(row?.result) };
    }, requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (sqlDenied(error) || (error instanceof FlowError && error.key === "errors.forbidden")) return { state: "forbidden" };
    logServerError("b062_owner_money", error);
    return { state: "unavailable" };
  }
}

/** The six invoice-period months ending at `current` (YYYY-MM), oldest first. */
export function trendMonths(current: string): string[] {
  const [year, m] = current.split("-").map(Number);
  return Array.from({ length: 6 }, (_, index) => {
    const date = new Date(Date.UTC(year, m - 1 - (5 - index), 1));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

export type OwnerSummary = { currency: string; confirmedMinor: string; overdue: number };
/**
 * O-HOME summary row (OWN-27-AC1, LPQ-14): shown only when it has data (something confirmed this month, or anything
 * overdue). One currency only: the approved sentence carries one amount, so an owner whose properties or bills span
 * several currencies gets no summary row rather than a mixed or partial figure.
 */
export function ownerSummary(money: OwnerMoney): OwnerSummary | null {
  if (money.currencies.length !== 1 || money.month === null) return null;
  const [only] = money.currencies;
  const confirmedMinor = money.confirmed.find(row => row.currency === only)?.minor ?? "0";
  if (confirmedMinor === "0" && money.overdue.length === 0) return null;
  return { currency: only, confirmedMinor, overdue: money.overdue.length };
}
