import { enableFullBillForTest, reconcileUnbilledElectricityForTest } from "./fixtures/j32-full-bill";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { svcOn } from "./db";
import { ORG2_ID } from "./ids";
import { scheduleHarness, ORG_ID, USERS, type Who } from "./r34-handover-schedule-fixtures";

// MGT-169-AC6 amended / R36 (Q1–Q11): disposable database, real service-only gateway.
const MONTH = "2030-12-01";
const NEXT = "2031-01-01";
const GATEWAY = "app.j32_full_bill_preview(uuid,uuid,text,uuid,date)";
const HELPERS = [
  "app.j32_registration_append_only()",
  "app.j32_flag_on(uuid,text)",
  "app.j32_full_bill_plan(uuid,uuid,date,date)",
  "app.j32_plan_row(uuid,date,uuid,uuid,text,text,text,text,text,date,date,boolean,date,date,jsonb,numeric,uuid[],boolean,uuid,date,text)",
];
type Part = { kind: string; state: string; amountMinor: string | null; reasonCode: string | null; sourceId: string | null; calculation: Record<string, unknown> | null };
type Row = { leaseId: string; state: string; reason: string | null; totalMinor: string | null; digest: string | null; parts: Part[]; firstBill: boolean; pastEndDate: boolean; existingInvoiceIds: string[] };
type Preview = { status: string; rows?: Row[] };
type Fixture = { org: string; property: string; unit: string; lease: string; payer: string };
let h: Awaited<ReturnType<typeof scheduleHarness>>;
const code = (expected: string) => (e: unknown) => (e as { code?: string }).code === expected;
async function flags(full = true, preview = true) {
  for (const [key, on] of [["full_bill_v1", full], ["billing_previews", preview]] as const) {
    if (key === "full_bill_v1" && on) {
      await enableFullBillForTest(h.db, ORG_ID);
      continue;
    }
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)) WHERE key=$1", [key, on, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
  }
}
async function preview(who: Who = "admin", month = MONTH, readOnly = false): Promise<Preview> {
  if (readOnly) {
    // The scheduling harness's read-only mode uses authenticated. Use the existing
    // service transaction helper on the disposable harness connection instead.
    return svcOn(h.db, USERS[who], async c => {
      await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [ORG_ID]);
      return await h.call(c, "j32_full_bill_preview", [month], who) as unknown as Preview;
    }, { readOnly: true });
  }
  const c = await h.begin(who);
  try {
    return await h.call(c, "j32_full_bill_preview", [month], who) as unknown as Preview;
  } finally { await h.close(c); }
}
function rowOf(p: Preview, f: Fixture): Row {
  assert.equal(p.status, "ready");
  const r = p.rows?.find(r => r.leaseId === f.lease);
  assert.ok(r, f.lease);
  return r;
}
function part(r: Row, kind: string): Part {
  const p = r.parts.find(p => p.kind === kind);
  assert.ok(p, kind);
  return p;
}
async function fixture(opts: {
  name?: string; rent?: number; start?: string; end?: string | null; moved?: string | null;
  status?: string; deposit?: number; months?: number | null; org?: string; method?: string;
} = {}): Promise<Fixture> {
  const org = opts.org ?? ORG_ID;
  const property = (await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id", [org, opts.name ?? "J32 synthetic"])).rows[0].id as string;
  const unit = (await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'A','whole_unit',$3) RETURNING id", [org, property, opts.method ?? "by_reading"])).rows[0].id as string;
  const lease = (await h.db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor,deposit_amount_minor,deposit_months)
    VALUES($1,$2,$3,$3,$4,'imported',$5,$6,$7,'TWD',$8,$9,$10) RETURNING id`,
    [org, property, unit, opts.status ?? "active", opts.start ?? "2030-01-01", opts.end ?? null, opts.moved ?? null, opts.rent ?? 3000000, opts.deposit ?? 0, opts.months ?? null])).rows[0].id as string;
  const payer = (await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant LIMIT 1", [org, USERS.tenant])).rows[0].id as string;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, payer]);
  return { org, property, unit, lease, payer };
}
async function managedNotice(f: Fixture, planned: string) {
  await h.db.query("BEGIN");
  try {
    await h.db.query("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [f.org, f.lease]);
    await h.db.query(`INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,notice_on,recorder_user_id)
      VALUES($1,$2,1,'active',$3,'staff',$3::date - 10,$4)`, [f.org, f.lease, planned, USERS.admin]);
    await h.db.query("COMMIT");
  } catch (error) {
    await h.db.query("ROLLBACK");
    throw error;
  }
}
async function registration(f: Fixture, amount: number, start = "2030-11-01", end = "2030-11-30") {
  // 100 kWh at an exact fixed rate, including odd minor-unit totals. The source bill
  // gives the approved run a matching per-kWh cap without needing an override.
  const rate = amount / 100;
  const meter = (await h.db.query(`INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit)
    VALUES($1,$2,$3,'electricity','tenant','none','fixed_rate',$4) RETURNING id`, [f.org, f.property, f.unit, rate])).rows[0].id as string;
  const bill = (await h.db.query(`INSERT INTO utility_bills(org_id,meter_id,period_start,period_end,currency,total_usage,total_amount_minor)
    VALUES($1,$2,$3,$4,'TWD',100,$5) RETURNING id`, [f.org, meter, start, end, amount])).rows[0].id as string;
  const run = (await h.db.query(`INSERT INTO utility_allocation_runs(org_id,meter_id,unit_id,utility_bill_id,period_start,period_end,split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by,approved_at)
    VALUES($1,$2,$3,$4,$5,$6,'none','fixed_rate','TWD',100,$7,$8,'approved',$9,now()) RETURNING id`,
    [f.org, meter, f.unit, bill, start, end, rate, amount, USERS.admin])).rows[0].id as string;
  const line = (await h.db.query("INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,share_ratio,allocated_usage,amount_minor,bearer) VALUES($1,$2,$3,1,100,$4,'tenant') RETURNING id", [f.org, run, f.lease, amount])).rows[0].id as string;
  const id = (await h.db.query(`INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,period_start,period_end,amount_minor,currency,calculation,registered_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,'TWD','{"kwh":"100","method":"by_reading"}'::jsonb,$8) RETURNING id`,
    [f.org, f.lease, run, line, start, end, amount, USERS.admin])).rows[0].id as string;
  return { id, run, line };
}
async function charge(f: Fixture, kind = "fixed", frequency = "monthly", amount = 150000) {
  const rule = (await h.db.query(`INSERT INTO fee_rules(org_id,name,purpose,kind,currency,fixed_amount_minor,percent_bp)
    VALUES($1,'Synthetic add-on','add_on',$2,'TWD',$3,$4) RETURNING id`,
    [f.org, kind, kind === "fixed" ? amount : null, kind === "percent" ? 100 : null])).rows[0].id as string;
  return (await h.db.query("INSERT INTO lease_charges(org_id,lease_id,charge_type,fee_rule_id,frequency,start_date) VALUES($1,$2,'add_on',$3,$4,'2030-01-01') RETURNING id", [f.org, f.lease, rule, frequency])).rows[0].id as string;
}
async function invoice(f: Fixture, opts: { amount?: number; source?: string; status?: string; start?: string | null; end?: string | null; kind?: string; allocation?: string } = {}) {
  const id = (await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,period_end,status,source,void_reason)
    VALUES($1,$2,$3,$4,$5,'TWD',$6,$7,$8,$9,$10,$11) RETURNING id`,
    [f.org, f.property, f.lease, f.payer, "J32-" + randomUUID(), MONTH, opts.start === undefined ? MONTH : opts.start,
      opts.end === undefined ? "2030-12-31" : opts.end, opts.status ?? "open", opts.source ?? "recurring", opts.status === "void" ? "synthetic void" : null])).rows[0].id as string;
  await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,service_period,allocation_line_id)
    VALUES($1,$2,1,$3,'Synthetic',$4::bigint,$4::bigint,CASE WHEN $5::date IS NULL THEN NULL ELSE daterange($5::date,$6::date,'[]') END,$7)`,
    [f.org, id, opts.kind ?? "rent", opts.amount ?? 3000000, opts.start === undefined ? MONTH : opts.start,
      opts.end === undefined ? "2030-12-31" : opts.end, opts.allocation ?? null]);
  return id;
}
async function receipt(f: Fixture, amount: number) {
  const id = randomUUID();
  await h.db.query(`INSERT INTO app.deposit_receipts(id,org_id,lease_id,receipt_id,revision_no,received_on,amount_minor,currency,minor_unit,created_by,actor_role,request_id)
    VALUES($1,$2,$3,$1,1,'2030-12-01',$4,'TWD',2,$5,'admin',$6)`, [id, f.org, f.lease, amount, USERS.admin, randomUUID()]);
  await h.db.query("INSERT INTO app.deposit_receipt_heads(org_id,lease_id,receipt_id,current_revision_id) VALUES($1,$2,$3,$3)", [f.org, f.lease, id]);
  await h.db.query("INSERT INTO app.deposit_receipt_state(org_id,lease_id,source_revision) VALUES($1,$2,1)", [f.org, f.lease]);
}

test.before(async () => { h = await scheduleHarness(); });
test.after(async () => { await h?.cleanup(); });

test("MGT-169-AC6: migration's private ACL, pinned definer search path, RLS and OFF seed", async () => {
  assert.deepEqual((await h.db.query("SELECT value FROM platform_settings WHERE key='full_bill_v1'")).rows[0].value, { enabled: false, allowed_org_ids: [] });
  for (const fn of [GATEWAY, ...HELPERS]) {
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, role === "service_role" && fn === GATEWAY, role + " " + fn);
    const p = (await h.db.query(`SELECT prosecdef,proconfig,NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') private FROM pg_proc WHERE oid=$1::regprocedure`, [fn])).rows[0];
    assert.deepEqual(p, { prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"], private: true }, fn);
  }
  assert.equal((await h.db.query("SELECT relrowsecurity FROM pg_class WHERE oid='app.j32_electricity_registrations'::regclass")).rows[0].relrowsecurity, true);
  for (const role of ["anon", "authenticated", "service_role"]) {
    for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"])
      assert.equal((await h.db.query("SELECT has_table_privilege($1,'app.j32_electricity_registrations',$2) ok", [role, priv])).rows[0].ok, false);
  }
  await flags();
  const g = await registration(await fixture(), 12345);
  await assert.rejects(h.db.query("UPDATE app.j32_electricity_registrations SET amount_minor=1 WHERE id=$1", [g.id]), code("42501"));
  await assert.rejects(h.db.query("DELETE FROM app.j32_electricity_registrations WHERE id=$1", [g.id]), code("42501"));
});

