import type { Client } from "pg";
import { one } from "./db";
import { FlowError } from "./errors";
import { paymentMonthDaySql, paymentTurnDaySql } from "./payment-report-month";
import type { SettledFacts } from "./statement-settled";

/** MGT-198-AC8: what the expense should have been, for a report that was not issued before the correction. */
export type CorrectedExpense = { id: string; amount_minor: string; bill_to: string };
/** A difference from an earlier report of this owner. `amount_minor` is what is not settled by hand yet. */
export type CorrectionFact = {
  id: string; /** Counts up: the order they were made in. */ seq: string; correction_id: string; reported_id: string; reported_month: string; property_id: string; category: string;
  description: string | null; incurred_on: string; amount_minor: string;
  /** For the owner's sentences (correction-notes.ts). `difference_minor` is all of it, also what was settled by hand. */
  expense_id: string; was_minor: string; was_bill_to: string; now_minor: string; now_bill_to: string; read_before: boolean; follows: boolean;
  target_minor: string; difference_minor: string; returned_minor: string; returned_by_hand: boolean; property_name: string; unit_label: string; company: string;
  bill_start: string | null; bill_end: string | null; others: Array<{ name: string; amount: string }>;
};

export type PreviousStatementClosing = {
  id: string;
  version: string; // Base row xmin (also retained in the preview fingerprint).
  version_id: string; // B014 revision ID, or "base" for implicit v1.
  closing_balance_minor: string;
};

// Like the original RLS read, check the native authority in the same snapshot
// as the accounting read, including in legacy READ COMMITTED issuance.
const STAFF_SCOPE = `coalesce(
  current_setting('app.active_org_id',true)=$1::uuid::text
  AND app.has_role($1::uuid,'{admin,manager,accountant}'::public.org_role[]),false)`;

// The connection owner must own the accounting tables (or be superuser/BYPASSRLS), as in
// payment-center-events.ts: otherwise their RLS would silently hide rows.
const RLS_BYPASS = `(SELECT bool_and(r.rolname=current_user OR me.rolsuper OR me.rolbypassrls)
    FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner JOIN pg_roles me ON me.rolname=current_user
   WHERE c.oid IN ('public.owner_statements'::regclass,'app.b014_statement_versions'::regclass,
     'app.owner_statement_details'::regclass,
     'public.payments'::regclass,'public.leases'::regclass,'public.property_owners'::regclass,
     'public.invoices'::regclass,'public.payment_allocations'::regclass,'app.deposit_settlement_records'::regclass,
     'app.deposit_settlement_versions'::regclass,'app.deposit_settlement_lines'::regclass,
     'app.m176_payment_attributions'::regclass,'app.b010_payment_confirmations'::regclass,
     'app.b010_lease_collectors'::regclass,'app.expense_corrections'::regclass,'app.expense_correction_differences'::regclass,
     'app.expense_correction_offsets'::regclass,'app.expense_correction_settlements'::regclass))`;

