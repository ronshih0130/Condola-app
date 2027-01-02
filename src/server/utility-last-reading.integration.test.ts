// A billed electricity reading that was wrong is made up in the next month: the page's own readers and commands, the complete
// monthly bills, the tenant's payments and the owner's reports, on a disposable clone. The meter is true, only one figure is typed wrong.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { typedReadingParams } from "../lib/typed-readings";
import { recordPayment } from "./domain";
import { withClient } from "./db";
import { FlowError } from "./errors";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { monthBounds } from "./money";
import { addMonth } from "./owner-fee-rules";
import { companyToday } from "./paid-date";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import { calculateStatement } from "./statement-calculation";
import { recordTaipowerBill } from "./taipower-bill";
import type { Session } from "./types";
import { readingView } from "./utility-last-reading";
import { confirmUtilityRun, currentUtilityPeriod, listUtilityBoard, prepareUtilityRun, voidUtilityRun } from "./utility-posting";

let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session, earlier: { x: Home; run: string }, withoutFullBills: unknown, overlapped: unknown;
const flow = (key: string) => (e: unknown) => e instanceof FlowError && e.key === key;
const M1 = addMonth(currentUtilityPeriod().start.slice(0, 7), -4), [M2, M3, M4] = [1, 2, 3].map(n => addMonth(M1, n));
const insert = async (sql: string, values: unknown[]) => (await h.db.query(`${sql} RETURNING id::text`, values)).rows[0].id as string;
const brand = (on: boolean) => h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, on]);

test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as Session;
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await h.db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  const x = await home();
  earlier = { x, run: await register(x, M1, [[1000, 1100]]) }; // billed the way it was before complete bills
  withoutFullBills = await correctedWhileReviewed(invoiced).then(() => null, (e: unknown) => e); // only possible before they are on
  overlapped = await lateMonths();
  await enableFullBillForTest(h.db, ORG_ID);
});
test.after(async () => { await h?.cleanup(); });

