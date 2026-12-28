import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { tenantPayView } from "./b090-tenant-pay";
import { tenantPayRead } from "./b090-tenant-pay-reader";
import { payHistoryLines } from "./b090-tenant-pay-rules";
import { buildStoredConsent } from "./consent";
import { tx } from "./db";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

// TEN-52-AC3 (W11, H10): what app.tenant_lease_payments gives each tenant of a shared lease. Made-up data only.
const org = randomUUID(), property = randomUUID(), unit = randomUUID(), lease = randomUUID(), staff = randomUUID();
const january = randomUUID(), february = randomUUID();
const person = () => ({ user: randomUUID(), contact: randomUUID() });
const first = person(), second = person(), guarantor = person(), stranger = person(), occupant = person();
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;

type Row = { kind: string; status: string; id: string | null; month: string; amount: number; paid_on: string | null; submitted: boolean; reason: string | null };
const list = (user: string, context = org) => tx(user, async client => (await client.query<Row>(
  `SELECT kind, status, payment_id::text AS id, to_char(month,'YYYY-MM') AS month, amount_minor::int AS amount, paid_on::text, submitted_at IS NOT NULL AS submitted, reason
     FROM app.tenant_lease_payments($1::uuid, $2::uuid) ORDER BY month, amount_minor`, [org, lease])).rows,
  { orgId: context, environment: "live" }, { isolation: "repeatable read", readOnly: true });
const short = (rows: Row[]) => rows.map(row => `${row.month} ${row.kind} ${row.status} ${row.amount}`);

/** Everything on a payment that only its sender and staff may read. Every payment gets values of its own. */
type Private = { by: string; id: string; last5: string; note: string; proof: string };
const privates: Private[] = [];

async function pay(input: { amount: number; status: string; source: string; by: string; payer: string | null; paidOn: string; parts?: [string, number][]; refusedOn?: string }) {
  const id = randomUUID(), decided = ["confirmed", "reversed"].includes(input.status);
  const n = 70001 + privates.length, own: Private = { by: input.by, id, last5: String(n), note: `note-${n}`, proof: randomUUID() };
  privates.push(own);
  await db.query(`INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,$2,'payment-proofs',$3,$4,'image/png',1,$5)`,
    [own.proof, org, `${org}/proof-${n}.png`, `proof-${n}.png`, input.by]);
  await db.query(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,reference,proof_file_id,status,source,
      submitted_by,confirmed_by,confirmed_at,rejected_reason,rejected_row_invoice_id)
    VALUES($1,$2,$3,$4,$5,'TWD',$6,$7,'bank_transfer',$14,$15,$16,$8::payment_status,$9::payment_source,$10,$11,CASE WHEN $11::uuid IS NOT NULL THEN now() END,$12,$13)`,
    [id, org, property, lease, input.payer, input.amount, input.paidOn, input.status, input.source, input.by, decided ? staff : null,
      input.status === "rejected" ? `refused-${n}` : null, input.refusedOn ?? null, own.last5, own.note, own.proof]);
  for (const [invoice, amount] of input.parts ?? []) {
    await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [org, id, invoice, amount]);
  }
  return id;
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  for (const user of [staff, first.user, second.user, guarantor.user, stranger.user, occupant.user]) {
    await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  }
  await db.query("INSERT INTO organizations(id,name,country_code,default_currency,environment,feature_flags) VALUES($1,'fixture','TW','TWD','live','{}')", [org]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, staff]);
  await db.query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'fixture','TW','TWD','Asia/Taipei')", [property, org]);
  await db.query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'fixture')", [unit, org, property]);
  await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$4,'active','imported','2027-01-01','2027-12-31','TWD',10000)`, [lease, org, property, unit]);
  for (const one of [first, second, guarantor, stranger, occupant]) {
    await db.query("INSERT INTO contacts(id,org_id,user_id,display_name,is_tenant) VALUES($1,$2,$3,$4,true)", [one.contact, org, one.user, `name-${one.contact}`]);
  }
  for (const [one, role, share] of [[first, "primary", 5000], [second, "co_tenant", 5000], [guarantor, "guarantor", 0], [occupant, "occupant", 0]] as const) {
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role,rent_share_bp) VALUES($1,$2,$3,$4,$5)", [org, lease, one.contact, role, share]);
  }
  for (const [id, due, start] of [[january, "2027-01-05", "2027-01-01"], [february, "2027-02-05", "2027-02-01"]]) {
    await db.query("INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,$5,'TWD',$6,$7,'open')",
      [id, org, property, lease, randomUUID(), due, start]);
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','fixture',10000,10000)", [org, id]);
  }
  // January is paid by staff's entry, the first tenant's report and part of a bank-matched payment; the rest of that is February's.
  await pay({ amount: 3000, status: "confirmed", source: "manager_entry", by: staff, payer: first.contact, paidOn: "2026-12-28", parts: [[january, 3000]] });
  await pay({ amount: 2500, status: "confirmed", source: "tenant_portal", by: first.user, payer: first.contact, paidOn: "2026-12-30", parts: [[january, 2500]] });
  await pay({ amount: 5000, status: "confirmed", source: "bank_import", by: staff, payer: first.contact, paidOn: "2027-01-04", parts: [[january, 4500], [february, 500]] });
  await pay({ amount: 1000, status: "confirmed", source: "tenant_portal", by: second.user, payer: second.contact, paidOn: "2027-02-01", parts: [[february, 1000]] });
  await pay({ amount: 800, status: "rejected", source: "tenant_portal", by: first.user, payer: first.contact, paidOn: "2026-12-20", refusedOn: january });
  await pay({ amount: 600, status: "submitted", source: "tenant_portal", by: first.user, payer: first.contact, paidOn: "2026-12-31" });
  await pay({ amount: 400, status: "submitted", source: "tenant_portal", by: second.user, payer: second.contact, paidOn: "2027-01-21" });
  await pay({ amount: 900, status: "reversed", source: "manager_entry", by: staff, payer: first.contact, paidOn: "2027-01-22", parts: [[february, 900]] });
  await pay({ amount: 300, status: "reversed", source: "tenant_portal", by: first.user, payer: first.contact, paidOn: "2027-01-23", parts: [[february, 300]] });
  // Withdrawn as the gateway does it (b117-statuses.integration.test.ts), with the bill month stored at that time.
  const withdrawn = await pay({ amount: 700, status: "submitted", source: "tenant_portal", by: first.user, payer: first.contact, paidOn: "2026-12-21" });
  await db.query("BEGIN");
  await db.query("INSERT INTO app.b117_report_captures(org_id,payment_id,kind,lease_id,event_seq,captured_at) VALUES($1,$2,'withdrawn',$3,nextval('app.b117_event_seq'),now())", [org, withdrawn, lease]);
  await db.query("INSERT INTO app.b117_report_capture_rows(org_id,payment_id,kind,lease_id,bill_month) VALUES($1,$2,'withdrawn',$3,'2027-01-01')", [org, withdrawn, lease]);
  await db.query("SELECT set_config('app.b117_change',$1,true)", [withdrawn]);
  await db.query("UPDATE payments SET status='withdrawn', tenant_changed_at=clock_timestamp() WHERE id=$1", [withdrawn]);
  await db.query("COMMIT");
});
test.after(async () => {
  try { await db?.end(); } finally { await clone?.cleanup(); }
});