// MGT-198-AC8. `own`: the report of this month, when it is issued. An expense counts as corrected unless this report was made before the
// correction, which the correction's own row for it says. Differences of earlier months: an issued report keeps the ones it holds, another
// one takes every one that no report holds and nobody settled by hand.
const CORRECTIONS = `
         LEFT JOIN LATERAL (
           SELECT st.id FROM public.owner_statements st WHERE guard.admitted AND guard.bypass AND st.org_id=$1 AND st.owner_contact_id=$2
              AND st.currency=$3 AND st.period_start=$4::date AND st.status IN ('draft','issued') LIMIT 1
         ) own ON true
         LEFT JOIN LATERAL (
           SELECT jsonb_object_agg(x.expense_id,x.fact) AS expenses FROM (
             SELECT DISTINCT ON (c.expense_id) c.expense_id,
                    jsonb_build_object('id',c.id,'amount_minor',c.amount_minor::text,'bill_to',c.bill_to) AS fact
               FROM app.expense_corrections c
              WHERE guard.admitted AND guard.bypass AND c.org_id=$1 AND c.counts_in=$4::date
                AND NOT EXISTS (SELECT 1 FROM app.expense_correction_differences d
                  WHERE d.org_id=c.org_id AND d.correction_id=c.id AND d.statement_id=own.id)
              ORDER BY c.expense_id,c.seq DESC) x
         ) fixed ON true
         LEFT JOIN LATERAL (
           SELECT jsonb_agg(jsonb_build_object('id',d.id,'seq',d.seq::text,'correction_id',c.id,'reported_id',st.id,'reported_month',st.period_start,
                    'property_id',e.property_id,'category',e.category,'description',e.description,'incurred_on',e.incurred_on,
                    'amount_minor',(d.amount_minor-coalesce(z.amount_minor,0))::text,
                    'expense_id',e.id,'was_minor',c.was_minor::text,'was_bill_to',c.was_bill_to,'now_minor',c.amount_minor::text,'now_bill_to',c.bill_to,
                    'read_before',(EXISTS (SELECT 1 FROM app.owner_statement_offsets o WHERE o.org_id=d.org_id AND o.statement_id=st.id AND o.expense_id=e.id)
                       OR EXISTS (SELECT 1 FROM public.owner_statement_lines l WHERE l.org_id=d.org_id AND l.statement_id=st.id AND l.expense_id=e.id)
                       -- or a later report said so: the last correction it holds of this expense left it with the owner.
                       OR EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (h.statement_id) k.bill_to,k.amount_minor
                           FROM app.expense_correction_differences b
                           JOIN app.expense_corrections k ON k.org_id=b.org_id AND k.id=b.correction_id AND k.expense_id=e.id
                           JOIN LATERAL app.expense_correction_on_report(b.org_id,b.id) h ON h.statement_id IS DISTINCT FROM own.id
                          WHERE b.org_id=d.org_id AND b.statement_id=st.id AND NOT b.follows_version AND b.seq<d.seq
                          ORDER BY h.statement_id,b.seq DESC) said WHERE said.bill_to='owner' AND said.amount_minor>0)),
                    'follows',d.follows_version,'target_minor',d.target_minor::text,'difference_minor',d.amount_minor::text,
                    'returned_minor',(SELECT coalesce(-sum(least(coalesce(h.applied_minor,0)+coalesce(y.amount_minor,0),0)),0)::text
                       FROM app.expense_correction_differences b
                       LEFT JOIN app.expense_correction_settlements y ON y.org_id=b.org_id AND y.difference_id=b.id
                       LEFT JOIN LATERAL app.expense_correction_on_report(b.org_id,b.id) h ON true
                      WHERE b.org_id=d.org_id AND b.statement_id=d.statement_id AND b.seq<d.seq AND (h.statement_id=own.id) IS NOT TRUE),
                    'returned_by_hand',EXISTS (SELECT 1 FROM app.expense_correction_differences b JOIN app.expense_correction_settlements y ON y.org_id=b.org_id AND y.difference_id=b.id
                      WHERE b.org_id=d.org_id AND b.statement_id=d.statement_id AND b.seq<d.seq AND y.amount_minor<0),
                    'property_name',pr.name,'unit_label',coalesce(u.label,''),'company',org.name,'bill_start',e.period_start,'bill_end',e.period_end,
                    'others',(SELECT coalesce(jsonb_agg(jsonb_build_object('name',coalesce(nullif(btrim(x.description),''),x.category),'amount',f->>'amount') ORDER BY x.incurred_on,x.id),'[]'::jsonb)
                       FROM jsonb_array_elements(d.freed) f JOIN public.expenses x ON x.org_id=d.org_id AND x.id=(f->>'id')::uuid)
                  ) ORDER BY d.seq) AS lines
             FROM public.owner_statements st
             JOIN app.expense_correction_differences d ON d.org_id=st.org_id AND d.statement_id=st.id
             JOIN app.expense_corrections c ON c.org_id=d.org_id AND c.id=d.correction_id
             JOIN public.expenses e ON e.org_id=c.org_id AND e.id=c.expense_id
             JOIN public.properties pr ON pr.org_id=e.org_id AND pr.id=e.property_id
             JOIN public.organizations org ON org.id=d.org_id
             LEFT JOIN public.units u ON u.org_id=e.org_id AND u.id=e.unit_id
             LEFT JOIN app.expense_correction_settlements z ON z.org_id=d.org_id AND z.difference_id=d.id
             LEFT JOIN LATERAL app.expense_correction_on_report(d.org_id,d.id) held ON true
            WHERE guard.admitted AND guard.bypass AND st.org_id=$1 AND st.owner_contact_id=$2 AND st.currency=$3
              AND st.status='issued' AND st.period_start<$4::date AND (d.amount_minor<>coalesce(z.amount_minor,0) OR d.amount_minor=0)
              AND CASE WHEN own.id IS NULL THEN held.statement_id IS NULL ELSE held.statement_id=own.id END
         ) earlier ON true`;

/** STMT-V1a / MGT-27: a stored correction is an accounting fact, independent of
 * the optional ledger UI's flag. The private history table has no app-role
 * SELECT grant. Read just the chosen closing in the existing transaction,
 * preserving its snapshot. No new RPC, table grant or public history reader.
 */
export async function selectStatementOpening(client: Client, orgId: string, ownerContactId: string, currency: string, periodStart: string) {
  return (await selectStatementAccountingFacts(client,orgId,ownerContactId,currency,periodStart,[])).previous;
}