test("MGT-169-AC6 R36 worked example: five exact rows, NT$159,993, NULL is not zero", async () => {
  await flags();
  const a = await fixture({ name: "八德路 2F", rent: 3000000 });
  const b = await fixture({ name: "忠孝大樓 3F", rent: 2800000 });
  const c = await fixture({ name: "民生社區 5F", start: "2030-12-16", rent: 2400000, deposit: 4800000, months: 2 });
  const d = await fixture({ name: "景興路套房", rent: 1500000 });
  const e = await fixture({ name: "松仁匯 7F", rent: 3200000, status: "ended", moved: "2030-12-20" });
  await registration(a, 128000, "2030-10-01");
  await registration(b, 96000);
  await registration(e, 112000);
  await charge(a);
  await charge(d, "percent");
  const p = await preview();
  const expected = [
    [a, "3000000", "128000", null, "150000", "3278000"],
    [b, "2800000", "96000", null, null, "2896000"],
    [c, "1280000", null, "4800000", null, "6080000"],
    [d, "1500000", null, null, null, "1500000"],
    [e, "2133300", "112000", null, null, "2245300"],
  ] as const;
  let total = BigInt(0);
  for (const [f, rent, electricity, deposit, other, sum] of expected) {
    const r = rowOf(p, f);
    assert.equal(r.state, "ready");
    assert.deepEqual(["rent","electricity","deposit","other"].map(k => part(r, k).amountMinor), [rent,electricity,deposit,other]);
    assert.equal(r.totalMinor, sum);
    total += BigInt(r.totalMinor!);
  }
  assert.equal(total.toString(), "15999300");
  assert.equal(part(rowOf(p, c), "deposit").calculation?.months, 2);
  assert.equal(part(rowOf(p, c), "electricity").state, "not_applicable");
  assert.equal(part(rowOf(p, c), "rent").calculation?.days, 16);
  assert.equal(part(rowOf(p, e), "rent").calculation?.days, 20);
  assert.equal(part(rowOf(p, d), "electricity").state, "deferred");
  assert.equal(part(rowOf(p, d), "other").state, "pending_confirmation");
});

