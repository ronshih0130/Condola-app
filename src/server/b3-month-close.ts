import type { Client } from "pg";
import { BANK_ADMISSION_SQL_FOR_TEST, BANK_SUMMARY_SQL_FOR_TEST } from "./b3-bank-month";
import { assertCustomAuthorityOn, customAuthorityAllowsOn, guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { asService } from "./b109b-run-split";
import { leaseEndReadForOrg } from "./b124-lease-end";
import { oldestReportMonthSql } from "./b3-money-month";
import { PENDING_TENANT_REPORT_SQL } from "./b3-payment-eligibility";
import { brandV3ReadForOrg } from "./brand-v3";
import { one, tx } from "./db";
import { FlowError, logServerError, sqlStateForLog } from "./errors";
import { APPROVABLE_EXPENSE_STATUSES } from "./expenses";
import { requireOrgScope } from "./org-guard";
import { ownerNetLedgerEnabled } from "./owner-net-ledger-flags";
import { ownerReportCheck, statementCheckOn } from "./owner-report-check";
import { holdsClose, type ReportProblem } from "./owner-report-problem";
import { currentOwnerTransferStaff } from "./owner-transfer-period-lock";
import { assertPerm, can, noPermHref, type PermKey } from "./perms";
import { latePaymentOwnerSql, ownedInMonthSql, paymentMonthDaySql } from "./payment-report-month";
import { companyDaySql } from "./paid-date";
import { COMPANY_MONTH_SQL } from "./today-ended-bills";
import type { Session } from "./types";
import { REPORTED_COST_WAITS_SQL } from "./vendor-repair-rules";

type Total = { currency: string; billed: string; confirmed: string; /** MGT-157-AC9: taken from the deposit, not received. */ deducted?: string; open: string; issues: string[] };
// null is missing authority. An optional source can pass only on a known
// disabled flag or a successful read with no work outstanding.
type FeatureCheck = number | "off" | "retry" | null;
export type CloseChecks = {
  bank: FeatureCheck;
  statements: FeatureCheck;
  changed: number;
  // MGT-182, only with `statement_money_check` on: `statements` then counts the reports not made, `undelivered` those made and not delivered.
  undelivered?: number;
  reportProblems?: ReportProblem[];
  expenses: number | null;
  // MGT-200-AC6: payments tenants reported, dated in this month or earlier, that nobody has confirmed or refused.
  reports: number | null;
  // The money page month (YYYY-MM) that shows the oldest of them. Page only; absent → the closing month.
  reportsMonth?: string | null;
  // MGT-218-AC4, page only: costs that vendors reported up to the end of this month and nobody has booked, and the repair to open for
  // the oldest of them (null for a reader who may not open repairs). It only warns: a cost can have been entered elsewhere.
  unbooked?: { count: number; repairId: string | null } | null;
  totals: Total[] | null;
  closedAt: string | null;
  // MGT-193-AC2: the month has not ended on the organization's calendar.
  notEnded?: boolean;
  // MGT-193-AC2: the earliest earlier month (YYYY-MM) with money that is still open. It has to be closed first.
  earlier?: string | null;
};

export function reconciles(t: Total) {
  return t.issues.length === 0 && unexplained(t) === BigInt(0);
}
/** Billed − received − taken from the deposit = open. */
export const unexplained = (t: Total) => BigInt(t.billed) - BigInt(t.confirmed) - BigInt(t.deducted ?? 0) - BigInt(t.open);

export function closeStatus(checks: CloseChecks) {
  const problems = checks.reportProblems ?? [];
  const passed = {
    bank: checks.bank === "off" || checks.bank === 0,
    statements: checks.statements === "off" || (checks.statements === 0 && checks.changed === 0 && !checks.undelivered && !problems.some(holdsClose)),
    expenses: checks.expenses === 0,
    reports: checks.reports === 0,
    totals: checks.totals !== null && checks.totals.every(reconciles),
  };
  const pending = Object.values(passed).filter(ok => !ok).length;
  return { passed, pending, enabled: pending === 0 && checks.closedAt === null && !checks.notEnded && !checks.earlier };
}

/**
 * MGT-193-AC2: one definition of a closed month for 今天 and 月結, the same one expenses and transfers follow:
 * a month is closed once it, or any later month, has been closed.
 */
export const monthClosedSql = (org: string, period: string) =>
  `EXISTS (SELECT 1 FROM public.month_closes mc WHERE mc.org_id=${org} AND mc.period_month >= ${period})`;
/** Months with money recorded here: bills and expenses, dated the way the close itself reads them, and the receipts and
 * owner payouts an owner report counts in that month. A voided or written-off bill (B-124) leaves nothing to close.
 * A deposit received is not rent and can date from years before the company joined, so it opens no month. */
export const moneyMonthsSql = (org: string) => `SELECT date_trunc('month', i.period_start)::date AS period
    FROM public.invoices i WHERE i.org_id=${org} AND i.status NOT IN ('void','written_off') AND i.period_start IS NOT NULL
  UNION SELECT date_trunc('month', coalesce(e.report_month, e.incurred_on))::date
    FROM public.expenses e WHERE e.org_id=${org} AND e.status NOT IN ('void','rejected')
  UNION SELECT date_trunc('month', ${paymentMonthDaySql("p")})::date
    FROM public.payments p WHERE p.org_id=${org} AND p.status='confirmed' AND NOT p.is_deposit AND p.paid_on IS NOT NULL
  UNION SELECT date_trunc('month', t.effective_date)::date
    FROM public.ledger_transactions t WHERE t.org_id=${org} AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal')`;

/**
 * The earliest of those months that is before `before` and not closed; null when there is none. A month is closed exactly when it is not after
 * the latest closed one (monthClosedSql), so the open ones are the months after that, and a company that never closed a month starts at its first.
 * Each source gives only its first day in that range: the list above read all of the company's bills and payments, each with its row security.
 */
const firstOpenMonthSql = (org: string, before: string) => `(SELECT date_trunc('month', min(m.day))::date
  FROM (SELECT coalesce((date_trunc('month', max(mc.period_month)) + interval '1 month')::date, '-infinity'::date) AS day
          FROM public.month_closes mc WHERE mc.org_id=${org}) since
  CROSS JOIN LATERAL (
    (SELECT i.period_start AS day FROM public.invoices i
      WHERE i.org_id=${org} AND i.status NOT IN ('void','written_off') AND i.period_start >= since.day AND i.period_start < ${before}
      ORDER BY i.period_start LIMIT 1)
    UNION ALL (SELECT coalesce(e.report_month, e.incurred_on) FROM public.expenses e
      WHERE e.org_id=${org} AND e.status NOT IN ('void','rejected')
        AND coalesce(e.report_month, e.incurred_on) >= since.day AND coalesce(e.report_month, e.incurred_on) < ${before}
      ORDER BY 1 LIMIT 1)
    -- The day of a payment is its report month or else the day it was paid (paymentMonthDaySql): one index for each.
    UNION ALL (SELECT p.paid_on FROM public.payments p
      WHERE p.org_id=${org} AND p.status='confirmed' AND NOT p.is_deposit AND p.report_month IS NULL
        AND p.paid_on >= since.day AND p.paid_on < ${before}
      ORDER BY p.paid_on LIMIT 1)
    UNION ALL (SELECT p.report_month FROM public.payments p
      WHERE p.org_id=${org} AND p.status='confirmed' AND NOT p.is_deposit AND p.paid_on IS NOT NULL
        AND p.report_month IS NOT NULL AND p.report_month >= since.day AND p.report_month < ${before}
      ORDER BY p.report_month LIMIT 1)
    UNION ALL (SELECT t.effective_date FROM public.ledger_transactions t
      WHERE t.org_id=${org} AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal')
        AND t.effective_date >= since.day AND t.effective_date < ${before}
      ORDER BY t.effective_date LIMIT 1)
  ) m)`;

// MGT-26. Use the same authenticated current document as the statement list.
// An implicit first version has a NULL id. Pick its event only when still current.
// MGT-197: the owners come from who had a property that month, like the report list (statementRoster). An owner
// without a fee setting has no report yet, so the month waits for it.
const STATEMENTS = `WITH roster AS (
  SELECT DISTINCT po.owner_contact_id, p.currency
    FROM public.property_owners po
    JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id AND c.is_owner AND c.archived_at IS NULL
    JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
   WHERE po.org_id=$1 AND (${ownedInMonthSql("po", "$2::date")} OR ${latePaymentOwnerSql("po", "$2::date")})
), documents AS MATERIALIZED (
  SELECT s.id, prev.id AS prior_id, app.statement_document(s.id,'staff',$3,'list') AS doc,
         app.statement_document(prev.id,'staff',$3,'list') AS prior
    FROM roster r
    LEFT JOIN public.owner_statements s ON s.org_id=$1 AND s.owner_contact_id=r.owner_contact_id
      AND s.currency=r.currency AND s.period_start=$2::date AND s.status='issued'
      AND s.period_end=($2::date + interval '1 month')::date-1
    LEFT JOIN LATERAL (
      SELECT id FROM public.owner_statements
       WHERE org_id=$1 AND owner_contact_id=r.owner_contact_id AND currency=r.currency
         AND status='issued' AND period_end<$2::date
       ORDER BY period_end DESC,id DESC LIMIT 1
    ) prev ON s.id IS NOT NULL
), checked AS (
  SELECT d.id, e.result,
         d.doc->>'versionNo' IS NULL OR d.doc->>'opening' IS NULL
           OR (d.prior_id IS NOT NULL AND d.prior->>'closing' IS NULL) AS unavailable,
         d.prior_id IS NOT NULL AND d.doc->>'opening' <> d.prior->>'closing' AS changed
    FROM documents d
    LEFT JOIN LATERAL (
      SELECT result FROM app.b014_delivery_events_for(d.id)
       WHERE version_id IS NOT DISTINCT FROM (d.doc->>'versionId')::uuid
       ORDER BY created_at DESC,id ASC LIMIT 1
    ) e ON d.id IS NOT NULL
)
SELECT CASE WHEN bool_or(id IS NOT NULL AND unavailable) THEN NULL
            ELSE count(*) FILTER (WHERE result IS NULL OR result NOT IN ('accepted','delivered'))::int
       END AS statements,
       count(*) FILTER (WHERE id IS NOT NULL AND NOT unavailable AND (result IS NULL OR result NOT IN ('accepted','delivered')))::int AS undelivered, count(*) FILTER (WHERE changed)::int AS changed
  FROM checked`;

// Recompute from confirmed allocations independently of paid_minor, which
// drives the generated balance_minor. Never net two broken invoices together.
// Step by step, like the money page (b3-money-month.ts): the month's bills, then each bill's shares, then each share's payment by its key.
// OFFSET 0 keeps the planner from merging the steps. Merged and without statistics, it read every payment of the company once per bill.
// The payments stand beside the bill, not in a step of their own: joined by the bill's id, that step was done again for every bill.
// What a settlement took from the deposit is a column of the bill itself: it comes with the bill and stays apart from `confirmed` and paid_minor.
// balance_minor already has it taken off, so a part that is too small or too large makes the bill an issue.
const TOTALS = `WITH selected AS (
  SELECT i.id,i.invoice_number,i.lease_id,i.currency,i.status,i.total_minor,i.paid_minor,i.deposit_settled_minor AS settled,i.balance_minor
    FROM public.invoices i
   WHERE i.org_id=$1 AND i.period_start >= $2::date AND i.period_start < $2::date + interval '1 month'
), bills AS (
  SELECT * FROM selected WHERE status IN ('open','partially_paid','paid') OR $3::boolean AND status='written_off'
), reviewed AS (
  -- MGT-157-AC15, $3 lease_end_invoices: of a written-off bill, what was received before stays in its month, as billed and as confirmed.
  -- MGT-157-AC9: what a sent settlement took from the deposit is neither open nor received.
  SELECT i.currency, CASE WHEN i.status='written_off' THEN coalesce(a.confirmed,0)+i.settled ELSE i.total_minor END AS billed, coalesce(a.confirmed,0) AS confirmed, i.settled,
       CASE WHEN i.status IN ('open','partially_paid') THEN i.balance_minor ELSE 0 END AS outstanding,
       CASE WHEN i.status<>'written_off' AND (a.invalid
         OR i.paid_minor<>coalesce(a.confirmed,0) OR i.balance_minor<0
         OR (i.status='paid' AND (i.balance_minor<>0 OR i.total_minor<=0))
         OR (i.status='open' AND i.paid_minor<>0)
         OR (i.status='partially_paid' AND (i.paid_minor=0 OR i.balance_minor=0)))
         THEN i.invoice_number END AS issue
  FROM bills i LEFT JOIN LATERAL (
    SELECT sum(pa.amount_minor) AS confirmed, bool_or(p.currency<>i.currency OR p.lease_id<>i.lease_id) AS invalid
      FROM (SELECT x.payment_id,x.amount_minor FROM public.payment_allocations x WHERE x.org_id=$1 AND x.invoice_id=i.id OFFSET 0) pa
      JOIN LATERAL (SELECT x.org_id,x.status,x.currency,x.lease_id FROM public.payments x WHERE x.id=pa.payment_id OFFSET 0) p
        ON p.org_id=$1 AND p.status='confirmed'
  ) a ON true
  WHERE i.status<>'written_off' OR a.confirmed>0 OR i.settled>0
  UNION ALL
  -- Drafts require review. B-124 written_off and void are terminal: neither holds up a close.
  SELECT currency,0,0,0,0,invoice_number FROM selected
   WHERE status = 'draft'
)
SELECT currency::text, sum(billed)::text AS billed, sum(confirmed)::text AS confirmed, sum(settled)::text AS deducted,
       sum(outstanding)::text AS open,
       coalesce(array_agg(issue ORDER BY issue) FILTER (WHERE issue IS NOT NULL), '{}'::text[]) AS issues
  FROM reviewed GROUP BY currency ORDER BY currency`;

/** Brand 3.0, read inside the caller's transaction. */
export async function effectiveBrand(client: Client, orgId: string) {
  return brandV3ReadForOrg(orgId, process.env, id => one<{ v2: unknown; v3: unknown }>(client,
    `SELECT feature_flags->'brand_v2' AS v2, feature_flags->'brand_v3' AS v3
       FROM public.organizations WHERE id=$1`, [id]));
}

export function monthCloseError(error: unknown) {
  if (error instanceof FlowError && error.key === "errors.monthCloseRetry") return error;
  const code = sqlStateForLog(error);
  if (code !== "55P03" && code !== "57014") return error;
  const retry = new FlowError("errors.monthCloseRetry");
  retry.cause = { code };
  return retry;
}

// PostgreSQL aborts the transaction on a failed statement. Recover just this
// read so the other lines still use the same snapshot and all prior locks.
// An unreadable flag is never evidence that the feature is off.
async function featureCheck(client: Client, read: () => Promise<FeatureCheck>): Promise<FeatureCheck> {
  await client.query("SAVEPOINT close_feature");
  try {
    const result = await read();
    await client.query("RELEASE SAVEPOINT close_feature");
    return result;
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    await client.query("ROLLBACK TO SAVEPOINT close_feature");
    await client.query("RELEASE SAVEPOINT close_feature");
    logServerError("month_close_feature", error);
    return "retry";
  }
}

/** `leaseEnd` changes only the amounts that the page shows: a written-off bill never holds up a close. */
async function checksOn(client: Client, s: Session, month: string, leaseEnd = false): Promise<CloseChecks> {
  const period = [s.orgId, month + "-01"];
  const allowed = async (key: PermKey) => can(s, key) && await customAuthorityAllowsOn(client, s, key);
  const { closedAt, notEnded, earlier } = await one<{ closedAt: string | null; notEnded: boolean; earlier: string | null }>(client,
    `SELECT to_char((SELECT min(created_at) FROM public.month_closes
                       WHERE org_id=o.id AND period_month >= $2::date)
                    AT TIME ZONE o.timezone, 'YYYY-MM-DD HH24:MI') AS "closedAt",
            ($2::date + interval '1 month')::date > ${companyDaySql("now()")} AS "notEnded",
            to_char(${firstOpenMonthSql("$1::uuid", "$2::date")}, 'YYYY-MM') AS earlier
       FROM public.organizations o WHERE o.id=$1`, period);
  const checks: CloseChecks = { bank: null, statements: null, changed: 0, expenses: null, reports: null, totals: null, closedAt, notEnded, earlier };
  if (closedAt !== null) return checks;
  if (await allowed("bank.reconcile")) {
    checks.bank = await featureCheck(client, async () => {
      const admission = await one<{ valid_scope: boolean; valid_session: boolean; enabled: boolean }>(client, BANK_ADMISSION_SQL_FOR_TEST, [s.orgId,s.sessionId,s.userId,s.environment,s.liveOrgId]);
      if (!admission.valid_scope || !admission.valid_session) throw new FlowError("errors.forbidden");
      if (!admission.enabled) return "off";
      const counts = await one<{ all: number; review: number; matched: number; ignored: number }>(client, BANK_SUMMARY_SQL_FOR_TEST, period);
      return counts.all === counts.review + counts.matched + counts.ignored ? counts.review : "retry";
    });
  }
  if (await allowed("exp.add")) {
    checks.expenses = (await one<{ count: number }>(client,
      `SELECT count(*)::int AS count FROM public.expenses
        WHERE org_id=$1 AND coalesce(report_month,incurred_on) >= $2::date AND coalesce(report_month,incurred_on) < $2::date + interval '1 month'
          AND status = ANY($3::expense_status[])`, [...period, APPROVABLE_EXPENSE_STATUSES])).count;
  }
  if (await allowed("pay.record")) {
    checks.reports = (await one<{ count: number }>(client,
      `SELECT count(*)::int AS count FROM public.payments p
        WHERE ${PENDING_TENANT_REPORT_SQL} AND p.paid_on < $2::date + interval '1 month'`, period)).count;
  }
  if (await allowed("stmt.view")) {
    checks.statements = await featureCheck(client, async () => {
      const checking = await statementCheckOn(client, s.orgId);
      const delivers = await ownerNetLedgerEnabled(client, s.orgId) && await ownerNetLedgerEnabled(client, s.orgId, "monthly_report_delivery");
      if (!checking && !delivers) return "off";
      const row = delivers ? await one<{ statements: number | null; undelivered: number; changed: number }>(client, STATEMENTS, [...period, s.sessionId]) : null;
      if (row && !checking) {
        checks.changed = row.changed;
        return row.statements ?? "retry";
      }
      const reports = await ownerReportCheck(client, s.orgId, month, { make: await allowed("stmt.generate"), setFee: s.role === "admin" && s.customRole?.assigned !== true });
      checks.reportProblems = reports.problems;
      checks.undelivered = row?.undelivered ?? 0;
      return reports.missing;
    });
    // Named only where something was taken from a deposit: every other month reads, and is kept, as before.
    checks.totals = (await client.query<Total>(TOTALS, [...period, leaseEnd])).rows.map(({ deducted, ...total }) => BigInt(deducted ?? 0) ? { ...total, deducted } : total);
  }
  return checks;
}

/** MGT-200-AC6: the money page groups by the bill's month, so 「去確認」 opens the month the oldest counted report is on, not the
 * closing month. Only the link depends on it: a failed read keeps the closing month and the row still blocks. */
async function oldestReportMonth(client: Client, orgId: string, month: string, leaseEnd: boolean): Promise<string | null> {
  await client.query("SAVEPOINT close_report_month");
  try {
    // The population's measured setting (see moneyMonthReports). The rollback below also undoes it.
    await client.query("SET LOCAL enable_seqscan = off");
    const row = (await client.query<{ month: string | null }>(oldestReportMonthSql(leaseEnd),
      [orgId, month + "-01", new Date().toISOString()])).rows[0];
    return row?.month ?? null;
  } catch (error) {
    logServerError("month_close_report_month", error);
    return null;
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT close_report_month");
    await client.query("RELEASE SAVEPOINT close_report_month");
  }
}

/** MGT-218-AC4. A failed read leaves the line out and is logged; the close doesn't depend on it. */
async function unbookedRepairs(client: Client, s: Session, month: string): Promise<CloseChecks["unbooked"]> {
  await client.query("SAVEPOINT close_unbooked");
  try {
    const row = await one<{ count: number; repairId: string | null }>(client,
      `SELECT count(*)::int AS count, (array_agg(t.id::text ORDER BY j.reported_at, t.id))[1] AS "repairId"
         FROM public.repair_vendor_jobs j
         JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
         JOIN public.organizations o ON o.id=j.org_id
        WHERE j.org_id=$1 AND ${REPORTED_COST_WAITS_SQL}
          AND (j.reported_at AT TIME ZONE o.timezone)::date < ($2::date + interval '1 month')::date`, [s.orgId, month + "-01"]);
    return { count: row.count, repairId: row.repairId && !noPermHref(`/m/tickets/${row.repairId}`, s) ? row.repairId : null };
  } catch (error) {
    logServerError("month_close_unbooked", error);
    await client.query("ROLLBACK TO SAVEPOINT close_unbooked");
    return null;
  } finally {
    await client.query("RELEASE SAVEPOINT close_unbooked");
  }
}

/** Month label and fallback for 月結, including the older page without a checklist. */
export async function currentCloseMonth(session: Session): Promise<string> {
  const s = await guardEffectiveSession(session, "month.close");
  assertPerm(s, "month.close");
  const { month } = await tx(s.userId, client => withEffectiveReadAuthority(client, s, "month.close", () =>
    one<{ month: string | null }>(client, `SELECT to_char(${COMPANY_MONTH_SQL}, 'YYYY-MM') AS month`, [s.orgId])),
    requireOrgScope(s), { isolation: "repeatable read", readOnly: true });
  if (!month) throw new FlowError("errors.generic");
  return month;
}

/** The month 月結 opens when the address names none: the earliest ended month with money that is still open, the one the
 * page asks for first (MGT-193-AC2); else last month, but only when something is recorded before this month, because one
 * confirmed close also closes every month before it. Null leaves the page on this month; so does everything but 3.0. */
export const MONTH_TO_CLOSE_SQL_FOR_TEST = `WITH cal AS (
    SELECT date_trunc('month', ${companyDaySql("coalesce($2::timestamptz, now())")})::date AS this_month
      FROM public.organizations o WHERE o.id=$1::uuid
  )
  SELECT to_char(coalesce(
    ${firstOpenMonthSql("$1::uuid", "cal.this_month")},
    CASE WHEN EXISTS (SELECT 1 FROM public.month_closes mc WHERE mc.org_id=$1::uuid AND mc.period_month < cal.this_month)
           OR EXISTS (SELECT 1 FROM (${moneyMonthsSql("$1::uuid")}) m WHERE m.period < cal.this_month)
      THEN cal.this_month - interval '1 month' END), 'YYYY-MM') AS month
  FROM cal`;
export async function monthToClose(session: Session, now?: Date, transaction: typeof tx = tx): Promise<string | null> {
  const s = await guardEffectiveSession(session, "month.close");
  assertPerm(s, "month.close");
  try {
    return await transaction(s.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, s, "month.close", async () => {
        if (!await effectiveBrand(client, s.orgId)) return null;
        if (!await currentOwnerTransferStaff(client, s)) throw new FlowError("errors.forbidden");
        return (await one<{ month: string | null }>(client, MONTH_TO_CLOSE_SQL_FOR_TEST, [s.orgId, now?.toISOString() ?? null])).month;
      });
    }, requireOrgScope(s), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    logServerError("month_to_close", error);
    return null;
  }
}