type Collector = "owner_direct" | "company";

// MGT-236-AC4/AC6. The sent line's share is what deposit_report_entries
// draws from (including when only part of the settlement is funded). Keep
// the version at each confirmation, even after a line is removed altogether.
export type BillReceipt = { id: string; amount: string; share: { kind: "rent" | "utility" | "other"; amount: string }[] };
const BILL_RECEIPTS = `
  LEFT JOIN LATERAL (
    SELECT jsonb_object_agg(b.invoice_id, b.history) AS bills FROM (
      SELECT i.id AS invoice_id, jsonb_agg(jsonb_build_object(
        'id', a.id, 'amount', a.amount_minor::text, 'share', coalesce(app.b011_bill_share(x), '[]'::jsonb)
      ) ORDER BY ${paymentTurnDaySql("p")}, p.paid_on, p.confirmed_at ASC NULLS LAST, p.id, a.id) AS history
      FROM public.invoices i
      JOIN app.deposit_settlement_records h ON h.org_id=i.org_id AND h.lease_id=i.lease_id AND h.sent_version>0
      JOIN public.payment_allocations a ON a.org_id=i.org_id AND a.invoice_id=i.id
      JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id AND p.lease_id=i.lease_id
        AND p.currency=i.currency AND p.status='confirmed' AND NOT p.is_deposit
      LEFT JOIN app.deposit_settlement_lines x ON x.org_id=i.org_id AND x.source_invoice_id=i.id
        AND x.settlement_id=h.id AND x.removed_at IS NULL AND x.version_no=(
          SELECT v.version_no FROM app.deposit_settlement_versions v
          WHERE v.org_id=i.org_id AND v.settlement_id=h.id AND v.sent_at<p.confirmed_at ORDER BY v.version_no DESC LIMIT 1)
      WHERE guard.admitted AND guard.bypass AND i.org_id=$1 AND i.currency=$3 AND i.id IN (
        SELECT s.invoice_id FROM public.payment_allocations s WHERE s.org_id=$1 AND s.payment_id=ANY($6::uuid[]))
      GROUP BY i.id HAVING bool_or(x.id IS NOT NULL)
    ) b
  ) placed ON true`;

/** CALC-1: read the collector of only the selected confirmed receipts, in the
 * same constrained accounting read as the opening. The B014 collector RPC is
 * gated by its UI flag and excludes manager previews, so cannot be the basis.
 * Precedence is identical to the current B014 RPC: immutable attribution,
 * confirmation receipt, then legacy lease collector for confirmed payments.
 */
