import { enableFullBillForTest, reconcileUnbilledElectricityForTest } from "./fixtures/j32-full-bill";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { scheduleHarness, ORG_ID, USERS, type Who } from "./r34-handover-schedule-fixtures";
import { buildStoredConsent } from "./consent";
import { fullBillRequestId, generateFullBills } from "./j32-full-bill-generate";
import type { Session } from "./types";

// J3 step 2 S2a (MGT-169-AC6 amended, AC7): disposable database, real service-only issue command.
const MONTH = "2030-12-01";
const NEXT = "2031-01-01";
const GATEWAY = "app.j32_full_bill_issue(uuid,uuid,text,uuid,uuid,uuid,date,text)";
const HELPERS = [
  "app.j32_issue_append_only()",
  "app.j32_issue_result(text,uuid,uuid,uuid,text,bigint,boolean)",
  "app.j32_issue_authority(uuid,uuid,text,uuid)",
  "app.j32_issue_flags_on(uuid)",
];
const TABLES = ["app.j32_full_bill_occurrences", "app.j32_full_bill_commands"];
const ZERO = "0".repeat(64);
type Part = { kind: string; state: string; amountMinor: string | null; sourceId: string | null };
type Row = { leaseId: string; state: string; reason: string | null; totalMinor: string | null; digest: string | null; dueDate: string | null; parts: Part[]; existingInvoiceIds: string[] | null };
type Preview = { status: string; rows?: Row[] };
type Result = { status: string; occurrenceId?: string; invoiceId?: string; requestId?: string; planDigest?: string; amountMinor?: string; replay?: boolean; reason?: string };
type Fixture = { org: string; property: string; unit: string; lease: string; payer: string };
let h: Awaited<ReturnType<typeof scheduleHarness>>;
const code = (expected: string) => (e: unknown) => (e as { code?: string }).code === expected;