test("MGT-169-AC6 Q4 CoS: exact registered electricity minor units (including odd amounts); no rerounding", async () => {
  await flags();
  const f = await fixture();
  const g = await registration(f, 123457);
  const allocated = (await h.db.query("SELECT amount_minor::text amount FROM utility_allocation_lines WHERE id=$1", [g.line])).rows[0].amount;
  const registered = (await h.db.query("SELECT amount_minor::text amount FROM app.j32_electricity_registrations WHERE id=$1", [g.id])).rows[0].amount;
  const r = rowOf(await preview(), f);
  assert.equal(part(r, "electricity").amountMinor, allocated);
  assert.equal(part(r, "electricity").amountMinor, registered);
  assert.equal(r.totalMinor, "3123457");
});

test("MGT-169-AC6 Q1: active holdover without departure evidence", async () => {
  await flags();
  const f = await fixture({ end: "2030-10-31" });
  const r = rowOf(await preview(), f);
  assert.equal(r.state, "ready"); assert.equal(r.pastEndDate, true);
  assert.equal(part(r, "rent").amountMinor, "3000000");
});

test("MGT-169-AC6 Q1: overdue managed move-out notice remains visible pending confirmation", async () => {
  await flags();
  const a = await fixture({ start: "2027-01-01" }), b = await fixture({ start: "2027-01-01" });
  await managedNotice(a, "2027-01-20"); await managedNotice(b, "2027-01-20");
  const g = await registration(b, 12345, "2027-01-01", "2027-01-20");
  const p = await preview("admin", "2027-02-01");
  for (const f of [a, b]) {
    const r = rowOf(p, f);
    assert.equal(r.state, "unsupported");
    assert.equal(r.reason, "move_out_unconfirmed");
    assert.equal(r.totalMinor, null); assert.equal(r.digest, null);
    assert.ok(r.parts.every(p => p.amountMinor === null));
  }
  assert.deepEqual(rowOf(p, a).parts, []);
  const electricity = part(rowOf(p, b), "electricity");
  assert.equal(electricity.state, "pending_confirmation");
  assert.equal(electricity.sourceId, g.id);
});