export async function selectStatementAccountingFacts(client: Client, orgId: string, ownerContactId: string, currency: string, periodStart: string, paymentIds: string[]) {
  const authority = await one<{ authenticated: boolean; owner: boolean; admitted: boolean }>(client,
    `SELECT current_user='authenticated' AS authenticated,current_user=session_user AS owner,
       CASE WHEN current_user='authenticated' THEN ${STAFF_SCOPE} ELSE false END AS admitted`,
    [orgId]);
  if (authority.authenticated ? !authority.admitted : !authority.owner) throw new FlowError("errors.forbidden");

  // tx() pins org/env and enters authenticated; callers enforce stmt.view or
  // stmt.generate, including custom authority. Only an admitted native staff
  // role may temporarily use the connection owner for this fixed SELECT.
  // The already-privileged connection-owner path also supports internal DB
  // calculation fixtures. A savepoint prevents a role change outside a tx.
  if (authority.authenticated) {
    await client.query("SAVEPOINT stmt_opening_role");
    await client.query("RELEASE SAVEPOINT stmt_opening_role");
    await client.query("SET LOCAL ROLE NONE");
  }
  let usable = false;
  try {
    const row = await one<{ admitted: boolean; bypass: boolean; previous: PreviousStatementClosing | null; collectors: Record<string, Collector>;
      corrected?: Record<string, CorrectedExpense>; corrections?: CorrectionFact[]; settled?: SettledFacts | null; bills?: Record<string, BillReceipt[]> }>(client,
      `SELECT guard.admitted, guard.bypass, to_jsonb(prior) AS previous,
                coalesce(receipts.collectors,'{}'::jsonb) AS collectors, placed.bills,
                coalesce(fixed.expenses,'{}'::jsonb) AS corrected, coalesce(earlier.lines,'[]'::jsonb) AS corrections,
                CASE WHEN guard.admitted THEN app.deposit_report_facts($1::uuid,$2::uuid,$3::text,$4::date) END AS settled
         FROM (SELECT CASE WHEN $5::boolean THEN ${STAFF_SCOPE} ELSE true END AS admitted,
                      ${RLS_BYPASS} AS bypass) guard
         LEFT JOIN LATERAL (
           SELECT st.id::text,st.xmin::text AS version,coalesce(v.id::text,'base') AS version_id,
                  CASE WHEN v.id IS NULL THEN st.closing_balance_minor::text
                       WHEN EXISTS (
                         SELECT 1 FROM app.owner_statement_details d
                          WHERE d.org_id=st.org_id AND d.statement_id=st.id AND d.version_id=v.id
                            AND d.detail->'snapshot'=v.snapshot AND d.detail->>'owner_contact_id'=st.owner_contact_id::text
                            AND v.snapshot->>'statement_id'=st.id::text AND v.snapshot->>'currency'=st.currency::text
                            AND v.snapshot->>'period_start'=st.period_start::text AND v.snapshot->>'period_end'=st.period_end::text
                            AND v.snapshot->>'closing_minor'=v.closing_minor::text
                       ) THEN v.closing_minor::text END AS closing_balance_minor
             FROM public.owner_statements st
             LEFT JOIN LATERAL (
               SELECT bv.id,bv.closing_minor,bv.snapshot FROM app.b014_statement_versions bv
                WHERE bv.org_id=st.org_id AND bv.statement_id=st.id
                ORDER BY bv.version_no DESC LIMIT 1
             ) v ON true
            WHERE guard.admitted AND st.org_id=$1 AND st.owner_contact_id=$2 AND st.currency=$3
              AND st.status='issued' AND st.period_end<$4::date
            ORDER BY st.period_end DESC,st.id DESC LIMIT 1
         ) prior ON true
         LEFT JOIN LATERAL (
           SELECT jsonb_object_agg(p.id::text, CASE
                    WHEN a.payment_id IS NOT NULL THEN CASE WHEN a.collector='owner' THEN 'owner_direct' ELSE 'company' END
                    WHEN c.confirmed_via IN ('owner_direct','staff_proxy') THEN 'owner_direct'
                    WHEN c.confirmed_via='management' THEN 'company'
                    WHEN lc.collector='owner' THEN 'owner_direct'
                    ELSE 'company' END) AS collectors
             FROM public.payments p
             JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
             LEFT JOIN app.m176_payment_attributions a ON a.org_id=p.org_id AND a.payment_id=p.id
             LEFT JOIN app.b010_payment_confirmations c ON c.org_id=p.org_id AND c.payment_id=p.id
             LEFT JOIN app.b010_lease_collectors lc ON lc.org_id=p.org_id AND lc.lease_id=p.lease_id
            WHERE guard.admitted AND guard.bypass AND p.org_id=$1 AND p.id=ANY($6::uuid[])
              AND p.currency=$3 AND p.status='confirmed' AND ${paymentMonthDaySql("p")} >= $4::date
              AND ${paymentMonthDaySql("p")} < ($4::date + interval '1 month')
              AND EXISTS (SELECT 1 FROM public.property_owners po
                WHERE po.org_id=p.org_id AND po.owner_contact_id=$2 AND po.property_id=l.property_id
                  AND (po.effective_to IS NULL OR po.effective_to >= $4::date OR p.report_month IS NOT NULL))
         ) receipts ON true${BILL_RECEIPTS}${CORRECTIONS}`,
      [orgId,ownerContactId,currency,periodStart,authority.authenticated,paymentIds]);
    usable = true;
    // A changed admission is a refusal, never a spurious first-period zero.
    if (!row.admitted) throw new FlowError("errors.forbidden");
    // A login that RLS still filters would read no prior statement (a false
    // zero) or no correction (a false base fallback, D8). Refuse instead.
    if (!row.bypass) throw new FlowError("errors.generic");
    // D8: keep the chosen predecessor even if its correction lacks detail.
    // Filtering it out in SQL would silently select an older month or zero.
    if (row.previous && row.previous.closing_balance_minor == null) throw new FlowError("errors.statementPreviewChanged");
    // No silent company default if a previously selected receipt is no longer
    // visible in this snapshot (legacy READ COMMITTED or an unexpected read).
    if (paymentIds.some(id => row.collectors[id] !== "company" && row.collectors[id] !== "owner_direct")) {
      throw new FlowError("errors.statementPreviewChanged");
    }
    return { previous: row.previous, collectors: row.collectors, corrected: row.corrected ?? {}, corrections: row.corrections ?? [], settled: row.settled ?? null, bills: row.bills ?? {} };
  } finally {
    // An SQL error aborts the transaction; its enclosing rollback restores
    // SET LOCAL ROLE. Never fall back to base on a failed history read.
    if (usable && authority.authenticated) await client.query("SET LOCAL ROLE authenticated");
  }
}