async function flags(full = true, preview = true, rent = true) {
  for (const [key, on] of [["full_bill_v1", full], ["billing_previews", preview], ["monthly_rent_posting", rent]] as const) {
    if (key === "full_bill_v1" && on) {
      await enableFullBillForTest(h.db, ORG_ID);
      continue;
    }
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)) WHERE key=$1", [key, on, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
  }
}
async function preview(month = MONTH, who: Who = "admin"): Promise<Preview> {
  const c = await h.begin(who);
  try { return await h.call(c, "j32_full_bill_preview", [month], who) as unknown as Preview; }
  finally { await h.close(c); }
}
function rowOf(p: Preview, f: Fixture): Row {
  assert.equal(p.status, "ready");
  const r = p.rows?.find(r => r.leaseId === f.lease);
  assert.ok(r, f.lease);
  return r;
}
const part = (r: Row, kind: string) => { const p = r.parts.find(p => p.kind === kind); assert.ok(p, kind); return p; };
async function issue(f: Fixture, digest: string | null, opts: { who?: Who; request?: string; month?: string } = {}): Promise<Result> {
  const who = opts.who ?? "admin";
  const c = await h.begin(who);
  try {
    const r = await h.call(c, "j32_full_bill_issue", [opts.request ?? randomUUID(), f.lease, opts.month ?? MONTH, digest], who) as unknown as Result;
    await c.query("COMMIT");
    return r;
  } finally { await h.close(c); }
}
async function ready(f: Fixture, month = MONTH) {
  const r = rowOf(await preview(month), f);
  assert.equal(r.state, "ready", JSON.stringify(r));
  assert.match(r.digest ?? "", /^[0-9a-f]{64}$/);
  return r;
}
async function fixture(opts: { rent?: number; start?: string; deposit?: number; months?: number | null; method?: string } = {}): Promise<Fixture> {
  const org = ORG_ID;
  const property = (await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'J32 issue synthetic','TW','TWD','Asia/Taipei') RETURNING id", [org])).rows[0].id as string;
  const unit = (await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'A','whole_unit',$3) RETURNING id", [org, property, opts.method ?? "by_reading"])).rows[0].id as string;
  const lease = (await h.db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor,deposit_months)
    VALUES($1,$2,$3,$3,'active','imported',$4,'TWD',$5,$6,$7) RETURNING id`,
    [org, property, unit, opts.start ?? "2030-01-01", opts.rent ?? 3000000, opts.deposit ?? 0, opts.months ?? null])).rows[0].id as string;
  const payer = (await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant LIMIT 1", [org, USERS.tenant])).rows[0].id as string;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, payer]);
  return { org, property, unit, lease, payer };
}
async function registration(f: Fixture, amount: number, start = "2030-11-01", end = "2030-11-30") {
  const rate = amount / 100;
  // One main electricity meter per unit: a second registration reuses it.
  const meter = ((await h.db.query("SELECT id FROM meters WHERE org_id=$1 AND unit_id=$2 AND utility='electricity' LIMIT 1", [f.org, f.unit])).rows[0]?.id ??
    (await h.db.query(`INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit)
    VALUES($1,$2,$3,'electricity','tenant','none','fixed_rate',$4) RETURNING id`, [f.org, f.property, f.unit, rate])).rows[0].id) as string;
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
async function invoice(f: Fixture, status = "open") {
  const id = (await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,period_end,status,source,void_reason)
    VALUES($1,$2,$3,$4,$5,'TWD',$6,$6,'2030-12-31',$7,'recurring',$8) RETURNING id`,
    [f.org, f.property, f.lease, f.payer, "J32I-" + randomUUID(), MONTH, status, status === "void" ? "synthetic void" : null])).rows[0].id as string;
  await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,service_period)
    VALUES($1,$2,1,'rent','Synthetic',3000000,3000000,daterange($3::date,'2030-12-31'::date,'[]'))`, [f.org, id, MONTH]);
  return id;
}
async function writes(f: Fixture) {
  const q = async (sql: string) => Number((await h.db.query(sql, [f.lease])).rows[0].n);
  return {
    invoices: await q("SELECT count(*) n FROM invoices WHERE lease_id=$1"),
    occurrences: await q("SELECT count(*) n FROM app.j32_full_bill_occurrences WHERE lease_id=$1"),
    commands: await q("SELECT count(*) n FROM app.j32_full_bill_commands c JOIN app.j32_full_bill_occurrences o ON o.id=c.occurrence_id WHERE o.lease_id=$1"),
    ledger: await q("SELECT count(*) n FROM ledger_transactions WHERE lease_id=$1"),
  };
}
async function lines(invoiceId: string) {
  return (await h.db.query(`SELECT line_no, charge_type::text kind, amount_minor::text amount, allocation_line_id, lease_charge_id,
      service_period::text period FROM invoice_lines WHERE invoice_id=$1 ORDER BY line_no`, [invoiceId])).rows;
}
async function ledger(invoiceId: string) {
  return (await h.db.query(`SELECT e.account::text account, sum(e.amount_minor)::text amount FROM ledger_entries e
      WHERE e.invoice_id=$1 GROUP BY 1 ORDER BY 1`, [invoiceId])).rows.reduce((a: Record<string, string>, r) => ({ ...a, [r.account]: r.amount }), {});
}

test.before(async () => { h = await scheduleHarness(); });
test.after(async () => { await h?.cleanup(); });

test("J3.2 S2a: private ACL, pinned definer search path, RLS receipts without grants", async () => {
  for (const fn of [GATEWAY, ...HELPERS]) {
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, role === "service_role" && fn === GATEWAY, role + " " + fn);
    const p = (await h.db.query(`SELECT prosecdef,proconfig,NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') private FROM pg_proc WHERE oid=$1::regprocedure`, [fn])).rows[0];
    assert.deepEqual(p, { prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"], private: true }, fn);
  }
  for (const t of TABLES) {
    assert.equal((await h.db.query("SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass", [t])).rows[0].relrowsecurity, true, t);
    for (const role of ["anon", "authenticated", "service_role"])
      for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"])
        assert.equal((await h.db.query("SELECT has_table_privilege($1,$2,$3) ok", [role, t, priv])).rows[0].ok, false, `${t} ${role} ${priv}`);
  }
});

test("J3.2 S2a: three flags, input checks and authority before any write", async () => {
  await flags();
  const f = await fixture();
  const r = await ready(f);
  for (const [full, prev, rent] of [[false, true, true], [true, false, true], [true, true, false]] as const) {
    await flags(full, prev, rent);
    assert.deepEqual(await issue(f, r.digest), { status: "rejected_disabled" });
  }
  await flags();
  assert.deepEqual(await issue(f, r.digest, { month: "2030-12-02" }), { status: "rejected_invalid" });
  assert.deepEqual(await issue(f, "not-a-digest"), { status: "rejected_invalid" });
  assert.deepEqual(await issue(f, null), { status: "rejected_invalid" });
  for (const who of ["manager", "maintenance", "tenant"] as const) await assert.rejects(issue(f, r.digest, { who }), code("42501"));
  const revoked = h.sessions.accountant;
  await h.db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [revoked]);
  try { await assert.rejects(issue(f, r.digest, { who: "accountant" }), code("42501")); }
  finally { await h.db.query("UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1", [revoked]); }
  const c = await h.begin("admin");
  try {
    await assert.rejects(c.query("SELECT app.j32_full_bill_issue($1,$2,'live',$3,$4,$5,$6,$7)",
      [ORG_ID, ORG_ID, h.sessions.accountant, randomUUID(), f.lease, MONTH, r.digest]), code("42501"), "another user's session");
  } finally { await h.close(c); }
  assert.deepEqual(await writes(f), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 });
});