test("MGT-169-AC6 Q1: managed move-out notice within the preview month prorates rent", async () => {
  await flags();
  const f = await fixture({ start: "2027-01-01" });
  await managedNotice(f, "2027-02-20");
  const r = rowOf(await preview("admin", "2027-02-01"), f);
  assert.equal(r.state, "ready");
  assert.equal(part(r, "rent").calculation?.days, 20);
  assert.equal(part(r, "rent").amountMinor, "2000000");
  assert.equal(r.totalMinor, "2000000");
});

test("MGT-169-AC6 Q1: preview retains terminated lease with unknown end after contractual end", async () => {
  await flags();
  const f = await fixture({ status: "terminated", end: "2030-11-30" });
  const r = rowOf(await preview(), f);
  assert.equal(r.state, "unsupported");
  assert.equal(r.reason, "end_unknown");
  assert.equal(r.totalMinor, null);
  assert.equal(r.digest, null);
});

test("MGT-169-AC6 Q1: preview retains ended and terminated leases with later managed move-out", async () => {
  await flags();
  const fixtures: Fixture[] = [];
  for (const status of ["ended", "terminated"]) {
    const f = await fixture({ status, end: "2030-11-30" });
    await managedNotice(f, "2030-12-15");
    fixtures.push(f);
  }
  const p = await preview();
  for (const f of fixtures) {
    const r = rowOf(p, f);
    assert.equal(r.state, "ready");
    assert.equal(r.reason, null);
    const rent = part(r, "rent");
    assert.equal(rent.state, "ready");
    assert.equal(rent.calculation?.basis, "prorated");
    assert.equal(rent.calculation?.days, 15);
    assert.equal(rent.amountMinor, "1500000");
    assert.equal(r.totalMinor, "1500000");
  }
});

test("MGT-169-AC6 Q2: prorated rent rounds exact half dollar up once", async () => {
  await flags();
  // NT$30,001 / 30 * 15 = NT$15,000.50, rounded to NT$15,001.
  const f = await fixture({ rent: 3000100, status: "ended", moved: "2030-12-15" });
  const r = rowOf(await preview(), f);
  assert.equal(r.state, "ready");
  assert.equal(part(r, "rent").calculation?.days, 15);
  assert.equal(part(r, "rent").calculation?.basis, "prorated");
  assert.equal(part(r, "rent").amountMinor, "1500100");
  assert.equal(r.totalMinor, "1500100");
});