/** A whole unit, or a unit with rooms A (let) and B (empty), on its own meters at NT$4. */
async function home(payer: "company" | "owner" = "owner", rooms = false) {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone,jurisdiction_id) SELECT $1,$2,'TW','TWD','Asia/Taipei',id FROM jurisdictions WHERE code='TW'", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await insert("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  await h.db.query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,$3,$4)", [ORG_ID, property, payer, USERS.admin]);
  await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'1F',$3,'by_reading',4)", [ORG_ID, property, rooms ? "by_room" : "whole_unit"]);
  const spaces: string[] = [];
  if (rooms) for (const label of ["A", "B"]) spaces.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,$3,'by_reading',4)", [ORG_ID, unit, label]));
  else spaces.push(unit);
  const lease = async (start: string, end = "2090-01-01", contact?: string) => {
    const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      VALUES($1,$2,$3,$4,$5,'active','imported',$6,$7,'TWD',1000000)`, [ORG_ID, property, unit, rooms ? null : unit, rooms ? spaces[0] : null, start, end]);
    const tenant = contact ?? await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
    await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
    return { id, tenant };
  };
  return { property, owner, unit, spaces, lease, first: await lease(`${M1}-01`) };
}
type Home = Awaited<ReturnType<typeof home>>;
type Pair = [prev: number, curr: number];
/** 試算, then 確認登記電費. */
async function register(x: Home, month: string, pairs: Pair[], bill: number | null = null, over: Partial<Parameters<typeof prepareUtilityRun>[1]> = {}) {
  const { runId } = await prepare(x, month, pairs, bill, over);
  await confirmUtilityRun(admin, runId);
  return runId;
}
const prepare = (x: Home, month: string, pairs: Pair[], bill: number | null = null, over: Partial<Parameters<typeof prepareUtilityRun>[1]> = {}) => {
  const { start, end } = monthBounds(month);
  return prepareUtilityRun(admin, { unitId: x.unit, periodStart: start, periodEnd: end, rateMajor: 4, totalKwh: null, billTotalMajor: bill, overrideReason: "",
    readings: pairs.map(([prev, curr], i) => ({ spaceId: x.spaces[i], kwh: Math.max(0, curr - prev), previousKwh: prev, currentKwh: curr })), ...over });
};
/** 記入台電帳單, after a registration without the amount. */
const taipowerBill = (x: Home, month: string, amountMajor: number) => recordTaipowerBill(admin, { unitId: x.unit, amountMajor, from: monthBounds(month).start, to: monthBounds(month).end });
/** What 電費登記 shows for the month. */
const page = (x: Home, month: string, over: Partial<Parameters<typeof readingView>[1]> = {}) => readingView(admin, { unitId: x.unit, spaceIds: x.spaces, month, ...over });
/** What the page says after the correction was refused, with the readings that were typed. */
const refused = async (x: Home, month: string, pairs: Pair[], over: Partial<Parameters<typeof readingView>[1]> = {}) => (await page(x, month, { error: "errors.utilityBilled", rate: "4",
  typed: typedReadingParams(pairs.map(([prev, curr], i) => ({ space: x.spaces[i], prev: String(prev), curr: String(curr) }))), ...over }))!.billed;
/** The month's complete bill, paid in full in that month. Returns its 電費. */
async function bill(x: Home, month: string, lease = x.first.id) {
  const c = await h.begin("admin");
  let invoice: string;
  try {
    const preview = await h.call(c, "j32_full_bill_preview", [`${month}-01`]) as unknown as { rows: { leaseId: string; state: string; digest: string }[] };
    const row = preview.rows.find(row => row.leaseId === lease);
    assert.equal(row?.state, "ready", JSON.stringify(row));
    const issued = await h.call(c, "j32_full_bill_issue", [randomUUID(), lease, `${month}-01`, row!.digest]) as unknown as { status: string; invoiceId: string };
    assert.equal(issued.status, "created");
    await c.query("COMMIT");
    invoice = issued.invoiceId;
  } finally { await h.close(c); }
  const { electricity, total } = (await h.db.query("SELECT coalesce(sum(amount_minor) FILTER (WHERE charge_type='utility'),0)::int electricity, sum(amount_minor)::int total FROM invoice_lines WHERE invoice_id=$1", [invoice])).rows[0];
  // The last bill is the current month's: before its 10th the payment is today's, as a day to come is refused.
  const today = await companyToday(admin), paidOn = `${month}-10` < today ? `${month}-10` : today;
  await recordPayment(admin, { leaseId: lease, amountMajor: total / 100, paidOn, last5: "13579", reference: randomUUID() });
  return electricity / 100;
}
/** Over these months, in NT$: electricity received on the owner's reports, and Taipower bills deducted. */
const reports = (x: Home, months: string[]) => withClient(async c => {
  const sum = { received: 0, deducted: 0 };
  for (const month of months) {
    const report = await calculateStatement(c, ORG_ID, x.owner, month);
    sum.received += Number(report.companyUtility) / 100;
    sum.deducted += Number(report.grossExpenses) / 100;
  }
  return sum;
});

// 1000 at the start, 1080 after the first month, 1170 after the second: 170 kWh, NT$680.
for (const payer of ["owner", "company"] as const) for (const [name, wrong, bills] of [["too high", 1100, [400, 280]], ["too low", 1060, [240, 440]]] as const)
  test(`a billed reading that was ${name} is made up by the filled-in 上期度數: NT$680 over two months (${payer} pays Taipower)`, async () => {
    const x = await home(payer);
    // MGT-241-AC6: Taipower's NT$320 for 100 kWh is below NT$4 each. Nobody is stopped, and the tenant is billed NT$400 for a reading that is wrong.
    const run = await register(x, M1, [[1000, wrong]], wrong === 1100 ? 320 : null);
    if (payer === "company" && wrong === 1060) await taipowerBill(x, M1, 320);
    const first = await bill(x, M2);
    // The correction itself is refused, nothing changes, and the page names the way on.
    await assert.rejects(prepare(x, M1, [[1000, 1080]], null, { sourceRunId: run }), flow("errors.utilityBilled"));
    await assert.rejects(voidUtilityRun(admin, run, "synthetic"), flow("errors.utilityBilled"));
    assert.equal((await h.db.query("SELECT status::text s FROM utility_allocation_runs WHERE id=$1", [run])).rows[0].s, "posted");
    assert.deepEqual(await refused(x, M1, [[1000, 1080]]), { kind: "next", month: M2, runId: null });

    const last = (await page(x, M2))!.last[x.unit];
    assert.deepEqual(last, { kwh: wrong, month: M1, sameTenant: true });
    // The same for the catch-up of 110 kWh against NT$360: it goes through, and the tenant pays NT$440.
    await register(x, M2, [[last.kwh, 1170]], payer === "company" || wrong === 1060 ? 360 : null);
    assert.deepEqual([first, await bill(x, M3)], bills);
    assert.deepEqual(await reports(x, [M1, M2, M3]), { received: 680, deducted: payer === "owner" ? 0 : 680 });
  });

test("typing the true reading as 上期度數 overcharges; the filled-in figure avoids it", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1100]]);
  const first = await bill(x, M2);
  assert.notEqual((await page(x, M2))!.last[x.unit].kwh, 1080);
  await register(x, M2, [[1080, 1170]]); // allowed: a replaced meter needs it
  assert.equal(first + await bill(x, M3), 760, "NT$80 more than the meter used");
});

test("the true reading is below the billed one: 0 kWh until the meter has passed it, and the right amount over four months", async () => {
  // Typed 1200 for 1080; then 1170, 1260 and 1300: 300 kWh, NT$1,200.
  for (const payer of ["owner", "company"] as const) {
    const x = await home(payer);
    await register(x, M1, [[1000, 1200]]);
    if (payer === "company") await taipowerBill(x, M1, 320);
    const bills = [await bill(x, M2)];
    assert.deepEqual(await refused(x, M1, [[1000, 1080]]), { kind: "next", month: M2, runId: null });
    await assert.rejects(prepare(x, M2, [[1200, 1170]]), flow("errors.utilityLower"));
    await register(x, M2, [[1200, 1200]], payer === "company" ? 360 : null);
    bills.push(await bill(x, M3));
    assert.deepEqual((await page(x, M3))!.last[x.unit], { kwh: 1200, month: M2, sameTenant: true });
    await register(x, M3, [[1200, 1260]], payer === "company" ? 360 : null);
    bills.push(await bill(x, M4));
    await register(x, M4, [[1260, 1300]], payer === "company" ? 160 : null);
    bills.push(await bill(x, addMonth(M4, 1)));
    assert.deepEqual(bills, [800, 0, 240, 160]);
    assert.deepEqual(await reports(x, [M1, M2, M3, M4, addMonth(M4, 1)]), { received: 1200, deducted: payer === "company" ? 1200 : 0 });
  }
});

test("a month of 0 kWh: only with the same number in both fields, and it can still be corrected before it is billed", async () => {
  const x = await home();
  const bare = { readings: [{ spaceId: x.unit, kwh: 0 }] };
  await register(x, M2, [[1000, 1000]], 0); // the amount typed as 0
  await assert.rejects(prepare(x, M1, [[0, 0]], null, bare), flow("errors.amount"), "no readings at all");
  await voidUtilityRun(admin, (await h.db.query("SELECT id::text FROM utility_allocation_runs WHERE unit_id=$1", [x.unit])).rows[0].id, "synthetic");
  const run = await register(x, M1, [[1000, 1000]]);
  assert.equal((await h.db.query("SELECT total_usage::float8 u FROM utility_allocation_runs WHERE id=$1", [run])).rows[0].u, 0);
  await register(x, M1, [[1000, 1080]], null, { sourceRunId: run });
  await register(x, M1, [[1000, 1000]], null, { sourceRunId: run });
  await register(x, M1, [[1000, 1090]], null, { sourceRunId: run });
  assert.equal(await bill(x, M2), 360);
  await brand(false);
  try {
    const old = await home();
    await assert.rejects(prepare(old, M1, [[1000, 1000]]), flow("errors.amount"), "outside 3.0 as before");
    assert.equal(await page(old, M2), null);
    await assert.rejects(prepare(x, M1, [[1000, 1080]], null, { sourceRunId: run }), flow("errors.utilityState"));
  } finally { await brand(true); }
});

test("electricity billed before complete bills: refused at 試算, so the registration never gets stuck between two readings", async () => {
  const { x, run } = earlier, status = async () => (await h.db.query("SELECT status::text s FROM utility_allocation_runs WHERE id=$1", [run])).rows[0].s;
  await assert.rejects(prepare(x, M1, [[1000, 1080]], null, { sourceRunId: run }), flow("errors.utilityBilled"));
  assert.equal(await status(), "posted");
  assert.deepEqual(await refused(x, M1, [[1000, 1080]]), { kind: "next", month: M2, runId: null });
  await register(x, M1, [[1000, 1100]], null, { sourceRunId: run });
  assert.equal(await status(), "posted", "the same readings again change nothing");
  assert.equal((await page(x, M2))!.last[x.unit].kwh, 1100);
});

test("the last registered reading: per room, none yet, a skipped month, a void, not billed yet, a pending correction, 平均分攤", async () => {
  const x = await home("owner", true), [a, b] = x.spaces;
  assert.deepEqual((await page(x, M1))!.last, {});
  const first = await register(x, M1, [[100, 150], [20, 25]]);
  assert.deepEqual((await page(x, M1))!.last, {}, "never the month's own");
  const expected = { [a]: { kwh: 150, month: M1, sameTenant: true }, [b]: { kwh: 25, month: M1, sameTenant: true } };
  assert.deepEqual((await page(x, M2))!.last, expected, "registered, not billed yet");
  assert.deepEqual((await page(x, M3))!.last, expected, "a skipped month");
  const second = await register(x, M2, [[150, 170], [25, 25]]);
  assert.equal((await page(x, M3))!.last[a].kwh, 170);
  await voidUtilityRun(admin, second, "synthetic");
  assert.deepEqual((await page(x, M3))!.last, expected, "a void one never counts");
  await prepare(x, M2, [[150, 180], [25, 25]]);
  assert.deepEqual((await page(x, M3))!.last, { [a]: { ...expected[a], blank: true }, [b]: { ...expected[b], blank: true } }, "a review nobody confirmed yet may start from the same figures");
  assert.deepEqual((await page(x, M2))!.last, expected, "its own month still shows them");
  await prepare(x, M1, [[100, 160], [20, 25]], null, { sourceRunId: first });
  assert.deepEqual((await page(x, M2))!.last, {}, "a correction not registered yet");
  await confirmUtilityRun(admin, first);
  assert.equal((await page(x, M2))!.last[a].kwh, 160);
  await h.db.query("UPDATE rooms SET electricity_method='even' WHERE id=ANY($1::uuid[])", [x.spaces]);
  await prepareUtilityRun(admin, { unitId: x.unit, periodStart: monthBounds(M2).start, periodEnd: monthBounds(M2).end, rateMajor: 4, totalKwh: null, billTotalMajor: 400, overrideReason: "", readings: [] })
    .then(({ runId }) => confirmUtilityRun(admin, runId));
  assert.deepEqual((await page(x, M3))!.last, {}, "that month was split evenly");
});

test("another tenant is told to check the figure; the same person's next lease is not", async () => {
  for (const samePerson of [true, false]) {
    const x = await home();
    await register(x, M1, [[1000, 1100]]);
    await h.db.query("UPDATE leases SET status='ended', end_date=$2, moved_out_on=$2 WHERE id=$1", [x.first.id, monthBounds(M1).end]);
    await x.lease(`${M2}-01`, undefined, samePerson ? x.first.tenant : undefined);
    assert.deepEqual((await page(x, M2))!.last[x.unit], { kwh: 1100, month: M1, sameTenant: samePerson });
  }
});

test("next month is only named where it makes up the difference", async () => {
  const contact = { kind: "contact" };
  const x = await home();
  const run = await register(x, M1, [[1000, 1100]]);
  await bill(x, M2);
  assert.deepEqual(await refused(x, M1, [[1000, 1080]]), { kind: "next", month: M2, runId: null });
  assert.deepEqual(await refused(x, M1, [[1010, 1100]]), contact, "上期度數 was the wrong one");
  assert.deepEqual(await refused(x, M1, [[1000, 1080]], { rate: "5" }), contact, "the price was wrong too");
  assert.deepEqual(await refused(x, M1, [[1000, 1100]]), contact, "no reading changed");
  const second = await register(x, M2, [[1100, 1170]]);
  assert.deepEqual(await refused(x, M1, [[1000, 1080]]), { kind: "next", month: M2, runId: second }, "registered but not billed: that one can still be corrected");
  await bill(x, M3);
  assert.deepEqual(await refused(x, M1, [[1000, 1080]]), contact, "billed again since");
  assert.equal((await page(x, M1, { typed: typedReadingParams([{ space: x.unit, prev: "1000", curr: "1080" }]) }))!.typed[x.unit].curr, "1080", "what was typed stays");
  assert.ok(run);

  const left = await home();
  await register(left, M1, [[1000, 1100]]);
  await bill(left, M2);
  await h.db.query("UPDATE leases SET status='ended', end_date=$2, moved_out_on=$2 WHERE id=$1", [left.first.id, monthBounds(M1).end]);
  await left.lease(`${M2}-01`);
  assert.deepEqual(await refused(left, M1, [[1000, 1080]]), contact, "that tenant has left");

  const even = await home("owner", true);
  await h.db.query("UPDATE rooms SET electricity_method='even' WHERE id=ANY($1::uuid[])", [even.spaces]);
  const split = (billTotalMajor: number, sourceRunId?: string) => prepareUtilityRun(admin, { unitId: even.unit, periodStart: monthBounds(M1).start, periodEnd: monthBounds(M1).end, rateMajor: 4, totalKwh: null, billTotalMajor, overrideReason: "", readings: [], sourceRunId });
  const { runId } = await split(400);
  await confirmUtilityRun(admin, runId);
  await bill(even, M2);
  await assert.rejects(split(500, runId), flow("errors.utilityBilled"));
  assert.deepEqual(await refused(even, M1, []), contact, "平均分攤 has no readings");
});

test("a month registered out of order gets no figure to continue from", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  assert.equal((await page(x, M3))!.last[x.unit].kwh, 1080);
  const { runId } = await prepare(x, M3, [[1080, 1260]]);
  assert.deepEqual((await page(x, M2))!.last[x.unit], { kwh: 1080, month: M1, sameTenant: true, blank: true }, "M3 only reviewed: shown and compared, not filled in");
  await confirmUtilityRun(admin, runId);
  assert.deepEqual((await page(x, M2))!.last, {}, "M3 registered: 1080 to 1170 here would charge 90 kWh twice");
  assert.deepEqual((await page(x, M1))!.last, {});
  assert.deepEqual((await page(x, M4))!.last[x.unit], { kwh: 1260, month: M3, sameTenant: true }, "after the last one as usual");
  await voidUtilityRun(admin, runId, "synthetic");
  assert.equal((await page(x, M2))!.last[x.unit].kwh, 1080, "M3 void: in order again");

  const y = await home();
  await register(y, M1, [[1000, 1100]]);
  await bill(y, M2);
  const later = await prepare(y, M3, [[1100, 1260]]);
  assert.deepEqual(await refused(y, M1, [[1000, 1080]]), { kind: "contact" }, "M3 reviewed: M2 has no figure to continue from");
  await confirmUtilityRun(admin, later.runId);
  assert.deepEqual(await refused(y, M1, [[1000, 1080]]), { kind: "contact" }, "M3 registered");
});

test("next month is not named for a room on 平均分攤 now, or a lease that ends before that month does", async () => {
  const contact = { kind: "contact" }, next = { kind: "next", month: M2, runId: null };
  const billed = async () => { const x = await home(); await register(x, M1, [[1000, 1100]]); await bill(x, M2); return x; };
  const even = await billed();
  await h.db.query("UPDATE units SET electricity_method='even' WHERE id=$1", [even.unit]);
  assert.deepEqual(await refused(even, M1, [[1000, 1080]]), contact, "by reading in the billed month, 平均分攤 now");
  await h.db.query("UPDATE units SET electricity_method='submeter' WHERE id=$1", [even.unit]);
  assert.deepEqual(await refused(even, M1, [[1000, 1080]]), next);

  const x = await billed(), { end } = monthBounds(M2), until = (day: string | null) => h.db.query("UPDATE leases SET end_date=$2 WHERE id=$1", [x.first.id, day]);
  await until(`${M2}-15`);
  assert.deepEqual(await refused(x, M1, [[1000, 1080]]), contact, "an active lease that ends in the middle of next month");
  await until(end);
  assert.deepEqual(await refused(x, M1, [[1000, 1080]]), next, "to its last day");
  await until(null);
  assert.deepEqual(await refused(x, M1, [[1000, 1080]]), next, "no end date");
  await until(`${M2}-15`);
  await x.lease(`${M2}-16`, undefined, x.first.tenant);
  assert.deepEqual(await refused(x, M1, [[1000, 1080]]), next, "renewed by the same tenant");
  await h.db.query("UPDATE leases SET status='ended', moved_out_on=$2 WHERE id=$1", [x.first.id, `${M2}-15`]);
  assert.deepEqual(await refused(x, M1, [[1000, 1080]]), next);

  const left = await billed();
  await h.db.query("UPDATE leases SET status='ended', end_date=$2, moved_out_on=$2 WHERE id=$1", [left.first.id, `${M2}-15`]);
  assert.deepEqual(await refused(left, M1, [[1000, 1080]]), contact, "moved out in the middle of next month");
});

test("a shared meter never gets the next month as the way on: even or by sub-meter, in the billed month or from the next one", async () => {
  const flag = (on: boolean) => h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('shared_meter',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await h.db.query("INSERT INTO platform_settings(key,value) VALUES('shared_meter',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  await flag(true);
  try {
    for (const method of ["even", "sub_meter"]) for (const from of [M1, M2]) {
      const x = await home("owner", true);
      await h.db.query(`INSERT INTO app.b109_shared_meter_configs(org_id,property_id,revision,space_ids,split_method,start_reading,effective_from,request_id,created_by)
        VALUES($1,$2,1,$3,$4,0,$5,$6,$7)`, [ORG_ID, x.property, x.spaces, method, `${from}-01`, randomUUID(), USERS.admin]);
      const meter = await insert(`INSERT INTO meters(org_id,property_id,unit_id,utility,usage_unit,payer,split_method,rate_source,rate_minor_per_unit)
        VALUES($1,$2,$3,'electricity','kWh','owner','none','fixed_rate',400)`, [ORG_ID, x.property, x.unit]);
      await h.db.query("INSERT INTO meter_readings(org_id,meter_id,read_on,value,is_estimate) VALUES($1,$2,$3,200,false)", [ORG_ID, meter, monthBounds(M1).end]);
      const run = await register(x, M1, [[1000, 1100], [500, 550]], null, { totalKwh: 200 });
      assert.equal((await h.db.query("SELECT inputs->'sharedMeter'->>'method' m FROM utility_allocation_runs WHERE id=$1", [run])).rows[0].m ?? null, from === M1 ? method : null);
      await bill(x, M2);
      const asked = () => refused(x, M1, [[1000, 1080], [500, 550]]);
      assert.deepEqual(await asked(), { kind: "contact" }, `${method} from ${from}`);
      await flag(false);
      assert.deepEqual(await asked(), from === M1 ? { kind: "contact" } : { kind: "next", month: M2, runId: null }, "switched off: only the billed month's own split counts");
      await flag(true);
    }
  } finally { await flag(false); }
});

test("more than 48 units: the unit asked for is listed on every page of the list, and nothing else changes", async () => {
  const x = await home(), { start, end } = monthBounds(M2);
  const first = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone,jurisdiction_id) SELECT $1,'\u0020 first in the list','TW','TWD','Asia/Taipei',id FROM jurisdictions WHERE code='TW'", [ORG_ID]);
  await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) SELECT $1,$2,lpad(n::text,2,'0'),'whole_unit','by_reading',4 FROM generate_series(1,48) n", [ORG_ID, first]);
  const ids = async (page: number, unit?: string) => { const board = await listUtilityBoard(admin, start, end, page, undefined, 1, undefined, unit); return { units: [...new Set(board.spaces.map(space => space.unit_id))], hasMore: board.hasMore }; };
  const plain = await ids(1), named = await ids(1, x.unit);
  assert.equal(plain.units.length, 48);
  assert.ok(plain.hasMore && !plain.units.includes(x.unit));
  assert.deepEqual({ ...named, units: named.units.filter(id => id !== x.unit) }, plain);
  assert.equal(named.units.length, 49);
  assert.deepEqual(await ids(1, plain.units[3]), plain, "already on this page");
  const second = await ids(2);
  assert.ok(!second.units.includes(plain.units[3]));
  assert.deepEqual((await ids(2, plain.units[3])).units.sort(), [...second.units, plain.units[3]].sort());
  assert.deepEqual(await ids(1, randomUUID()), plain, "not a unit of this company");
  assert.deepEqual(await ids(1, "x"), plain);
});

const again = flow("errors.utilityOrder");
/** What the page says after 確認登記電費 was refused for the month. */
const order = async (x: Home, month: string) => (await page(x, month, { error: "errors.utilityOrder" }))!.order;
/** Everything a confirmation writes for the unit: status, registered electricity, invoice lines. */
const written = async (x: Home) => (await h.db.query(`SELECT r.period_start::text, r.status::text, l.posted_amount_minor::text, l.posted_invoice_line_id::text,
    (SELECT count(*)::int FROM app.j32_electricity_registrations g WHERE g.allocation_line_id=l.id) AS registered, (SELECT count(*)::int FROM invoice_lines i WHERE i.allocation_line_id=l.id) AS lines
  FROM utility_allocation_runs r JOIN utility_allocation_lines l ON l.run_id=r.id WHERE r.unit_id=$1 ORDER BY 1,l.id`, [x.unit])).rows;
/** The unit's registered electricity, in NT$. */
const registered = async (x: Home) => (await h.db.query(`SELECT coalesce(sum(g.amount_minor),0)::int/100 AS total FROM app.j32_electricity_registrations g JOIN utility_allocation_runs r ON r.id=g.run_id
  WHERE r.unit_id=$1 AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.registration_id=g.id)`, [x.unit])).rows[0].total as number;

test("reading order: two months reviewed from the same figure and confirmed in reverse order are not charged twice", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  const second = await prepare(x, M2, [[1080, 1170]]), third = await prepare(x, M3, [[1080, 1260]]);
  await confirmUtilityRun(admin, third.runId);
  const before = await written(x);
  await assert.rejects(confirmUtilityRun(admin, second.runId), again);
  assert.deepEqual(await written(x), before, "nothing was written");
  assert.equal(await registered(x), 1040);
  assert.deepEqual(await order(x, M2), { kind: "later", month: M2, other: M3, runId: third.runId, spaces: [x.unit] });
  assert.equal((await page(x, M2))!.order, undefined, "only after a refusal");
  await confirmUtilityRun(admin, third.runId); // pressed twice

  // Void the later month, register this one, then the later one from its figure.
  await voidUtilityRun(admin, third.runId, "synthetic");
  assert.equal(await order(x, M2), null, "in order again");
  await confirmUtilityRun(admin, second.runId);
  await register(x, M3, [[1170, 1260]]);
  assert.equal(await registered(x), 1040);
});

test("MGT-219-AC1: following the page's instructions registers both months and charges nothing twice", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  const second = await prepare(x, M2, [[1080, 1170]]), third = await register(x, M3, [[1080, 1260]]);
  await assert.rejects(confirmUtilityRun(admin, second.runId), again);
  const shown = (await order(x, M2))!;
  assert.deepEqual(shown, { kind: "later", month: M2, other: M3, runId: third, spaces: [x.unit] });
  // Its 上期度數 still the same one: not put right yet.
  await prepare(x, M3, [[1080, 1250]], null, { sourceRunId: third });
  await assert.rejects(confirmUtilityRun(admin, second.runId), again, "being corrected, still from the same figure");
  // The other month first: 上期度數 = this month's 本期度數, 試算, 確認登記電費. Then back to this month's review and confirm it.
  await prepare(x, shown.other, [[1170, 1260]], null, { sourceRunId: shown.runId });
  await confirmUtilityRun(admin, shown.runId);
  assert.equal((await page(x, M2, { error: "errors.utilityOrder" }))!.order, null, "nothing left to put right");
  await confirmUtilityRun(admin, second.runId);
  assert.deepEqual((await written(x)).map(row => row.status), ["posted", "posted", "posted"]);
  assert.equal(await registered(x), 1040);
  assert.equal(await bill(x, M4), 1040, "the bill has all three months");
});

test("MGT-219-AC2: a later month on the same tenant's bill: 0 kWh here is accepted, and the total stays right", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  const second = await prepare(x, M2, [[1080, 1170]]), third = await register(x, M3, [[1080, 1260]]);
  assert.equal(await bill(x, M4), 1040, "the bill has both registered months");
  await assert.rejects(confirmUtilityRun(admin, second.runId), again);
  assert.deepEqual(await order(x, M2), { kind: "billed", tenant: "same", month: M2, other: M3, runId: third, spaces: [x.unit] });
  const zero = await register(x, M2, [[1080, 1080]]);
  assert.equal(await registered(x), 1040);
  // Raised again later: refused as well, and back to 0 is a way out.
  await prepare(x, M2, [[1080, 1170]], null, { sourceRunId: zero });
  await assert.rejects(confirmUtilityRun(admin, zero), again);
  await prepare(x, M2, [[1080, 1080]], null, { sourceRunId: zero });
  await confirmUtilityRun(admin, zero);
  assert.equal(await registered(x), 1040);
});

test("reading order: a corrected month is refused for what it would charge anew, never for what is already on a bill", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  const second = await register(x, M2, [[1090, 1170]]);
  await register(x, M3, [[1080, 1260]]);
  await prepare(x, M2, [[1080, 1170]], null, { sourceRunId: second });
  await assert.rejects(confirmUtilityRun(admin, second), again);
  await prepare(x, M2, [[1090, 1170]], null, { sourceRunId: second });
  await confirmUtilityRun(admin, second);

  // Both on a bill from before this check: an unchanged correction still returns to registered.
  const y = await home();
  const first = await register(y, M1, [[1000, 1080]]);
  assert.equal(await bill(y, M2), 320);
  await register(y, M2, [[1000, 1170]]);
  await prepare(y, M1, [[1000, 1080]], null, { sourceRunId: first });
  await confirmUtilityRun(admin, first);
  assert.equal((await h.db.query("SELECT status::text s FROM utility_allocation_runs WHERE id=$1", [first])).rows[0].s, "posted");
});

test("reading order: only the same figure in the same room on the same meter counts, whoever lives there", async () => {
  const late = await home();
  await register(late, M1, [[1000, 1080]]);
  await register(late, M3, [[1170, 1260]]);
  await register(late, M2, [[1080, 1170]]);
  assert.equal(await registered(late), 1040, "an old month entered late, whose figures do not overlap");

  const meter = await home();
  const old = await prepare(meter, M1, [[1080, 1170]]);
  await h.db.query("UPDATE meters SET archived_at=now() WHERE unit_id=$1 AND utility='electricity' AND room_id IS NULL", [meter.unit]);
  await register(meter, M2, [[1080, 1260]]);
  await confirmUtilityRun(admin, old.runId);

  const rooms = await home("owner", true);
  const early = await prepare(rooms, M1, [[1080, 1170], [500, 500]]);
  const moved = await register(rooms, M2, [[1170, 1260], [1080, 1090]]);
  await confirmUtilityRun(admin, early.runId);
  await voidUtilityRun(admin, moved, "synthetic");
  const twice = await home("owner", true);
  const one = await prepare(twice, M1, [[1080, 1170], [500, 550]]);
  await register(twice, M2, [[1080, 1260], [550, 560]]);
  await assert.rejects(confirmUtilityRun(admin, one.runId), again);
  assert.deepEqual((await order(twice, M1))!.spaces, [twice.spaces[0]], "room A only");

  const even = await home("owner", true);
  await h.db.query("UPDATE rooms SET electricity_method='even' WHERE id=ANY($1::uuid[])", [even.spaces]);
  const split = (month: string) => prepareUtilityRun(admin, { unitId: even.unit, periodStart: monthBounds(month).start, periodEnd: monthBounds(month).end, rateMajor: 4, totalKwh: null, billTotalMajor: 400, overrideReason: "", readings: [] });
  const a = await split(M1), b = await split(M2);
  await confirmUtilityRun(admin, b.runId);
  await confirmUtilityRun(admin, a.runId);

  const tenant = await home();
  const mine = await prepare(tenant, M1, [[1080, 1170]]);
  await h.db.query("UPDATE leases SET status='ended', end_date=$2, moved_out_on=$2 WHERE id=$1", [tenant.first.id, monthBounds(M1).end]);
  await tenant.lease(`${M2}-01`);
  await register(tenant, M2, [[1080, 1260]]);
  await assert.rejects(confirmUtilityRun(admin, mine.runId), again, "another tenant pays for the same kWh");
});

test("reading order: a tenant change inside a month, and a shared meter", async () => {
  const x = await home();
  await h.db.query("UPDATE leases SET status='ended', end_date=$2, moved_out_on=$2 WHERE id=$1", [x.first.id, `${M2}-15`]);
  await x.lease(`${M2}-16`);
  const one = await prepare(x, M1, [[1080, 1170]]);
  const two = await register(x, M2, [[1080, 1260]]);
  assert.equal((await h.db.query("SELECT jsonb_array_length(inputs->'readings') n FROM utility_allocation_runs WHERE id=$1", [two])).rows[0].n, 2, "one share per tenant");
  await assert.rejects(confirmUtilityRun(admin, one.runId), again);

  const flag = (on: boolean) => h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('shared_meter',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await h.db.query("INSERT INTO platform_settings(key,value) VALUES('shared_meter',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  await flag(true);
  try {
    const y = await home("owner", true);
    await h.db.query(`INSERT INTO app.b109_shared_meter_configs(org_id,property_id,revision,space_ids,split_method,start_reading,effective_from,request_id,created_by)
      VALUES($1,$2,1,$3,'sub_meter',0,$4,$5,$6)`, [ORG_ID, y.property, y.spaces, `${M1}-01`, randomUUID(), USERS.admin]);
    const meter = await insert(`INSERT INTO meters(org_id,property_id,unit_id,utility,usage_unit,payer,split_method,rate_source,rate_minor_per_unit)
      VALUES($1,$2,$3,'electricity','kWh','owner','none','fixed_rate',400)`, [ORG_ID, y.property, y.unit]);
    for (const [month, value] of [[M1, 200], [M2, 400]] as const) await h.db.query("INSERT INTO meter_readings(org_id,meter_id,read_on,value,is_estimate) VALUES($1,$2,$3,$4,false)", [ORG_ID, meter, monthBounds(month).end, value]);
    const early = await prepare(y, M1, [[1000, 1100], [500, 550]], null, { totalKwh: 200 });
    assert.ok((await h.db.query("SELECT inputs->'sharedMeter' s FROM utility_allocation_runs WHERE id=$1", [early.runId])).rows[0].s);
    const later = await register(y, M2, [[1000, 1150], [550, 560]], null, { totalKwh: 200 });
    await assert.rejects(confirmUtilityRun(admin, early.runId), again);
    await prepare(y, M2, [[1100, 1150], [550, 560]], null, { totalKwh: 200, sourceRunId: later });
    await confirmUtilityRun(admin, early.runId);
  } finally { await flag(false); }
});

test("reading order: two people confirming at the same moment", async () => {
  for (let round = 0; round < 4; round++) {
    const x = await home();
    const second = await prepare(x, M2, [[1080, 1170]]), third = await prepare(x, M3, [[1080, 1260]]);
    // The later month's confirmation has written and is still open when this one is pressed.
    const gate = await h.begin("admin");
    let later: Promise<unknown>, earlier: Promise<unknown>;
    try {
      await gate.query("SELECT pg_advisory_xact_lock(hashtext('utility-deposit-unit:'||$1::text))", [x.unit]);
      later = confirmUtilityRun(admin, third.runId).then(() => "ok", (e: Error) => e);
      await waiting(1);
      earlier = confirmUtilityRun(admin, second.runId).then(() => "ok", (e: Error) => e);
      await waiting(2);
    } finally { await h.close(gate); }
    const [a, b] = await Promise.all([later, earlier]);
    assert.equal(a, "ok");
    assert.ok(again(b), String(b));
    assert.equal(await registered(x), 720);
  }
});
test("reading order: the earlier month was registered after the later one was reviewed: refused once, then with the right figure", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  const second = await prepare(x, M2, [[1080, 1170]]), third = await prepare(x, M3, [[1080, 1260]]);
  await confirmUtilityRun(admin, second.runId);
  const before = await written(x);
  await assert.rejects(confirmUtilityRun(admin, third.runId), again);
  assert.deepEqual(await written(x), before);
  assert.deepEqual(await order(x, M3), { kind: "earlier", month: M3, other: M2, runId: second.runId, spaces: [x.unit] });
  assert.equal((await page(x, M3))!.last[x.unit].kwh, 1170, "the figure the sentence asks for");
  await register(x, M3, [[1170, 1260]]);
  assert.equal(await registered(x), 1040);

  // Reviewed again from the same figure, now with the warning on the review: the person's decision, as before (a replaced sub-meter).
  const y = await home();
  await register(y, M1, [[0, 90]]);
  await register(y, M2, [[0, 50]]);
  assert.equal(await registered(y), 560);

  // Both at the same moment, the earlier month first.
  const z = await home();
  const one = await prepare(z, M2, [[1080, 1170]]), two = await prepare(z, M3, [[1080, 1260]]), gate = await h.begin("admin");
  let results: Promise<unknown>[] = [];
  try {
    await gate.query("SELECT pg_advisory_xact_lock(hashtext('utility-deposit-unit:'||$1::text))", [z.unit]);
    results = [confirmUtilityRun(admin, one.runId).then(() => "ok", (e: Error) => e)];
    await waiting(1);
    results.push(confirmUtilityRun(admin, two.runId).then(() => "ok", (e: Error) => e));
    await waiting(2);
  } finally { await h.close(gate); }
  const [a, b] = await Promise.all(results);
  assert.equal(a, "ok");
  assert.ok(again(b), String(b));
  assert.equal(await registered(z), 360);
});
/** Until so many of them wait for a lock, whichever one comes first. */
async function waiting(count: number) {
  for (let tries = 0; tries < 200; tries++) {
    const { n } = (await h.db.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0")).rows[0];
    if (n >= count) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail("the confirmations did not queue");
}

test("reading order: with 3.0 off nothing changes", async () => {
  await brand(false);
  try {
    const x = await home();
    const second = await prepare(x, M2, [[1080, 1170]]), third = await prepare(x, M3, [[1080, 1260]]);
    await confirmUtilityRun(admin, third.runId);
    await confirmUtilityRun(admin, second.runId);
    assert.equal(await registered(x), 1080);
  } finally { await brand(true); }
});

test("MGT-219-AC2: a later month on a bill: the way out for the tenants of both months, and both when that isn't certain", async () => {
  /** M2 reviewed, then M3 registered from the same figure and billed to `payer`. What the page says for M2, after the refusal. */
  const asked = async (x: Home, payer: string, expected: "same" | "other" | null, why: string) => {
    const second = await prepare(x, M2, [[1080, 1170]]), third = await register(x, M3, [[1080, 1260]]);
    await bill(x, M4, payer);
    await assert.rejects(confirmUtilityRun(admin, second.runId), again);
    assert.deepEqual(await order(x, M2), { kind: "billed", tenant: expected, month: M2, other: M3, runId: third, spaces: [x.unit] }, why);
  };
  const ends = (x: Home, day: string) => h.db.query("UPDATE leases SET end_date=$2, moved_out_on=$2, status='ended' WHERE id=$1", [x.first.id, day]);
  const x = await home();
  await asked(x, x.first.id, "same", "one lease through both months");

  const renewed = await home();
  await ends(renewed, monthBounds(M2).end);
  await asked(renewed, (await renewed.lease(`${M3}-01`, undefined, renewed.first.tenant)).id, "same", "the same person's next lease");

  const moved = await home();
  await ends(moved, monthBounds(M2).end);
  await asked(moved, (await moved.lease(`${M3}-01`)).id, "other", "another tenant from the later month on");

  // A lease that changed inside this month, or inside the later one.
  const inside = await home();
  await ends(inside, `${M2}-15`);
  await asked(inside, (await inside.lease(`${M2}-16`)).id, null, "two tenants in this month");
  const after = await home();
  await ends(after, `${M3}-15`);
  await asked(after, (await after.lease(`${M3}-16`)).id, null, "two tenants in the later month");

  // Two rooms at once: only A is let here, and the reading of the empty room B is nobody's.
  const rooms = await home("owner", true);
  const second = await prepare(rooms, M2, [[1080, 1170], [500, 550]]), third = await register(rooms, M3, [[1080, 1260], [500, 560]]);
  await bill(rooms, M4);
  await assert.rejects(confirmUtilityRun(admin, second.runId), again);
  const { spaces, ...rest } = (await order(rooms, M2))!;
  assert.deepEqual([rest, [...spaces].sort()], [{ kind: "billed", tenant: null, month: M2, other: M3, runId: third }, [...rooms.spaces].sort()]);
});

/** What the unit's tenants are charged for electricity on invoices, after the credits of corrections, in NT$. */
const invoiced = async (x: Home) => (await h.db.query(`SELECT coalesce(sum(i.amount_minor),0)::int/100 AS total FROM invoice_lines i JOIN invoices v ON v.org_id=i.org_id AND v.id=i.invoice_id JOIN leases l ON l.id=v.lease_id
  WHERE l.unit_id=$1 AND i.charge_type IN ('utility','credit')`, [x.unit])).rows[0].total as number;

/** M2 is being corrected while M3 is reviewed. `total` is what the unit's tenants are charged, in NT$. */
async function correctedWhileReviewed(total: (x: Home) => Promise<number>) {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  const second = await register(x, M2, [[1080, 1160]]);
  await prepare(x, M2, [[1080, 1170]], null, { sourceRunId: second }); // 試算 only
  const third = await prepare(x, M3, [[1080, 1260]]);
  assert.deepEqual((await page(x, M3))!.last, {}, "the review had no figure to compare with");
  await confirmUtilityRun(admin, second);
  await assert.rejects(confirmUtilityRun(admin, third.runId), again);
  assert.deepEqual(await order(x, M3), { kind: "earlier", month: M3, other: M2, runId: second, spaces: [x.unit] });
  assert.equal(await total(x), 680);
  await register(x, M3, [[1170, 1260]]);
  assert.equal(await total(x), 1040);

  // Still being corrected when the later month is confirmed: refused too.
  const y = await home();
  const open = await register(y, M2, [[1080, 1160]]);
  await prepare(y, M2, [[1080, 1170]], null, { sourceRunId: open });
  const next = await prepare(y, M3, [[1080, 1260]]);
  await assert.rejects(confirmUtilityRun(admin, next.runId), again);
  await confirmUtilityRun(admin, open);
  await assert.rejects(confirmUtilityRun(admin, next.runId), again);
  assert.equal(await total(y), 360);
}
test("reading order: a month being corrected while the next one is reviewed is not charged twice", () => correctedWhileReviewed(registered));
test("reading order: a month being corrected while the next one is reviewed is not charged twice, without complete bills", () => { if (withoutFullBills) throw withoutFullBills; });

test("reading order: the earlier month's confirmation waits on a lock while the later one is reviewed", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  const second = await prepare(x, M2, [[1080, 1160]]), gate = await h.begin("admin");
  let earlierMonth: Promise<unknown>, third: { runId: string };
  try {
    await gate.query("SELECT pg_advisory_xact_lock(hashtext('utility-deposit-unit:'||$1::text))", [x.unit]);
    earlierMonth = confirmUtilityRun(admin, second.runId).then(() => "ok", (e: Error) => e);
    await waiting(1);
    third = await prepare(x, M3, [[1080, 1260]]);
  } finally { await h.close(gate); }
  assert.equal(await earlierMonth, "ok");
  await assert.rejects(confirmUtilityRun(admin, third.runId), again);
  assert.equal(await registered(x), 640);
});

test("reading order: the figure the review showed was corrected since: refused, and with the new one shown it is the person's decision", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  const second = await register(x, M2, [[1080, 1100]]), third = await prepare(x, M3, [[1080, 1260]]);
  await register(x, M2, [[1080, 1170]], null, { sourceRunId: second });
  await assert.rejects(confirmUtilityRun(admin, third.runId), again, "1100 was shown, 1170 is registered");
  await confirmUtilityRun(admin, second); // pressed again: nothing changes
  await assert.rejects(confirmUtilityRun(admin, third.runId), again);
  await prepare(x, M3, [[1080, 1260]]);
  await confirmUtilityRun(admin, third.runId);

  // A month without readings in between changes nothing.
  const e = await home(), method = (value: string) => h.db.query("UPDATE units SET electricity_method=$2 WHERE id=$1", [e.unit, value]);
  await method("even");
  await prepareUtilityRun(admin, { unitId: e.unit, periodStart: monthBounds(M2).start, periodEnd: monthBounds(M2).end, rateMajor: 4, totalKwh: null, billTotalMajor: 400, overrideReason: "", readings: [] }).then(({ runId }) => confirmUtilityRun(admin, runId));
  await method("by_reading");
  const last = await prepare(e, M3, [[1080, 1260]]), one = await prepare(e, M1, [[1080, 1170]]);
  await confirmUtilityRun(admin, one.runId);
  await assert.rejects(confirmUtilityRun(admin, last.runId), again);
  assert.equal((await order(e, M3))!.runId, one.runId);

  // Another 上期度數, the same kWh: not refused when it was shown, refused when it wasn't.
  const y = await home();
  const next = await prepare(y, M3, [[1080, 1260]]);
  await register(y, M2, [[1085, 1170]]);
  await assert.rejects(confirmUtilityRun(admin, next.runId), again);
  await register(y, M3, [[1170, 1260]]);
  assert.equal(await registered(y), 700);
});

test("reading order: a replaced sub-meter's month can be corrected and put back beside the later one", async () => {
  const x = await home();
  const first = await register(x, M1, [[0, 90]]), third = await register(x, M3, [[0, 50]]);
  for (const pair of [[0, 90], [0, 85], [0, 95], [0, 90]] as Pair[]) {
    await prepare(x, M1, [pair], null, { sourceRunId: first });
    await prepare(x, M1, [pair], null, { sourceRunId: first }); // corrected twice before it is confirmed
    await confirmUtilityRun(admin, first);
    assert.equal(await registered(x), pair[1] * 4 + 200, String(pair));
  }
  // Both being corrected at once: each can be put back.
  await prepare(x, M1, [[0, 80]], null, { sourceRunId: first });
  await prepare(x, M3, [[0, 40]], null, { sourceRunId: third });
  await register(x, M1, [[0, 90]], null, { sourceRunId: first });
  await register(x, M3, [[0, 50]], null, { sourceRunId: third });
  assert.equal(await registered(x), 560);
  // The later month on a bill, where it can't be voided any more.
  const y = await home();
  const old = await register(y, M1, [[500, 590]]);
  await h.db.query("UPDATE leases SET status='ended', end_date=$2, moved_out_on=$2 WHERE id=$1", [y.first.id, monthBounds(M1).end]);
  const next = await y.lease(`${M2}-01`), later = await register(y, M2, [[500, 550]]);
  assert.equal(await bill(y, M3, next.id), 200);
  await assert.rejects(voidUtilityRun(admin, later, "synthetic"), flow("errors.utilityBilled"));
  await prepare(y, M1, [[500, 580]], null, { sourceRunId: old });
  await register(y, M1, [[500, 590]], null, { sourceRunId: old });
  assert.equal(await registered(y), 560);

  // The same meter: raising the end into kWh that the later month has as well is still refused, and putting it back works.
  const z = await home();
  const one = await register(z, M1, [[1080, 1170]]);
  await register(z, M2, [[1080, 1260]]);
  await prepare(z, M1, [[1080, 1200]], null, { sourceRunId: one });
  await assert.rejects(confirmUtilityRun(admin, one), again);
  await register(z, M1, [[1080, 1170]], null, { sourceRunId: one });
});

test("reading order: putting a corrected month back is refused once another month was registered from its figure since", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  const third = await register(x, M3, [[1080, 1260]]);
  await prepare(x, M3, [[1170, 1260]], null, { sourceRunId: third });
  const second = await prepare(x, M2, [[1080, 1170]]), gate = await h.begin("admin");
  let confirming: Promise<unknown>, back: Promise<unknown>;
  try {
    await gate.query("SELECT pg_advisory_xact_lock(hashtext('utility-deposit-unit:'||$1::text))", [x.unit]);
    confirming = confirmUtilityRun(admin, second.runId).then(() => "ok", (e: Error) => e);
    await waiting(1);
    back = prepare(x, M3, [[1080, 1260]], null, { sourceRunId: third });
    await waiting(2);
  } finally { await h.close(gate); }
  assert.equal(await confirming, "ok");
  await back;
  // This review came after it and shows the warning: the person's decision. Without the warning it would be refused.
  assert.equal((await page(x, M3))!.last[x.unit].kwh, 1170);
  await h.db.query("UPDATE utility_allocation_runs SET inputs=jsonb_set(inputs,'{order,seen}','{}') WHERE id=$1", [third]);
  await assert.rejects(confirmUtilityRun(admin, third), again);
  await register(x, M3, [[1170, 1260]], null, { sourceRunId: third });
  assert.equal(await registered(x), 1040);
});

test("MGT-219: a replaced sub-meter is never told to continue from a figure of the other month", async () => {
  const x = await home();
  const first = await prepare(x, M1, [[0, 90]]), third = await register(x, M3, [[0, 50]]);
  await assert.rejects(confirmUtilityRun(admin, first.runId), again);
  assert.deepEqual(await order(x, M1), { kind: "later", restart: true, month: M1, other: M3, runId: third, spaces: [x.unit] });
  await assert.rejects(prepare(x, M3, [[90, 50]], null, { sourceRunId: third }), flow("errors.utilityLower"), "what the page asked for before");
  // What works: void the later month, confirm this one, register the later one again.
  await voidUtilityRun(admin, third, "synthetic");
  await confirmUtilityRun(admin, first.runId);
  await register(x, M3, [[0, 50]]);
  assert.equal(await registered(x), 560);

  const y = await home();
  const old = await prepare(y, M1, [[0, 90]]), later = await prepare(y, M3, [[0, 50]]);
  await confirmUtilityRun(admin, old.runId);
  await assert.rejects(confirmUtilityRun(admin, later.runId), again);
  assert.deepEqual(await order(y, M3), { kind: "earlier", restart: true, month: M3, other: M1, runId: old.runId, spaces: [y.unit] });
  await register(y, M3, [[0, 50]]);

  const z = await home(), before = await prepare(z, M1, [[0, 90]]), sold = await register(z, M3, [[0, 50]]);
  await bill(z, addMonth(M3));
  await assert.rejects(confirmUtilityRun(admin, before.runId), again);
  assert.deepEqual(await order(z, M1), { kind: "later", restart: true, billed: true, month: M1, other: M3, runId: sold, spaces: [z.unit] });
});

test("reading order: with a later month registered, the review still says that it starts below the last registered figure", async () => {
  const x = await home();
  await register(x, M1, [[1000, 1080]]);
  await register(x, M3, [[1170, 1260]]);
  const second = await prepare(x, M2, [[1070, 1170]]);
  const shown = (await page(x, M2))!;
  assert.deepEqual([shown.last, shown.below], [{}, [x.unit]]);
  await confirmUtilityRun(admin, second.runId);
  const y = await home();
  await register(y, M1, [[1000, 1080]]);
  await register(y, M3, [[1170, 1260]]);
  await prepare(y, M2, [[1080, 1170]]);
  assert.equal((await page(y, M2))!.below, undefined);
});

/** June 1000 to 1080. August is registered before July: without use, or split equally. July then goes to 1170, and September is reviewed from 1080 to 1260. */
async function lateMonths() {
  const found: unknown[] = [];
  for (const august of ["0 kWh", "even"]) {
    const x = await home(), method = (name: string) => h.db.query("UPDATE units SET electricity_method=$2 WHERE id=$1", [x.unit, name]);
    await register(x, M1, [[1000, 1080]]);
    if (august === "even") { await method("even"); await register(x, M3, [], 100); await method("by_reading"); } else await register(x, M3, [[1080, 1080]]);
    await register(x, M2, [[1080, 1170]]);
    const filled = (await page(x, M4))!.last[x.unit];
    await prepare(x, M4, [[1080, 1260]]);
    found.push([august, filled?.kwh ?? null, filled?.blank ?? null, (await page(x, M4))!.overlaps?.[x.unit] ?? null, (await page(x, M4))!.below ?? null]);
    // From where the electricity was really registered to: nothing to warn about, and NT$1,040 for the readings.
    const { runId } = await prepare(x, M4, [[1170, 1260]]);
    found.push((await page(x, M4))!.overlaps ?? null);
    await confirmUtilityRun(admin, runId);
  }
  return found;
}
test("reading order: a month registered late, under one without use or split equally: the page never fills in a figure that was charged already, and the review warns (complete bills on and off)", async () => {
  const expected = [["0 kWh", 1080, true, [M2], null], null, ["even", null, null, [M2], null], null];
  assert.deepEqual(overlapped, expected, "complete bills off");
  assert.deepEqual(await lateMonths(), expected, "on");
});

test("MGT-219-AC5: a replaced sub-meter: each month that its readings overlap is named, room by room, and nobody is stopped", async () => {
  const x = await home("owner", true);
  await register(x, M1, [[0, 90], [0, 90]]);
  await register(x, M2, [[90, 150], [0, 20]]);
  const { runId } = await prepare(x, M3, [[0, 100], [20, 60]]);
  assert.deepEqual((await page(x, M3))!.overlaps, { [x.spaces[0]]: [M1, M2], [x.spaces[1]]: [M1] });
  await confirmUtilityRun(admin, runId);
  await prepare(x, M4, [[150, 200], [90, 120]]);
  assert.equal((await page(x, M4))!.overlaps, undefined);
});

test("MGT-219-AC5: a later month that has some of the kWh is named as well, and one registered since the review is refused", async () => {
  // June 900 to 1000, August 1080 to 1170. July typed 1000 to 1120 has 40 kWh of August.
  const x = await home();
  await register(x, M1, [[900, 1000]]);
  const third = await register(x, M3, [[1080, 1170]]), late = await prepare(x, M2, [[1000, 1120]]);
  assert.deepEqual((await page(x, M2))!.overlaps, { [x.unit]: [M3] });
  await confirmUtilityRun(admin, late.runId); // somebody has read it
  assert.equal(await registered(x), 1240);
  // Its own reading again: 80 kWh, and nothing to say.
  await prepare(x, M2, [[1000, 1080]], null, { sourceRunId: late.runId });
  assert.equal((await page(x, M2))!.overlaps, undefined);
  await confirmUtilityRun(admin, late.runId);
  // Inside the later month, and beside two months at once.
  await prepare(x, M2, [[1090, 1100]], null, { sourceRunId: late.runId });
  assert.deepEqual((await page(x, M2))!.overlaps, { [x.unit]: [M3] });
  await prepare(x, M2, [[990, 1100]], null, { sourceRunId: late.runId });
  assert.deepEqual((await page(x, M2))!.overlaps, { [x.unit]: [M1, M3] });
  await prepare(x, M2, [[1000, 1080]], null, { sourceRunId: late.runId });
  await confirmUtilityRun(admin, late.runId);
  // Corrected to 0 kWh, the later month has none of it.
  await prepare(x, M3, [[1080, 1080]], null, { sourceRunId: third });
  await confirmUtilityRun(admin, third);
  await prepare(x, M2, [[1000, 1120]], null, { sourceRunId: late.runId });
  assert.equal((await page(x, M2))!.overlaps, undefined);

  const y = await home(), second = await prepare(y, M2, [[1000, 1120]]), since = await register(y, M3, [[1080, 1170]]), before = await written(y);
  await assert.rejects(confirmUtilityRun(admin, second.runId), again);
  assert.deepEqual([await order(y, M2), await written(y)], [{ kind: "since", month: M2, other: M3, runId: since, spaces: [y.unit] }, before]);
  await prepare(y, M2, [[1000, 1120]]);
  assert.deepEqual((await page(y, M2))!.overlaps, { [y.unit]: [M3] });
  await confirmUtilityRun(admin, second.runId);
  assert.equal(await registered(y), 840);
});
