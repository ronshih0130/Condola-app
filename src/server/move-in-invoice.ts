import type { Client } from "pg";
import { depositHoldEnabled, maybe, many, one } from "./db";
import { asService } from "./b109b-run-split";
import { readMoveInPlan } from "./move-in-plan";
import { nextInvoiceNumber } from "./invoice-number";
import { companyDaySql } from "./paid-date";

export { validateFirstPeriodSource, type FirstPeriodLeaseSource } from "./move-in-plan";


export async function ensureThread(client: Client, leaseId: string) {
  const existing = await maybe<{ id: string }>(
    client,
    `SELECT id FROM message_threads WHERE lease_id = $1 AND kind = 'lease'`,
    [leaseId],
  );
  if (existing) return existing.id;
  const lease = await one<{ org_id: string; property_id: string }>(
    client,
    `SELECT org_id, property_id FROM leases WHERE id = $1`,
    [leaseId],
  );
  const thread = await one<{ id: string }>(
    client,
    `INSERT INTO message_threads (org_id, kind, lease_id, property_id) VALUES ($1,'lease',$2,$3) RETURNING id`,
    [lease.org_id, leaseId, lease.property_id],
  );
  // MGT-204-AC9: the database adds every tenant on the lease (mgt204_thread_started). Only staff are added here.
  const members = await many<{ id: string }>(
    client,
    `SELECT id FROM org_members WHERE org_id = $1 AND status = 'active' AND role IN ('admin','manager')`,
    [lease.org_id],
  );
  for (const member of members) {
    await client.query(
      `INSERT INTO thread_participants (org_id, thread_id, member_id) VALUES ($1,$2,$3)`,
      [lease.org_id, thread.id, member.id],
    );
  }
  return thread.id;
}

// MGT-185a D. Callers have admitted and locked this lease. An earlier signer
// could have skipped it. Wait on the unit before reading evidence in a new
// statement. The stamp owns classification even under authenticated RLS.
export async function moveInHeld(client: Client, leaseId: string) {
  const { held, org_id } = await one<{ held: boolean; org_id: string }>(client,
    `SELECT org_id, deposit_hold IS NOT NULL AS held,
            pg_advisory_xact_lock(hashtextextended('mgt185a:'||unit_id::text,0))
       FROM (SELECT org_id,unit_id,deposit_hold FROM leases WHERE id=$1 FOR UPDATE) locked`, [leaseId]);
  if (!held) {
    const fresh = await one<{ held: boolean }>(client,
      `UPDATE leases SET deposit_hold=NULL WHERE id=$1 AND org_id=$2
       RETURNING deposit_hold IS NOT NULL AS held`, [leaseId, org_id]);
    if (!fresh.held) return false;
  }
  return depositHoldEnabled(org_id, client);
}

/** reissue (MGT-201-AC10): the same first bill made again on the property's own day `on`, with rent and deposit only. Electricity
 * registered since then goes on the next bill, as staff were told when they registered it. */
