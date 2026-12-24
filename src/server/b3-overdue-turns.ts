import { brandV3ReadForOrg } from "./brand-v3";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { PAYMENT_TURN_MATTERS_SQL } from "./b3-payment-turns";
import { countsAndRows } from "./counts-and-rows";
import { query, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import type { Session } from "./types";

// Brand 3.0 phase 2 §3.2/6/8, accepted R5/R6. Tenant-held matters only.
export type OverdueTurnRow = {
  leaseId: string;
  currency: string;
  amountMinor: string;
  oldestDueDate: string;
  /** Month of the oldest overdue invoice's period, not its due date. */
  oldestMonth: number;
  /** That same invoice's period as YYYY-MM: the month the money page lists the bill under (its date_trunc rule). */
  oldestPeriod?: string;
  /** True when the row is exactly one invoice whose lines are all rent (T-ROWS subline choice). */
  singleRentInvoice: boolean;
  /** Elapsed property-calendar days; yesterday is 1 (no inclusive +1). */
  dayNumber: number;
  tenantName: string | null;
  place: string;
  /** Unknown: reminder events/attempts have no authenticated SELECT path. */
  reminderCount: number | null;
};
export type StaffOverdueTurns =
  | { state: "off" }
  | { state: "unavailable" }
  | { state: "ready"; count: number; others: OverdueTurnRow[] };
export const OVERDUE_TURN_LIST_LIMIT = 50;
type Deps = {
  v3?: (orgId: string) => Promise<boolean>;
  gates?: (session: Session) => Promise<{ enabled: boolean }>;
  transaction?: typeof tx;
  now?: () => Date;
};

/** Configuration only. The existing B-042 helper includes today_home and allowlist
 * checks; sandbox visibility follows its live parent, never its business data. */
async function overdueGates(session: Session): Promise<{ enabled: boolean }> {
  const row = (await query<{ enabled: boolean }>(
    "SELECT app.b042_flag_on('today_dash', $1::uuid) AS enabled",
    [session.environment === "sandbox" ? session.liveOrgId : session.orgId])).rows[0];
  if (!row) throw new Error("Missing overdue-turn configuration");
  return { enabled: row.enabled === true };
}

const LEASE_BY_ID = (lease: string) => `LATERAL (SELECT x.id, x.org_id, x.property_id, x.unit_id, x.target_room_id FROM leases x WHERE x.id = ${lease} OFFSET 0)`;
const PROPERTY_BY_ID = "LATERAL (SELECT x.id, x.org_id, x.name, x.timezone FROM properties x WHERE x.id = l.property_id OFFSET 0)";
const UNIT_BY_ID = "LATERAL (SELECT x.id, x.org_id, x.label FROM units x WHERE x.id = l.unit_id OFFSET 0)";
const ROOM_BY_ID = "LATERAL (SELECT x.id, x.org_id, x.label FROM rooms x WHERE x.id = l.target_room_id OFFSET 0)";

/** $1 selected org, $2 one captured instant, $3 selected environment.
 * Reuse the payment reader's complete P1/P2 population verbatim, in this snapshot:
 * no copied predicate that can drift, and no change to existing payment consumers.
 * No active/archive restriction: collectible ended-lease debt remains eligible.
 * Materialize matter leases to avoid re-evaluating the RLS-filtered payment read per invoice.
 * What belongs to a bill is searched by its own id, and the org is compared outside that search, as in the text above:
 * so the time does not depend on what the statistics know. The sample marks of the org are read once.
 */
const MATTERS_SQL = `${PAYMENT_TURN_MATTERS_SQL}, matter_leases AS MATERIALIZED (
  SELECT DISTINCT m.lease_id FROM matters m
), marks AS MATERIALIZED (
  SELECT sm.entity_table, sm.entity_id FROM sample_marks sm WHERE sm.org_id = $1 AND $3::text <> 'sandbox'
), overdue_invoices AS (
  SELECT i.id, i.lease_id, i.currency, i.balance_minor, i.due_date, i.period_start,
         ($2::timestamptz AT TIME ZONE pr.timezone)::date AS today
    FROM invoices i
    JOIN ${LEASE_BY_ID("i.lease_id")} l ON l.org_id = $1
    JOIN ${PROPERTY_BY_ID} pr ON pr.org_id = $1 AND i.property_id = pr.id
    JOIN ${UNIT_BY_ID} u ON u.org_id = $1
    LEFT JOIN ${ROOM_BY_ID} r ON r.org_id = $1
   WHERE i.org_id = $1 AND i.status IN ('open','partially_paid') AND i.balance_minor > 0
     AND i.due_date < ($2::timestamptz AT TIME ZONE pr.timezone)::date
     AND NOT EXISTS (SELECT 1 FROM matter_leases ml WHERE ml.lease_id = i.lease_id)
     AND NOT EXISTS (
       SELECT 1 FROM marks sm
        WHERE (sm.entity_table = 'invoices' AND sm.entity_id = i.id)
           OR (sm.entity_table = 'leases' AND sm.entity_id = l.id)
           OR (sm.entity_table = 'properties' AND sm.entity_id = pr.id)
           OR (sm.entity_table = 'units' AND sm.entity_id = u.id)
           OR (sm.entity_table = 'rooms' AND sm.entity_id = r.id))
), overdue AS (
  SELECT lease_id, currency, sum(balance_minor)::text AS amount_minor,
         min(due_date) AS oldest_due_date,
         (array_agg(extract(month FROM period_start)::int ORDER BY due_date, period_start, id))[1] AS oldest_month,
         (array_agg(to_char(period_start, 'YYYY-MM') ORDER BY due_date, period_start, id))[1] AS oldest_period,
         today - min(due_date) AS day_number,
         count(*)::int AS invoice_count,
         -- Subline choice (hub screens.md T-ROWS, PR #15): exactly one invoice with rent lines only.
         bool_and(NOT EXISTS (SELECT 1 FROM (SELECT x.org_id, x.charge_type FROM invoice_lines x WHERE x.invoice_id = overdue_invoices.id OFFSET 0) il
                               WHERE il.org_id = $1 AND il.charge_type <> 'rent')) AS rent_only
    FROM overdue_invoices
   GROUP BY lease_id, currency, today
)`;
const COUNTS = "SELECT count(*)::int AS count FROM overdue";
export const COUNTS_SQL_FOR_TEST = `${MATTERS_SQL}
${COUNTS}`;
const LISTS = `SELECT m.lease_id::text, m.currency::text, m.amount_minor, m.oldest_due_date::text,
       m.oldest_month, m.oldest_period, m.day_number, (m.invoice_count = 1 AND m.rent_only) AS single_rent_invoice, tenant.display_name AS tenant_name,
       pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place
  FROM (SELECT * FROM overdue ORDER BY oldest_due_date, lease_id, currency LIMIT $4) m
  JOIN ${LEASE_BY_ID("m.lease_id")} l ON l.org_id = $1
  JOIN ${PROPERTY_BY_ID} pr ON pr.org_id = $1
  JOIN ${UNIT_BY_ID} u ON u.org_id = $1
  LEFT JOIN ${ROOM_BY_ID} r ON r.org_id = $1
  LEFT JOIN LATERAL (
    SELECT c.display_name FROM (SELECT x.id, x.org_id, x.contact_id, x.role FROM lease_parties x WHERE x.lease_id = m.lease_id OFFSET 0) lp
      JOIN LATERAL (SELECT x.id, x.org_id, x.display_name, x.archived_at FROM contacts x WHERE x.id = lp.contact_id OFFSET 0) c ON c.org_id = $1
     WHERE lp.org_id = $1 AND lp.role = 'primary' AND c.archived_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM marks sm WHERE sm.entity_table = 'contacts' AND sm.entity_id = c.id)
     ORDER BY lp.id LIMIT 1
  ) tenant ON true
 ORDER BY m.oldest_due_date, m.lease_id, m.currency`;
export const LISTS_SQL_FOR_TEST = `${MATTERS_SQL}
${LISTS}`;
/** 今天: the same count and list from one reading of the overdue bills. $1 to $4 as above. */
export const OVERDUE_TURNS_SQL = countsAndRows(MATTERS_SQL, COUNTS, LISTS);

export type OverdueTurnListRow = {
  lease_id: string; currency: string; amount_minor: string; oldest_due_date: string;
  oldest_month: number | null; oldest_period?: string; day_number: number; tenant_name: string | null; place: string; single_rent_invoice: boolean;
};

export function overdueTurnsFrom(count: number | undefined, rows: OverdueTurnListRow[]): Extract<StaffOverdueTurns, { state: "ready" }> {
  if (count === undefined) throw new Error("Missing overdue count");
  const others = rows.map((r): OverdueTurnRow => {
    // period_start is nullable in the schema. Never invent a rent month from the due
    // date or drop debt silently; invalid required presentation data is unavailable.
    if (r.oldest_month === null || !Number.isInteger(r.oldest_month) || r.oldest_month < 1 || r.oldest_month > 12) {
      throw new Error("Missing overdue invoice period");
    }
    return {
      leaseId: r.lease_id, currency: r.currency, amountMinor: r.amount_minor,
      oldestDueDate: r.oldest_due_date, oldestMonth: r.oldest_month, ...(r.oldest_period ? { oldestPeriod: r.oldest_period } : {}), dayNumber: r.day_number,
      singleRentInvoice: r.single_rent_invoice === true,
      tenantName: r.tenant_name, place: r.place,
      // B010 events/B028 claims and delivery attempts are definer-only. Phase 3 rule
      // 20 needs success on at least one channel; queued/captured is not proof. No
      // service-role fallback, new object, or fabricated zero for unavailable history.
      reminderCount: null,
    };
  });
  return { state: "ready", count, others };
}

export async function staffOverdueTurns(session: Session, deps: Deps = {}): Promise<StaffOverdueTurns> {
  const v3 = deps.v3 ?? brandV3ReadForOrg;
  const gates = deps.gates ?? overdueGates;
  const transaction = deps.transaction ?? tx;
  try {
    if (!(await v3(session.orgId))) return { state: "off" };
    const admitted = await guardEffectiveSession(session, "pay.record");
    assertPerm(admitted, "pay.record");
    if (!(await gates(admitted)).enabled) return { state: "off" };
    const now = (deps.now ?? (() => new Date()))().toISOString();
    return await transaction(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "pay.record", async () => {
        const staff = await client.query<{ ok: boolean | null }>(
          "SELECT app.has_role($1::uuid, '{admin,manager,accountant}'::org_role[]) AS ok", [admitted.orgId]);
        if (staff.rows[0]?.ok !== true) throw new FlowError("errors.forbidden");
        const params = [admitted.orgId, now, admitted.environment];
        const count = (await client.query<{ count: number }>(COUNTS_SQL_FOR_TEST, params)).rows[0]?.count;
        const rows = (await client.query<OverdueTurnListRow>(LISTS_SQL_FOR_TEST, [...params, OVERDUE_TURN_LIST_LIMIT])).rows;
        return overdueTurnsFrom(count, rows);
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    logServerError("b3_staff_overdue_turns", error);
    return { state: "unavailable" };
  }
}
