// MGT-198-AC4c: one Taipower bill for two months, through the commands of 電費登記, the tenants' complete bills and the owner's report, on a
// disposable clone. In every case the owner and the tenants carry the bill exactly once.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { periodName, type BillPeriod } from "../lib/bill-period";
import { tenantHomeView } from "./b090-tenant-home";
import { tenantPayView } from "./b090-tenant-pay";
import { buildStoredConsent } from "./consent";
import { withClient } from "./db";
import { FlowError } from "./errors";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { addDays, monthBounds } from "./money";
import { addMonth } from "./owner-fee-rules";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import { calculateStatement } from "./statement-calculation";
import { sameTaipowerBill, type ExpenseAsked } from "./same-bill";
import { recordTaipowerBill, taipowerView } from "./taipower-bill";
import type { Session } from "./types";
import { confirmElectricityReview, openElectricity, reviewElectricity, typedElectricity } from "./utility-correction";
import { readingView } from "./utility-last-reading";
import { monthDay } from "./utility-post";
import { currentUtilityPeriod, utilityRunDetail, type UtilityRunInput } from "./utility-posting";
import { takenDays } from "./utility-taken-days";

let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session;
const flow = (key: string) => (e: unknown) => e instanceof FlowError && e.key === key;
const M1 = addMonth(currentUtilityPeriod().start.slice(0, 7), -4), [M2, M3, M4] = [1, 2, 3].map(n => addMonth(M1, n));
const first = monthBounds(M1), second = monthBounds(M2), BOTH: BillPeriod = { start: first.start, end: second.end };
const insert = async (sql: string, values: unknown[]) => (await h.db.query(`${sql} RETURNING id::text`, values)).rows[0].id as string;
const rows = async <T>(sql: string, values: unknown[]) => (await h.db.query(sql, values)).rows as T[];

test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as Session;
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await h.db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await enableFullBillForTest(h.db, ORG_ID);
});
test.after(async () => { await h?.cleanup(); });

