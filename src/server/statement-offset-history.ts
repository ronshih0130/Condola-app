import type { Client } from "pg";
import { FlowError } from "./errors";
import type { StatementCalculation } from "./statement-calculation";
import type { Offset } from "./statement-offsets";

function source(expenseId: string | null, offset: Offset) {
  return { expense_id: expenseId, assessed_minor: offset.assessed.toString(), applied_minor: offset.applied.toString() };
}

/**
 * CALC-S1 / MGT-27. Only called inside the existing stmt.generate transaction,
 * after a fresh issue or B014 append. No client table grants or write RPC.
 * As in j32-c-deposit, restore the connection owner for one fixed operation.
 * Derive currency, scale and statement identity from the admitted parent.
 */
export async function appendStatementOffsets(client: Client, statementId: string, versionId: string | null, calc: StatementCalculation) {
  const rows = [source(null, calc.feeOffset), ...calc.expenses.map(e => source(e.id, e))];
  const admitted = await client.query(`SELECT 1 WHERE current_user = 'authenticated'
    AND current_setting('app.active_org_id', true) = $1::uuid::text
    AND app.has_role($1, '{admin,accountant}'::public.org_role[])`, [calc.orgId]);
  if (admitted.rowCount !== 1) throw new FlowError("errors.forbidden");

  // A savepoint also refuses calls outside a transaction. As in STMT-V1a,
  // an SQL error aborts the transaction and the outer rollback restores role.
  await client.query("SAVEPOINT statement_offset_role");
  await client.query("RELEASE SAVEPOINT statement_offset_role");
  await client.query("SET LOCAL ROLE NONE");
  const inserted = await client.query(`
    INSERT INTO app.owner_statement_offsets
      (org_id, statement_id, version_id, expense_id, currency, minor_unit, assessed_minor, applied_minor)
    SELECT s.org_id, s.id, v.id, a.expense_id, s.currency, c.minor_unit, a.assessed_minor, a.applied_minor
      FROM public.owner_statements s
      JOIN public.currencies c ON c.code = s.currency
      LEFT JOIN app.b014_statement_versions v
        ON v.org_id = s.org_id AND v.statement_id = s.id AND v.id = $3::uuid
      CROSS JOIN jsonb_to_recordset($4::jsonb) AS a(expense_id uuid, assessed_minor bigint, applied_minor bigint)
     WHERE s.org_id = $1 AND s.id = $2 AND s.status = 'issued'
       AND s.owner_contact_id = $5 AND s.currency = $6 AND s.period_start = $7 AND s.period_end = $8
       AND s.org_id::text = current_setting('app.active_org_id', true)
       AND app.has_role(s.org_id, '{admin,accountant}'::public.org_role[])
       AND CASE WHEN $3::uuid IS NULL THEN s.issued_by ELSE v.actor_user_id END = auth.uid()
       AND (CASE WHEN $3::uuid IS NULL THEN s.xmin ELSE v.xmin END)::text::bigint =
           (pg_current_xact_id()::text::numeric % 4294967296)::bigint`,
    [calc.orgId, statementId, versionId, JSON.stringify(rows), calc.ownerContactId, calc.currency, calc.start, calc.end]);
  await client.query("SET LOCAL ROLE authenticated");
  if (inserted.rowCount !== rows.length) throw new FlowError("errors.statementPreviewChanged");
}
