// MGT-198-AC1 to AC4b on a disposable clone: the answer per property, the one expense, and the report it lands in.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query, withClient } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { asApiRole } from "./esign/line-source-guard.test";
import { changeTaipowerPayer, propertyTaipowerPayer, recordTaipowerBill, taipowerView } from "./taipower-bill";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";
import { updateExpense, voidExpense } from "./expenses";
import { sameTaipowerBill, type ExpenseAsked } from "./same-bill";
import { calculateStatement } from "./statement-calculation";
import { confirmUtilityRun, prepareUtilityRun, utilityRunDetail, voidUtilityRun } from "./utility-posting";

const as = (role: "admin" | "manager" | "accountant"): Session => ({ userId: USERS[role], sessionId: "", email: `${role}@example.invalid`, name: "Synthetic", kind: "staff", role,
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
const admin = as("admin"), manager = as("manager"), accountant = as("accountant");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const brand = (on: boolean) => query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v2',true,'brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, on]);
test.before(async () => {
  clone = await cloneTestDatabase();
  for (const session of [admin, manager, accountant]) session.sessionId = await withClient(c => insertTestAuthSession(c, session.userId));
  await query(`INSERT INTO platform_settings(key,value) VALUES('brand_v3',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [ORG_ID]);
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await brand(true);
});
test.after(async () => { await clone?.cleanup(); });

const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
/** One flat with a let room A and an empty room B, each on its own meter. */
async function home(method = "by_reading") {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'1F','by_room',$3)", [ORG_ID, property, method === "even" ? "submeter" : method]);
  const rooms = [];
  for (const label of ["A", "B"]) rooms.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,$3,$4)", [ORG_ID, unit, label, method]));
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2026-01-01','2027-12-31','TWD',1000000)`, [ORG_ID, property, unit, rooms[0]]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  return { property, owner, unit, rooms, lease };
}
type Home = Awaited<ReturnType<typeof home>>;
/** Room A uses 900 kWh and room B 100 at NT$5: the tenant owes 4,500. */
const register = (h: Home, over: Partial<Parameters<typeof prepareUtilityRun>[1]> = {}, session = admin) => prepareUtilityRun(session, { unitId: h.unit,
  periodStart: "2026-11-01", periodEnd: "2026-11-30", rateMajor: 5, totalKwh: null, billTotalMajor: 6000, overrideReason: "",
  readings: [{ spaceId: h.rooms[0], kwh: 900 }, { spaceId: h.rooms[1], kwh: 100 }], ...over }).then(r => r.runId);
const expenses = async (h: Home) => (await query(`SELECT description, amount_minor::text amount, incurred_on::text AS "day", report_month::text counts, period_start::text "from", period_end::text "to"
  FROM expenses WHERE property_id=$1 AND status<>'void' ORDER BY description, incurred_on`, [h.property])).rows;
const tenantOwes = async (runId: string) => Number((await query("SELECT coalesce(sum(posted_amount_minor),0) v FROM utility_allocation_lines WHERE run_id=$1 AND bearer='tenant'", [runId])).rows[0].v);
const NOV = { description: "台電帳單", amount: "600000", day: "2026-11-30", counts: null, from: "2026-11-01", to: "2026-11-30" };

test("AC1: without an answer 試算 is refused; the first answer stays; a colleague's other answer is refused", async () => {
  const h = await home();
  assert.deepEqual(await propertyTaipowerPayer(admin, h.property), { payer: null, asked: true });
  await assert.rejects(register(h), /errors\.taipowerPayer/);
  await assert.rejects(register(h, { taipowerPayer: "tenant" }), /errors\.taipowerPayer/);
  await register(h, { taipowerPayer: "company" }, manager);
  assert.equal((await propertyTaipowerPayer(accountant, h.property)).payer, "company");
  const answers = await query("SELECT actor_user_id, action::text, old_row, new_row FROM audit_log WHERE table_name='property_taipower_payers' AND row_id=$1", [h.property]);
  assert.deepEqual(answers.rows, [{ actor_user_id: manager.userId, action: "insert", old_row: null, new_row: { payer: "company" } }]);
  await register(h);
  await withClient(async c => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claims',$2,true)", [manager.userId, JSON.stringify({ sub: manager.userId, role: "authenticated" })]);
    await asApiRole(c, "authenticated");
    assert.equal((await c.query("SELECT app.set_taipower_payer($1,$2,'owner',false) v", [ORG_ID, h.property])).rows[0].v, "company", "the first answer isn't replaced");
    await c.query("SAVEPOINT s");
    await assert.rejects(c.query("SELECT app.set_taipower_payer($1,$2,'owner',true)", [ORG_ID, h.property]), { code: "42501" });
    await c.query("ROLLBACK TO s");
    await assert.rejects(c.query("SELECT app.taipower_payer($1,$2)", [ORG2_ID, h.property]), { code: "42501" });
    await c.query("ROLLBACK TO s");
    await assert.rejects(c.query("SELECT 1 FROM app.property_taipower_payers"), { code: "42501" });
    await c.query("ROLLBACK");
  });
});

test("AC2: only an administrator changes it, and a registration keeps the answer it used", async () => {
  const h = await home(), first = await register(h, { taipowerPayer: "company" });
  await assert.rejects(changeTaipowerPayer(manager, h.property, "owner"), /errors\.forbidden/);
  assert.deepEqual(await changeTaipowerPayer(admin, h.property, "owner"), { changed: true });
  await confirmUtilityRun(admin, first);
  assert.deepEqual(await expenses(h), [NOV]);
  const next = await register(h, { periodStart: "2026-12-01", periodEnd: "2026-12-31" });
  await confirmUtilityRun(admin, next);
  assert.deepEqual(await expenses(h), [NOV], "December follows the new answer: nothing is written");
});

test("AC3, AC4: the company pays: one expense for the whole bill, and the numbers before confirming", async () => {
  const h = await home(), run = await register(h, { taipowerPayer: "company" });
  const effect = (await taipowerView(admin, h.property, run))!.effect!;
  assert.deepEqual([effect.payer, effect.billMinor, effect.tenantsMinor, effect.billMonth, effect.countsIn], ["company", 600000, 450000, "2026-11", "2026-11"]);
  assert.deepEqual(await expenses(h), [], "nothing before 確認登記電費");
  await confirmUtilityRun(admin, run);
  assert.deepEqual(await expenses(h), [NOV]);
  assert.equal(await tenantOwes(run), 450000);
  await confirmUtilityRun(admin, run);
  assert.deepEqual(await expenses(h), [NOV], "a second press adds nothing");
  const again = await register(h, { sourceRunId: run, billTotalMajor: 7000 });
  await confirmUtilityRun(admin, again);
  assert.deepEqual(await expenses(h), [{ ...NOV, amount: "700000" }], "a correction changes the same expense");
  await voidUtilityRun(admin, again, "synthetic");
  assert.deepEqual(await expenses(h), []);
});

test("AC4: the owner pays: no expense, and the tenant's bill is the same", async () => {
  const h = await home(), run = await register(h, { taipowerPayer: "owner" });
  assert.deepEqual((await taipowerView(accountant, h.property, run))!.effect!.countsIn, null);
  await confirmUtilityRun(admin, run);
  assert.deepEqual(await expenses(h), []);
  assert.equal(await tenantOwes(run), 450000);
});

test("AC4b: without a bill tenants are billed and nothing is deducted; the bill is entered later, once", async () => {
  const h = await home(), run = await register(h, { taipowerPayer: "company", billTotalMajor: null });
  await confirmUtilityRun(admin, run);
  assert.deepEqual(await expenses(h), []);
  assert.equal(await tenantOwes(run), 450000);
  const bill = { unitId: h.unit, amountMajor: 9000, from: "2026-11-01", to: "2026-12-31" };
  await assert.rejects(recordTaipowerBill(accountant, bill), /errors\.forbidden/);
  await assert.rejects(recordTaipowerBill(admin, { ...bill, from: "2027-01-01" }), /errors\.date/);
  const both = await Promise.allSettled([recordTaipowerBill(admin, bill), recordTaipowerBill(manager, bill)]);
  assert.deepEqual(both.map(r => r.status).sort(), ["fulfilled", "rejected"], "pressed by two people at once");
  assert.deepEqual(await expenses(h), [{ ...NOV, amount: "900000", day: "2026-12-31", to: "2026-12-31" }]);
  assert.deepEqual((await taipowerView(admin, h.property, run))!.effect!.recorded, { amountMinor: 900000, from: "2026-11-01", to: "2026-12-31", countsIn: "2026-12" });
  const december = await register(h, { periodStart: "2026-12-01", periodEnd: "2026-12-31" });
  await assert.rejects(confirmUtilityRun(admin, december), /errors\.taipowerBillExists/);
  await changeTaipowerPayer(admin, h.property, "owner");
  await assert.rejects(recordTaipowerBill(admin, { ...bill, from: "2027-01-01", to: "2027-01-31" }), /errors\.taipowerOwnerPays/);
});

test("AC4: a month that is closed or has this owner's report moves the bill to the first open month; its date stays", async () => {
  const issued = await home();
  await query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at)
    VALUES($1,$2,'TWD','2026-11-01','2026-11-30','issued',now())`, [ORG_ID, issued.owner]);
  const late = await register(issued, { taipowerPayer: "company" });
  assert.equal((await taipowerView(admin, issued.property, late))!.effect!.countsIn, "2026-12");
  await confirmUtilityRun(admin, late);
  assert.deepEqual(await expenses(issued), [{ ...NOV, counts: "2026-12-01" }]);
  const reader = await query("SELECT count(*)::int n FROM expenses WHERE property_id=$1 AND coalesce(report_month,incurred_on) BETWEEN '2026-12-01' AND '2026-12-31'", [issued.property]);
  assert.equal(reader.rows[0].n, 1);

  const closed = await home(), run = await register(closed, { taipowerPayer: "company" });
  await query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,'2026-11-01',$2)", [ORG_ID, admin.userId]);
  try {
    await confirmUtilityRun(admin, run);
    assert.deepEqual(await expenses(closed), [{ ...NOV, counts: "2026-12-01" }]);
    await assert.rejects(query("UPDATE expenses SET report_month=NULL WHERE property_id=$1", [closed.property]), /month is closed/);
    const legacy = query("INSERT INTO expenses(org_id,property_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status) VALUES($1,$2,'other','TWD',100,'2026-11-15','manager_firm','owner','approved')", [ORG_ID, closed.property]);
    await assert.rejects(legacy, /month is closed/, "without a later month the closed month still refuses");
  } finally { await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); }
});

test("outside 3.0, and for a registration made before this, the three owner expenses stay", async () => {
  const h = await home();
  await brand(false);
  try {
    assert.equal(await taipowerView(admin, h.property, null), null);
    const old = await register(h, { totalKwh: 1000 });
    await confirmUtilityRun(admin, old);
    const before = await expenses(h);
    assert.deepEqual(before.map(row => row.description), ["電費（帳單差額）", "電費（空房／未簽約）"].sort());
    assert.equal(before.reduce((sum, row) => sum + Number(row.amount), 0), 150000);
    await brand(true);
    const corrected = await register(h, { sourceRunId: old, totalKwh: 1000, billTotalMajor: 6000 });
    await confirmUtilityRun(admin, corrected);
    assert.deepEqual(await expenses(h), before, "its correction asks nothing and keeps them");
  } finally { await brand(true); }
});

const billId = async (h: Home) => (await query<{ id: string }>("SELECT id::text FROM expenses WHERE property_id=$1 AND period_start IS NOT NULL AND status<>'void'", [h.property])).rows[0].id;
const issue = (owner: string, month: string) => query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at)
  VALUES($1,$2,'TWD',$3::date,($3::date + interval '1 month - 1 day')::date,'issued',now())`, [ORG_ID, owner, `${month}-01`]);

test("AC4b: a correction never turns the calculated amount into a Taipower bill", async () => {
  const h = await home(), run = await register(h, { taipowerPayer: "company", billTotalMajor: null });
  await confirmUtilityRun(admin, run);
  assert.equal((await utilityRunDetail(admin, run))!.correctionBillMajor, null, "the form opens empty");
  const corrected = await register(h, { sourceRunId: run, billTotalMajor: null, readings: [{ spaceId: h.rooms[0], kwh: 800 }, { spaceId: h.rooms[1], kwh: 100 }] });
  await confirmUtilityRun(admin, corrected);
  assert.deepEqual(await expenses(h), []);
  assert.equal(await tenantOwes(corrected), 400000);
  const typed = await register(h, { sourceRunId: corrected, billTotalMajor: 6000 });
  await confirmUtilityRun(admin, typed);
  assert.equal((await utilityRunDetail(admin, typed))!.correctionBillMajor, "6000");
  await voidExpense(admin, await billId(h), "synthetic");
  assert.equal((await utilityRunDetail(admin, typed))!.correctionBillMajor, null, "voided on 支出: not offered again");
  assert.equal((await taipowerView(admin, h.property, typed))!.effect!.billMinor, null, "and the panel no longer deducts it");
});

test("a Taipower bill stays the same bill when its text, category or amount is edited on 支出", async () => {
  const h = await home();
  await changeTaipowerPayer(admin, h.property, "company");
  const run = await register(h, { billTotalMajor: null });
  await confirmUtilityRun(admin, run);
  const bill = { unitId: h.unit, amountMajor: 9000, from: "2026-11-01", to: "2026-12-31" };
  await recordTaipowerBill(admin, bill);
  const draft = { propertyId: h.property, unitId: h.unit, category: "other", amountText: "9100", incurredOn: "2026-12-31", description: "台電 11–12 月" };
  const id = await billId(h);
  await updateExpense(admin, id, draft);
  await assert.rejects(recordTaipowerBill(admin, bill), /errors\.taipowerBillExists/);
  assert.equal((await taipowerView(admin, h.property, run))!.effect!.recorded!.amountMinor, 910000);
  for (const change of [{ incurredOn: "2026-12-30" }, { unitId: "" }]) await assert.rejects(updateExpense(admin, id, { ...draft, ...change }), /errors\.taipowerBillFixed/);
  await assert.rejects(query(`INSERT INTO expenses(org_id,property_id,unit_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status,period_start,period_end)
    VALUES($1,$2,$3,'utility','TWD',100,'2026-12-31','manager_firm','owner','posted','2026-12-31','2026-12-31')`, [ORG_ID, h.property, h.unit]), { code: "23P01" });

  const linked = await home(), first = await register(linked, { taipowerPayer: "company" });
  await confirmUtilityRun(admin, first);
  await updateExpense(admin, await billId(linked), { propertyId: linked.property, unitId: linked.unit, category: "utility", amountText: "6000", incurredOn: "2026-11-30", description: "台電" });
  const again = await register(linked, { sourceRunId: first, billTotalMajor: 7000 });
  await confirmUtilityRun(admin, again);
  assert.deepEqual(await expenses(linked), [{ ...NOV, description: "台電", amount: "700000" }], "the correction finds it and keeps the note");
  await voidUtilityRun(admin, again, "synthetic");
  assert.deepEqual(await expenses(linked), []);
});

test("a bill is refused over days whose owner share was written before MGT-198", async () => {
  const h = await home();
  await brand(false);
  try { await confirmUtilityRun(admin, await register(h, { totalKwh: 1000 })); 
    await assert.rejects(recordTaipowerBill(admin, { unitId: h.unit, amountMajor: 9000, from: "2026-12-01", to: "2026-12-31" }), /errors\.notFound/, "3.0 only");
  } finally { await brand(true); }
  await changeTaipowerPayer(admin, h.property, "company");
  await assert.rejects(recordTaipowerBill(admin, { unitId: h.unit, amountMajor: 9000, from: "2026-11-01", to: "2026-12-31" }), /errors\.taipowerOldShare/);
  await recordTaipowerBill(admin, { unitId: h.unit, amountMajor: 4500, from: "2026-12-01", to: "2026-12-31" });
});

test("AC4: with two owners the month is open for both, and the bill stands in that report and in no other", async () => {
  const h = await home();
  const second = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner 2',true)", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,is_primary) VALUES($1,$2,$3,'2020-01-01',false)", [ORG_ID, h.property, second]);
  // Only the co-owner has November; only the first owner has December. January is the first month open for both.
  await issue(second, "2026-11");
  await issue(h.owner, "2026-12");
  const run = await register(h, { taipowerPayer: "company" });
  assert.equal((await taipowerView(admin, h.property, run))!.effect!.countsIn, "2027-01");
  await confirmUtilityRun(admin, run);
  assert.deepEqual(await expenses(h), [{ ...NOV, counts: "2027-01-01" }]);
  await withClient(async c => {
    for (const owner of [h.owner, second]) for (const month of ["2026-11", "2026-12", "2027-01"]) {
      const calculated = await calculateStatement(c, ORG_ID, owner, month);
      assert.equal(String(calculated.grossExpenses), month === "2027-01" ? "600000" : "0", month);
    }
  });
});

test("a registration made the old way can't put an owner share beside a bill for the same days", async () => {
  const h = await home();
  await brand(false);
  const readings = [{ spaceId: h.rooms[0], kwh: 900 }, { spaceId: h.rooms[1], kwh: 0 }];
  const old = await register(h, { totalKwh: 900, billTotalMajor: null, readings }); // every kWh is a tenant's: no owner expense
  try { await confirmUtilityRun(admin, old); } finally { await brand(true); }
  assert.deepEqual(await expenses(h), []);
  await changeTaipowerPayer(admin, h.property, "company");
  await recordTaipowerBill(admin, { unitId: h.unit, amountMajor: 9000, from: "2026-11-01", to: "2026-12-31" });
  const before = await expenses(h), draft = await register(h, { sourceRunId: old, totalKwh: 1000, readings });
  await query("UPDATE utility_allocation_runs SET inputs = inputs - 'taipower' WHERE id = $1", [draft]); // a draft from before MGT-198
  await assert.rejects(confirmUtilityRun(admin, draft), /errors\.taipowerBillExists/);
  assert.deepEqual(await expenses(h), before);
});

test("MGT-198-AC7: an expense that may be the same Taipower bill is named before it is saved, and nothing else is", async () => {
  const h = await home(), ask = (over: Partial<ExpenseAsked> = {}, who = admin) => sameTaipowerBill(who, { propertyId: h.property, unitId: "", category: "utility", note: "", day: "2026-11-20", ...over });
  assert.equal(await ask(), null, "no bill yet");
  const run = await register(h, { taipowerPayer: "company" });
  assert.equal(await ask(), null, "nothing registered yet");
  await confirmUtilityRun(admin, run);
  const bill = { days: { start: "2026-11-01", end: "2026-11-30" }, amountMinor: 600000, currency: "TWD" };
  assert.deepEqual([await ask(), await ask({ unitId: h.unit }), await ask({ category: "other", note: "11 月電費" }), await ask({}, manager), await ask({}, accountant)], Array(5).fill(bill));
  assert.deepEqual(await ask({ day: "2026-12-31" }), bill, "the month in which the bill arrives");
  for (const over of [{ day: "2027-01-01" }, { note: "自來水費" }, { category: "repair", note: "修水管" }, { propertyId: randomUUID() }, { day: "" }]) assert.equal(await ask(over), null, JSON.stringify(over));
  await assert.rejects(ask({}, { ...manager, userId: USERS.maintenance, role: "maintenance" }), /errors\.forbidden/);
  await query("UPDATE expenses SET status='void' WHERE utility_run_id=$1", [run]);
  assert.equal(await ask(), null, "a bill that was voided");
  const own = await home();
  await confirmUtilityRun(admin, await register(own, { taipowerPayer: "owner" }));
  assert.equal(await ask({ propertyId: own.property }), "owner");
});