/** Rooms A and B at NT$5; A is let, B is empty. */
async function home(method: "even" | "submeter", payer: "company" | "owner" = "company") {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone,jurisdiction_id) SELECT $1,$2,'TW','TWD','Asia/Taipei',id FROM jurisdictions WHERE code='TW'", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await insert("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  await h.db.query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,$3,$4)", [ORG_ID, property, payer, USERS.admin]);
  await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'1F','by_room',$3,5)", [ORG_ID, property, method]);
  const spaces: string[] = [];
  for (const label of ["A", "B"]) spaces.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,$3,$4,5)", [ORG_ID, unit, label, method]));
  const x = { property, owner, unit, spaces };
  return { ...x, lease: await lease(x, first.start) };
}
async function lease(x: { property: string; unit: string; spaces: string[] }, start: string, left: string | null = null) {
  const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5::lease_status,'imported',$6,$7,$8,'TWD',1000000)`, [ORG_ID, x.property, x.unit, x.spaces[0], left ? "ended" : "active", start, left ?? "2090-01-01", left]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
  return id;
}
type Home = Awaited<ReturnType<typeof home>>;
type Typed = { pairs?: [prev: number, curr: number][]; bill?: number | null };
const input = (x: Home, { start, end }: BillPeriod, { pairs = [], bill = null }: Typed): UtilityRunInput => ({ unitId: x.unit, periodStart: start, periodEnd: end, rateMajor: 5,
  totalKwh: pairs.length ? pairs.reduce((sum, [prev, curr]) => sum + curr - prev, 0) : null, billTotalMajor: bill, overrideReason: "", readings: pairs.map(([prev, curr], i) => ({ spaceId: x.spaces[i], kwh: curr - prev, previousKwh: prev, currentKwh: curr })) });
/** 試算 and 確認登記電費, as the page sends them. */
async function register(x: Home, period: BillPeriod, typed: Typed) {
  const { runId, review } = await reviewElectricity(admin, input(x, period, typed));
  await confirmElectricityReview(admin, runId, review);
  return runId;
}
/** Electricity in NT$ on the lease's complete bill of the month. */
async function onBill(x: Home, month: string, of = x.lease) {
  const c = await h.begin("admin");
  try {
    const preview = await h.call(c, "j32_full_bill_preview", [`${month}-01`]) as unknown as { rows: { leaseId: string; state: string; digest: string }[] };
    const row = preview.rows.find(row => row.leaseId === of);
    assert.equal(row?.state, "ready", JSON.stringify(row));
    const issued = await h.call(c, "j32_full_bill_issue", [randomUUID(), of, `${month}-01`, row!.digest]) as unknown as { status: string; invoiceId: string };
    assert.equal(issued.status, "created");
    await c.query("COMMIT");
    return (await rows<{ n: number }>("SELECT coalesce(sum(amount_minor),0)::int/100 AS n FROM invoice_lines WHERE invoice_id=$1 AND charge_type='utility'", [issued.invoiceId]))[0].n;
  } finally { await h.close(c); }
}
const deducted = (x: Home) => withClient(async c => {
  const months: number[] = [];
  for (const month of [M1, M2, M3]) months.push(Number((await calculateStatement(c, ORG_ID, x.owner, month)).grossExpenses) / 100);
  return months;
});

test("own meter: one registration for two months, on the bill of the month after it, the owner's cost once in the month of its last day", async () => {
  const x = await home("submeter");
  assert.deepEqual(await openElectricity(admin, x.unit, M1), { id: null, period: first }, "the chosen month to start with");
  const run = await register(x, BOTH, { pairs: [[1000, 1640], [0, 0]], bill: 6400 });
  for (const month of [M1, M2]) assert.equal((await openElectricity(admin, x.unit, month)).id, run, "both months open it");
  assert.deepEqual(await openElectricity(admin, x.unit, M3), { id: null, period: monthBounds(M3) });
  assert.equal((await readingView(admin, { unitId: x.unit, spaceIds: x.spaces, month: M3 }))?.last[x.spaces[0]]?.kwh, 1640, "the next month goes on from its reading");
  assert.deepEqual(await deducted(x), [0, 6400, 0]);
  assert.deepEqual([await onBill(x, M2), await onBill(x, M3)], [0, 3200], "not before its last day");
});

test("平均分攤: the first month is registered, then the two-month bill arrives: refused with the days, and the rest makes the bill whole", async () => {
  const x = await home("even");
  await register(x, first, { bill: 1200 });
  assert.deepEqual(await openElectricity(admin, x.unit, M2), { id: null, period: second });
  await assert.rejects(register(x, BOTH, { bill: 3000 }), flow("errors.utilityOverlap"));
  assert.deepEqual((await openElectricity(admin, x.unit, M1, BOTH)), { id: null, period: BOTH }, "the typed days stay, and it is no correction of the first month");
  assert.deepEqual((await takenDays(admin, x.unit, BOTH))?.registered, { kind: "first", days: first, rest: "rest" });
  await register(x, second, { bill: 1800 });
  assert.deepEqual((await takenDays(admin, x.unit, BOTH))?.registered?.kind, "all");
  assert.deepEqual(await deducted(x), [1200, 1800, 0], "3,000 once");
  assert.deepEqual([await onBill(x, M2), await onBill(x, M3)], [600, 900]);
});

test("own meter without a bill for the first month: the rest is registered without one, and the whole bill is entered once", async () => {
  const x = await home("submeter");
  await register(x, first, { pairs: [[0, 300], [0, 0]] });
  assert.equal((await takenDays(admin, x.unit, BOTH))?.registered?.rest, "meter");
  assert.equal((await takenDays(admin, x.unit, BOTH))?.bill, null);
  await register(x, second, { pairs: [[300, 640], [0, 0]] });
  await recordTaipowerBill(admin, { unitId: x.unit, amountMajor: 6400, from: BOTH.start, to: BOTH.end });
  assert.deepEqual(await deducted(x), [0, 6400, 0]);
  assert.deepEqual([await onBill(x, M2), await onBill(x, M3)], [1500, 1700]);
  await assert.rejects(recordTaipowerBill(admin, { unitId: x.unit, amountMajor: 6400, from: BOTH.start, to: BOTH.end }), flow("errors.taipowerBillExists"));
  assert.deepEqual(await deducted(x), [0, 6400, 0]);
});

test("the first month has a bill: the whole one is refused, and only what isn't recorded yet goes in", async () => {
  const x = await home("submeter");
  await register(x, first, { pairs: [[0, 300], [0, 0]], bill: 3200 });
  await register(x, second, { pairs: [[300, 640], [0, 0]] });
  await assert.rejects(recordTaipowerBill(admin, { unitId: x.unit, amountMajor: 6400, from: BOTH.start, to: BOTH.end }), flow("errors.taipowerBillExists"));
  assert.deepEqual((await takenDays(admin, x.unit, BOTH))?.bill, { kind: "first", days: first });
  await recordTaipowerBill(admin, { unitId: x.unit, amountMajor: 3200, from: second.start, to: second.end });
  assert.deepEqual(await deducted(x), [3200, 3200, 0]);
});

test("days further in, part of a month, and the owner paying Taipower", async () => {
  const x = await home("submeter", "owner"), half = { start: first.start, end: addDays(first.start, 14) };
  await register(x, second, { pairs: [[300, 640], [0, 0]] });
  assert.deepEqual((await takenDays(admin, x.unit, BOTH))?.registered, { kind: "later", days: second, rest: "owner" });
  await register(x, half, { pairs: [[0, 150], [0, 0]] });
  assert.deepEqual(await openElectricity(admin, x.unit, M1), { id: null, period: { start: addDays(half.end, 1), end: first.end } }, "the days of the month that are left");
  assert.deepEqual(await deducted(x), [0, 0, 0]);
});

test("the days are checked before anything is written", async () => {
  const x = await home("even");
  await assert.rejects(register(x, { start: second.start, end: first.end }, { bill: 100 }), flow("errors.billDaysOrder"));
  await assert.rejects(register(x, { start: first.start, end: addDays(first.start, 366) }, { bill: 100 }), flow("errors.billDaysLong"));
  await assert.rejects(register(x, { start: first.start, end: `${M2}-32` }, { bill: 100 }), flow("errors.date"));
  assert.equal((await rows("SELECT 1 FROM utility_allocation_runs WHERE unit_id=$1", [x.unit])).length, 0);
});

test("a 試算 for two months that wasn't registered comes back with its days and figures", async () => {
  const x = await home("submeter");
  await reviewElectricity(admin, input(x, BOTH, { pairs: [[1000, 1640], [0, 0]], bill: 6400 }));
  const { id, period } = await openElectricity(admin, x.unit, M1), kept = await typedElectricity(admin, x.unit, period);
  assert.deepEqual([id, kept?.period, kept?.typed?.billMajor], [null, BOTH, "6400"]);
});

test("the first month is closed: the registration goes through, and its cost counts in the month of the last day", async () => {
  const x = await home("submeter");
  await h.db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2::date,$3)", [ORG_ID, first.start, USERS.admin]);
  try {
    await register(x, BOTH, { pairs: [[0, 640], [0, 0]], bill: 6400 });
    assert.deepEqual(await deducted(x), [0, 6400, 0]);
  } finally { await h.db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); }
  assert.equal(await onBill(x, M3), 3200);
});

test("the owner's report for the month of the last day is delivered: the whole bill counts in the next one", async () => {
  const x = await home("submeter");
  await h.db.query("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) VALUES($1,$2,'TWD',$3,$4,'issued',now())", [ORG_ID, x.owner, second.start, second.end]);
  await register(x, BOTH, { pairs: [[0, 640], [0, 0]], bill: 6400 });
  assert.deepEqual(await deducted(x), [0, 0, 6400]);
  assert.equal(await onBill(x, M3), 3200, "the tenant's part stays on the same bill");
});

test("T5: own meter, the tenant changes in the first month: both parts and the owner's rest make the bill", async () => {
  const x = await home("submeter"), days = (Date.parse(BOTH.end) - Date.parse(BOTH.start)) / 86_400_000 + 1;
  await h.db.query("UPDATE leases SET status='ended', start_date=$2, end_date=$3, moved_out_on=$3 WHERE id=$1", [x.lease, `${addMonth(M1, -6)}-01`, addDays(first.start, 14)]);
  const following = await lease(x, addDays(first.start, 15));
  const run = await register(x, BOTH, { pairs: [[0, 8 * days], [0, 0]], bill: 6400 }); // 8 kWh a day at NT$5: 600 and 1,840 for 61 days, without rounding
  const lines = await rows<{ lease: string; amount: number }>("SELECT lease_id::text AS lease, amount_minor::int/100 AS amount FROM utility_allocation_lines WHERE run_id=$1 AND bearer='tenant'", [run]);
  const amount = Object.fromEntries(lines.map(line => [line.lease, line.amount]));
  assert.deepEqual(amount, { [x.lease]: 40 * 15, [following]: 40 * (days - 15) });
  assert.equal(await onBill(x, M3, following), amount[following], "the former tenant's part goes through 退租結算");
  assert.deepEqual(await deducted(x), [0, 6400, 0]);
});

test("MGT-198-AC7: an expense that may be the same Taipower bill is named before it is saved, by its days, and nothing else is", async () => {
  const x = await home("submeter"), ask = (over: Partial<ExpenseAsked> = {}) => sameTaipowerBill(admin, { propertyId: x.property, unitId: "", category: "utility", note: "", day: `${M1}-20`, ...over });
  assert.equal(await ask(), null, "no bill yet");
  const run = await register(x, BOTH, { pairs: [[0, 640], [0, 0]], bill: 6400 });
  const bill = { days: BOTH, amountMinor: 640000, currency: "TWD" };
  assert.deepEqual([await ask(), await ask({ day: `${M2}-02`, unitId: x.unit }), await ask({ category: "other", note: "11 月電費" })], [bill, bill, bill]);
  assert.deepEqual([await ask({ day: `${M3}-01` }), await ask({ day: monthBounds(M3).end })], [bill, bill], "the bill arrives in the month after its last day");
  const beside = await home("submeter");
  for (const over of [{ day: `${M4}-01` }, { day: `${addMonth(M1, -1)}-28` }, { propertyId: beside.property, day: `${M3}-05` }, { note: "自來水費" }, { category: "repair", note: "修水管" }, { propertyId: randomUUID() }, { day: "" }]) assert.equal(await ask(over), null, JSON.stringify(over));
  await h.db.query("UPDATE expenses SET status='void' WHERE utility_run_id=$1", [run]);
  assert.equal(await ask(), null, "a bill that was voided");
  const own = await home("submeter", "owner");
  assert.equal(await ask({ propertyId: own.property }), "owner");
});

test("MGT-198-AC7: the expense came first: the result names it, also from the month after the bill's last day", async () => {
  const x = await home("submeter"), beside = await home("submeter"), run = await register(x, BOTH, { pairs: [[0, 640], [0, 0]], bill: 6400 });
  const named = async () => (await taipowerView(admin, x.property, run))!.effect!.earlierExpense;
  const typed = (at: { property: string }, day: string, description: string) => insert(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,paid_by,bill_to,incurred_on,status)
    VALUES($1,$2,'utility',$3,'TWD',640000,'manager_firm','owner',$4,'posted')`, [ORG_ID, at.property, description, day]);
  await typed(beside, `${M3}-05`, "台電");
  await typed(x, `${M4}-01`, "台電");
  await typed(x, `${addMonth(M1, -1)}-28`, "台電");
  await typed(x, `${M3}-05`, "自來水費");
  assert.equal(await named(), null, "another home, two months after, the month before, water");
  const after = await typed(x, `${M3}-05`, "台電");
  assert.deepEqual(await named(), { id: after, description: "台電", amountMinor: 640000, month: M3 });
  const inside = await typed(x, `${M1}-20`, "電費");
  assert.equal((await named())!.id, inside, "one from the bill's own months comes first");
  assert.deepEqual(await deducted(x), [6400, 6400, 12800], "a warning only: every amount stays as it was entered");
});