/** Only a confirmed v3 read can select the checklist. */
export async function monthCloseReadiness(session: Session, month: string, transaction: typeof tx = tx,
  leaseEnds: (orgId: string) => Promise<boolean> = leaseEndReadForOrg): Promise<CloseChecks | null> {
  const s = await guardEffectiveSession(session, "month.close");
  assertPerm(s, "month.close");
  let v3 = false;
  try {
    // The same lease_end_invoices decision the money page makes, so both read one population.
    const [setting] = await Promise.allSettled([leaseEnds(s.orgId)]), leaseEnd = setting.status === "fulfilled" && setting.value === true;
    if (setting.status === "rejected") logServerError("month_close_readiness", setting.reason);
    return await transaction(s.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, s, "month.close", async () => {
        v3 = await effectiveBrand(client, s.orgId);
        if (!v3) return null;
        if (!await currentOwnerTransferStaff(client, s)) throw new FlowError("errors.forbidden");
        if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new FlowError("errors.required");
        const checks = await checksOn(client, s, month, leaseEnd);
        // The setting can't be read: a row that doesn't add up would show amounts without the written-off bills, so it says that it
        // can't be read. The setting never decides whether the row adds up (TOTALS), so the month is held up as before, or not at all.
        if (setting.status === "rejected" && !checks.totals?.every(reconciles)) checks.totals = null;
        if (checks.reports) checks.reportsMonth = await oldestReportMonth(client, s.orgId, month, leaseEnd);
        if (checks.closedAt === null) checks.unbooked = await unbookedRepairs(client, s, month);
        return checks;
      });
    }, requireOrgScope(s), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    logServerError("month_close_readiness", error);
    if (!v3) return null;
    return { bank: "retry", statements: "retry", changed: 0, expenses: null, reports: null, totals: null, closedAt: null };
  }
}

