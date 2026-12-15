import type { Client } from "pg";
import { one } from "./db";
import { FlowError } from "./errors";
import type { Figures } from "./statement-current";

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
     'app.m176_payment_attributions'::regclass,'app.b010_payment_confirmations'::regclass,
     'app.b010_lease_collectors'::regclass))`;

/** STMT-V1a / MGT-27: a stored correction is an accounting fact, independent of
 * the optional ledger UI's flag. The private history table has no app-role
 * SELECT grant. Read just the chosen closing in the existing transaction,
 * preserving its snapshot. No new RPC, table grant or public history reader.
 */
export async function selectStatementOpening(client: Client, orgId: string, ownerContactId: string, currency: string, periodStart: string) {
  return (await selectStatementAccountingFacts(client,orgId,ownerContactId,currency,periodStart,[])).previous;
}

type Collector = "owner_direct" | "company";

async function withStatementOpeningRole<T>(client: Client, orgId: string, read: (authenticated: boolean) => Promise<T>) {
  const authority = await one<{ authenticated: boolean; owner: boolean; admitted: boolean }>(client,
    `SELECT current_user='authenticated' AS authenticated,current_user=session_user AS owner,
       CASE WHEN current_user='authenticated' THEN ${STAFF_SCOPE} ELSE false END AS admitted`,
    [orgId]);
  if (authority.authenticated ? !authority.admitted : !authority.owner) throw new FlowError("errors.forbidden");

  // tx() pins org/env and enters authenticated; callers enforce stmt.view or
  // stmt.generate, including custom authority. Only an admitted native staff
  // role may temporarily use the connection owner for the fixed opening SELECTs.
  // The already-privileged connection-owner path also supports internal DB
  // calculation fixtures. A savepoint prevents a role change outside a tx.
  if (authority.authenticated) {
    await client.query("SAVEPOINT stmt_opening_role");
    await client.query("RELEASE SAVEPOINT stmt_opening_role");
    await client.query("SET LOCAL ROLE NONE");
  }
  let usable = false;
  try {
    const result = await read(authority.authenticated);
    usable = true;
    return result;
  } finally {
    // An SQL error aborts the transaction; its enclosing rollback restores
    // SET LOCAL ROLE. Never fall back to base on a failed history read.
    if (usable && authority.authenticated) await client.query("SET LOCAL ROLE authenticated");
  }
}

/** CALC-1: read the collector of only the selected confirmed receipts, in the
 * same constrained accounting read as the opening. The B014 collector RPC is
 * gated by its UI flag and excludes manager previews, so cannot be the basis.
 * Precedence is identical to the current B014 RPC: immutable attribution,
 * confirmation receipt, then legacy lease collector for confirmed payments.
 */
export async function selectStatementAccountingFacts(client: Client, orgId: string, ownerContactId: string, currency: string, periodStart: string, paymentIds: string[]) {
  const row = await withStatementOpeningRole(client, orgId, authenticated =>
    one<{ admitted: boolean; bypass: boolean; previous: PreviousStatementClosing | null; collectors: Record<string, Collector> }>(client,
      `SELECT guard.admitted, guard.bypass, to_jsonb(prior) AS previous,
                coalesce(receipts.collectors,'{}'::jsonb) AS collectors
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
              AND p.currency=$3 AND p.status='confirmed' AND p.paid_on >= $4::date
              AND p.paid_on < ($4::date + interval '1 month')
              AND EXISTS (SELECT 1 FROM public.property_owners po
                WHERE po.org_id=p.org_id AND po.owner_contact_id=$2 AND po.property_id=l.property_id
                  AND (po.effective_to IS NULL OR po.effective_to >= $4::date))
         ) receipts ON true`,
      [orgId,ownerContactId,currency,periodStart,authenticated,paymentIds]));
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
  return { previous: row.previous, collectors: row.collectors };
}

/** Both the subject and the immediate predecessor must come from a complete
 * statement scan. The document reader separately checks its own source tables. */
export async function statementOpeningComparisonRows(client: Client, orgId: string, sessionId: string, ids: string[] | null, periodStart: string | null) {
  return withStatementOpeningRole(client, orgId, () => client.query<{
    admitted: boolean; bypass: boolean; id: string | null; prior_id: string | null; subject_doc: Figures | null; prior_doc: Figures | null;
  }>(
    `SELECT guard.admitted, guard.bypass, s.id::text, p.id::text AS prior_id,
            CASE WHEN s.id IS NOT NULL THEN app.statement_document(s.id, 'staff', $2, 'list') END AS subject_doc,
            CASE WHEN p.id IS NOT NULL THEN app.statement_document(p.id, 'staff', $2, 'list') END AS prior_doc
       FROM (SELECT coalesce(current_setting('app.active_org_id',true)=$1::uuid::text
                              AND app.has_role($1::uuid,'{admin,accountant}'::public.org_role[]),false) AS admitted,
                    NOT row_security_active('public.owner_statements'::regclass) AS bypass) guard
       LEFT JOIN public.owner_statements s ON guard.admitted AND guard.bypass AND s.org_id=$1 AND s.status='issued'
        AND ($3::uuid[] IS NULL OR s.id=ANY($3::uuid[]))
        AND ($4::date IS NULL OR s.period_start=$4::date)
       LEFT JOIN LATERAL (
         SELECT p.id FROM public.owner_statements p
          WHERE p.org_id=s.org_id AND p.owner_contact_id=s.owner_contact_id AND p.currency=s.currency
            AND p.status='issued' AND p.period_end<s.period_start
          ORDER BY p.period_end DESC, p.id DESC LIMIT 1
       ) p ON true
      ORDER BY s.id`,
    [orgId, sessionId, ids, periodStart],
  ));
}