test("J3.2 S2a AC7: rent, registered electricity and a fixed monthly charge become one bill matching the preview", async () => {
  await flags();
  const f = await fixture();
  const g = await registration(f, 128000);
  const ch = await charge(f);
  const r = await ready(f);
  assert.equal(r.totalMinor, "3278000");
  const out = await issue(f, r.digest, { who: "accountant" });
  assert.equal(out.status, "created");
  assert.equal(out.amountMinor, r.totalMinor);
  assert.equal(out.planDigest, r.digest);
  assert.equal(out.replay, false);
  const inv = (await h.db.query(`SELECT i.invoice_number, i.total_minor::text total, i.status::text status, i.source::text source,
      i.issue_date::text issued, i.due_date::text due, i.period_start::text ps, i.period_end::text pe, i.ledger_transaction_id,
      i.bill_to_contact_id payer, i.created_by,
      (now() AT TIME ZONE o.timezone)::date::text today, to_char((now() AT TIME ZONE 'Asia/Taipei')::date,'YYYYMM') ym
      FROM invoices i JOIN organizations o ON o.id=i.org_id WHERE i.id=$1`, [out.invoiceId])).rows[0];
  assert.equal(inv.total, "3278000");
  assert.equal(inv.status, "open");
  assert.equal(inv.source, "recurring");
  assert.equal(inv.issued, inv.today, "issue date is the org's today");
  assert.equal(inv.due, r.dueDate);
  assert.deepEqual([inv.ps, inv.pe], ["2030-12-01", "2030-12-31"]);
  assert.match(inv.invoice_number, new RegExp(`^INV-${inv.ym}-\\d{4,}$`));
  assert.equal(inv.payer, f.payer);
  assert.equal(inv.created_by, USERS.accountant);
  assert.deepEqual((await lines(out.invoiceId!)).map(l => [l.line_no, l.kind, l.amount, l.allocation_line_id, l.lease_charge_id, l.period]), [
    [1, "rent", "3000000", null, null, "[2030-12-01,2031-01-01)"],
    [2, "utility", "128000", g.line, null, "[2030-11-01,2030-12-01)"],
    [3, "add_on", "150000", null, ch, "[2030-12-01,2031-01-01)"],
  ]);
  assert.deepEqual(await ledger(out.invoiceId!), { other_income: "-278000", rental_income: "-3000000", tenant_receivable: "3278000" });
  const al = (await h.db.query(`SELECT al.posted_invoice_id, al.posted_amount_minor::text amount, t.source_table, t.source_id,
      (SELECT sum(amount_minor)::text FROM ledger_entries e WHERE e.transaction_id=t.id) net
      FROM utility_allocation_lines al JOIN ledger_transactions t ON t.id=al.posted_ledger_transaction_id WHERE al.id=$1`, [g.line])).rows[0];
  assert.deepEqual(al, { posted_invoice_id: out.invoiceId, amount: "128000", source_table: "utility_allocation_lines", source_id: g.line, net: "0" });
  const main = (await h.db.query("SELECT source_table, source_id FROM ledger_transactions WHERE id=$1", [inv.ledger_transaction_id])).rows[0];
  assert.deepEqual(main, { source_table: "invoices", source_id: out.invoiceId });
  const occ = (await h.db.query("SELECT invoice_id, plan_digest, total_minor::text total, issuer_user_id, snapshot FROM app.j32_full_bill_occurrences WHERE id=$1", [out.occurrenceId])).rows[0];
  assert.equal(occ.invoice_id, out.invoiceId);
  assert.equal(occ.total, "3278000");
  assert.equal(occ.issuer_user_id, USERS.accountant);
  assert.equal(occ.snapshot.invoiceNumber, inv.invoice_number);
  assert.equal(occ.snapshot.plan.digest, r.digest);
  assert.ok(!("tenant" in occ.snapshot.plan) && !("place" in occ.snapshot.plan), "no tenant or place in the receipt");
  // The preview now shows the stored bill; the consumed electricity does not come back next month; the charge does.
  const after = rowOf(await preview(), f);
  assert.equal(after.state, "generated");
  assert.equal(after.totalMinor, "3278000");
  assert.deepEqual(after.existingInvoiceIds, [out.invoiceId]);
  const next = await ready(f, NEXT);
  assert.notEqual(part(next, "electricity").state, "ready");
  assert.equal(part(next, "other").amountMinor, "150000");
  // Receipts are append-only.
  for (const t of TABLES) {
    await assert.rejects(h.db.query(`UPDATE ${t} SET created_at=created_at WHERE org_id=$1`, [ORG_ID]), code("42501"), t);
    await assert.rejects(h.db.query(`DELETE FROM ${t} WHERE org_id=$1`, [ORG_ID]), code("42501"), t);
    await assert.rejects(h.db.query(`TRUNCATE ${t} CASCADE`), code("42501"), t);
  }
});