test("MGT-169-AC6 Q8/Q11: existing full rent, terminal month, move-in NULL period and unknown history", async () => {
  await flags();
  const a = await fixture(), b = await fixture(), c = await fixture({ start: "2030-12-16" }), d = await fixture();
  const issued = await invoice(a, { amount: 2345600 });
  await invoice(b, { status: "void" });
  await invoice(c, { source: "move_in", start: null, end: null, amount: 1111100 });
  await invoice(d, { start: null, end: null });
  const p = await preview();
  const existing = rowOf(p, a);
  assert.equal(existing.state, "generated"); assert.equal(existing.totalMinor, "2345600"); assert.equal(existing.digest, null);
  assert.deepEqual(existing.existingInvoiceIds, [issued]);
  assert.equal(part(existing, "rent").state, "already_issued");
  assert.equal(rowOf(p, b).state, "unsupported"); assert.equal(rowOf(p, b).reason, "voided_month");
  assert.equal(rowOf(p, c).state, "generated"); assert.equal(rowOf(p, c).totalMinor, "1111100");
  assert.equal(rowOf(await preview("admin", NEXT), c).state, "ready");
  assert.equal(rowOf(p, d).state, "unsupported"); assert.equal(rowOf(p, d).reason, "historical_period_unknown");
  assert.equal(rowOf(p, d).digest, null);
});

test("MGT-169-AC6 Q8: issued rent-only month keeps stored lines; pending charges move to next month", async () => {
  await flags();
  const f = await fixture();
  const issued = await invoice(f, { amount: 2345600 });
  const g = await registration(f, 123457);
  const once = await charge(f, "fixed", "one_time", 8765);

  const current = rowOf(await preview(), f);
  assert.equal(current.state, "generated");
  assert.equal(current.totalMinor, "2345600");
  assert.equal(current.digest, null);
  assert.deepEqual(current.existingInvoiceIds, [issued]);
  assert.equal(part(current, "rent").state, "already_issued");
  assert.equal(part(current, "rent").amountMinor, "2345600");
  assert.equal(part(current, "rent").sourceId, issued);
  assert.equal(part(current, "electricity").state, "deferred");
  assert.equal(part(current, "electricity").reasonCode, "bill_already_issued");
  assert.equal(part(current, "electricity").amountMinor, null);
  assert.equal(part(current, "other").amountMinor, null);
  assert.ok(!current.parts.some(p => p.sourceId === g.id || p.sourceId === once));

  const next = rowOf(await preview("admin", NEXT), f);
  assert.equal(next.state, "ready");
  assert.equal(part(next, "rent").amountMinor, "3000000");
  const electricity = part(next, "electricity");
  assert.equal(electricity.state, "ready");
  assert.equal(electricity.sourceId, g.id);
  assert.equal(electricity.amountMinor, "123457");
  const other = part(next, "other");
  assert.equal(other.state, "ready");
  assert.equal(other.sourceId, once);
  assert.equal(other.amountMinor, "8765");
  assert.equal(next.totalMinor, "3132222");
});

test("MGT-169-AC6 Q6: deposit only first bill, full and partial MGT-110 receipt evidence", async () => {
  await flags();
  const opts = { deposit: 6000000, months: 2 };
  const a = await fixture(opts), b = await fixture(opts), c = await fixture(opts), d = await fixture(opts);
  await invoice(b, { start: "2030-11-01", end: "2030-11-30" });
  await receipt(c, 6000000); await receipt(d, 2000000);
  const p = await preview();
  assert.equal(part(rowOf(p, a), "deposit").amountMinor, "6000000");
  assert.equal(rowOf(p, a).firstBill, true);
  assert.equal(rowOf(p, b).firstBill, false); assert.equal(part(rowOf(p, b), "deposit").state, "not_applicable");
  assert.equal(part(rowOf(p, c), "deposit").reasonCode, "deposit_received"); assert.equal(part(rowOf(p, c), "deposit").state, "not_applicable");
  assert.equal(part(rowOf(p, d), "deposit").state, "pending_confirmation");
  for (const f of [b,c,d]) assert.equal(part(rowOf(p, f), "deposit").amountMinor, null);
});