// Existing rows can be re-dated. Lock all dates within this org, then
// recompute in a fresh READ COMMITTED statement. Parent FOR UPDATE conflicts
// with the FK key-share taken by new children (including append-only versions,
// delivery events and details on owner_statements). Separate statements per
// level also pick up children committed just before their parent was locked.
const PARENTS = `SELECT
  (SELECT count(*) FROM (SELECT 1 FROM public.bank_accounts WHERE org_id=$1 FOR UPDATE NOWAIT) a),
  (SELECT count(*) FROM (SELECT 1 FROM public.properties WHERE org_id=$1 FOR UPDATE NOWAIT) p),
  (SELECT count(*) FROM (SELECT 1 FROM public.contacts WHERE org_id=$1 FOR UPDATE NOWAIT) c)`;
const SOURCES = `SELECT
  (SELECT count(*) FROM (SELECT 1 FROM public.bank_transactions WHERE org_id=$1 FOR SHARE NOWAIT) b),
  (SELECT count(*) FROM (SELECT 1 FROM public.property_owners WHERE org_id=$1 FOR SHARE NOWAIT) po),
  (SELECT count(*) FROM (SELECT 1 FROM public.management_agreements WHERE org_id=$1 FOR SHARE NOWAIT) ma),
  (SELECT count(*) FROM (SELECT 1 FROM public.expenses WHERE org_id=$1 FOR SHARE NOWAIT) e),
  (SELECT count(*) FROM (SELECT 1 FROM public.owner_statements WHERE org_id=$1 FOR UPDATE NOWAIT) s),
  (SELECT count(*) FROM (SELECT 1 FROM public.invoices WHERE org_id=$1 FOR UPDATE NOWAIT) i),
  (SELECT count(*) FROM (SELECT 1 FROM public.payments WHERE org_id=$1 FOR SHARE NOWAIT) p)`;