test("both tenants: the confirmed payments of each month add up to what its bill counts as paid", async () => {
  const bills = (await db.query<{ month: string; total: number; paid: number; balance: number }>(
    "SELECT to_char(period_start,'YYYY-MM') AS month, total_minor::int AS total, paid_minor::int AS paid, balance_minor::int AS balance FROM invoices WHERE lease_id=$1 ORDER BY 1", [lease])).rows;
  assert.deepEqual(bills.map(bill => bill.paid), [10000, 1500]);
  for (const one of [first, second]) {
    const rows = await list(one.user);
    for (const bill of bills) {
      const listed = rows.filter(row => row.month === bill.month && row.status === "confirmed").reduce((sum, row) => sum + row.amount, 0);
      assert.equal(listed + bill.balance, bill.total);
    }
  }
});

test("the first tenant: every own report under the bill's month, not the day it was paid", async () => {
  assert.deepEqual(short(await list(first.user)), [
    "2027-01 own withdrawn 700", "2027-01 own rejected 800", "2027-01 own confirmed 2500", "2027-01 company confirmed 3000", "2027-01 bank confirmed 4500",
    "2027-02 own reversed 300", "2027-02 bank confirmed 500", "2027-02 own submitted 600", "2027-02 roommate confirmed 1000"]);
});

test("the second tenant: a roommate's report is an amount and a month, and only once it counts", async () => {
  const rows = await list(second.user);
  assert.deepEqual(short(rows), ["2027-01 roommate confirmed 2500", "2027-01 company confirmed 3000", "2027-01 bank confirmed 4500",
    "2027-02 own submitted 400", "2027-02 bank confirmed 500", "2027-02 own confirmed 1000"]);
  assert.deepEqual(rows.filter(row => row.kind === "roommate"), [{ kind: "roommate", status: "confirmed", id: null, month: "2027-01", amount: 2500, paid_on: null, submitted: false, reason: null }]);
});