test("the days that are taken, the open registration and the same bill are read with the right of their page only", async () => {
  const x = await home("submeter"), as = (role: "manager" | "accountant" | "maintenance") => ({ ...admin, userId: USERS[role], role }) as Session;
  const run = await register(x, BOTH, { pairs: [[0, 640], [0, 0]], bill: 6400 }), asked = { propertyId: x.property, unitId: "", category: "utility", note: "", day: `${M1}-20` };
  for (const role of ["manager", "accountant"] as const) {
    assert.equal((await openElectricity(as(role), x.unit, M1)).id, run, role);
    assert.equal((await takenDays(as(role), x.unit, first))?.registered?.kind, "all", role);
    assert.equal(((await sameTaipowerBill(as(role), asked)) as { amountMinor: number }).amountMinor, 640000, role);
  }
  await assert.rejects(openElectricity(as("maintenance"), x.unit, M1), flow("errors.forbidden"));
  await assert.rejects(takenDays(as("maintenance"), x.unit, first), flow("errors.forbidden"));
  await assert.rejects(sameTaipowerBill(as("maintenance"), asked), flow("errors.forbidden"));
  for (const kind of ["tenant", "owner"] as const) await assert.rejects(sameTaipowerBill({ ...admin, userId: USERS[kind], kind, role: null } as unknown as Session, asked), flow("errors.forbidden"), kind);
});