test("J3.2 S2a Q6: first bill writes prorated rent and the deposit to deposits_held", async () => {
  await flags();
  const f = await fixture({ start: "2030-12-16", rent: 2400000, deposit: 4800000, months: 2 });
  const r = await ready(f);
  assert.equal(r.totalMinor, "6080000");
  const out = await issue(f, r.digest);
  assert.equal(out.status, "created");
  assert.deepEqual((await lines(out.invoiceId!)).map(l => [l.kind, l.amount, l.period]), [
    ["rent", "1280000", "[2030-12-16,2031-01-01)"],
    ["deposit", "4800000", null],
  ]);
  assert.deepEqual(await ledger(out.invoiceId!), { deposits_held: "-4800000", rental_income: "-1280000", tenant_receivable: "6080000" });
  assert.equal(rowOf(await preview(), f).state, "generated");
  assert.equal(part(await ready(f, NEXT), "deposit").state, "not_applicable");
});

test("J3.2 S2a Q3/Q5: 下期列入 and 待確認 parts stay off the bill", async () => {
  await flags();
  const f = await fixture();
  const pending = await charge(f, "percent");
  const r = await ready(f);
  assert.equal(part(r, "electricity").state, "deferred");
  assert.equal(part(r, "other").state, "pending_confirmation");
  const out = await issue(f, r.digest);
  assert.equal(out.status, "created");
  assert.equal(out.amountMinor, "3000000");
  assert.deepEqual((await lines(out.invoiceId!)).map(l => l.kind), ["rent"]);
  assert.equal((await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE lease_charge_id=$1", [pending])).rows[0].n, 0);
  assert.deepEqual(await ledger(out.invoiceId!), { rental_income: "-3000000", tenant_receivable: "3000000" });
});

test("J3.2 S2a: replay, already issued and conflicting requests never write twice", async () => {
  await flags();
  const f = await fixture();
  const r = await ready(f);
  const request = randomUUID();
  const first = await issue(f, r.digest, { request });
  assert.equal(first.status, "created");
  const replay = await issue(f, r.digest, { request });
  assert.deepEqual(replay, { ...first, replay: true });
  assert.deepEqual(await issue(f, ZERO, { request }), { status: "rejected_conflict" }, "same request, other intent");
  const other = randomUUID();
  const again = await issue(f, r.digest, { request: other, who: "accountant" });
  assert.deepEqual(again, { ...first, status: "already_issued", requestId: other, replay: false });
  assert.deepEqual(await issue(f, r.digest, { request: other, who: "accountant" }), { ...again, replay: true });
  assert.deepEqual(await issue(f, ZERO), { ...first, status: "already_issued", requestId: (await h.db.query(
    "SELECT request_id FROM app.j32_full_bill_commands WHERE occurrence_id=$1 ORDER BY created_at DESC LIMIT 1", [first.occurrenceId])).rows[0].request_id, replay: false },
    "an issued month answers already_issued before the digest is compared");
  assert.deepEqual(await writes(f), { invoices: 1, occurrences: 1, commands: 3, ledger: 1 });
});

test("J3.2 S2a: a stale preview is a conflict and writes nothing; the fresh one issues", async () => {
  await flags();
  const f = await fixture();
  const stale = await ready(f);
  await h.db.query("UPDATE leases SET rent_amount_minor=3100000 WHERE id=$1", [f.lease]);
  assert.deepEqual(await issue(f, stale.digest), { status: "rejected_conflict" });
  assert.deepEqual(await writes(f), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 });
  const fresh = await ready(f);
  const out = await issue(f, fresh.digest);
  assert.equal(out.status, "created");
  assert.equal(out.amountMinor, "3100000");
});

test("J3.2 S2a: a voided month is refused; a month another writer issued is already_issued without a receipt", async () => {
  await flags();
  const voided = await fixture();
  await invoice(voided, "void");
  assert.equal(rowOf(await preview(), voided).reason, "voided_month");
  assert.deepEqual(await issue(voided, ZERO), { status: "unsupported", reason: "voided_month" });
  assert.deepEqual(await writes(voided), { invoices: 1, occurrences: 0, commands: 0, ledger: 0 });
  const other = await fixture();
  await invoice(other);
  assert.equal(rowOf(await preview(), other).state, "generated");
  assert.deepEqual(await issue(other, ZERO), { status: "already_issued" });
  assert.deepEqual(await writes(other), { invoices: 1, occurrences: 0, commands: 0, ledger: 0 });
});

test("J3.2 S2a: a voided issued bill is never regenerated", async () => {
  await flags();
  const f = await fixture();
  const out = await issue(f, (await ready(f)).digest);
  assert.equal(out.status, "created");
  // The real B-124 stop rows, then the void, in one transaction: the b124_invoice_stop_guard admits it. No guard is bypassed.
  await h.db.query("BEGIN");
  try {
    const request = randomUUID();
    await h.db.query(`INSERT INTO app.b124_stop_commands(org_id,actor_id,request_id,lease_id,bill_month,kind,reason_digest,invoice_ids,outcome)
      VALUES($1,$2,$3,$4,$5,'void',$6,ARRAY[$7::uuid],'stopped')`, [ORG_ID, USERS.admin, request, f.lease, MONTH, "a".repeat(64), out.invoiceId]);
    await h.db.query(`INSERT INTO app.b124_invoice_stops(org_id,lease_id,invoice_id,bill_month,actor_id,request_id,kind,reason,amount_minor,currency,tx_id)
      VALUES($1,$2,$3,$4,$5,$6,'void','Synthetic: billed in error',3000000,'TWD',txid_current())`, [ORG_ID, f.lease, out.invoiceId, MONTH, USERS.admin, request]);
    await h.db.query("UPDATE invoices SET status='void', voided_at=clock_timestamp(), void_reason='b124:stopped' WHERE id=$1", [out.invoiceId]);
    await h.db.query("COMMIT");
  } catch (error) { await h.db.query("ROLLBACK"); throw error; }
  const r = rowOf(await preview(), f);
  assert.equal(r.state, "unsupported");
  assert.equal(r.reason, "voided_month");
  const again = await issue(f, ZERO);
  assert.equal(again.status, "already_issued", "the occurrence survives the void");
  assert.equal(again.invoiceId, out.invoiceId);
  assert.equal((await writes(f)).invoices, 1);
});

test("J3.2 S2a: two concurrent requests for one lease and month issue one bill", async () => {
  await flags();
  const f = await fixture();
  await registration(f, 96000);
  const r = await ready(f);
  const results = await Promise.all([issue(f, r.digest), issue(f, r.digest, { who: "accountant" })]);
  assert.deepEqual(results.map(x => x.status).sort(), ["already_issued", "created"]);
  assert.equal(results[0].invoiceId, results[1].invoiceId);
  assert.deepEqual(await writes(f), { invoices: 1, occurrences: 1, commands: 2, ledger: 2 });
});

test("J3.2 S2a: concurrent bills for different leases take distinct invoice numbers", async () => {
  await flags();
  const a = await fixture(), b = await fixture();
  const [ra, rb] = [await ready(a), await ready(b)];
  const [x, y] = await Promise.all([issue(a, ra.digest), issue(b, rb.digest)]);
  assert.equal(x.status, "created");
  assert.equal(y.status, "created");
  const numbers = (await h.db.query("SELECT invoice_number FROM invoices WHERE id = ANY($1::uuid[])", [[x.invoiceId, y.invoiceId]])).rows.map(r => r.invoice_number);
  assert.equal(new Set(numbers).size, 2);
});

async function blockedOnLock() {
  for (let i = 0; i < 200; i++) {
    const n = (await h.db.query("SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%j32_full_bill_issue%'")).rows[0].n;
    if (n > 0) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error("issue never waited on the lock");
}
async function holdingInvoiceSeq<T>(during: () => Promise<void>, run: () => Promise<T>): Promise<T> {
  const holder = await h.begin("admin");
  try {
    await holder.query("SELECT pg_advisory_xact_lock(hashtext('invoice-seq'), hashtext($1::text))", [ORG_ID]);
    const pending = run();
    pending.catch(() => undefined);
    await blockedOnLock();
    await during();
    await holder.query("COMMIT");
    return await pending;
  } finally { await h.close(holder); }
}

test("J3.2 S2a: authority and flags are checked again after the invoice-seq wait", async () => {
  await flags();
  const f = await fixture();
  await registration(f, 52000);
  const r = await ready(f);
  const revoked = h.sessions.accountant;
  try {
    await assert.rejects(holdingInvoiceSeq(
      async () => { await h.db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [revoked]); },
      () => issue(f, r.digest, { who: "accountant" })), code("42501"));
  } finally { await h.db.query("UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1", [revoked]); }
  assert.deepEqual(await writes(f), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 });
  // The activation contract now requires reconciliation before an OFF transition.
  await reconcileUnbilledElectricityForTest(h.db, ORG_ID);
  const reconciled = await ready(f);
  assert.deepEqual(await holdingInvoiceSeq(() => flags(false), () => issue(f, reconciled.digest)), { status: "rejected_disabled" });
  assert.deepEqual(await writes(f), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 });
  await flags();
  assert.equal((await issue(f, reconciled.digest)).status, "created");
});