test("MGT-169-AC6 Q6: voided or written-off first bill leaves deposit pending confirmation", async () => {
  await flags();
  for (const status of ["void", "written_off"]) {
    const f = await fixture({ start: "2030-11-01", deposit: 6000000, months: 2 });
    const id = await invoice(f, { source: "move_in", status, start: "2030-11-01", end: "2030-11-30" });
    await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
      VALUES($1,$2,2,'deposit','Synthetic deposit',6000000,6000000)`, [f.org, id]);
    const r = rowOf(await preview(), f);
    assert.equal(r.state, "ready"); assert.equal(r.firstBill, false);
    assert.equal(part(r, "deposit").state, "pending_confirmation");
    assert.equal(part(r, "deposit").reasonCode, "first_bill_voided");
    assert.equal(part(r, "deposit").amountMinor, null);
    assert.equal(r.totalMinor, "3000000");
  }
});

test("MGT-169-AC6 Q6: voided first bill with durable B-008 occurrence leaves deposit pending confirmation", async () => {
  await flags();
  const f = await fixture({ start: "2030-11-01", deposit: 6000000, months: 2 });
  const monthStart = "2030-11-01";
  const invoiceId = await invoice(f, { status: "void", start: monthStart, end: "2030-11-30" });
  const rentLineId = (await h.db.query("SELECT id FROM invoice_lines WHERE org_id=$1 AND invoice_id=$2 AND charge_type='rent'", [f.org, invoiceId])).rows[0].id as string;
  // Synthetic issuance receipt, matching the real occurrence envelope and the voided invoice/rent line.
  const ledgerTransactionId = randomUUID();
  const planVersion = "monthly-rent-operation-v1";
  const planDigest = "a".repeat(64);
  const snapshot = {
    version: "b008-monthly-issuance-v1", orgId: f.org, leaseId: f.lease, monthStart, amountMinor: "3000000",
    currency: "TWD", planVersion, planDigest, issuerUserId: USERS.admin, invoiceId, rentLineId, ledgerTransactionId,
    source: { leaseId: f.lease }, invoice: { id: invoiceId }, rentLine: { id: rentLineId },
    ledgerTransaction: { id: ledgerTransactionId }, ledgerEntries: [{ amountMinor: "3000000" }, { amountMinor: "-3000000" }],
  };
  await h.db.query(`INSERT INTO app.b008_monthly_rent_occurrences
    (id,org_id,lease_id,month_start,kind,amount_minor,currency,plan_version,plan_digest,
     original_issuer_user_id,original_invoice_id,original_rent_line_id,original_ledger_transaction_id,issuance_snapshot)
    VALUES($1,$2,$3,$4,'rent',3000000,'TWD',$5,$6,$7,$8,$9,$10,$11::jsonb)`,
    [randomUUID(), f.org, f.lease, monthStart, planVersion, planDigest, USERS.admin, invoiceId, rentLineId, ledgerTransactionId, JSON.stringify(snapshot)]);
  const r = rowOf(await preview(), f);
  assert.equal(r.state, "ready");
  assert.equal(r.firstBill, false);
  assert.equal(part(r, "deposit").state, "pending_confirmation");
  assert.equal(part(r, "deposit").reasonCode, "first_bill_voided");
  assert.equal(part(r, "deposit").amountMinor, null);
  assert.equal(r.totalMinor, "3000000");
});

test("MGT-169-AC6 Q3/Q7: consumed, void, current-period and after-lease registrations", async () => {
  await flags();
  const a = await fixture(), b = await fixture(), c = await fixture(), d = await fixture({ status: "ended", end: "2030-11-30" });
  const g = await registration(a, 12345);
  await invoice(a, { source: "utility", kind: "utility", allocation: g.line, amount: 12345 });
  const voided = await registration(b, 11111);
  await h.db.query("UPDATE utility_allocation_runs SET status='void',void_reason='synthetic void',voided_by=$2,voided_at=now() WHERE id=$1", [voided.run, USERS.admin]);
  await registration(c, 22223, "2030-12-01", "2030-12-31");
  await registration(d, 33333);
  const p = await preview();
  assert.equal(part(rowOf(p, a), "electricity").amountMinor, null);
  assert.equal(part(rowOf(p, b), "electricity").reasonCode, "electricity_changed");
  assert.equal(part(rowOf(p, b), "electricity").state, "pending_confirmation");
  assert.equal(part(rowOf(p, c), "electricity").state, "deferred");
  assert.equal(part(rowOf(await preview("admin", NEXT), c), "electricity").amountMinor, "22223");
  const late = rowOf(p, d);
  assert.equal(late.state, "unsupported"); assert.equal(late.reason, "electricity_after_lease_end");
  assert.equal(late.totalMinor, null); assert.equal(part(late, "electricity").amountMinor, null);
});

test("MGT-169-AC6 Q5: fixed monthly/one-time versus unsupported charge schedules", async () => {
  await flags();
  const f = await fixture();
  const fixed = await charge(f), once = await charge(f, "fixed", "one_time", 8765);
  const percent = await charge(f, "percent"), quarterly = await charge(f, "fixed", "quarterly");
  const r = rowOf(await preview(), f);
  for (const [id, amount] of [[fixed,"150000"],[once,"8765"]] as const) {
    const p = r.parts.find(p => p.sourceId === id);
    assert.equal(p?.state, "ready"); assert.equal(p?.amountMinor, amount);
  }
  for (const id of [percent, quarterly]) {
    const p = r.parts.find(p => p.sourceId === id);
    assert.equal(p?.reasonCode, "charge_unverified"); assert.equal(p?.state, "pending_confirmation"); assert.equal(p?.amountMinor, null);
  }
  assert.equal(r.totalMinor, "3158765");
});

test("MGT-169-AC6: admin/accountant effective admission, tenant separation, flags and read-only", async () => {
  await flags();
  const f = await fixture(), foreign = await fixture({ org: ORG2_ID });
  for (const who of ["admin", "accountant"] as const) {
    const p = await preview(who, MONTH, true);
    assert.equal(rowOf(p, f).state, "ready");
    assert.ok(!p.rows?.some(r => r.leaseId === foreign.lease));
  }
  for (const who of ["manager", "maintenance", "tenant"] as const) await assert.rejects(preview(who), code("42501"));
  const c = await h.begin("admin");
  try {
    await c.query("SELECT set_config('app.active_org_id',$1,true)", [ORG2_ID]);
    await assert.rejects(h.call(c,"j32_full_bill_preview",[MONTH]), code("42501"));
  } finally { await h.close(c); }
  const revoked = h.sessions.accountant;
  await h.db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [revoked]);
  try { await assert.rejects(preview("accountant"), code("42501")); }
  finally { await h.db.query("UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1", [revoked]); }
  // The earlier preview-only scenarios intentionally left registrations unbilled.
  await reconcileUnbilledElectricityForTest(h.db, ORG_ID);
  for (const [full,billing] of [[false,true],[true,false]] as const) {
    await flags(full,billing);
    assert.deepEqual(await preview(), {status:"disabled"});
  }
  await flags();
  await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled','true'::text,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='full_bill_v1'", [ORG_ID]);
  assert.deepEqual(await preview(), {status:"disabled"}, "string true is not a boolean");
  await flags();
  await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids','[]'::jsonb) WHERE key='full_bill_v1'");
  assert.deepEqual(await preview(), {status:"disabled"}, "empty allowlist denies");
  await flags();
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('full_bill_v1','true'::text) WHERE id=$1", [ORG_ID]);
  assert.deepEqual(await preview(), {status:"disabled"}, "string org override is not a boolean");
  await flags();
  assert.deepEqual(await preview("admin","2030-12-02"), {status:"invalid"});
});

test("MGT-169-AC6: stable canonical digest, material rent changes, non-ready digest null", async () => {
  await flags();
  const f = await fixture();
  const a = rowOf(await preview(), f);
  assert.match(a.digest ?? "", /^[0-9a-f]{64}$/);
  assert.equal(rowOf(await preview(), f).digest, a.digest);
  await h.db.query("UPDATE leases SET rent_amount_minor=3100000 WHERE id=$1", [f.lease]);
  const b = rowOf(await preview(), f);
  assert.notEqual(b.digest, a.digest);
  await invoice(f);
  assert.equal(rowOf(await preview(), f).digest, null);
});

test("MGT-169-AC6: gateway rejects unauthorized or revoked sessions before both OFF flags", async () => {
  await flags(false, false);
  try {
    assert.deepEqual(await preview(), { status: "disabled" });
    for (const who of ["manager", "tenant"] as const) await assert.rejects(preview(who), code("42501"));
    const revoked = h.sessions.accountant;
    await h.db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [revoked]);
    try {
      await assert.rejects(preview("accountant"), code("42501"));
    } finally {
      await h.db.query("UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1", [revoked]);
    }
  } finally {
    await flags();
  }
});