test("the page reads this list: one line per bill month, whoever paid", async () => {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('tenant_payment_history',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [org]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"tenant_payment_history":true}'::jsonb WHERE id=$1`, [org]);
  const consent = buildStoredConsent("signup"), read: Record<string, unknown[]> = {}, ownOnly: Record<string, boolean | undefined> = {}, answers: Record<string, string> = {};
  for (const [name, one] of [["first", first], ["second", second], ["occupant", occupant]] as const) {
    await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
      [one.user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
    const sessionId = randomUUID();
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, one.user, randomUUID()]);
    const session: Session = { userId: one.user, sessionId, email: "", name: "fixture", kind: "tenant", role: null, orgId: org, liveOrgId: org, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
    const page = await tenantPayRead(session, lease);
    assert.equal(page.state, "ready");
    if (page.state !== "ready") return;
    assert.equal(page.bill.balanceMinor, 8500);
    ownOnly[name] = page.pay.ownOnly;
    answers[name] = JSON.stringify(page);
    read[name] = payHistoryLines(page.pay.months, page.pay.billMonths).map(line => [line.month, line.status, line.amountMinor, line.reports.map(r => r.by)]);
  }
  assert.deepEqual(ownOnly, { first: undefined, second: undefined, occupant: true });
  assert.deepEqual(read.occupant, []);
  assert.deepEqual(read.first, [["2027-02", "submitted", 2100, ["own", "bank", "own", "roommate"]], ["2027-01", "confirmed", 10000, ["bank", "own", "company", "own", "own"]]]);
  assert.deepEqual(read.second, [["2027-02", "submitted", 1900, ["own", "own", "bank"]], ["2027-01", "confirmed", 10000, ["bank", "company", "roommate"]]]);

  // The whole answer of the server, not only what the page draws: nothing that belongs to somebody else (CoS, 2026-12-22).
  const everybody = [first, second, guarantor, occupant];
  for (const [name, one] of [["first", first], ["second", second], ["occupant", occupant]] as const) {
    const answer = answers[name] + JSON.stringify(await tx(one.user, async client => (await client.query(
      "SELECT * FROM app.tenant_lease_payments($1::uuid,$2::uuid)", [org, lease])).rows, { orgId: org, environment: "live" }, { isolation: "repeatable read", readOnly: true }));
    for (const other of everybody.filter(person => person !== one)) {
      for (const value of [other.user, other.contact]) assert.equal(answer.includes(value), false, `${name}: a name or an id of somebody else`);
    }
    assert.equal(answer.includes(staff), false, `${name}: who recorded it`);
    for (const payment of privates.filter(row => row.by !== one.user)) {
      for (const value of [payment.id, payment.note, payment.proof, `proof-${payment.last5}`, `refused-${payment.last5}`]) assert.equal(answer.includes(value), false, `${name}: ${value}`);
      assert.doesNotMatch(answer, new RegExp(`(?<![0-9a-f-])${payment.last5}(?![0-9a-f-])`), `${name}: last five digits`);
    }
  }
  // The search does find such values where they belong: in the sender's own answer.
  for (const [name, one] of [["first", first], ["second", second]] as const) {
    const mine = privates.filter(row => row.by === one.user);
    assert.ok(mine.some(row => answers[name].includes(row.note)) && mine.some(row => new RegExp(`(?<![0-9a-f-])${row.last5}(?![0-9a-f-])`).test(answers[name])));
  }
});

test("after-start 12/24: both who signed read the total that waits for the lease; who only lives there doesn't", async () => {
  const consent = buildStoredConsent("signup");
  const page = async (one: typeof first) => {
    const sessionId = randomUUID();
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, one.user, randomUUID()]);
    const session: Session = { userId: one.user, sessionId, email: "", name: "fixture", kind: "tenant", role: null, orgId: org, liveOrgId: org, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
    const view = await tenantPayView(session, lease, { switches: async () => ({ edit: false, ownerConfirms: false }) });
    return view.state === "ready" ? view : assert.fail(view.state);
  };
  // 600 by the first tenant and 400 by the second one wait.
  for (const one of [first, second]) assert.equal((await page(one)).leaseWaitingMinor, 1000);
  const lives = await page(occupant);
  assert.equal("leaseWaitingMinor" in lives, false); assert.equal(lives.ownOnly, true);
  // Neither signer's page has the other one's amount on its own. Random ids and times of day can hold the same digits, so they go first.
  const amount = (minor: number) => new RegExp(`(?<!\\d)${minor}(?!\\d)`);
  const text = (view: object) => JSON.stringify(view).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "").replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::?\d\d)?)?/g, "");
  for (const [one, others] of [[first, 400], [second, 600]] as const) {
    const view = await page(one); assert.doesNotMatch(text(view), amount(others));
    assert.doesNotMatch(text({ ...view, id: `f294ea41-${others}c-4759-9ae8-241a35b7e4d2`, at: `2026-12-24T06:55:00.${others}Z`, saved: `2026-12-24 06:55:00.${others}+00` }), amount(others));
    for (const extra of [others, String(others), [1, others], `此份租約已回報 NT$${others}，等待確認。`]) assert.match(text({ ...view, extra }), amount(others));
  }
  // Their terms are accepted, so it's their part in the lease that decides.
  for (const one of [guarantor, stranger]) {
    await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
      [one.user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
    await assert.rejects(page(one), { message: "error" });
  }
});

