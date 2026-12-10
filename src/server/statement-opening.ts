import type { Client } from "pg";
import { one } from "./db";
import { FlowError } from "./errors";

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

/** STMT-V1a / MGT-27: a stored correction is an accounting fact, independent of
 * the optional ledger UI's flag. The private history table has no app-role
 * SELECT grant. Read just the chosen closing in the existing transaction,
 * preserving its snapshot. No new RPC, table grant or public history reader.
 */
export async function selectStatementOpening(client: Client, orgId: string, ownerContactId: string, currency: string, periodStart: string) {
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
    const row = await one<{ admitted: boolean; previous: PreviousStatementClosing | null }>(client,
      `SELECT guard.admitted, to_jsonb(prior) AS previous
         FROM (SELECT CASE WHEN $5::boolean THEN ${STAFF_SCOPE} ELSE true END AS admitted) guard
         LEFT JOIN LATERAL (
           SELECT st.id::text,st.xmin::text AS version,coalesce(v.id::text,'base') AS version_id,
                  coalesce(v.closing_minor,st.closing_balance_minor)::text AS closing_balance_minor
             FROM public.owner_statements st
             LEFT JOIN LATERAL (
               SELECT bv.id,bv.closing_minor FROM app.b014_statement_versions bv
                WHERE bv.org_id=st.org_id AND bv.statement_id=st.id
                ORDER BY bv.version_no DESC LIMIT 1
             ) v ON true
            WHERE guard.admitted AND st.org_id=$1 AND st.owner_contact_id=$2 AND st.currency=$3
              AND st.status='issued' AND st.period_end<$4::date
            ORDER BY st.period_end DESC,st.id DESC LIMIT 1
         ) prior ON true`,
      [orgId,ownerContactId,currency,periodStart,authority.authenticated]);
    usable = true;
    // A changed admission is a refusal, never a spurious first-period zero.
    if (!row.admitted) throw new FlowError("errors.forbidden");
    return row.previous;
  } finally {
    // An SQL error aborts the transaction; its enclosing rollback restores
    // SET LOCAL ROLE. Never fall back to base on a failed history read.
    if (usable && authority.authenticated) await client.query("SET LOCAL ROLE authenticated");
  }
}