test("J3.2 S2a Q4/Q5: two electricity lines and a one-time charge; the one-time charge is billed once", async () => {
  await flags();
  const f = await fixture();
  const g1 = await registration(f, 40001, "2030-10-01", "2030-10-31");
  const g2 = await registration(f, 50002);
  const once = await charge(f, "fixed", "one_time", 200000);
  const r = await ready(f);
  assert.equal(r.totalMinor, String(3000000 + 40001 + 50002 + 200000));
  const out = await issue(f, r.digest);
  assert.equal(out.status, "created");
  assert.deepEqual((await lines(out.invoiceId!)).map(l => [l.kind, l.amount, l.allocation_line_id, l.lease_charge_id, l.period]), [
    ["rent", "3000000", null, null, "[2030-12-01,2031-01-01)"],
    ["utility", "40001", g1.line, null, "[2030-10-01,2030-11-01)"],
    ["utility", "50002", g2.line, null, "[2030-11-01,2030-12-01)"],
    ["add_on", "200000", null, once, null],
  ]);
  assert.deepEqual(await ledger(out.invoiceId!), { other_income: "-290003", rental_income: "-3000000", tenant_receivable: "3290003" });
  assert.equal((await writes(f)).ledger, 3, "one invoice transaction and one per electricity line");
  const next = await ready(f, NEXT);
  assert.equal(part(next, "other").state, "not_applicable", "the one-time charge does not come back");
  assert.equal(next.totalMinor, "3000000");
});