test("a stopped bill: its payments stay, and a refusal stays under the month it was made on", async () => {
  const march = randomUUID(), april = randomUUID();
  // Inserted in their final state: only the B-124 gateway may stop a bill (b124_invoice_stop_guard).
  for (const [id, due, start, amount, status] of [[march, "2027-03-05", "2027-03-01", 10000, "written_off"], [april, "2027-04-05", "2027-04-01", 5000, "void"]] as const) {
    await db.query("INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,void_reason) VALUES($1,$2,$3,$4,$5,'TWD',$6,$7,$8::invoice_status,'fixture')",
      [id, org, property, lease, randomUUID(), due, start, status]);
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','fixture',$3::bigint,$3::bigint)", [org, id, amount]);
  }
  await pay({ amount: 4000, status: "confirmed", source: "manager_entry", by: staff, payer: first.contact, paidOn: "2027-02-27", parts: [[march, 4000]] });
  await pay({ amount: 2000, status: "confirmed", source: "tenant_portal", by: first.user, payer: first.contact, paidOn: "2027-02-28", parts: [[march, 2000]] });
  await pay({ amount: 5000, status: "rejected", source: "tenant_portal", by: first.user, payer: first.contact, paidOn: "2027-02-20", refusedOn: april });
  assert.deepEqual(short(await list(first.user)).filter(row => row >= "2027-03"), ["2027-03 own confirmed 2000", "2027-03 company confirmed 4000", "2027-04 own rejected 5000"]);
  assert.deepEqual(short(await list(second.user)).filter(row => row >= "2027-03"), ["2027-03 roommate confirmed 2000", "2027-03 company confirmed 4000"]);
});

test("an occupant gets their own reports and nobody else's, staff's entries included", async () => {
  assert.deepEqual(await list(occupant.user), [], "nothing of their own yet: no company, bank or roommate row");
  const may = randomUUID();
  await db.query("INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,$5,'TWD','2027-05-05','2027-05-01','open')", [may, org, property, lease, randomUUID()]);
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','fixture',10000,10000)", [org, may]);
  await pay({ amount: 1200, status: "confirmed", source: "tenant_portal", by: occupant.user, payer: occupant.contact, paidOn: "2027-04-28", parts: [[may, 1200]] });
  await pay({ amount: 3000, status: "confirmed", source: "manager_entry", by: staff, payer: first.contact, paidOn: "2027-04-29", parts: [[may, 3000]] });
  assert.deepEqual(short(await list(occupant.user)), ["2027-05 own confirmed 1200"]);
  assert.deepEqual(short(await list(second.user)).filter(row => row >= "2027-05"), ["2027-05 roommate confirmed 1200", "2027-05 company confirmed 3000"]);
});

test("nobody else gets a row, only own reports have an id, and no private column exists to read", async () => {
  for (const user of [first.user, second.user]) for (const row of await list(user)) assert.equal(row.id !== null, row.kind === "own");
  for (const user of [guarantor.user, stranger.user, staff]) assert.deepEqual(await list(user), []);
  assert.deepEqual(await list(first.user, randomUUID()), [], "the tenant while another company is selected");
  const shape = (await db.query<{ names: string[] }>("SELECT proargnames AS names FROM pg_proc WHERE oid='app.tenant_lease_payments(uuid,uuid)'::regprocedure")).rows[0].names;
  assert.deepEqual(shape, ["p_org", "p_lease", "kind", "status", "payment_id", "month", "amount_minor", "currency", "paid_on", "submitted_at", "reason"]);
  const roles = (await db.query<{ role: string; ok: boolean }>("SELECT r AS role, has_function_privilege(r,'app.tenant_lease_payments(uuid,uuid)','EXECUTE') AS ok FROM unnest(ARRAY['anon','authenticated','service_role']) r")).rows;
  assert.deepEqual(roles, [{ role: "anon", ok: false }, { role: "authenticated", ok: true }, { role: "service_role", ok: false }]);
});