/** What the checks found, or null for a company without them. Caller owns the close transaction and period advisory lock. Only lock
 * acquisition needs the service role (accountants lack UPDATE on parents).
 * A lock failure aborts the transaction. No business data leaves that role.
 */
export async function assertMonthCloseReadyOn(client: Client, session: Session, month: string) {
  await assertCustomAuthorityOn(client, session, "month.close");
  assertPerm(session, "month.close");
  if (!await currentOwnerTransferStaff(client, session)) throw new FlowError("errors.forbidden");
  const org = [session.orgId];
  const scope = await asService(client, () => client.query(`SELECT 1 FROM public.organizations
    WHERE id=$1 AND current_setting('app.active_org_id',true)=id::text
      AND current_setting('transaction_isolation')='read committed'
      AND NOT pg_catalog.row_security_active('public.organizations'::regclass)
    FOR SHARE`, org));
  if (scope.rowCount !== 1) throw new FlowError("errors.forbidden");
  if (!await effectiveBrand(client, session.orgId)) return null;

  // The org is locked and v3 is confirmed. Map contention here without a
  // second brand lookup against the busy database.
  try {
    await assertCustomAuthorityOn(client, session, "bank.reconcile");
    await assertCustomAuthorityOn(client, session, "stmt.view");
    await assertCustomAuthorityOn(client, session, "exp.add");
    await assertCustomAuthorityOn(client, session, "pay.record");
    await client.query("SET LOCAL statement_timeout = '2s'");
    await asService(client, async () => {
      await client.query("SELECT 1 FROM public.organizations WHERE id=$1 FOR UPDATE NOWAIT", org);
      await client.query(`SELECT 1 FROM public.org_members m JOIN public.auth_sessions a ON a.user_id=m.user_id
        WHERE m.org_id=$1 AND m.user_id=$2 AND a.id=$3 FOR SHARE OF m,a NOWAIT`,
        [session.liveOrgId, session.userId, session.sessionId]);
      await client.query(`SELECT 1 FROM public.platform_settings
        WHERE key IN ('bank_matching','owner_net_ledger','monthly_report_delivery','statement_money_check') FOR SHARE NOWAIT`);
      await client.query(PARENTS, org);
      await client.query(SOURCES, org);
      await client.query(`SELECT count(*) FROM (
        SELECT 1 FROM public.payment_allocations WHERE org_id=$1 FOR SHARE NOWAIT
      ) locked`, org);
    });
    if (!await currentOwnerTransferStaff(client, session)) throw new FlowError("errors.forbidden");
    const checks = await checksOn(client, session, month);
    if (checks.bank === "retry" || checks.statements === "retry") throw new FlowError("errors.monthCloseRetry");
    if (!closeStatus(checks).enabled) throw new FlowError("errors.monthClosePending");
    return checks;
  } catch (error) {
    throw monthCloseError(error);
  }
}