test("J3.2 S2a: a request id reused for another lease is a conflict", async () => {
  await flags();
  const a = await fixture(), b = await fixture();
  const request = randomUUID();
  assert.equal((await issue(a, (await ready(a)).digest, { request })).status, "created");
  assert.deepEqual(await issue(b, (await ready(b)).digest, { request }), { status: "rejected_conflict" });
  assert.deepEqual(await writes(b), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 });
});

test("J3.2 S2a: a zero electricity line is written without pointers or a ledger transaction", async () => {
  await flags();
  const f = await fixture();
  const g = await registration(f, 0);
  const r = await ready(f);
  assert.equal(part(r, "electricity").amountMinor, "0");
  const out = await issue(f, r.digest);
  assert.equal(out.status, "created");
  assert.deepEqual((await lines(out.invoiceId!)).map(l => [l.kind, l.amount]), [["rent", "3000000"], ["utility", "0"]]);
  const al = (await h.db.query("SELECT posted_invoice_id, posted_ledger_transaction_id, posted_amount_minor::text amount FROM utility_allocation_lines WHERE id=$1", [g.line])).rows[0];
  assert.deepEqual(al, { posted_invoice_id: null, posted_ledger_transaction_id: null, amount: null }, "a settled zero line, as utility posting leaves it");
  assert.equal((await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE allocation_line_id=$1", [g.line])).rows[0].n, 1);
  assert.notEqual(part(await ready(f, NEXT), "electricity").state, "ready", "the zero registration is used");
  assert.equal((await writes(f)).ledger, 1);
});

test("J3.2 S2a: the plan is read after the invoice-seq wait (a change committed during the wait is seen)", async () => {
  await flags();
  const edited = await fixture();
  const stale = await ready(edited);
  assert.deepEqual(await holdingInvoiceSeq(
    async () => { await h.db.query("UPDATE leases SET rent_amount_minor=3100000 WHERE id=$1", [edited.lease]); },
    () => issue(edited, stale.digest)), { status: "rejected_conflict" });
  assert.deepEqual(await writes(edited), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 });
  const billed = await fixture();
  const seen = await ready(billed);
  assert.deepEqual(await holdingInvoiceSeq(async () => { await invoice(billed); }, () => issue(billed, seen.digest)),
    { status: "already_issued" }, "another writer's bill for the month, committed during the wait");
  assert.deepEqual(await writes(billed), { invoices: 1, occurrences: 0, commands: 0, ledger: 0 });
});

test("J3.2 S2a: electricity registered from a run the issue did not lock is a conflict, then billed on retry", async () => {
  await flags();
  const f = await fixture();
  await registration(f, 30000, "2030-10-01", "2030-10-31");
  // The owner connection holds invoice-seq and registers November uncommitted, so the issue locks only October's run;
  // the digest the viewer sends already includes November (computed in that same transaction).
  await h.db.query("BEGIN");
  let pending: Promise<Result> | undefined;
  try {
    await h.db.query("SELECT pg_advisory_xact_lock(hashtext('invoice-seq'), hashtext($1::text))", [ORG_ID]);
    await registration(f, 45000);
    const digest = (await h.db.query(`SELECT app.j32_full_bill_plan($1,$2,$3,(now() AT TIME ZONE o.timezone)::date)->>'digest' d
      FROM organizations o WHERE o.id=$1`, [ORG_ID, f.lease, MONTH])).rows[0].d as string;
    assert.match(digest, /^[0-9a-f]{64}$/);
    pending = issue(f, digest);
    pending.catch(() => undefined);
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i++) {
      await h.db.query("SELECT pg_stat_clear_snapshot()");
      waiting = (await h.db.query("SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%j32_full_bill_issue%'")).rows[0].n > 0;
      if (!waiting) await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(waiting, "the issue waits on invoice-seq");
    await h.db.query("COMMIT");
  } catch (error) { await h.db.query("ROLLBACK"); throw error; }
  assert.deepEqual(await pending, { status: "rejected_conflict" }, "November's run was not locked by this request");
  assert.deepEqual(await writes(f), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 });
  const after = await ready(f);
  assert.equal(after.totalMinor, String(3000000 + 30000 + 45000));
  assert.equal((await issue(f, after.digest)).status, "created", "a retry locks both runs");
});


