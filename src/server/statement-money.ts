import type { Client } from "pg";
import { assertCustomAuthorityOn, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { FlowError } from "./errors";
import { STATEMENT_EXPENSE_SQL } from "./expenses";
import { assertPerm } from "./perms";
import { STATEMENT_COLLECTOR_SQL } from "./statement-opening";
import type { Session } from "./types";

type Target = { owner: string; name: string; currency: string; month: string; id: string | null };
export type ReportIssue = Target & {
  kind: "gap" | "changed" | "opening" | "unavailable" | "prepare" | "deliver";
  action: "generate" | "correct" | "deliver" | null;
  reason?: "currency" | "unavailable";
  redeliver?: boolean;
};

type Candidate = Target & {
  unsupported: boolean; gap: boolean; active: boolean; mixed: boolean; eligible: boolean; partial: boolean;
  issued: boolean; readable: boolean; corrected: boolean; priorReadable: boolean;
  changed: boolean; opening: boolean; delivered: boolean;
};
type Result = { admitted: boolean; complete: boolean; writer: boolean; ledger: boolean | null; delivery: boolean | null; rows: Candidate[] };

// Same pending population as statementRoster. A change of ownership during
// the month qualifies both tenures, without prorating the calculation.
export const STATEMENT_MONTH_OVERLAP = `po.effective_from < $2::date + interval '1 month'
  AND (po.effective_to IS NULL OR po.effective_to > $2::date)`;

// MGT-182-AC6/8/9. One statement per page, never one calculation per owner.
// Use the list's half-open ownership overlap for missed months. Eligibility
// independently models the existing writer (which also sees future holdings
// and end == start), so we never offer a preview that will reject its currency.
const SQL = `WITH gate AS MATERIALIZED (
  SELECT o.id, o.feature_flags,coalesce(o.live_org_id,o.id) AS live_id,
         app.has_role(o.id,'{admin,manager,accountant}'::public.org_role[])
         AND 'stmt.view'=ANY(app.b017_effective(coalesce(o.live_org_id,o.id),auth.uid()))
         AND EXISTS (SELECT 1 FROM public.auth_sessions a WHERE a.id=$3 AND a.user_id=auth.uid()
                       AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()) AS admitted
    FROM public.organizations o
   WHERE o.id=$1 AND o.id::text=current_setting('app.active_org_id',true)
     AND o.environment::text=current_setting('app.env',true) AND o.environment::text=$5
     AND coalesce(o.live_org_id,o.id)=$6 AND auth.uid()=$4
), flags AS (
  SELECT f.key, CASE WHEN jsonb_typeof(g.feature_flags)='object'
    AND (NOT (g.feature_flags ? f.key) OR jsonb_typeof(g.feature_flags->f.key)='boolean')
    AND (f.value->'enabled'='false'::jsonb OR
        (f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
         AND NOT EXISTS (SELECT FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(f.value->'allowed_org_ids')='array' THEN f.value->'allowed_org_ids' ELSE '[]' END
         ) item WHERE jsonb_typeof(item)<>'string'
             OR (item #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')))
    THEN app.b014_flag_on(g.id,f.key) END AS enabled
  FROM gate g CROSS JOIN public.platform_settings f
  WHERE f.key IN ('owner_net_ledger','monthly_report_delivery')
), holdings AS MATERIALIZED (
  SELECT po.owner_contact_id AS owner, po.property_id, p.currency, po.effective_from, po.effective_to
    FROM public.property_owners po JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
   WHERE po.org_id=$1
), reports AS MATERIALIZED (
  SELECT s.id, s.owner_contact_id AS owner, s.currency, s.period_start, s.period_end, s.status, s.issued_at,
         s.opening_balance_minor,s.closing_balance_minor
    FROM public.owner_statements s
   WHERE s.org_id=$1 AND s.status<>'void' AND s.period_start < $2::date + interval '1 month'
), roster AS (
  SELECT po.owner,po.currency FROM holdings po JOIN public.contacts c ON c.id=po.owner AND c.org_id=$1
   WHERE c.is_owner AND c.archived_at IS NULL AND ${STATEMENT_MONTH_OVERLAP}
  UNION
  SELECT owner,currency FROM reports WHERE period_start=$2::date
), boundary AS (
  SELECT date_trunc('month',min(period_start))::date AS first_month FROM reports WHERE status='issued'
), earlier AS (
  SELECT l.property_id,p.currency,p.paid_on AS day,NULL::uuid AS recipient
    FROM public.payments p JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
   WHERE p.org_id=$1 AND p.status='confirmed' AND p.paid_on >= (SELECT first_month FROM boundary) AND p.paid_on<$2
  UNION ALL
  SELECT property_id,currency,incurred_on,NULL::uuid FROM public.expenses WHERE org_id=$1 AND ${STATEMENT_EXPENSE_SQL}
     AND incurred_on >= (SELECT first_month FROM boundary) AND incurred_on<$2
  UNION ALL
  SELECT e.property_id,t.currency,t.effective_date,e.contact_id
    FROM public.ledger_transactions t JOIN public.ledger_entries e ON e.org_id=t.org_id AND e.transaction_id=t.id
   WHERE t.org_id=$1 AND t.source_table='b014_owner_transfer_v1' AND t.kind IN ('owner_payout','reversal')
     AND e.currency=t.currency AND e.account='owner_payable' AND e.contact_id IS NOT NULL
     AND t.effective_date >= (SELECT first_month FROM boundary) AND t.effective_date<$2
), money_months AS (
  SELECT DISTINCT h.owner,h.currency,date_trunc('month',e.day)::date AS period
    FROM earlier e JOIN holdings h ON h.property_id=e.property_id AND h.currency=e.currency
    JOIN roster r ON r.owner=h.owner AND r.currency=h.currency
   WHERE (e.recipient IS NULL OR h.owner=e.recipient)
     AND h.effective_from < date_trunc('month',e.day) + interval '1 month'
     AND (h.effective_to IS NULL OR h.effective_to > date_trunc('month',e.day))
), gaps AS (
  SELECT m.owner,m.currency,min(m.period) AS period FROM money_months m
   WHERE NOT EXISTS (SELECT 1 FROM reports s WHERE s.owner=m.owner AND s.currency=m.currency
      AND s.period_start=m.period AND s.period_end=(m.period + interval '1 month')::date-1 AND s.status='issued')
   GROUP BY m.owner,m.currency
), chain AS (
  -- A backfill can change an intervening opening. Compare exact amounts,
  -- then authenticate only the first broken pair per owner/currency below.
  SELECT s.owner,s.currency,s.period_start,
         coalesce(v.snapshot->>'opening_minor',s.opening_balance_minor::text) AS opening,
         lag(coalesce(v.closing_minor,s.closing_balance_minor)::text)
           OVER (PARTITION BY s.owner,s.currency ORDER BY s.period_start) AS prior_closing
    FROM reports s JOIN roster r USING(owner,currency)
    LEFT JOIN LATERAL (
      SELECT snapshot,closing_minor FROM app.b014_statement_versions
       WHERE org_id=$1 AND statement_id=s.id ORDER BY version_no DESC LIMIT 1
    ) v ON true
   WHERE s.status='issued' AND s.period_start<$2 AND extract(day FROM s.period_start)=1
     AND s.period_end=(s.period_start + interval '1 month')::date-1
), targets AS (
  SELECT owner,currency,$2::date AS period,false AS gap FROM roster
  UNION ALL SELECT owner,currency,period,true FROM gaps
  UNION ALL SELECT owner,currency,min(period_start),false FROM chain
    WHERE opening<>prior_closing GROUP BY owner,currency
), unsupported AS (
  -- attributeAllocation rejects a positive deposit_refund, including on
  -- an otherwise valid invoice. Apply the writer's property scope here.
  SELECT DISTINCT t.owner,t.currency,t.period FROM targets t
    JOIN holdings h ON h.owner=t.owner AND (h.effective_to IS NULL OR h.effective_to>=t.period)
    JOIN public.leases l ON l.org_id=$1 AND l.property_id=h.property_id
    JOIN public.payments p ON p.org_id=l.org_id AND p.lease_id=l.id AND p.currency=t.currency
      AND p.status='confirmed' AND p.paid_on>=t.period AND p.paid_on<t.period + interval '1 month'
    JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
    JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id AND i.lease_id=l.id AND i.currency=p.currency
    JOIN public.invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id
   WHERE il.charge_type='deposit_refund' AND il.amount_minor>0
), documents AS MATERIALIZED (
  SELECT t.*,u.owner IS NOT NULL AS unsupported,c.display_name AS name,c.is_owner AND c.archived_at IS NULL AS active,
         s.id,s.status,s.issued_at,prev.id AS prior_id,
         CASE WHEN s.id IS NOT NULL THEN app.statement_document(s.id,'staff',$3,'list') END AS doc,
         CASE WHEN prev.id IS NOT NULL THEN app.statement_document(prev.id,'staff',$3,'list') END AS prior,
         s.period_end IS DISTINCT FROM (t.period + interval '1 month')::date-1 AND s.id IS NOT NULL
           OR EXISTS (SELECT 1 FROM reports x WHERE x.owner=t.owner AND x.currency=t.currency
             AND x.period_start>t.period AND x.period_start<t.period + interval '1 month') AS partial
    FROM targets t JOIN public.contacts c ON c.id=t.owner AND c.org_id=$1
    LEFT JOIN unsupported u ON u.owner=t.owner AND u.currency=t.currency AND u.period=t.period
    LEFT JOIN reports s ON s.owner=t.owner AND s.currency=t.currency AND s.period_start=t.period
    LEFT JOIN LATERAL (
      SELECT id FROM public.owner_statements WHERE org_id=$1 AND owner_contact_id=t.owner AND currency=t.currency
         AND status='issued' AND period_end<t.period ORDER BY period_end DESC,id DESC LIMIT 1
    ) prev ON true
), properties AS (
  SELECT DISTINCT owner,property_id,currency FROM holdings po WHERE ${STATEMENT_MONTH_OVERLAP}
), receipts AS (
  SELECT h.owner,h.currency,p.id,l.property_id,p.paid_on,p.amount_minor,p.is_deposit,p.status,p.confirmed_at,p.updated_at,
         ${STATEMENT_COLLECTOR_SQL} AS collector
    FROM public.payments p JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
    JOIN properties h ON h.property_id=l.property_id AND h.currency=p.currency
    LEFT JOIN app.m176_payment_attributions a ON a.org_id=p.org_id AND a.payment_id=p.id
    LEFT JOIN app.b010_payment_confirmations c ON c.org_id=p.org_id AND c.payment_id=p.id
    LEFT JOIN app.b010_lease_collectors lc ON lc.org_id=p.org_id AND lc.lease_id=p.lease_id
   WHERE p.org_id=$1 AND p.status IN ('confirmed','reversed')
     AND p.paid_on >= $2 AND p.paid_on < $2::date + interval '1 month'
), paid AS (
  SELECT owner,currency,jsonb_object_agg(id,jsonb_build_array(property_id,paid_on,amount_minor::text,is_deposit,collector))
           FILTER (WHERE status='confirmed') AS inputs,
         max(CASE WHEN status='confirmed' THEN confirmed_at ELSE updated_at END) AS last_change
    FROM receipts GROUP BY owner,currency
), charges AS (
  SELECT h.owner,h.currency,
         jsonb_object_agg(e.id,jsonb_build_array(e.property_id,e.incurred_on,e.amount_minor::text,e.status,e.category,
           e.description,e.receipt_file_id,e.ticket_id,e.utility_run_id)) FILTER (WHERE ${STATEMENT_EXPENSE_SQL}) AS inputs,
         max(greatest(e.updated_at,e.approved_at)) AS last_change
    FROM public.expenses e JOIN properties h ON h.property_id=e.property_id AND h.currency=e.currency
   WHERE e.org_id=$1 AND e.incurred_on >= $2 AND e.incurred_on < $2::date + interval '1 month'
     AND e.bill_to='owner' AND e.status IN ('approved','posted','void')
   GROUP BY h.owner,h.currency
), compared AS (
  SELECT d.*,v.id AS version_id,detail.detail AS saved,coalesce(v.created_at,d.issued_at) AS cutoff,
         coalesce(p.inputs,'{}'::jsonb) AS payments,coalesce(e.inputs,'{}'::jsonb) AS expenses,
         greatest(p.last_change,e.last_change) AS last_change,
         (SELECT count(DISTINCT h.currency)>1 FROM holdings h WHERE h.owner=d.owner
           AND (h.effective_to IS NULL OR h.effective_to>=d.period)) AS mixed,
         EXISTS (SELECT 1 FROM holdings h WHERE h.owner=d.owner AND h.currency=d.currency
           AND h.effective_from<d.period + interval '1 month'
           AND (h.effective_to IS NULL OR h.effective_to>d.period)) AS eligible
    FROM documents d
    LEFT JOIN app.b014_statement_versions v ON v.org_id=$1 AND v.statement_id=d.id AND v.id=(d.doc->>'versionId')::uuid
    LEFT JOIN app.owner_statement_details detail ON detail.org_id=$1 AND detail.statement_id=d.id
      AND detail.version_id IS NOT DISTINCT FROM v.id AND d.doc->>'versionNo' IS NOT NULL
    LEFT JOIN paid p ON p.owner=d.owner AND p.currency=d.currency
    LEFT JOIN charges e ON e.owner=d.owner AND e.currency=d.currency
), findings AS (
  SELECT owner,name,currency,to_char(period,'YYYY-MM') AS month,id,gap,active,mixed,eligible,partial,unsupported,
         status='issued' AS issued,doc->>'versionNo' IS NOT NULL AND doc->>'opening' IS NOT NULL AS readable,
         EXISTS (SELECT 1 FROM app.b014_statement_versions b WHERE b.org_id=$1 AND b.statement_id=q.id) AS corrected,
         prior_id IS NULL OR prior->>'closing' IS NOT NULL AS "priorReadable",
         prior_id IS NOT NULL AND doc->>'opening'<>prior->>'closing' AS opening,
         CASE WHEN period=$2 AND status='issued' THEN
           CASE WHEN saved ? 'money_inputs' THEN
             saved->'money_inputs' IS DISTINCT FROM jsonb_build_object('payments',payments,'expenses',expenses)
           ELSE
             -- Legacy details omit unallocated receipts, categories and raw advances.
             -- Retain their recorded identities, supplement with the version cutoff.
             last_change>cutoff OR EXISTS (
               SELECT 1 FROM jsonb_array_elements(saved->'receipts') r
                WHERE payments->(r->>'payment_id')->>4 IS DISTINCT FROM r->>'collector'
               UNION ALL SELECT 1 FROM jsonb_object_keys(payments) k
                WHERE saved IS NOT NULL AND NOT (saved->'receipts' @> jsonb_build_array(jsonb_build_object('payment_id',k)))
                  AND EXISTS (SELECT 1 FROM public.payment_allocations a
                    JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
                    JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id
                   WHERE a.org_id=$1 AND a.payment_id=k::uuid AND i.lease_id=p.lease_id AND i.currency=p.currency)
               UNION ALL SELECT 1 FROM jsonb_array_elements(saved->'deposits') r
                WHERE NOT payments ? (r->>'payment_id')
               UNION ALL SELECT 1 FROM jsonb_array_elements(saved->'lines') l
                WHERE l->>'line_type'='expense' AND NOT expenses ? (l->>'expense_id')
               UNION ALL SELECT 1 FROM jsonb_object_keys(expenses) k
                WHERE saved IS NOT NULL AND NOT (saved->'lines' @> jsonb_build_array(jsonb_build_object('expense_id',k)))
             ) END END AS changed,
         CASE WHEN period=$2 AND (SELECT enabled FROM flags WHERE key='monthly_report_delivery')
                    AND (SELECT enabled FROM flags WHERE key='owner_net_ledger') AND id IS NOT NULL
           THEN (SELECT result IN ('accepted','delivered') FROM app.b014_delivery_events_for(q.id)
                  WHERE version_id IS NOT DISTINCT FROM q.version_id ORDER BY created_at DESC,id ASC LIMIT 1)
         END AS delivered
    FROM compared q
   WHERE period=$2 OR gap OR doc->>'opening'<>prior->>'closing'
     OR doc->>'versionNo' IS NULL OR prior->>'closing' IS NULL
)
SELECT g.admitted,
       -- The close decision is company-wide. A restricted viewer cannot
       -- bypass it if another active staff member can make the repair.
       EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id=g.live_id AND m.status='active'
         AND m.role IN ('admin','accountant')
         AND app.b017_effective(g.live_id,m.user_id) @> ARRAY['stmt.view','stmt.generate']) AS writer,
       NOT EXISTS (SELECT 1 FROM unnest(ARRAY['app.owner_statement_details','app.b014_statement_versions',
         'app.b010_payment_confirmations','app.b010_lease_collectors','app.m176_payment_attributions',
         'public.payment_allocations','public.invoices','public.invoice_lines',
         'public.org_members','public.owner_statements','public.property_owners','public.properties','public.contacts','public.leases',
         'public.payments','public.expenses','public.ledger_transactions','public.ledger_entries','public.platform_settings'
       ]::regclass[]) t WHERE row_security_active(t))
       AND NOT EXISTS (SELECT FROM documents WHERE (id IS NOT NULL AND doc IS NULL)
          OR (prior_id IS NOT NULL AND prior IS NULL)) AS complete,
       (SELECT enabled FROM flags WHERE key='owner_net_ledger') AS ledger,
       (SELECT enabled FROM flags WHERE key='monthly_report_delivery') AS delivery,
       CASE WHEN g.admitted THEN coalesce((SELECT jsonb_agg(f ORDER BY month,owner,currency) FROM findings f),'[]') END AS rows
  FROM gate g`;

// A persistent document refusal is distinct from a failed read. Only the
// former can be a warning. An incomplete correction has an append-only
// recovery form, an unreadable original does not.
export function reportIssues(result: Result) {
  if (!result.admitted) throw new FlowError("errors.forbidden");
  if (!result.complete || typeof result.writer !== "boolean" || typeof result.ledger !== "boolean" || typeof result.delivery !== "boolean"
      || !Array.isArray(result.rows)) throw new FlowError("errors.monthCloseRetry");
  const delivery = result.ledger && result.delivery;
  const issues: ReportIssue[] = [];
  for (const row of result.rows) {
    const { owner, name, currency, month, id } = row;
    const target = { owner, name, currency, month, id };
    const reason = row.mixed ? "currency" : !result.writer || row.unsupported || !row.eligible || row.partial || !row.priorReadable ? "unavailable" : undefined;
    if (row.gap || !row.issued) {
      if (row.gap || delivery) {
        const warning = reason ?? (id || !row.active ? "unavailable" : undefined);
        issues.push({ ...target, kind: row.gap ? "gap" : "prepare", action: warning ? null : "generate", reason: warning });
      }
      continue;
    }
    if (!row.readable || !row.priorReadable || row.changed || row.opening || row.partial) {
      const kind = !row.readable ? "unavailable" : row.changed ? "changed" : row.opening ? "opening" : "unavailable";
      const repair = result.ledger && !reason && (row.readable || row.corrected);
      issues.push({ ...target, kind, action: repair ? "correct" : null, reason,
        redeliver: kind === "opening" && delivery && repair });
    } else if (delivery && !row.delivered) {
      issues.push({ ...target, kind: "deliver", action: result.writer ? "deliver" : null });
    }
  }
  return { delivery, issues };
}

// Like statement-opening, only the connection owner can compare the private
// detail. Both callers already enforce effective stmt.view. Re-admit in the
// fixed query, return only issue metadata, and never elevate outside a tx.
// The close savepoint (or the list transaction) rolls back on SQL failure.
export async function statementMoneyOn(client: Client, s: Session, month: string, writing = false) {
  if (writing) {
    await assertCustomAuthorityOn(client, s, "stmt.view");
    return compareMoney(client, s, month);
  }
  return withEffectiveReadAuthority(client, s, "stmt.view", () => compareMoney(client, s, month));
}

async function compareMoney(client: Client, s: Session, month: string) {
  assertPerm(s, "stmt.view");
  if (s.kind !== "staff" || s.needsSandbox || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new FlowError("errors.forbidden");
  const auth = await client.query(`SELECT 1 WHERE current_user='authenticated'
    AND current_setting('app.active_org_id',true)=$1::uuid::text
    AND app.has_role($1,'{admin,manager,accountant}'::public.org_role[])`, [s.orgId]);
  if (auth.rowCount !== 1) throw new FlowError("errors.forbidden");
  await client.query("SAVEPOINT statement_money_role");
  await client.query("SET LOCAL ROLE NONE");
  const { rows: [result] } = await client.query<Result>(SQL,
    [s.orgId, month + "-01", s.sessionId, s.userId, s.environment, s.liveOrgId]);
  await client.query("SET LOCAL ROLE authenticated");
  await client.query("RELEASE SAVEPOINT statement_money_role");
  if (!result) throw new FlowError("errors.monthCloseRetry");
  return reportIssues(result);
}
