import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandPayConfirm } from "./b057-pay-confirm";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { confirmPayment, recordPayment } from "./domain";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// MGT-226 from end to end, through the commands that the pages call: December is reported and also recorded by hand, January is
// issued, and then the report is confirmed. January stays unpaid, and the tenant can report it. Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
test.before(async () => { clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

async function story() {
  const manager = await decisionSession(db, USERS.manager, "staff", "manager");
  const contact = (await db.query("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1", [ORG_ID, USERS.tenant])).rows[0].id as string;
  const property = (await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'MGT-226 story','TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID])).rows[0].id as string;
  const unit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, property])).rows[0].id;
  const lease = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported',current_date-90,current_date+300,'TWD',0) RETURNING id::text`, [ORG_ID, property, unit])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, contact]);
  const tenant = { ...await decisionSession(db, USERS.tenant, "tenant"), leaseId: lease };
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const bill = async (offset: number) => {
    const id = (await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status)
      VALUES($1,$2,$3,$4,'TWD',current_date,current_date+$5::int,date_trunc('month',current_date+$5::int)::date,'open') RETURNING id::text`, [ORG_ID, property, lease, randomUUID(), offset])).rows[0].id as string;
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',1200000,1200000)", [ORG_ID, id]);
    return id;
  };
  const open = async (id: string) => Number((await db.query("SELECT balance_minor FROM invoices WHERE id=$1", [id])).rows[0].balance_minor);
  /** What the pages send; the answer is "saved" or why not. */
  const said = (run: Promise<unknown>) => run.then(() => "saved", (error: unknown) => error instanceof FlowError ? error.key : String(error));
  const reported = async (amountMajor: number) => (await recordPayment(tenant, { leaseId: lease, amountMajor, paidOn: today, last5: "12345", reference: "" })).paymentId;
  const byHand = (amountMajor: number, reportsShown: string[] = []) => recordPayment(manager, { leaseId: lease, amountMajor, paidOn: today, last5: "12345", reference: "", requestId: randomUUID(), reportsShown });
  return { manager, lease, tenant, today, bill, open, said, reported, byHand };
}

for (const recorded of [12000, 11985]) test(`MGT-226: a report of NT$12,000 that staff recorded as ${recorded} doesn't pay January`, async () => {
  const { manager, lease, tenant, today, bill, open } = await story();
  const december = await bill(-30);
  const report = (await recordPayment(tenant, { leaseId: lease, amountMajor: 12000, paidOn: today, last5: "12345", reference: "" })).paymentId;
  await recordPayment(manager, { leaseId: lease, amountMajor: recorded, paidOn: today, last5: "12345", reference: "", requestId: randomUUID(), reportsShown: [report] });
  const january = await bill(1);

  const answer = await confirmPayment(manager, report).then(() => "confirmed", (error: unknown) => error instanceof FlowError ? error.key : String(error));
  assert.equal(await open(january), 1200000, `January stays open while the question is unanswered (${answer})`);
  assert.equal(answer, "errors.paymentMaybeRecorded");

  const panel = await brandPayConfirm(manager, report);
  assert.ok(panel.state === "ready" && panel.recorded);
  const { recordSamePayment } = await import("./same-payment");
  assert.deepEqual(await recordSamePayment(manager, { paymentId: report, recordedShown: panel.recorded.shown }), { ok: true });
  assert.deepEqual([await open(december), await open(january)], [1200000 - recorded * 100, 1200000]);
  const next = (await recordPayment(tenant, { leaseId: lease, amountMajor: 12000, paidOn: today, last5: "12345", reference: "" })).paymentId;
  assert.equal((await db.query("SELECT status::text FROM payments WHERE id=$1", [next])).rows[0].status, "submitted", "January can be reported");
});

// AC3a, AC10 and AC12: January is already issued, and one transfer meets the company twice.
for (const [name, twice] of [
  ["NT$11,985 by hand after a bank fee, then the report of NT$12,000 is confirmed", async (f: Awaited<ReturnType<typeof story>>) => {
    const report = await f.reported(12000); await f.byHand(11985, [report]); return f.said(confirmPayment(f.manager, report)); }],
  ["the report is confirmed, then a colleague records NT$12,000", async f => { await confirmPayment(f.manager, await f.reported(12000)); return f.said(f.byHand(12000)); }],
  ["the report is confirmed, then a colleague records NT$11,985", async f => { await confirmPayment(f.manager, await f.reported(12000)); return f.said(f.byHand(11985)); }],
  ["two colleagues record NT$12,000", async f => { await f.byHand(12000); return f.said(f.byHand(12000)); }],
] as [string, (f: Awaited<ReturnType<typeof story>>) => Promise<string>][]) test(`MGT-226: ${name}: January isn't paid`, async () => {
  const f = await story(); await f.bill(-30); const january = await f.bill(1), answer = await twice(f);
  assert.equal(await f.open(january), 1200000, `January was paid with December's transfer (${answer})`);
  assert.equal(answer, "errors.paymentMaybeRecorded");
});
