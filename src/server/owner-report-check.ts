import type { Client } from "pg";
import { assertCustomAuthorityOn, customAuthorityAllowsOn, withEffectiveReadAuthority, guardEffectiveSession } from "./b017-custom-role-governance";
import { effectiveBrand } from "./b3-month-close";
import { many, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { STATEMENT_EXPENSE_SQL } from "./expenses";
import { requireOrgScope } from "./org-guard";
import { feeRuleInForceSql } from "./owner-fee-rules";
import { correctionReceipts, isStatementWriter } from "./owner-net-ledger";
import { ownerNetLedgerEnabled } from "./owner-net-ledger-flags";
import { holdsClose, missingKey, toConfirm, unreadKey, type ReportProblem } from "./owner-report-problem";
import { currentOwnerTransferStaff } from "./owner-transfer-period-lock";
import { latePaymentOwnerSql, ownedInMonthSql } from "./payment-report-month";
import { assertPerm, can } from "./perms";
import type { Session } from "./types";

/**
 * MGT-182-AC1/AC6/AC9: the owner reports that hold up 月結, behind its own switch `statement_money_check`. It only reads:
 * no amount, balance or report changes, and with the switch off nothing here runs.
 */
export type ReportCheck = { missing: number; problems: ReportProblem[] };
export const statementCheckOn = (client: Client, orgId: string) => ownerNetLedgerEnabled(client, orgId, "statement_money_check");

// Which reports are due and not made. $1 company, $2 the first day of the month, $3 one owner or null for all.
// That month: everybody on the report list (statementRoster). Earlier months: only owners with money counting there, by the same month and
// owner rules as the report itself. Any report that isn't void counts as made, because generateStatement returns it.
// Each row is looked up by its own number, in steps (OFFSET 0). Without statistics, as right after an import, the database otherwise reads all
// homes of the company for every owner, and each of them asks the access rule. The company is still checked on every row.
const MISSING = (closing: boolean) => `WITH money AS MATERIALIZED (
    SELECT p.property_id, p.currency, date_trunc('month', p.paid_on::timestamp)::date AS period, NULL::date AS day FROM public.payments p
     WHERE p.org_id=$1 AND p.status='confirmed' AND NOT p.is_deposit AND p.report_month IS NULL AND p.paid_on < $2::date
       AND EXISTS (SELECT 1 FROM (SELECT x.org_id,x.amount_minor FROM public.payment_allocations x WHERE x.payment_id=p.id OFFSET 0) a WHERE a.org_id=p.org_id AND a.amount_minor>0)
    UNION SELECT p.property_id, p.currency, p.report_month, p.paid_on FROM public.payments p
     WHERE p.org_id=$1 AND p.status='confirmed' AND NOT p.is_deposit AND p.report_month < $2::date
       AND EXISTS (SELECT 1 FROM (SELECT x.org_id,x.amount_minor FROM public.payment_allocations x WHERE x.payment_id=p.id OFFSET 0) a WHERE a.org_id=p.org_id AND a.amount_minor>0)
    UNION SELECT property_id, currency, date_trunc('month', incurred_on::timestamp)::date, NULL::date FROM public.expenses
     WHERE org_id=$1 AND ${STATEMENT_EXPENSE_SQL} AND report_month IS NULL AND incurred_on < $2::date
    UNION SELECT property_id, currency, report_month, incurred_on FROM public.expenses
     WHERE org_id=$1 AND ${STATEMENT_EXPENSE_SQL} AND report_month < $2::date
  ), due AS (
    SELECT po.owner_contact_id AS owner, m.currency, m.period FROM money m
      JOIN LATERAL (SELECT x.* FROM public.property_owners x WHERE x.property_id=m.property_id OFFSET 0) po ON po.org_id=$1
     WHERE CASE WHEN m.day IS NULL THEN ${ownedInMonthSql("po", "m.period")}
       ELSE po.owner_contact_id IN (SELECT app.property_owners_on($1, m.property_id, m.day)) END
    -- MGT-236: money of a sent move-out settlement. Its entries name their owners.
    UNION SELECT s.owner_id, s.currency, s.month FROM app.deposit_report_months($1::uuid, $2::date) s
    UNION SELECT moved.owner, moved.currency, moved.period FROM (
      SELECT e.contact_id AS owner, t.currency, date_trunc('month', t.effective_date::timestamp)::date AS period
        FROM public.ledger_transactions t JOIN LATERAL (SELECT x.* FROM public.ledger_entries x WHERE x.transaction_id=t.id OFFSET 0) e ON e.org_id=t.org_id
       WHERE t.org_id=$1 AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal') AND t.effective_date < $2::date
         AND e.account='owner_payable' AND e.currency=t.currency GROUP BY 1,2,3 HAVING sum(e.amount_minor)<>0) moved
     WHERE EXISTS (SELECT 1 FROM (SELECT x.* FROM public.property_owners x WHERE x.owner_contact_id=moved.owner OFFSET 0) po
       JOIN LATERAL (SELECT x.org_id,x.currency FROM public.properties x WHERE x.id=po.property_id OFFSET 0) p ON p.org_id=po.org_id AND p.currency=moved.currency
       WHERE po.org_id=$1 AND ${ownedInMonthSql("po", "moved.period")})
    ${closing ? `UNION SELECT po.owner_contact_id, p.currency, $2::date FROM public.property_owners po
      JOIN LATERAL (SELECT x.org_id,x.currency FROM public.properties x WHERE x.id=po.property_id OFFSET 0) p ON p.org_id=po.org_id
     WHERE po.org_id=$1 AND (${ownedInMonthSql("po", "$2::date")} OR ${latePaymentOwnerSql("po", "$2::date")})` : ""}
  )
  SELECT c.id::text AS "ownerId", c.display_name AS owner, to_char(d.period,'YYYY-MM') AS month, d.currency,
         -- The report takes every property of that month at once, so two currencies refuse it.
         (SELECT count(DISTINCT p.currency) FROM (SELECT x.* FROM public.property_owners x WHERE x.owner_contact_id=c.id OFFSET 0) po
           JOIN LATERAL (SELECT x.org_id,x.currency FROM public.properties x WHERE x.id=po.property_id OFFSET 0) p ON p.org_id=po.org_id
           WHERE po.org_id=$1
             AND (po.effective_to IS NULL OR po.effective_to > d.period OR ${latePaymentOwnerSql("po", "d.period")})) > 1 AS mixed,
         EXISTS (SELECT 1 ${feeRuleInForceSql("$1", "c.id", "(d.period + interval '1 month - 1 day')::date", "d.currency")}) AS fee,
         -- The report it starts from, chosen like selectStatementOpening does.
         (SELECT s.id::text FROM public.owner_statements s WHERE s.org_id=$1 AND s.owner_contact_id=c.id AND s.currency=d.currency
           AND s.status='issued' AND s.period_end<d.period ORDER BY s.period_end DESC, s.id DESC LIMIT 1) AS previous
    FROM due d JOIN LATERAL (SELECT x.* FROM public.contacts x WHERE x.id=d.owner OFFSET 0) c ON c.org_id=$1 AND c.is_owner AND c.archived_at IS NULL
   WHERE ($3::uuid IS NULL OR c.id=$3::uuid)
     AND NOT EXISTS (SELECT 1 FROM (SELECT x.* FROM public.owner_statements x WHERE x.owner_contact_id=c.id AND x.currency=d.currency AND x.period_start=d.period AND x.status IN ('draft','issued') OFFSET 0) s
       WHERE s.org_id=$1)
   ORDER BY d.period, c.display_name, c.id`;
type Missing = { ownerId: string; owner: string; month: string; currency: string; mixed: boolean; fee: boolean; previous: string | null };
type Receipt = { allocation_id: string; rent: string; utility: string; other: string; deposit: string };
type Changed = { ownerId: string; owner: string; month: string; statementId: string; currency: string; corrected: boolean; receipts: Receipt[] | null;
  kind: "payment" | "transfer" | "opening" | "unreadable" | "recheck" };

const CHANGED = `SELECT r.owner_contact_id::text AS "ownerId", c.display_name AS owner, to_char(r.period_start,'YYYY-MM') AS month,
    r.statement_id::text AS "statementId", r.problem AS kind, r.currency, r.corrected, r.receipts
  FROM app.owner_report_changes($1, $2::date) r JOIN public.contacts c ON c.org_id=$1 AND c.id=r.owner_contact_id
 WHERE ($3::uuid IS NULL OR r.owner_contact_id=$3)
 ORDER BY r.period_start, c.display_name, c.id`;

/** Whether every payment the report counts still pays for the same things. */
const sameReceipts = (stored: Receipt[], now: Receipt[]) => stored.every(receipt => {
  const found = now.find(item => item.allocation_id === receipt.allocation_id);
  return found && (["rent", "utility", "other", "deposit"] as const).every(part => found[part] === receipt[part]);
});

type Unreadable = { statementId: string; month: string; fixable: boolean };
/** The corrected reports nobody can read, by id: the next report can't start from them. The original's closing balance stays readable by itself.
 * `fixable`: a correction in the app makes it readable again, like canRecoverStatement says on its page.
 * One that starts from another fixable report follows once that one is right. */
async function unreadableReports(client: Client, orgId: string, changed: Changed[], corrections: boolean) {
  const found = new Map<string, Unreadable>(), fixable = new Set<string>();
  for (const report of changed) {
    if (report.kind !== "unreadable" || !report.corrected) continue;
    const chain = `${report.ownerId}:${report.currency}`;
    if (corrections && (fixable.has(chain) || await correctionReceipts(client, orgId, report.statementId))) fixable.add(chain);
    found.set(report.statementId, { statementId: report.statementId, month: report.month, fixable: fixable.has(chain) });
  }
  return found;
}

/** A reversed payment on the same bill need not change what this report counts. */
async function changedReportProblem(client: Client, orgId: string, item: Changed, corrections: boolean,
  unreadable: Map<string, Unreadable>, by: "me" | "colleague"): Promise<ReportProblem | null> {
  const { ownerId, owner, month, statementId } = item;
  const found = { ownerId, owner, month, statementId, kind: item.kind === "recheck" ? "payment" as const : item.kind };
  if (item.kind === "unreadable") return { ...found, by: unreadable.get(statementId)?.fixable ? by : "nobody" };
  const receipts = corrections || item.receipts ? await correctionReceipts(client, orgId, statementId) : null;
  if (item.receipts && receipts && sameReceipts(item.receipts, receipts)) return null;
  const why = !corrections ? "off" : receipts ? null : "amounts";
  return why ? { ...found, by: "nobody", why } : { ...found, by };
}

/**
 * Per owner the first thing to do, in the order of the months: putting an earlier report right changes what the later ones start from.
 * What nobody can put right never hides something that somebody can. `may` and the right to see reports are the caller's to check.
 */
export async function ownerReportCheck(client: Client, orgId: string, month: string, may: { make: boolean; setFee: boolean }): Promise<ReportCheck> {
  const args = [orgId, `${month}-01`];
  const missing = await many<Missing>(client, MISSING(true), [...args, null]);
  const changed = await many<Changed>(client, CHANGED, [...args, null]);
  const corrections = await ownerNetLedgerEnabled(client, orgId);
  const unreadable = await unreadableReports(client, orgId, changed, corrections);
  // Nobody can make a report that starts from one nobody can read or correct (CoS 2026-12-23). It is no line of its own: the one about that
  // earlier report says so. Read again at every close, so it holds the month as soon as the earlier report can be corrected.
  const stuck = (item: Missing) => item.previous !== null && unreadable.get(item.previous)?.fixable === false;
  const by = may.make ? "me" as const : "colleague" as const;
  const owners = new Map<string, (Missing | Changed)[]>();
  for (const item of [...missing, ...changed]) owners.set(item.ownerId, [...owners.get(item.ownerId) ?? [], item]);
  const problems: ReportProblem[] = [];
  for (const items of owners.values()) {
    items.sort((a, b) => a.month < b.month ? -1 : a.month > b.month ? 1 : 0);
    let saidMixed = false;
    for (const item of items) {
      if ("mixed" in item) {
        const place = { ownerId: item.ownerId, owner: item.owner, month: item.month };
        if (item.mixed) {
          if (!saidMixed) problems.push({ ...place, kind: "mixed", by: "nobody", statementId: null });
          saidMixed = true;
          continue;
        }
        if (stuck(item)) {
          const before = problems.find(problem => problem.statementId === item.previous);
          if (before && item.month === month) before.missing = month;
          continue;
        }
        if (!may.make) problems.push({ ...place, kind: item.month < month ? "earlier" : "missing", by, statementId: null });
        else if (!item.fee) problems.push({ ...place, kind: "fee", by: may.setFee ? "me" : "admin", statementId: null });
        else if (item.month < month) problems.push({ ...place, kind: "earlier", by, statementId: null });
        // With the fee set it is only counted: 「{n} 份屋主報表尚未製作」.
        break;
      }
      const problem = await changedReportProblem(client, orgId, item, corrections, unreadable, by);
      if (!problem) continue;
      problems.push(problem);
      if (holdsClose(problem)) break;
    }
  }
  return { missing: missing.filter(item => item.month === month && !item.mixed && !stuck(item)).length,
    problems: problems.sort((a, b) => Number(holdsClose(b)) - Number(holdsClose(a))) };
}

/** What comes before this month's report: an earlier month without one, or the report it starts from, which nobody can read now. */
export type EarlierReport = { month: string; unreadable: { statementId: string; fixable: boolean } | null };
type ChangedReportWarning = { month: string; currency: string; correctionId: string | null; why?: ReportProblem["why"] };

/**
 * MGT-182-AC6: the first thing to do before this owner's report can be made, or null. The closing balance of the report before is what it starts
 * from. An earlier month whose report nobody can make (two currencies, or it starts from a report nobody can read) doesn't count, or the owner
 * would never get a report again.
 */
async function earlierReportFirst(client: Client, session: Session, ownerId: string, month: string, preview = false): Promise<EarlierReport | ChangedReportWarning | null> {
  const missing = (await many<Missing>(client, MISSING(true), [session.orgId, `${month}-01`, ownerId])).filter(row => !row.mixed);
  // A role that may make reports and not see them can't ask which ones are unreadable: the calculation then refuses by itself.
  const changed = can(session, "stmt.view") && missing.some(row => row.previous)
    ? await many<Changed>(client, CHANGED, [session.orgId, `${month}-01`, ownerId]) : [];
  const corrections = await ownerNetLedgerEnabled(client, session.orgId);
  const unreadable = await unreadableReports(client, session.orgId, changed, corrections);
  for (const row of missing) {
    const before = unreadable.get(row.previous ?? "");
    // The first report of the owner that can be put right comes first; the ones after it start from it.
    const first = before?.fixable ? [...unreadable.values()].find(report => report.fixable)! : before;
    if (first && (first.fixable || row.month === month)) return { month: first.month, unreadable: { statementId: first.statementId, fixable: first.fixable } };
    if (!first && row.month < month) return { month: row.month, unreadable: null };
  }
  // MGT-182-AC11: only the preview warns. A changed report never prevents issue.
  if (!preview) return null;
  const pending = missing.find(row => row.month === month);
  if (!pending?.previous) return null;
  const by = isStatementWriter(session) ? "me" : "colleague";
  // As in 月結: what nobody can put right never hides a later report that somebody can.
  let blocked: ChangedReportWarning | null = null;
  for (const item of changed) {
    if (item.month >= month || item.currency !== pending.currency || item.kind === "unreadable") continue;
    const problem = await changedReportProblem(client, session.orgId, item, corrections, unreadable, by);
    if (!problem) continue;
    if (problem.by === "nobody") { blocked ??= { month: item.month, currency: item.currency, correctionId: null, why: problem.why }; continue; }
    const may = problem.by === "me" && await customAuthorityAllowsOn(client, session, "stmt.generate")
      && await currentOwnerTransferStaff(client, session);
    return { month: item.month, currency: item.currency, correctionId: may ? item.statementId : null };
  }
  return blocked;
}

/** For making a report, in its transaction. */
export async function earlierReportForIssue(client: Client, session: Session, ownerId: string, month: string) {
  await assertCustomAuthorityOn(client, session, "stmt.generate");
  return earlierReportFirst(client, session, ownerId, month);
}

/** The preview also warns about changed reports. A failed read leaves the notes out. */
export async function previewEarlierReport(session: Session, ownerId: string, month: string) {
  const s = await guardEffectiveSession(session, "stmt.view");
  assertPerm(s, "stmt.view");
  return tx(s.userId, client => withEffectiveReadAuthority(client, s, "stmt.view", async () =>
    await effectiveBrand(client, s.orgId) && await statementCheckOn(client, s.orgId) ? earlierReportFirst(client, s, ownerId, month, true) : null),
  requireOrgScope(s), { isolation: "repeatable read", readOnly: true })
    .catch(error => { logServerError("earlier_report_missing", error); return null; });
}

/**
 * What nobody can put right stays a warning, but the person says that they close the month without it. `problems` is what this close found;
 * `confirmed` holds what the page named beside the boxes, so a case that came later isn't among them. Returned: what is kept with the close.
 */
export function confirmedReports(problems: ReportProblem[], confirmed: readonly string[]) {
  const { unread, missing } = toConfirm(problems);
  if ([...unread.map(unreadKey), ...missing.map(missingKey)].some(key => !confirmed.includes(key))) throw new FlowError("errors.reportsUnread");
  const kept = (rows: object[]) => rows.length ? JSON.stringify(rows) : null;
  return { unread: kept(unread.map(({ ownerId, month }) => ({ owner: ownerId, month }))),
    missing: kept(missing.map(({ ownerId, owner, month, missing: month2 }) => ({ owner: ownerId, name: owner, month: month2, before: month }))) };
}

export type BlockedReport = { ownerId: string; currency: string; before: string };
/** 屋主報表: this month's reports nobody can make now, because the one before can't be read and nobody can correct it. A failed read names none. */
export async function blockedReports(session: Session, month: string): Promise<BlockedReport[]> {
  const s = await guardEffectiveSession(session, "stmt.view");
  assertPerm(s, "stmt.view");
  return tx(s.userId, client => withEffectiveReadAuthority(client, s, "stmt.view", async () => {
    if (!await effectiveBrand(client, s.orgId) || !await statementCheckOn(client, s.orgId)) return [];
    const args = [s.orgId, `${month}-01`], changed = await many<Changed>(client, CHANGED, [...args, null]);
    const unreadable = await unreadableReports(client, s.orgId, changed, await ownerNetLedgerEnabled(client, s.orgId));
    if (![...unreadable.values()].some(report => !report.fixable)) return [];
    return (await many<Missing>(client, MISSING(true), [...args, null])).flatMap(({ ownerId, currency, previous, month: due, mixed }) => {
      const before = unreadable.get(previous ?? "");
      return due === month && !mixed && before?.fixable === false ? [{ ownerId, currency, before: before.month }] : [];
    });
  }), requireOrgScope(s), { isolation: "repeatable read", readOnly: true })
    .catch(error => { logServerError("blocked_reports", error); return []; });
}