test("J3.2 S2a: a paused member (B-056 trial ended, another member kept) cannot issue", async () => {
  await flags();
  const f = await fixture();
  const r = await ready(f);
  // Owner-side fixture, restored exactly afterwards: pricing_trial ON, trial ended, the admin is the kept member.
  const before = {
    setting: (await h.db.query("SELECT value FROM platform_settings WHERE key='pricing_trial'")).rows[0]?.value ?? null,
    flag: (await h.db.query("SELECT feature_flags->'pricing_trial' v FROM organizations WHERE id=$1", [ORG_ID])).rows[0].v,
    trial: (await h.db.query("SELECT count(*)::int n FROM app.b056_org_trials WHERE org_id=$1", [ORG_ID])).rows[0].n,
  };
  assert.equal(before.trial, 0, "fixture: no trial row to restore");
  try {
    await h.db.query("INSERT INTO platform_settings(key,value) VALUES('pricing_trial',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
    await h.db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"pricing_trial":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    const kept = (await h.db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.admin])).rows[0].id;
    await h.db.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at,kept_member_id)
      VALUES($1,'standard','settings',now()-interval '15 days',clock_timestamp()-interval '1 hour',$2)`, [ORG_ID, kept]);
    assert.equal((await h.db.query("SELECT app.b056_member_paused($1,$2) p", [ORG_ID, USERS.accountant])).rows[0].p, true, "fixture: the accountant is paused");
    await assert.rejects(issue(f, r.digest, { who: "accountant" }), code("42501"));
  } finally {
    await h.db.query("DELETE FROM app.b056_org_trials WHERE org_id=$1", [ORG_ID]);
    if (before.setting === null) await h.db.query("DELETE FROM platform_settings WHERE key='pricing_trial'");
    else await h.db.query("UPDATE platform_settings SET value=$1 WHERE key='pricing_trial'", [before.setting]);
    if (before.flag === null) await h.db.query("UPDATE organizations SET feature_flags=feature_flags-'pricing_trial' WHERE id=$1", [ORG_ID]);
    else await h.db.query("UPDATE organizations SET feature_flags=jsonb_set(feature_flags,'{pricing_trial}',$2::jsonb) WHERE id=$1", [ORG_ID, JSON.stringify(before.flag)]);
  }
  assert.equal((await h.db.query("SELECT app.b056_member_paused($1,$2) p", [ORG_ID, USERS.accountant])).rows[0].p, false, "fixture restored");
  assert.deepEqual(await writes(f), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 });
  assert.equal((await issue(f, r.digest, { who: "accountant" })).status, "created", "unpaused once the fixture is gone");
});

// S2c (MGT-169-AC7): the 產生 action's server code against the real writer. The harness points DATABASE_URL at the clone.
function staffSession(who: "admin" | "accountant" | "manager"): Session {
  return { userId: USERS[who], sessionId: h.sessions[who], email: "", name: who, kind: "staff", role: who, orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") } as Session;
}
test("J3.2 S2c: 產生 issues each ready lease once, equal to the preview; pressing again replays; a stale digest fails only its lease", async () => {
  await flags();
  const a = await fixture(), b = await fixture({ rent: 2400000 }), c = await fixture({ rent: 1800000 });
  const ra = await ready(a), rb = await ready(b);
  await ready(c);
  const month = MONTH.slice(0, 7);
  const rows = [{ leaseId: a.lease, digest: ra.digest }, { leaseId: b.lease, digest: rb.digest }, { leaseId: c.lease, digest: ZERO }];
  const first = await generateFullBills(staffSession("admin"), { month, rows });
  assert.deepEqual(first.outcomes.map(o => [o.leaseId, o.status, o.code ?? null]),
    [[a.lease, "issued", null], [b.lease, "issued", null], [c.lease, "failed", "rejected_conflict"]]);
  assert.deepEqual(first.totals, { generated: 2, failed: 1 });
  for (const [f, r] of [[a, ra], [b, rb]] as const) {
    const total = (await h.db.query("SELECT total_minor::text t FROM invoices WHERE lease_id=$1 AND status<>'void'", [f.lease])).rows.map(x => x.t);
    assert.deepEqual(total, [r.totalMinor], "the generated bill equals the preview (MGT-12)");
  }
  assert.deepEqual(await writes(c), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 }, "a failed lease writes nothing");
  // Same rows again by the same user (double click): the deterministic request ids replay; nothing new is written.
  const again = await generateFullBills(staffSession("admin"), { month, rows: rows.slice(0, 2) });
  assert.deepEqual(again.outcomes.map(o => o.status), ["replayed", "replayed"]);
  for (const f of [a, b]) assert.deepEqual(await writes(f), { invoices: 1, occurrences: 1, commands: 1, ledger: 1 });
  // Another user pressing the same rows gets already_issued (S2a: a replay is bound to its requester). S2a keeps a
  // receipt for that request (one more command row), but no second bill, occurrence or ledger entry.
  const other = await generateFullBills(staffSession("accountant"), { month, rows: rows.slice(0, 2) });
  assert.deepEqual(other.outcomes.map(o => o.status), ["already_issued", "already_issued"]);
  for (const f of [a, b]) assert.deepEqual(await writes(f), { invoices: 1, occurrences: 1, commands: 2, ledger: 1 });
  assert.equal(fullBillRequestId(ORG_ID, month, a.lease, ra.digest!), fullBillRequestId(ORG_ID, month, a.lease.toUpperCase(), ra.digest!));
  // 再試一次 with the fresh digest issues only the missing lease.
  const retry = await generateFullBills(staffSession("admin"), { month, rows: [{ leaseId: c.lease, digest: (await ready(c)).digest }] });
  assert.deepEqual(retry.outcomes.map(o => [o.leaseId, o.status]), [[c.lease, "issued"]]);
  assert.deepEqual(await writes(c), { invoices: 1, occurrences: 1, commands: 1, ledger: 1 });
  // P-MGR is refused before any call; full_bill_v1 OFF makes the writer refuse every lease.
  await assert.rejects(generateFullBills(staffSession("manager"), { month, rows }), (e: unknown) => (e as { key?: string }).key === "errors.forbidden");
  const d = await fixture({ rent: 1500000 }), rd = await ready(d);
  await reconcileUnbilledElectricityForTest(h.db, ORG_ID);
  await flags(false);
  try {
    const off = await generateFullBills(staffSession("admin"), { month, rows: [{ leaseId: d.lease, digest: rd.digest }] });
    assert.deepEqual(off.outcomes.map(o => [o.status, o.code]), [["failed", "rejected_disabled"]]);
    assert.deepEqual(await writes(d), { invoices: 0, occurrences: 0, commands: 0, ledger: 0 });
  } finally { await flags(); }
});
