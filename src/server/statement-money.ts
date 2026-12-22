import type { Client } from "pg";
import { assertCustomAuthorityOn, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { FlowError } from "./errors";
import { asService } from "./b109b-run-split";
import { ownerNetLedgerEnabled } from "./owner-net-ledger-flags";
import { STATEMENT_EXPENSE_SQL } from "./expenses";
import { assertPerm } from "./perms";
import { STATEMENT_COLLECTOR_SQL } from "./statement-opening";
import type { Session } from "./types";

type Target = { owner: string; name: string; currency: string; month: string; id: string | null };
export type ReportIssue = Target & {
  blocking: boolean;
  kind: "currency" | "ownership" | "gap" | "changed" | "opening" | "unavailable" | "prepare" | "deliver";
  action: "generate" | "correct" | "deliver" | null;
  reason?: "currency" | "unavailable";
  redeliver?: boolean;
};

type Candidate = Target & {
  current: boolean; outside: boolean; mandated: boolean;
  unsupported: boolean; gap: boolean; active: boolean; mixed: boolean; eligible: boolean; partial: boolean;
  issued: boolean; readable: boolean; corrected: boolean; priorReadable: boolean;
  changed: boolean; opening: boolean; delivered: boolean;
};
type Result = { blocking?: unknown; admitted: boolean; complete: boolean; writer: boolean; ledger: unknown; delivery: unknown; rows: Candidate[] };

// Same pending population as statementRoster. A change of ownership during
// the month qualifies both tenures, without prorating the calculation.
export const STATEMENT_MONTH_OVERLAP = `po.effective_from < $2::date + interval '1 month'
  AND (po.effective_to IS NULL OR po.effective_to > $2::date)`;

// MGT-182-AC6/8/9. One statement per page, never one calculation per owner.
// Use the list's half-open ownership overlap for missed months. Eligibility
// independently models the existing writer (which also sees future holdings
// and end == start), so we never offer a preview that will reject its currency.
const SQL = `WITH gate AS MATERIALIZED (
  SELECT o.id,coalesce(o.live_org_id,o.id) AS live_id,
         app.has_role(o.id,'{admin,manager,accountant}'::public.org_role[])
         AND 'stmt.view'=ANY(app.b017_effective(coalesce(o.live_org_id,o.id),auth.uid()))
         AND EXISTS (SELECT 1 FROM public.auth_sessions a WHERE a.id=$3 AND a.user_id=auth.uid()
                       AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()) AS admitted
    FROM public.organizations o
   WHERE o.id=$1 AND o.id::text=current_setting('app.active_org_id',true)
     AND o.environment::text=current_setting('app.env',true) AND o.environment::text=$5
     AND coalesce(o.live_org_id,o.id)=$6 AND auth.uid()=$4
), flags AS MATERIALIZED (
  SELECT app.b014_flag_on(id,'owner_net_ledger') AS ledger,
         app.b014_flag_on(id,'monthly_report_delivery') AS delivery
    FROM gate
), holdings AS MATERIALIZED (
  SELECT po.owner_contact_id AS owner, po.property_id, p.currency, po.effective_from, po.effective_to
    FROM public.property_owners po JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
   WHERE po.org_id=$1
), latest AS (
  SELECT DISTINCT ON (statement_id) statement_id,id,created_at,snapshot,closing_minor
    FROM app.b014_statement_versions WHERE org_id=$1 ORDER BY statement_id,version_no DESC
), reports AS MATERIALIZED (
  SELECT s.id,s.owner_contact_id AS owner,s.currency,s.period_start,s.period_end,s.status,
         v.id AS version_id,coalesce(v.created_at,s.issued_at,s.created_at) AS cutoff,d.detail AS saved,
         coalesce(v.snapshot->>'opening_minor',s.opening_balance_minor::text) AS opening,
         coalesce(v.closing_minor,s.closing_balance_minor)::text AS closing,
         s.payouts_minor,s.fee_rule_snapshot
    FROM public.owner_statements s LEFT JOIN latest v ON v.statement_id=s.id
    LEFT JOIN app.owner_statement_details d ON d.org_id=$1 AND d.statement_id=s.id
      AND d.version_id IS NOT DISTINCT FROM v.id
   WHERE s.org_id=$1 AND s.status<>'void' AND s.period_start < $2::date + interval '1 month'
), bounds AS (
  SELECT coalesce(date_trunc('month',min(period_start))::date,$2::date) AS first_month,
         ($2::date + interval '1 month')::date AS until_month FROM reports WHERE status='issued'
), receipts AS MATERIALIZED (
  SELECT p.id,l.property_id,p.currency,p.paid_on,p.amount_minor,p.is_deposit,p.status,
         CASE WHEN p.status='confirmed' THEN p.confirmed_at ELSE p.updated_at END AS changed_at,
         ${STATEMENT_COLLECTOR_SQL} AS collector
    FROM public.payments p JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
    LEFT JOIN app.m176_payment_attributions a ON a.org_id=p.org_id AND a.payment_id=p.id
    LEFT JOIN app.b010_payment_confirmations c ON c.org_id=p.org_id AND c.payment_id=p.id
    LEFT JOIN app.b010_lease_collectors lc ON lc.org_id=p.org_id AND lc.lease_id=p.lease_id
    CROSS JOIN bounds b
   WHERE p.org_id=$1 AND p.status IN ('confirmed','reversed')
     AND p.paid_on>=b.first_month AND p.paid_on<b.until_month
), advances AS MATERIALIZED (
  SELECT e.id,e.property_id,e.currency,e.incurred_on,e.amount_minor,e.category,e.utility_run_id,
         (${STATEMENT_EXPENSE_SQL}) AS included,
         CASE WHEN e.status='void' THEN e.updated_at ELSE greatest(e.created_at,e.approved_at) END AS changed_at
    FROM public.expenses e CROSS JOIN bounds b
   WHERE e.org_id=$1 AND e.bill_to='owner' AND e.status IN ('approved','posted','void')
     AND e.incurred_on>=b.first_month AND e.incurred_on<b.until_month
), transfers AS (
  -- The calculator uses recipient and currency, with no property filter.
  SELECT e.contact_id AS owner,t.currency,date_trunc('month',t.effective_date)::date AS period,
         jsonb_agg(jsonb_build_array(t.id,e.amount_minor::text) ORDER BY t.id,e.id) AS inputs,
         sum(e.amount_minor) AS total,max(t.created_at) AS changed_at
    FROM public.ledger_transactions t JOIN public.ledger_entries e ON e.org_id=t.org_id AND e.transaction_id=t.id
    CROSS JOIN bounds b
   WHERE t.org_id=$1 AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal')
     AND e.currency=t.currency AND e.account='owner_payable' AND e.contact_id IS NOT NULL
     AND t.effective_date>=b.first_month AND t.effective_date<b.until_month
   GROUP BY 1,2,3
), property_months AS (
  SELECT property_id,currency,date_trunc('month',paid_on)::date AS period FROM receipts
  UNION SELECT property_id,currency,date_trunc('month',incurred_on)::date FROM advances
), scopes AS MATERIALIZED (
  -- Deduplicate overlapping terms before joining any sources. Retain the
  -- calculator's wider scope solely to identify mismatches and refusals.
  SELECT h.owner,m.property_id,m.currency,m.period,
         bool_or(h.effective_from<m.period+interval '1 month'
           AND (h.effective_to IS NULL OR h.effective_to>m.period)) AS held
    FROM property_months m JOIN holdings h USING (property_id,currency)
   WHERE h.effective_to IS NULL OR h.effective_to>=m.period
   GROUP BY 1,2,3,4
), ranges AS (
  -- statementAllocations: include earlier confirmed allocations on these
  -- invoices, even before the first statement. Window before joining lines.
  SELECT a.id,a.invoice_id,a.payment_id,a.amount_minor,a.created_at,
         coalesce(sum(a.amount_minor) FILTER (WHERE NOT p.is_deposit) OVER (
           PARTITION BY a.invoice_id ORDER BY p.paid_on,p.confirmed_at ASC NULLS LAST,p.id,a.id
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)::text AS prior_minor
    FROM public.payment_allocations a
    JOIN public.invoices i ON i.org_id=$1 AND i.id=a.invoice_id
    JOIN public.payments p ON p.org_id=$1 AND p.id=a.payment_id AND p.status='confirmed'
      AND p.lease_id=i.lease_id AND p.currency=i.currency
   WHERE a.org_id=$1 AND a.invoice_id IN (SELECT x.invoice_id FROM public.payment_allocations x
      JOIN receipts r ON r.id=x.payment_id WHERE x.org_id=$1 AND r.status='confirmed')
), charges AS (
  SELECT invoice_id,jsonb_agg(jsonb_build_array(charge_type,amount_minor::text,
           charge_type='credit' AND description LIKE '沖銷電費%') ORDER BY line_no,id) AS lines,
         bool_or(charge_type='deposit_refund' AND amount_minor>0) AS unsupported
    FROM public.invoice_lines WHERE org_id=$1 AND invoice_id IN (SELECT invoice_id FROM ranges)
   GROUP BY invoice_id
), allocated AS (
  SELECT h.owner,h.currency,h.period,bool_or(c.unsupported) AS unsupported,
         jsonb_object_agg(a.id,jsonb_build_array(p.id,a.invoice_id,a.amount_minor::text,
           CASE WHEN NOT p.is_deposit THEN a.prior_minor END,
           CASE WHEN p.is_deposit THEN '[]'::jsonb ELSE coalesce(c.lines,'[]') END))
           FILTER (WHERE h.held) AS inputs,
         max(a.created_at) FILTER (WHERE h.held) AS changed_at
    FROM ranges a JOIN receipts p ON p.id=a.payment_id LEFT JOIN charges c ON c.invoice_id=a.invoice_id
    JOIN scopes h ON h.property_id=p.property_id AND h.currency=p.currency AND h.period=date_trunc('month',p.paid_on)::date
   GROUP BY 1,2,3
), paid AS (
  SELECT h.owner,h.currency,h.period,
         jsonb_object_agg(p.id,jsonb_build_array(p.property_id,p.paid_on,p.amount_minor::text,p.is_deposit,p.collector))
           FILTER (WHERE h.held AND p.status='confirmed') AS inputs,
         bool_or(NOT h.held AND p.status='confirmed') AS outside,
         max(p.changed_at) FILTER (WHERE h.held) AS changed_at
    FROM receipts p JOIN scopes h ON h.property_id=p.property_id AND h.currency=p.currency
      AND h.period=date_trunc('month',p.paid_on)::date
   GROUP BY 1,2,3
), costs AS (
  SELECT h.owner,h.currency,h.period,
         jsonb_object_agg(e.id,jsonb_build_array(e.property_id,e.incurred_on,e.amount_minor::text,e.category='utility',
           e.utility_run_id)) FILTER (WHERE h.held AND e.included) AS inputs,
         bool_or(NOT h.held AND e.included) AS outside,
         max(e.changed_at) FILTER (WHERE h.held) AS changed_at
    FROM advances e JOIN scopes h ON h.property_id=e.property_id AND h.currency=e.currency
      AND h.period=date_trunc('month',e.incurred_on)::date
   GROUP BY 1,2,3
), targets AS (
  SELECT po.owner,po.currency,$2::date AS period FROM holdings po JOIN public.contacts c ON c.id=po.owner AND c.org_id=$1
   WHERE c.is_owner AND c.archived_at IS NULL AND ${STATEMENT_MONTH_OVERLAP}
  UNION SELECT owner,currency,date_trunc('month',period_start)::date FROM reports WHERE status='issued' OR period_start=$2
  UNION SELECT owner,currency,period FROM paid WHERE inputs IS NOT NULL OR outside
  UNION SELECT owner,currency,period FROM costs WHERE inputs IS NOT NULL OR outside
  UNION SELECT owner,currency,period FROM transfers
), eligibility AS (
  SELECT t.owner,t.currency,t.period,count(DISTINCT h.currency)>1 AS mixed,
         bool_or(h.currency=t.currency AND h.effective_from<t.period+interval '1 month'
           AND (h.effective_to IS NULL OR h.effective_to>t.period)) IS TRUE AS eligible,
         array_agg(h.property_id) AS properties
    FROM targets t LEFT JOIN holdings h ON h.owner=t.owner AND (h.effective_to IS NULL OR h.effective_to>=t.period)
   GROUP BY 1,2,3
), partials AS (
  SELECT DISTINCT owner,currency,date_trunc('month',period_start)::date AS period FROM reports
   WHERE extract(day FROM period_start)<>1 OR period_end<>(period_start+interval '1 month')::date-1
), closing_dates AS (
  -- The writer breaks ties on id. Each closing is the predecessor only
  -- until the next issued period ends, including partial periods.
  SELECT DISTINCT ON (owner,currency,period_end) owner,currency,period_end,id,closing
    FROM reports WHERE status='issued' ORDER BY owner,currency,period_end,id DESC
), predecessors AS (
  SELECT *,lead(period_end) OVER (PARTITION BY owner,currency ORDER BY period_end) AS next_end
    FROM closing_dates
), facts AS MATERIALIZED (
  SELECT t.owner,t.currency,t.period,t.mixed,t.eligible,c.display_name AS name,c.is_owner AND c.archived_at IS NULL AS active,
         s.id,s.version_id,s.status,s.saved,s.cutoff,s.payouts_minor,s.opening,prev.id AS prior_id,prev.closing AS prior_closing,
         -- Preserve the original MGT-26 current opening gate only for
         -- mandates present in that checklist, even without the new opt-in.
         t.period=$2 AND EXISTS (
           SELECT 1 FROM public.management_agreements ma JOIN holdings h ON h.owner=ma.owner_contact_id
            AND (ma.property_id IS NULL OR ma.property_id=h.property_id)
           WHERE ma.org_id=$1 AND h.owner=t.owner AND h.currency=t.currency
             AND greatest(ma.effective_from,h.effective_from,t.period)
               < least(ma.effective_to,h.effective_to,(t.period+interval '1 month')::date)
         ) AS mandated,
         coalesce(s.saved->'fee_rule',s.fee_rule_snapshot) AS old_rule,fee.terms,
         x.owner IS NOT NULL AS partial,a.unsupported,
         p.outside IS TRUE OR e.outside IS TRUE AS outside,
         t.period<$2 AND (s.status IS DISTINCT FROM 'issued' OR s.period_end<>(t.period+interval '1 month')::date-1)
           AND (p.inputs IS NOT NULL OR e.inputs IS NOT NULL OR tr.inputs IS NOT NULL) AS gap,
         coalesce(p.inputs,'{}') AS payments,coalesce(e.inputs,'{}') AS expenses,
         coalesce(a.inputs,'{}') AS allocations,coalesce(tr.inputs,'[]') AS payouts,
         coalesce(tr.total,0) AS payout_total,
         greatest(p.changed_at,e.changed_at,a.changed_at,tr.changed_at,
           CASE WHEN s.saved IS NULL AND s.fee_rule_snapshot IS NULL THEN fee.changed_at END) AS last_change
    FROM eligibility t JOIN public.contacts c ON c.id=t.owner AND c.org_id=$1
    LEFT JOIN reports s ON s.owner=t.owner AND s.currency=t.currency AND s.period_start=t.period
    LEFT JOIN partials x ON x.owner=t.owner AND x.currency=t.currency AND x.period=t.period
    LEFT JOIN paid p ON p.owner=t.owner AND p.currency=t.currency AND p.period=t.period
    LEFT JOIN costs e ON e.owner=t.owner AND e.currency=t.currency AND e.period=t.period
    LEFT JOIN allocated a ON a.owner=t.owner AND a.currency=t.currency AND a.period=t.period
    LEFT JOIN transfers tr ON tr.owner=t.owner AND tr.currency=t.currency AND tr.period=t.period
    LEFT JOIN predecessors prev ON prev.owner=t.owner AND prev.currency=t.currency AND prev.period_end<t.period
      AND (prev.next_end IS NULL OR prev.next_end>=t.period)
    LEFT JOIN LATERAL (
      SELECT CASE WHEN fr.kind<>'per_usage' THEN jsonb_build_array(
               fr.kind,fr.hybrid_mode,CASE WHEN fr.kind<>'fixed' THEN fr.percent_bp END,
               CASE WHEN fr.kind<>'percent' AND fr.hybrid_mode IS DISTINCT FROM 'percent_with_minimum' THEN fr.fixed_amount_minor::text END,
               CASE WHEN fr.hybrid_mode='percent_with_minimum' THEN fr.minimum_minor::text END) END AS terms,
             greatest(ma.created_at,fr.updated_at) AS changed_at
        FROM public.management_agreements ma JOIN public.fee_rules fr ON fr.org_id=$1 AND fr.id=ma.fee_rule_id
       WHERE ma.org_id=$1 AND ma.owner_contact_id=t.owner AND (ma.property_id IS NULL OR ma.property_id=ANY(t.properties))
         AND ma.effective_from<(t.period+interval '1 month') AND (ma.effective_to IS NULL OR ma.effective_to>=(t.period+interval '1 month'))
       ORDER BY ma.property_id NULLS LAST LIMIT 1
    ) fee ON true
), compared AS MATERIALIZED (
  SELECT f.*,
         CASE WHEN status='issued' THEN
           CASE WHEN saved->'money_inputs' ? 'allocations' THEN
             saved->'money_inputs' IS DISTINCT FROM jsonb_build_object('payments',payments,'expenses',expenses,
               'allocations',allocations,'transfers',payouts,'fee',terms)
           ELSE
             -- Previous details already saved transfers, fee terms and
             -- attributed receipts. Compare only fields known to that format.
             CASE WHEN saved IS NULL THEN payout_total<>payouts_minor
               ELSE payouts IS DISTINCT FROM coalesce((SELECT jsonb_agg(jsonb_build_array(t->>'transaction_id',t->>'amount') ORDER BY n)
                 FROM jsonb_array_elements(saved->'transfers') WITH ORDINALITY AS rows(t,n)),'[]') END
             OR CASE WHEN old_rule->>'kind'<>'per_usage' THEN
                  terms IS DISTINCT FROM jsonb_build_array(old_rule->>'kind',old_rule->>'hybrid_mode',
                    CASE WHEN old_rule->>'kind'<>'fixed' THEN old_rule->'percent_bp' END,
                    CASE WHEN old_rule->>'kind'<>'percent' AND old_rule->>'hybrid_mode' IS DISTINCT FROM 'percent_with_minimum'
                      THEN old_rule->>'fixed_amount_minor' END,
                    CASE WHEN old_rule->>'hybrid_mode'='percent_with_minimum' THEN old_rule->>'minimum_minor' END)
                ELSE (saved ? 'fee_rule' OR old_rule ? 'calculation_policy') AND terms IS NOT NULL END
             OR CASE WHEN saved ? 'money_inputs' THEN
               payments IS DISTINCT FROM saved#>'{money_inputs,payments}'
               OR expenses IS DISTINCT FROM coalesce((SELECT jsonb_object_agg(k,jsonb_build_array(
                 val->0,val->1,val->2,val->>4='utility',val->8))
                 FROM jsonb_each(saved#>'{money_inputs,expenses}') AS old(k,val)),'{}')
             ELSE
               last_change>cutoff OR EXISTS (
                 SELECT 1 FROM jsonb_array_elements(saved->'deposits') r
                  WHERE payments->(r->>'payment_id')->>2 IS DISTINCT FROM r->>'amount'
                 UNION ALL SELECT 1 FROM jsonb_array_elements(saved->'lines') l
                  WHERE l->>'line_type'='expense' AND NOT expenses ? (l->>'expense_id')
                 UNION ALL SELECT 1 FROM jsonb_object_keys(expenses) k
                  WHERE saved IS NOT NULL AND NOT (saved->'lines' @> jsonb_build_array(jsonb_build_object('expense_id',k)))
                 UNION ALL SELECT 1 FROM app.owner_statement_offsets o
                  WHERE o.org_id=$1 AND o.statement_id=f.id AND o.version_id IS NOT DISTINCT FROM f.version_id
                    AND o.expense_id IS NOT NULL AND expenses->o.expense_id::text->>2 IS DISTINCT FROM o.assessed_minor::text
               )
             END
             OR (saved IS NOT NULL AND (
               (SELECT count(*) FROM jsonb_object_keys(allocations)) <> jsonb_array_length(saved->'receipts')
               OR EXISTS (SELECT 1 FROM jsonb_array_elements(saved->'receipts') r
                 WHERE payments->(r->>'payment_id')->>4 IS DISTINCT FROM r->>'collector'
                    OR allocations->(r->>'allocation_id')->>0 IS DISTINCT FROM r->>'payment_id'
                    OR allocations->(r->>'allocation_id')->>1 IS DISTINCT FROM r->>'invoice_id'
                    OR allocations->(r->>'allocation_id')->>2 IS DISTINCT FROM r->>'allocated')
             ))
           END
         END AS changed
    FROM facts f
), candidates AS MATERIALIZED (
  -- The expensive document gateway is needed only for the roster and
  -- suspected problems. No per-owner or per-month round trip.
  SELECT owner,currency,period,name,active,mixed,eligible,id,version_id,status,prior_id,partial,unsupported,outside,gap,changed,mandated
    FROM compared
   WHERE period=$2 OR gap OR outside OR partial OR changed
     OR (status='issued' AND (opening<>coalesce(prior_closing,'0') OR (version_id IS NOT NULL AND saved IS NULL)))
), documents AS MATERIALIZED (
  SELECT id,app.statement_document(id,'staff',$3,'list') AS doc FROM (
    SELECT id FROM candidates WHERE id IS NOT NULL
    UNION SELECT prior_id FROM candidates WHERE prior_id IS NOT NULL
  ) needed
), findings AS (
  SELECT q.owner,q.name,q.currency,to_char(q.period,'YYYY-MM') AS month,q.id,gap,active,mixed,eligible,partial,
         unsupported IS TRUE AS unsupported,changed IS TRUE AS changed,outside,mandated,period=$2 AS "current",
         status='issued' AS issued,d.doc->>'versionNo' IS NOT NULL AND d.doc->>'opening' IS NOT NULL AS readable,
         q.version_id IS NOT NULL AS corrected,
         prior_id IS NULL OR prev.doc->>'closing' IS NOT NULL AS "priorReadable",
         d.doc->>'opening'<>CASE WHEN prior_id IS NULL THEN '0' ELSE prev.doc->>'closing' END AS opening,
         CASE WHEN period=$2 AND flags.delivery AND flags.ledger AND q.id IS NOT NULL AND status='issued'
           THEN (SELECT result IN ('accepted','delivered') FROM app.b014_delivery_events_for(q.id)
                  WHERE version_id IS NOT DISTINCT FROM q.version_id ORDER BY created_at DESC,id ASC LIMIT 1)
         END AS delivered
    FROM candidates q CROSS JOIN flags
    LEFT JOIN documents d ON d.id=q.id LEFT JOIN documents prev ON prev.id=q.prior_id
)
SELECT g.admitted,
       EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id=g.live_id AND m.status='active'
         AND m.role IN ('admin','accountant')
         AND app.b017_effective(g.live_id,m.user_id) @> ARRAY['stmt.view','stmt.generate']) AS writer,
       NOT EXISTS (SELECT 1 FROM unnest(ARRAY['app.owner_statement_details','app.b014_statement_versions',
         'app.owner_statement_offsets','public.management_agreements','public.fee_rules',
         'app.b010_payment_confirmations','app.b010_lease_collectors','app.m176_payment_attributions',
         'public.payment_allocations','public.invoices','public.invoice_lines',
         'public.org_members','public.owner_statements','public.property_owners','public.properties','public.contacts','public.leases',
         'public.payments','public.expenses','public.ledger_transactions','public.ledger_entries','public.platform_settings'
       ]::regclass[]) t WHERE row_security_active(t))
       AND NOT EXISTS (SELECT FROM documents WHERE doc IS NULL) AS complete,
       flags.ledger,flags.delivery,
       CASE WHEN g.admitted THEN coalesce((SELECT jsonb_agg(f ORDER BY month,owner,currency) FROM findings f),'[]') END AS rows
  FROM gate g CROSS JOIN flags`;

// A warning can still have a working action. Only strict opt-in turns a
// repairable money issue into a blocker. Delivery keeps its own MGT-26 gate.
export function reportIssues(result: Result) {
  if (!result.admitted) throw new FlowError("errors.forbidden");
  if (!result.complete || typeof result.writer !== "boolean" || !Array.isArray(result.rows)) throw new FlowError("errors.monthCloseRetry");
  const ledger = result.ledger === true;
  const delivery = ledger && result.delivery === true;
  const issues: ReportIssue[] = [];
  const first = new Set<string>();
  // SQL orders by calendar month. Only a working repair claims the first slot.
  for (const row of result.rows) {
    const { owner, name, currency, month, id } = row;
    const target = { owner, name, currency, month, id };
    const reason = row.mixed ? "currency" : !result.writer || row.unsupported || !row.eligible || row.partial || !row.priorReadable ? "unavailable" : undefined;
    const deliveryDue = row.current && delivery;
    if (row.outside) issues.push({ ...target, kind: "ownership", action: null, blocking: false });
    if (row.gap || !row.issued) {
      if (row.gap || row.partial || (row.current && (delivery || row.mixed))) {
        const warning = reason ?? (id || !row.active ? "unavailable" : undefined);
        if (row.gap && !warning) {
          const key = owner + currency + "gap";
          if (first.has(key)) continue;
          first.add(key);
        }
        issues.push({ ...target, kind: row.gap ? "gap" : "prepare", action: warning ? null : "generate",
          blocking: !warning && (row.gap ? result.blocking === true : deliveryDue), reason: warning });
      }
      continue;
    }
    if (row.mixed && row.current && row.readable && row.priorReadable && !row.changed && !row.opening && !row.partial) {
      issues.push({ ...target, kind: "currency", action: null, blocking: false });
      continue;
    }
    if (!row.readable || !row.priorReadable || row.changed || row.opening || row.partial) {
      const kind = !row.readable ? "unavailable" : row.changed ? "changed" : row.opening ? "opening" : "unavailable";
      const repair = ledger && !reason && (row.readable || row.corrected);
      const key = owner + currency + "opening";
      if (kind !== "opening" || !repair || !first.has(key) || (deliveryDue && row.mandated && result.blocking !== true)) {
        const blocking = repair && (result.blocking === true || (deliveryDue && row.mandated && row.opening));
        issues.push({ ...target, kind, action: repair ? "correct" : null, reason, blocking,
          redeliver: kind === "opening" && delivery && repair });
        if (kind === "opening" && repair) first.add(key);
        if (blocking || !repair) continue;
      }
    }
    if (deliveryDue && !row.delivered) {
      issues.push({ ...target, kind: "deliver", action: result.writer ? "deliver" : null, blocking: result.writer });
    }
  }
  return { delivery, issues };
}

// A missing, unreadable or contended opt-in cannot impose a new gate.
// The write already holds the organization lock. Keep the platform row
// stable until commit, independently of the mandatory delivery checks.
async function moneyBlockingOn(client: Client, org: string, writing: boolean) {
  await client.query("SAVEPOINT money_switch");
  try {
    if (writing) {
      const lock = await asService(client, () => client.query(
        "SELECT 1 FROM public.platform_settings WHERE key='statement_money_check' FOR SHARE NOWAIT"));
      if (!lock.rowCount) return false;
    }
    return await ownerNetLedgerEnabled(client,org,"statement_money_check");
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT money_switch");
    return false;
  } finally {
    await client.query("RELEASE SAVEPOINT money_switch");
  }
}

// Like statement-opening, only the connection owner can compare the private
// detail. Both callers already enforce effective stmt.view. Re-admit in the
// fixed query, return only issue metadata, and never elevate outside a tx.
// Both callers roll back their check savepoint on SQL failure.
export async function statementMoneyOn(client: Client, s: Session, month: string, writing = false) {
  if (writing) {
    await assertCustomAuthorityOn(client, s, "stmt.view");
    return compareMoney(client, s, month, true);
  }
  return withEffectiveReadAuthority(client, s, "stmt.view", () => compareMoney(client, s, month));
}

async function compareMoney(client: Client, s: Session, month: string, writing = false) {
  assertPerm(s, "stmt.view");
  if (s.kind !== "staff" || s.needsSandbox || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new FlowError("errors.forbidden");
  const auth = await client.query(`SELECT 1 WHERE current_user='authenticated'
    AND current_setting('app.active_org_id',true)=$1::uuid::text
    AND app.has_role($1,'{admin,manager,accountant}'::public.org_role[])`, [s.orgId]);
  if (auth.rowCount !== 1) throw new FlowError("errors.forbidden");
  const blocking = await moneyBlockingOn(client,s.orgId,writing);
  await client.query("SAVEPOINT statement_money_role");
  await client.query("SET LOCAL ROLE NONE");
  const { rows: [result] } = await client.query<Result>(SQL,
    [s.orgId, month + "-01", s.sessionId, s.userId, s.environment, s.liveOrgId]);
  await client.query("SET LOCAL ROLE authenticated");
  await client.query("RELEASE SAVEPOINT statement_money_role");
  if (!result) throw new FlowError("errors.monthCloseRetry");
  return reportIssues({ ...result, blocking });
}