const status = async (id: string) => (await rows<{ status: string; void_reason: string | null }>("SELECT status::text, void_reason FROM utility_allocation_runs WHERE id=$1", [id]))[0];

test("a 試算 that nobody registered gives way to other days, and whoever still has it open can't register it", async () => {
  const x = await home("even"), other = await home("even");
  const old = await reviewElectricity(admin, input(x, first, { bill: 3200 })), beside = await reviewElectricity(admin, input(other, first, { bill: 3200 }));
  const run = await reviewElectricity(admin, input(x, BOTH, { bill: 6400 }));
  assert.deepEqual([await status(old.runId), (await status(beside.runId)).status], [{ status: "void", void_reason: "改以其他起訖日試算" }, "draft"], "another unit's stays");
  assert.equal((await rows("SELECT 1 FROM audit_log WHERE org_id=$1 AND event_type='utility_charge_voided' AND new_row->>'runId'=$2", [ORG_ID, old.runId])).length, 1);
  await assert.rejects(confirmElectricityReview(admin, old.runId, old.review), flow("errors.utilityState"));
  await confirmElectricityReview(admin, run.runId, run.review);
  assert.deepEqual(await deducted(x), [0, 6400, 0]);
});

test("a registered month beside a draft: refused, and the draft stays", async () => {
  const x = await home("even"), run = await register(x, first, { bill: 3200 }), draft = await reviewElectricity(admin, input(x, second, { bill: 3200 }));
  await assert.rejects(reviewElectricity(admin, input(x, BOTH, { bill: 6400 })), flow("errors.utilityOverlap"));
  assert.deepEqual([(await status(run)).status, (await status(draft.runId)).status], ["posted", "draft"]);
  await h.db.query("UPDATE utility_allocation_runs SET status='pending_repost' WHERE id=$1", [run]);
  await assert.rejects(reviewElectricity(admin, input(x, BOTH, { bill: 6400 })), flow("errors.utilityOverlap"), "a correction in progress");
});

