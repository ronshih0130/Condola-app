import type { Client } from "pg";
import { withEffectiveReadAuthority, guardEffectiveSession } from "./b017-custom-role-governance";
import { effectiveBrand } from "./b3-month-close";
import { many, maybe, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { STATEMENT_EXPENSE_SQL } from "./expenses";
import { requireOrgScope } from "./org-guard";
import { feeRuleInForceSql } from "./owner-fee-rules";
import { correctionCalculates } from "./owner-net-ledger";
import { ownerNetLedgerEnabled } from "./owner-net-ledger-flags";
import { holdsClose, unreadKey, type ReportProblem } from "./owner-report-problem";
import { latePaymentOwnerSql, ownedInMonthSql } from "./payment-report-month";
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
const MISSING = (closing: boolean) => `WITH money AS MATERIALIZED (
    SELECT p.property_id, p.currency, date_trunc('month', p.paid_on::timestamp)::date AS period, NULL::date AS day FROM public.payments p
     WHERE p.org_id=$1 AND p.status='confirmed' AND NOT p.is_deposit AND p.report_month IS NULL AND p.paid_on < $2::date
       AND EXISTS (SELECT 1 FROM public.payment_allocations a WHERE a.org_id=p.org_id AND a.payment_id=p.id AND a.amount_minor>0)
    UNION SELECT p.property_id, p.currency, p.report_month, p.paid_on FROM public.payments p
     WHERE p.org_id=$1 AND p.status='confirmed' AND NOT p.is_deposit AND p.report_month < $2::date
       AND EXISTS (SELECT 1 FROM public.payment_allocations a WHERE a.org_id=p.org_id AND a.payment_id=p.id AND a.amount_minor>0)
    UNION SELECT property_id, currency, date_trunc('month', incurred_on::timestamp)::date, NULL::date FROM public.expenses
     WHERE org_id=$1 AND ${STATEMENT_EXPENSE_SQL} AND report_month IS NULL AND incurred_on < $2::date
    UNION SELECT property_id, currency, report_month, incurred_on FROM public.expenses
     WHERE org_id=$1 AND ${STATEMENT_EXPENSE_SQL} AND report_month < $2::date
  ), due AS (
    SELECT po.owner_contact_id AS owner, m.currency, m.period FROM money m
      JOIN public.property_owners po ON po.org_id=$1 AND po.property_id=m.property_id
     WHERE CASE WHEN m.day IS NULL THEN ${ownedInMonthSql("po", "m.period")}
       ELSE po.owner_contact_id IN (SELECT app.property_owners_on($1, m.property_id, m.day)) END
    UNION SELECT moved.owner, moved.currency, moved.period FROM (
      SELECT e.contact_id AS owner, t.currency, date_trunc('month', t.effective_date::timestamp)::date AS period
        FROM public.ledger_transactions t JOIN public.ledger_entries e ON e.org_id=t.org_id AND e.transaction_id=t.id
       WHERE t.org_id=$1 AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal') AND t.effective_date < $2::date
         AND e.account='owner_payable' AND e.currency=t.currency GROUP BY 1,2,3 HAVING sum(e.amount_minor)<>0) moved
     WHERE EXISTS (SELECT 1 FROM public.property_owners po JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id AND p.currency=moved.currency
       WHERE po.org_id=$1 AND po.owner_contact_id=moved.owner AND ${ownedInMonthSql("po", "moved.period")})
    ${closing ? `UNION SELECT po.owner_contact_id, p.currency, $2::date FROM public.property_owners po
      JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
     WHERE po.org_id=$1 AND (${ownedInMonthSql("po", "$2::date")} OR ${latePaymentOwnerSql("po", "$2::date")})` : ""}
  )
  SELECT c.id::text AS "ownerId", c.display_name AS owner, to_char(d.period,'YYYY-MM') AS month,
         -- The report takes every property of that month at once, so two currencies refuse it.
         (SELECT count(DISTINCT p.currency) FROM public.property_owners po JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
           WHERE po.org_id=$1 AND po.owner_contact_id=c.id
             AND (po.effective_to IS NULL OR po.effective_to > d.period OR ${latePaymentOwnerSql("po", "d.period")})) > 1 AS mixed,
         EXISTS (SELECT 1 ${feeRuleInForceSql("$1", "c.id", "(d.period + interval '1 month - 1 day')::date", "d.currency")}) AS fee
    FROM due d JOIN public.contacts c ON c.org_id=$1 AND c.id=d.owner AND c.is_owner AND c.archived_at IS NULL
   WHERE ($3::uuid IS NULL OR c.id=$3::uuid)
     AND NOT EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.org_id=$1 AND s.owner_contact_id=c.id AND s.currency=d.currency
       AND s.period_start=d.period AND s.status<>'void')
   ORDER BY d.period, c.display_name, c.id`;
type Missing = { ownerId: string; owner: string; month: string; mixed: boolean; fee: boolean };
type Changed = { ownerId: string; owner: string; month: string; statementId: string; kind: "payment" | "transfer" | "opening" | "unreadable" };

const CHANGED = `SELECT r.owner_contact_id::text AS "ownerId", c.display_name AS owner, to_char(r.period_start,'YYYY-MM') AS month,
    r.statement_id::text AS "statementId", r.problem AS kind
  FROM app.owner_report_changes($1, $2::date) r JOIN public.contacts c ON c.org_id=$1 AND c.id=r.owner_contact_id
 ORDER BY r.period_start, c.display_name, c.id`;

/**
 * Per owner the first thing to do, in the order of the months: putting an earlier report right changes what the later ones start from.
 * What nobody can put right never hides something that somebody can.
 */
export async function ownerReportCheck(client: Client, session: Session, month: string, may: { make: boolean; setFee: boolean }): Promise<ReportCheck> {
  const args = [session.orgId, `${month}-01`];
  const missing = await many<Missing>(client, MISSING(true), [...args, null]);
  const changed = await many<Changed>(client, CHANGED, args);
  const corrections = await ownerNetLedgerEnabled(client, session.orgId);
  const by = may.make ? "me" as const : "colleague" as const;
  const owners = new Map<string, (Missing | Changed)[]>();
  for (const item of [...missing, ...changed]) owners.set(item.ownerId, [...owners.get(item.ownerId) ?? [], item]);
  const problems: ReportProblem[] = [];
  for (const items of owners.values()) {
    items.sort((a, b) => a.month < b.month ? -1 : a.month > b.month ? 1 : 0);
    const said = new Set<string>();
    for (const item of items) {
      const place = { ownerId: item.ownerId, owner: item.owner, month: item.month };
      if ("mixed" in item) {
        if (item.mixed) {
          if (!said.has(item.month)) problems.push({ ...place, kind: "mixed", by: "nobody", statementId: null });
          said.add(item.month);
          continue;
        }
        if (item.month < month) problems.push({ ...place, kind: "earlier", by, statementId: null });
        else if (!may.make) problems.push({ ...place, kind: "missing", by, statementId: null });
        else if (!item.fee) problems.push({ ...place, kind: "fee", by: may.setFee ? "me" : "admin", statementId: null });
        // With the fee set it is only counted: 「{n} 份屋主報表尚未製作」.
        break;
      }
      const found = { ...place, kind: item.kind, statementId: item.statementId };
      if (item.kind === "unreadable") { problems.push({ ...found, by: "nobody" }); continue; }
      const why = !corrections ? "off" as const : await correctionCalculates(client, session, item.statementId) ? null : "amounts" as const;
      if (why) { problems.push({ ...found, by: "nobody", why }); continue; }
      problems.push({ ...found, by });
      break;
    }
  }
  return { missing: missing.filter(item => item.month === month && !item.mixed).length,
    problems: problems.sort((a, b) => Number(holdsClose(b)) - Number(holdsClose(a))) };
}

/**
 * MGT-182-AC6: the first earlier month (YYYY-MM) with this owner's money and no report, or null. Its closing balance is what the next report
 * starts from. A month whose report nobody can make (two currencies) doesn't count, or the owner would never get a report again.
 */
export async function earlierReportMissing(client: Client, orgId: string, ownerId: string, month: string): Promise<string | null> {
  const rows = await many<Missing>(client, MISSING(false), [orgId, `${month}-01`, ownerId]);
  return rows.find(row => !row.mixed)?.month ?? null;
}

/** The same answer for the preview page. A failed read says nothing there: generateStatement asks again and refuses by itself. */
export async function previewEarlierMissing(session: Session, ownerId: string, month: string): Promise<string | null> {
  const s = await guardEffectiveSession(session, "stmt.view");
  return tx(s.userId, client => withEffectiveReadAuthority(client, s, "stmt.view", async () =>
    await effectiveBrand(client, s.orgId) && await statementCheckOn(client, s.orgId) ? earlierReportMissing(client, s.orgId, ownerId, month) : null),
  requireOrgScope(s), { isolation: "repeatable read", readOnly: true })
    .catch(error => { logServerError("earlier_report_missing", error); return null; });
}

/**
 * The reports nobody can read stay a warning, but the person says that they close the month without having seen them. `confirmed` holds the
 * reports the page named beside the box; one that came later isn't among them. Returned: what is kept with the close, null for nothing.
 */
export async function confirmedUnread(client: Client, orgId: string, month: string, confirmed: readonly string[]): Promise<string | null> {
  if (!await statementCheckOn(client, orgId)) return null;
  const { found } = await maybe<{ found: { owner: string; month: string }[] | null }>(client,
    `SELECT jsonb_agg(jsonb_build_object('owner',owner_contact_id,'month',to_char(period_start,'YYYY-MM')) ORDER BY period_start, owner_contact_id) AS found
       FROM app.owner_report_changes($1,$2::date) WHERE problem='unreadable'`, [orgId, `${month}-01`]) ?? { found: null };
  if (!found) return null;
  if (!found.every(row => confirmed.includes(unreadKey({ ownerId: row.owner, month: row.month })))) throw new FlowError("errors.reportsUnread");
  return JSON.stringify(found);
}
