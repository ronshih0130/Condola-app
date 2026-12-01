import { ownerPrivacy } from "./auth";
import { brandV3EnabledForOrg } from "./brand-v3";
import { admit, ownerUnits, sqlDenied, type Deps as UnitDeps, type OwnerUnitRow } from "./b092-owner-units";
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
 * admission: P-OWN-E only; a staff session, so P-OWN-S, is forbidden before any read), then owner_home_v1 and the
 * B-092 gateway admission (live session). Read-only.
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
export type OwnerOverviewResult = { state: "off" | "forbidden" | "unavailable" } | { state: "ready"; units: OwnerUnitRow[]; money: OwnerMoney };
export type Deps = Pick<UnitDeps, "v3"> & {
  transaction?: typeof tx; privacy?: (orgId: string) => Promise<{ showName: boolean }>; orgToday?: (orgId: string) => Promise<string>;
  /** owner_home_v1 lookup for the reader: a failed read THROWS (→ unavailable), never a silent off. */
  flag?: (orgId: string) => Promise<boolean>;
  /** The B-092 gateway: its admission (env/live tuple, app.b013_actor live session, PR-015 owner) runs first. */
  units?: typeof ownerUnits;
};

const ORG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** owner_home_v1 (PENDING-RON PR-008 a): org override + platform enabled + a strict all-UUID allowlist holding the org. */
export const OWNER_HOME_V1_FLAG_SQL = `SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='owner_home_v1'
 WHERE o.id=$1 AND o.feature_flags->'owner_home_v1'='true'::jsonb AND f.value->'enabled'='true'::jsonb
   AND jsonb_typeof(f.value->'allowed_org_ids')='array'
   AND CASE WHEN jsonb_typeof(f.value->'allowed_org_ids')='array' THEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(f.value->'allowed_org_ids') AS item(value)
     WHERE jsonb_typeof(item.value)<>'string' OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') ELSE false END
   AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) AS on`;
/** The item flag alone. A failed read THROWS. */
export async function ownerHomeV1FlagOn(orgId: string): Promise<boolean> {
  if (!ORG.test(orgId ?? "")) return false;
  return (await query<{ on: boolean }>(OWNER_HOME_V1_FLAG_SQL, [orgId])).rows[0]?.on === true;
}
/** Pages, the layout tab and the 首頁 summary row: fail closed (a lookup failure is OFF). Callers check brand_v3 first. */
export async function ownerHomeV1EnabledForOrg(orgId: string | null | undefined,
  lookup: (orgId: string) => Promise<boolean> = ownerHomeV1FlagOn): Promise<boolean> {
  if (!orgId) return false;
  try { return (await lookup(orgId)) === true; } catch { return false; }
}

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

/** The 總覽 route's static identity, matched on the middleware-set path only. */
export const OWNER_OVERVIEW_ROUTE = /^\/o\/overview\/?$/;
/**
 * B-062 (B-071 S2 precedent, b071-renewal-lane): the owner layout's route-identity branch, before any layout data
 * read. Any other path answers false with no lookup, so every other /o page is unchanged. On /o/overview, brand_v3
 * AND owner_home_v1 ON (each fail-closed) keep the normal layout; otherwise true: the layout returns the page alone,
 * which 404s at its own gate, so OFF reads no property, policy, privacy, admission or receipt data.
 */
export async function ownerOverviewLayoutBypass(orgId: string, path: string, deps: {
  v3?: (orgId: string) => Promise<boolean>; flag?: (orgId: string) => Promise<boolean>;
} = {}): Promise<boolean> {
  if (!OWNER_OVERVIEW_ROUTE.test(path)) return false;
  return !((await (deps.v3 ?? brandV3EnabledForOrg)(orgId)) && (await (deps.flag ?? ownerHomeV1EnabledForOrg)(orgId)));
}

/**
 * O-OVW / O-HOME admission and reads, in order: brand_v3 and the owner session (b092 `admit`), owner_home_v1, then
 * the B-092 gateway itself (the same admission the b092 readers use: env/live tuple, app.b013_actor's live,
 * unrevoked session, PR-015 current owner); only then the money read under RLS. A revoked session is forbidden
 * before any money row is read.
 */
export async function ownerOverview(input: Session, deps: Deps = {}): Promise<OwnerOverviewResult> {
  try {
    const session = await admit(input, { v3: deps.v3 });
    if ("state" in session) return session;
    if (!(await (deps.flag ?? ownerHomeV1FlagOn)(session.orgId))) return { state: "off" };
    const units = await (deps.units ?? ownerUnits)(session, { v3: deps.v3 });
    if (units.state !== "ready") return { state: units.state };
    const { showName } = await (deps.privacy ?? ownerPrivacy)(session.orgId);
    const day = await (deps.orgToday ?? organizationToday)(session.orgId);
    const money = await (deps.transaction ?? tx)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      const row = (await client.query<{ result: unknown }>(MONEY_SQL, [session.orgId, showName === true, day])).rows[0];
      return parseOwnerMoney(row?.result);
    }, requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
    return { state: "ready", units: units.rows, money };
  } catch (error) {
    if (sqlDenied(error) || (error instanceof FlowError && error.key === "errors.forbidden")) return { state: "forbidden" };
    logServerError("b062_owner_money", error);
    return { state: "unavailable" };
  }
}

/** O-HOME summary row: the same admission and read as 總覽, without the unit lines. */
export async function ownerMoney(input: Session, deps: Deps = {}): Promise<OwnerMoneyResult> {
  const result = await ownerOverview(input, deps);
  return result.state === "ready" ? { state: "ready", money: result.money } : result;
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