test("somebody confirms the draft at the same moment: it counts as registered, and the new 試算 is refused", async () => {
  const x = await home("even"), draft = await reviewElectricity(admin, input(x, first, { bill: 3200 }));
  await h.db.query("BEGIN");
  try {
    await h.db.query("SELECT 1 FROM utility_allocation_runs WHERE id=$1 FOR UPDATE", [draft.runId]);
    await assert.rejects(reviewElectricity(admin, input(x, BOTH, { bill: 6400 })), flow("errors.utilityOverlap"));
  } finally { await h.db.query("ROLLBACK"); }
  await confirmElectricityReview(admin, draft.runId, draft.review);
  assert.equal((await status(draft.runId)).status, "posted");
});

test("two people at once, for different days: one 試算 is left, and only that one can be registered", async () => {
  const x = await home("even");
  const both = await Promise.all([first, BOTH].map(period => reviewElectricity(admin, input(x, period, { bill: 3200 }))));
  const states = await Promise.all(both.map(async run => (await status(run.runId)).status));
  assert.deepEqual([...states].sort(), ["draft", "void"]);
  await assert.rejects(confirmElectricityReview(admin, both[states.indexOf("void")].runId, both[states.indexOf("void")].review), flow("errors.utilityState"));
  await confirmElectricityReview(admin, both[states.indexOf("draft")].runId, both[states.indexOf("draft")].review);
});