export async function issueMoveInInvoice(client: Client, leaseId: string, actualActor?: string, reissue?: { on: string }) {
  if (await moveInHeld(client, leaseId)) return null;
  const existing = await maybe<{ id: string }>(
    client,
    `SELECT id FROM invoices WHERE lease_id = $1 AND source = 'move_in' AND status <> 'void' LIMIT 1`,
    [leaseId],
  );
  if (existing) return existing.id;
  const { lease, allocation, deposit, plan } = await readMoveInPlan(client, leaseId, !reissue);
  const party = await one<{ contact_id: string }>(
    client,
    `SELECT contact_id FROM lease_parties WHERE lease_id = $1 AND role = 'primary' LIMIT 1`,
    [leaseId],
  );
  const approver = await maybe<{ user_id: string }>(
    client,
    `SELECT m.user_id FROM lease_signatures s JOIN org_members m ON m.id = s.member_id
      WHERE s.lease_id = $1 AND s.signer_role = 'manager' LIMIT 1`,
    [leaseId],
  );
  const actor =
    actualActor ?? approver?.user_id ??
    (await one<{ id: string }>(client, `SELECT auth.uid() AS id`)).id;
  const number = await nextInvoiceNumber(client, lease.org_id);
  // The day it is where the company is, not the database's (UTC): a bill made in Taiwan before 08:00 would be dated the day before.
  const today = `(SELECT ${companyDaySql("now()")} FROM organizations WHERE id = $1)`;
  const invoice = await one<{ id: string }>(
    client,
    `INSERT INTO invoices (
       org_id, property_id, lease_id, bill_to_contact_id, invoice_number, currency, issue_date, due_date,
       period_start, period_end, status, source, created_by, einvoice_status
     ) VALUES ($1,$2,$3,$4,$5,$6,coalesce($10::date,${today}), coalesce($10::date,${today}) + 7, $7, $8, 'open', 'move_in', $9, 'not_applicable')
     RETURNING id`,
    [lease.org_id, lease.property_id, leaseId, party.contact_id, number, lease.currency,
      plan.calculation?.periodStart ?? lease.start_date, plan.calculation?.periodEnd ?? lease.end_date, actor, reissue?.on ?? null],
  );
  const lines = plan.lines;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    await client.query(
      `INSERT INTO invoice_lines (org_id, invoice_id, line_no, charge_type, description, quantity, unit_amount_minor, amount_minor, allocation_line_id, service_period)
       VALUES ($1,$2,$3,$4::charge_type,$5,1,$6,$7,$8,CASE WHEN $9::date IS NULL THEN NULL ELSE daterange($9::date,$10::date,'[]') END)`,
      [lease.org_id, invoice.id, index + 1, line.type, line.type, line.amount, line.amount, line.allocationId,
        line.type === "rent" ? plan.calculation?.periodStart ?? null : null,
        line.type === "rent" ? plan.calculation?.periodEnd ?? null : null],
    );
  }
  // MGT-224: the bill keeps which records it took off.
  if (deposit.paidMinor > 0) await asService(client, () => client.query("SELECT app.mgt224_bill_takes($1::uuid,$2::uuid)", [lease.org_id, invoice.id]));
  const total = plan.totalMinor;
  // A zero first invoice remains an explicit source record; it has no posting.
  if (total === 0) return invoice.id;
  const txn = await one<{ id: string }>(
    client,
    `INSERT INTO ledger_transactions (org_id, property_id, lease_id, kind, currency, effective_date, description, source_table, source_id, created_by)
     VALUES ($1,$2,$3,'invoice',$4,coalesce($8::date,${today}),$5,'invoices',$6,$7) RETURNING id`,
    [lease.org_id, lease.property_id, leaseId, lease.currency, number, invoice.id, actor, reissue?.on ?? null],
  );
  await client.query(
    `INSERT INTO ledger_entries (org_id, transaction_id, account, amount_minor, currency, contact_id, property_id, lease_id, invoice_id, memo)
     VALUES ($1,$2,'tenant_receivable',$3,$4,$5,$6,$7,$8,'invoice')`,
    [lease.org_id, txn.id, total, lease.currency, party.contact_id, lease.property_id, leaseId, invoice.id],
  );
  for (const line of lines) {
    if (line.amount === 0) continue;
    const account = line.type === "rent" ? "rental_income" : line.type === "deposit" ? "deposits_held" : "other_income";
    await client.query(
      `INSERT INTO ledger_entries (org_id, transaction_id, account, amount_minor, currency, contact_id, property_id, lease_id, invoice_id, memo)
       VALUES ($1,$2,$3::ledger_account,$4,$5,$6,$7,$8,$9,$10)`,
      [lease.org_id, txn.id, account, -line.amount, lease.currency, party.contact_id, lease.property_id, leaseId, invoice.id, line.type],
    );
  }
  await client.query(`UPDATE invoices SET ledger_transaction_id = $2 WHERE id = $1`, [invoice.id, txn.id]);
  if (allocation) {
    await client.query(
      `UPDATE utility_allocation_runs
          SET status = 'posted', approved_by = $2, approved_at = now()
        WHERE id = (SELECT run_id FROM utility_allocation_lines WHERE id = $1)`,
      [allocation.id, actor],
    );
  }
  return invoice.id;
}

