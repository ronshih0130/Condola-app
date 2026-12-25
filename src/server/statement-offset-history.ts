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
 * One fixed operation for offsets and their V1b detail, with no caller-supplied SQL.
 * Derive currency, scale and statement identity from the admitted parent.
 */
export async function appendStatementOffsets(client: Client, statementId: string, versionId: string | null,
  calc: StatementCalculation, detailJson?: string) {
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
  let complete = inserted.rowCount === rows.length;
  if (complete && calc.corrections?.length) {
    // MGT-198-AC8: from now on these differences stand on this report. The fee row above says that the report and the actor were admitted.
    const lines = calc.corrections.map(c => ({ difference_id: c.id, assessed_minor: c.assessed.toString(), applied_minor: c.applied.toString() }));
    const stored = await client.query(`
      INSERT INTO app.expense_correction_offsets (org_id, statement_id, version_id, difference_id, assessed_minor, applied_minor)
      SELECT a.org_id, a.statement_id, a.version_id, l.difference_id, l.assessed_minor, l.applied_minor
        FROM app.owner_statement_offsets a
        CROSS JOIN jsonb_to_recordset($4::jsonb) AS l(difference_id uuid, assessed_minor bigint, applied_minor bigint)
       WHERE a.org_id = $1 AND a.statement_id = $2 AND a.version_id IS NOT DISTINCT FROM $3::uuid AND a.expense_id IS NULL
         AND a.org_id::text = current_setting('app.active_org_id', true)
         AND app.has_role(a.org_id, '{admin,accountant}'::public.org_role[])
         AND a.xmin::text::bigint = (pg_current_xact_id()::text::numeric % 4294967296)::bigint`,
    [calc.orgId, statementId, versionId, JSON.stringify(lines)]);
    complete = stored.rowCount === lines.length;
  }
  if (complete && calc.settled?.length) {
    // MGT-236: this report holds these entries now, also one it could take nothing of.
    const stored = await client.query(`
      INSERT INTO app.deposit_report_offsets (org_id, statement_id, version_id, entry_id, amount_minor, from_earlier, fee_back_minor)
      SELECT a.org_id, a.statement_id, a.version_id, l.id, l.amount_minor, l.from_earlier, l.fee_back_minor
        FROM app.owner_statement_offsets a
        CROSS JOIN jsonb_to_recordset($4::jsonb) AS l(id uuid, amount_minor bigint, from_earlier boolean, fee_back_minor bigint)
       WHERE a.org_id = $1 AND a.statement_id = $2 AND a.version_id IS NOT DISTINCT FROM $3::uuid AND a.expense_id IS NULL
         AND a.org_id::text = current_setting('app.active_org_id', true)
         AND app.has_role(a.org_id, '{admin,accountant}'::public.org_role[])
         AND a.xmin::text::bigint = (pg_current_xact_id()::text::numeric % 4294967296)::bigint`,
    [calc.orgId, statementId, versionId, JSON.stringify(calc.settled)]);
    complete = stored.rowCount === calc.settled.length;
  }
  if (complete && detailJson !== undefined) {
    // The fee row exists even at zero. Bind detail to this transaction's
    // admitted parent and actor before leaving the private write scope.
    const detail = await client.query(`INSERT INTO app.owner_statement_details(org_id,statement_id,version_id,detail)
      SELECT a.org_id,a.statement_id,a.version_id,$4::jsonb
        FROM app.owner_statement_offsets a
       WHERE a.org_id=$1 AND a.statement_id=$2 AND a.version_id IS NOT DISTINCT FROM $3::uuid AND a.expense_id IS NULL
         AND a.org_id::text=current_setting('app.active_org_id',true)
         AND app.has_role(a.org_id,'{admin,accountant}'::public.org_role[])
         AND a.xmin::text::bigint=(pg_current_xact_id()::text::numeric % 4294967296)::bigint`,
    [calc.orgId, statementId, versionId, detailJson]);
    complete = detail.rowCount === 1;
  }
  await client.query("SET LOCAL ROLE authenticated");
  if (!complete) throw new FlowError("errors.statementPreviewChanged");
}