/** Four rooms with one share each: room A changes tenants, B and C keep theirs, D is empty. `stays`: the tenants of room A, as days of the bill. */
async function changing(method: "even" | "submeter", stays: [from: number, to: number][]) {
  const x = await home(method), all = [];
  for (const label of ["C", "D"]) x.spaces.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,$3,$4,5)", [ORG_ID, x.unit, label, method]));
  await h.db.query("DELETE FROM lease_parties WHERE lease_id=$1", [x.lease]); await h.db.query("DELETE FROM leases WHERE id=$1", [x.lease]);
  const day = (n: number) => addDays(BOTH.start, n - 1);
  for (const [i, [from, to]] of stays.entries()) all.push(await lease(x, i ? day(from) : `${addMonth(M1, -6)}-01`, to < DAYS ? day(to) : null));
  const others = [await lease({ ...x, spaces: [x.spaces[1]] }, first.start), await lease({ ...x, spaces: [x.spaces[2]] }, first.start)];
  return { ...x, stays: all, others };
}
const DAYS = (Date.parse(BOTH.end) - Date.parse(BOTH.start)) / 86_400_000 + 1;
const parts = async (run: string) => Object.fromEntries((await rows<{ lease: string; amount: number }>(
  "SELECT lease_id::text AS lease, sum(amount_minor)::int/100 AS amount FROM utility_allocation_lines WHERE run_id=$1 AND bearer='tenant' GROUP BY 1", [run])).map(line => [line.lease, line.amount]));
for (const [name, stays] of [["T1: change in the first month", [[1, 15], [16, DAYS]]], ["T2: change in the second month", [[1, 45], [46, DAYS]]], ["T3: five empty days", [[1, 15], [21, DAYS]]],
  ["T4: two changes", [[1, 15], [16, 45], [46, DAYS]]], ["out on day 40, the next from day 50", [[1, 40], [50, DAYS]]]] as [string, [number, number][]][]) {
  test(`平均分攤, two months, ${name}: every tenant pays their own days, the owner the rest, and the bill counts once`, async () => {
    const x = await changing("even", stays), run = await register(x, BOTH, { bill: 24000 }), got = await parts(run);
    const expected = stays.map(([from, to]) => Math.floor(6000 * (to - from + 1) / DAYS));
    assert.deepEqual([x.stays.map(id => got[id]), x.others.map(id => got[id])], [expected, [6000, 6000]]);
    if (DAYS === 61 && stays.length === 3) assert.deepEqual(expected, [1475, 2950, 1573], "the amounts worked out by hand");
    assert.deepEqual(await deducted(x), [0, 24000, 0]);
    // On the first bill after the last day: whoever still lives there. Whoever left earlier is asked in 退租結算 only.
    assert.equal(await onBill(x, M3, x.stays.at(-1)), expected.at(-1));
    assert.equal((await rows("SELECT 1 FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id WHERE i.lease_id=ANY($1) AND il.charge_type='utility'", [x.stays.slice(0, -1)])).length, 0);
  });
}

test("own meter, two months, out on day 40, the next from day 50: the usage is divided by their days, the empty days are nobody's, and the bill counts once", async () => {
  const last = DAYS - 49, x = await changing("submeter", [[1, 40], [50, DAYS]]);
  const run = await register(x, BOTH, { pairs: [[0, 10 * (40 + last)], [0, 0], [0, 0], [0, 0]], bill: 8000 }), got = await parts(run); // 10 kWh a day at NT$5
  assert.deepEqual([x.stays.map(id => got[id]), x.others.map(id => got[id])], [[2000, 50 * last], [0, 0]]);
  const detail = await utilityRunDetail(admin, run);
  assert.deepEqual(x.stays.map(id => { const line = detail?.lines.find(line => line.lease_id === id); return [line?.part?.from, line?.part?.to, line?.noMoveOut ?? false]; }),
    [[BOTH.start, addDays(BOTH.start, 39), false], [addDays(BOTH.start, 49), BOTH.end, false]]);
  assert.deepEqual(await deducted(x), [0, 8000, 0]);
  assert.equal(await onBill(x, M3, x.stays[1]), 50 * last);
});

async function command<T>(name: string, args: unknown[], commit = true) {
  const c = await h.begin("admin");
  try { const result = await h.call(c, name, args); if (commit) await c.query("COMMIT"); return result as unknown as T; } finally { await h.close(c); }
}
/** The electricity that 退租結算 offers for a former tenant, taken with one press: its amount in NT$ and its note. */
async function settled(leaseId: string) {
  type View = { postLeaseElectricity: { registrationId: string; state: string; amountMinor: string }[]; draft: { snapshot: { lines: { note: string; amountMinor: string }[] } } };
  const opened = await command<{ settlementId: string; revision: number }>("b011_open", [randomUUID(), leaseId, null]);
  const { postLeaseElectricity: [offer, ...more] } = await command<View>("b011_view", ["staff", leaseId], false);
  assert.deepEqual([offer?.state, more], ["unbilled", []]);
  const added = await command<{ status: string }>("b011_edit_draft", [randomUUID(), leaseId, opened.settlementId, opened.revision, "add_electricity", offer.registrationId, null, null, null, null, null]);
  assert.equal(added.status, "saved", JSON.stringify(added));
  const [line] = (await command<View>("b011_view", ["staff", leaseId], false)).draft.snapshot.lines;
  assert.equal(line.amountMinor, offer.amountMinor);
  return [Number(line.amountMinor) / 100, line.note.split("，")[0]] as const;
}

test("one tenant left in the first month and one in the second: each part goes to their own 退租結算, with its days", async () => {
  const stays: [number, number][] = [[1, 15], [16, 45], [46, DAYS]], x = await changing("even", stays), got = await parts(await register(x, BOTH, { bill: 24000 }));
  for (const [i, id] of x.stays.slice(0, 2).entries()) {
    const [amount, note] = await settled(id), [from, to] = stays[i].map(n => monthDay(addDays(BOTH.start, n - 1)));
    assert.equal(amount, got[id]);
    assert.ok(note.startsWith(`${from}–${to}`), note);
  }
  assert.equal(await onBill(x, M3, x.stays[2]), got[x.stays[2]], "whoever lives there now has their own part on the bill, and nothing of the others");
});

test("both months are closed: the registration goes through, and the whole bill counts in the next open month", async () => {
  const x = await home("submeter");
  for (const month of [first, second]) await h.db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2::date,$3)", [ORG_ID, month.start, USERS.admin]);
  try {
    await register(x, BOTH, { pairs: [[0, 640], [0, 0]], bill: 6400 });
    assert.deepEqual(await deducted(x), [0, 0, 6400]);
  } finally { await h.db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); }
  assert.equal(await onBill(x, M3), 3200);
});

test("the tenant reads the bill's days beside the electricity, on 首頁 and on 繳款", async () => {
  const x = await home("submeter"), consent = buildStoredConsent("signup");
  await h.db.query("UPDATE lease_parties SET contact_id=(SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant LIMIT 1) WHERE lease_id=$3", [ORG_ID, USERS.tenant, x.lease]);
  await h.db.query("INSERT INTO platform_settings(key,value) VALUES('tenant_payment_history',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [ORG_ID]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"tenant_payment_history\":true}' WHERE id=$1", [ORG_ID]);
  await h.db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [USERS.tenant, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await register(x, BOTH, { pairs: [[0, 640], [0, 0]], bill: 6400 });
  assert.equal(await onBill(x, M3), 3200);
  const tenant = { userId: USERS.tenant, sessionId: h.sessions.tenant, email: "tenant@example.invalid", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: x.lease, consent } as Session;
  for (const view of [await tenantHomeView(tenant, x.lease), await tenantPayView(tenant, x.lease)]) {
    assert.equal(view.state, "ready");
    if (view.state === "ready") assert.deepEqual(view.detail?.rows.filter(row => row.key === "utility").map(row => [row.amountMinor, row.text]), [[320000, `${periodName(BOTH, "zh-TW")} 電費`]]);
  }
});
