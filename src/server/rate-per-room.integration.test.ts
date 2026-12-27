// MGT-241: one registration, a price per kWh for each room. The example of the story and what follows from it: 電費登記, the tenants' bills,
// corrections, 退租結算, 編輯物件 and the imported file. On a disposable clone, synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadR3mo } from "./b011-r3mo";
import { tx } from "./db";
import { recordPayment } from "./domain";
import { FlowError } from "./errors";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { monthBounds } from "./money";
import { addMonth } from "./owner-fee-rules";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import { propertyEditor } from "./queries";
import { calculateStatement } from "./statement-calculation";
import { taipowerView } from "./taipower-bill";
import type { Session } from "./types";
import { confirmElectricityReview, reviewElectricity } from "./utility-correction";
import { readingView } from "./utility-last-reading";
import { utilityReconciliation } from "./utility-reconciliation";
import { currentUtilityPeriod, listUtilityBoard, utilityRunDetail, type UtilityRunInput } from "./utility-posting";

const FILE = "20261231235920_rate_per_room.sql";
let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session;
const M1 = addMonth(currentUtilityPeriod().start.slice(0, 7), -4), M2 = addMonth(M1, 1), M3 = addMonth(M1, 2);
const flow = (key: string) => (e: unknown) => e instanceof FlowError && e.key === key;
const many = async <T extends object>(sql: string, values: unknown[] = []) => (await h.db.query(sql, values)).rows as T[];
const insert = async (sql: string, values: unknown[]) => (await many<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;

test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as Session;
  for (const key of ["billing_previews", "monthly_rent_posting", "deposit_settlement"]) {
    await h.db.query("INSERT INTO platform_settings(key,value) VALUES($1,'{}') ON CONFLICT DO NOTHING", [key]);
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await h.db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await enableFullBillForTest(h.db, ORG_ID);
});
test.after(async () => { await h?.cleanup(); });

type Stay = { start?: string; end?: string | null; moved?: string | null; ended?: boolean };
async function lease(at: { property: string; unit: string }, room: string, { start = `${M1}-01`, end = "2090-01-01", moved = null, ended = false }: Stay = {}) {
  const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5::lease_status,'imported',$6,$7,$8,'TWD',1000000)`, [ORG_ID, at.property, at.unit, room, ended ? "ended" : "active", start, end, moved]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
  return id;
}
/** One unit let by the room; the company pays Taipower. `prices`: 房間資料 of A, B, … `unit`: the price of the 戶別. */
async function home(prices: (number | null)[] = [5, 6], unitPrice: number | null = null, stays: (Stay | null)[] = prices.map(() => ({}))) {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone,jurisdiction_id) SELECT $1,$2,'TW','TWD','Asia/Taipei',id FROM jurisdictions WHERE code='TW'", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await insert("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  await h.db.query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [ORG_ID, property, USERS.admin]);
  await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'1F','by_room','submeter',$3)", [ORG_ID, property, unitPrice]);
  const rooms: string[] = [], leases: (string | null)[] = [];
  for (const [n, price] of prices.entries()) {
    rooms.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,$3,'submeter',$4)", [ORG_ID, unit, "ABCDE"[n], price]));
    leases.push(stays[n] ? await lease({ property, unit }, rooms[n], stays[n]!) : null);
  }
  return { property, owner, unit, rooms, leases };
}
type Home = Awaited<ReturnType<typeof home>>;
type Typed = { rates?: (number | null)[]; kwh?: number[]; bill?: number | null; total?: number | null; from?: string; to?: string; start?: number };
/** 試算, as the page sends it: every row with its own price. Without `rates` it is the one the page fills in. */
async function input(x: Home, month: string, { rates, kwh = x.rooms.map(() => 100), bill = 1300, total = 220, from, to, start = 0 }: Typed = {}): Promise<UtilityRunInput> {
  const period = { start: from ?? monthBounds(month).start, end: to ?? monthBounds(month).end };
  const board = (await listUtilityBoard(admin, period.start, period.end, 1, undefined, 1, undefined, x.unit)).spaces.filter(space => space.unit_id === x.unit);
  return { unitId: x.unit, periodStart: period.start, periodEnd: period.end, rateMajor: Number.NaN, totalKwh: total, billTotalMajor: bill, overrideReason: "",
    readings: x.rooms.map((room, n) => ({ spaceId: room, kwh: kwh[n], previousKwh: start, currentKwh: start + kwh[n], rateMajor: rates ? rates[n] : Number(board.find(space => space.space_id === room)?.rate ?? 0) })) };
}
const review = async (x: Home, month: string, typed?: Typed, again?: "correct") => reviewElectricity(admin, await input(x, month, typed), again);
async function register(x: Home, month: string, typed?: Typed, again?: "correct") {
  const { runId, review: id } = await review(x, month, typed, again);
  await confirmElectricityReview(admin, runId, id);
  return runId;
}
/** What the page of a registration shows, in NT$: each line's room, kWh, price and amount, then what the owner bears. */
async function shown(runId: string) {
  const d = (await utilityRunDetail(admin, runId))!, a = d.adjustments;
  return { lines: d.lines.filter(line => Number(line.amount) || Number(line.usage)).map(line => `${line.space_label} ${line.bearer} ${Number(line.usage)}×${line.rateMajor}=${Number(line.amount) / 100}`).sort(),
    public: [a.publicKwhMilli / 1000, a.publicUnpriced ? null : a.publicAmountMinor / 100], gap: a.billGapMinor / 100, warn: a.billGapWarn };
}
const raw = async (runId: string) => (await many<{ total: number; rate: number; reason: string | null; lines: object[] }>(`SELECT r.total_amount_minor::int/100 AS total, r.rate_minor_per_unit::float8/100 AS rate, r.cap_override_reason AS reason,
  (SELECT jsonb_agg(jsonb_build_object('room',m.label,'rate',(l.explanation->>'rate_minor_per_unit')::float8/100,'amount',l.amount_minor/100) ORDER BY m.label, l.id) FROM utility_allocation_lines l JOIN rooms m ON m.id=l.room_id WHERE l.run_id=r.id) AS lines
  FROM utility_allocation_runs r WHERE r.id=$1`, [runId]))[0];
type Plan = { state: string; digest: string; rows: { type?: string; chargeType?: string; state?: string; amountMinor?: string; calculation?: Record<string, unknown> }[] };
async function plan(x: Home, n: number, month: string, id = x.leases[n]) {
  const c = await h.begin("admin");
  try {
    const page = await h.call(c, "j32_full_bill_preview", [`${month}-01`]) as unknown as { rows: (Plan & { leaseId: string })[] };
    return page.rows.find(row => row.leaseId === id)!;
  } finally { await h.close(c); }
}
/** The price and the amount of the electricity in the next bill, wherever the preview keeps them. */
const electricity = (row: unknown) => {
  const found: string[] = [];
  const walk = (value: unknown, amount: string | null) => {
    if (!value || typeof value !== "object") return;
    const at = value as Record<string, unknown>, here = typeof at.amountMinor === "string" ? at.amountMinor : amount;
    if ("unitPriceMinor" in at) found.push(`${at.kwh}×${at.unitPriceMinor}=${here}`);
    for (const child of Object.values(at)) walk(child, here);
  };
  walk(row, null);
  return [...new Set(found)];
};
async function bill(x: Home, n: number, month: string) {
  const { digest } = await plan(x, n, month), c = await h.begin("admin");
  try {
    const issued = await h.call(c, "j32_full_bill_issue", [randomUUID(), x.leases[n], `${month}-01`, digest]) as unknown as { status: string };
    assert.equal(issued.status, "created"); await c.query("COMMIT");
  } finally { await h.close(c); }
}
const setRate = (id: string, rate: number | null) => h.db.query("UPDATE rooms SET rate_per_kwh=$2 WHERE id=$1", [id, rate]);

test("the story's example: 5 and 6, one bill. Each tenant pays the room's own price, on the page and on the bill", async () => {
  const x = await home(), run = await register(x, M1);
  assert.deepEqual(await shown(run), { lines: ["A tenant 100×5=500", "B tenant 100×6=600"], public: [20, null], gap: 200, warn: false });
  const effect = (await taipowerView(admin, x.property, run))!.effect!;
  assert.deepEqual([effect.billMinor, effect.tenantsMinor], [130000, 110000]);
  assert.deepEqual([electricity(await plan(x, 0, M2)), electricity(await plan(x, 1, M2))], [["100×500=50000"], ["100×600=60000"]]);
  assert.deepEqual(await many("SELECT description, amount_minor::int/100 AS amount FROM expenses WHERE property_id=$1 AND status<>'void'", [x.property]), [{ description: "台電帳單", amount: 1300 }]);
  // The next month fills in the same prices, and the newest registration is what they are compared with.
  assert.deepEqual((await input(x, M2)).readings.map(row => row.rateMajor), [5, 6]);
  const next = (await readingView(admin, { unitId: x.unit, spaceIds: x.rooms, month: M2 }))!;
  assert.deepEqual(x.rooms.map(room => Number(next.lastRates?.[room])), [5, 6]);
});

test("公共用電: the price of the 戶別, or the rooms' when they have the same; without either only the kWh", async () => {
  assert.deepEqual(await shown(await register(await home([5, 6], 5), M1)), { lines: ["A tenant 100×5=500", "B tenant 100×6=600"], public: [20, 100], gap: 100, warn: false });
  const same = await shown(await register(await home([5, 5]), M1));
  assert.deepEqual([same.lines, same.public, same.gap], [["A tenant 100×5=500", "B tenant 100×5=500"], [20, 100], 200]);
  // Without a bill nobody knows yet what it costs, and it isn't in the made-up total either.
  const x = await home(), run = await register(x, M1, { bill: null });
  const page = await shown(run);
  assert.deepEqual([page.lines, page.public, page.gap], [["A tenant 100×5=500", "B tenant 100×6=600"], [20, null], 0]);
  assert.deepEqual((await many("SELECT count(*)::int AS n FROM expenses WHERE property_id=$1 AND status<>'void'", [x.property]))[0], { n: 0 });
  // The highest price makes the row that the database's limit needs. No page shows it as a bill, and 月結 misses nothing.
  const [{ name, made }] = await many<{ name: string; made: number }>("SELECT p.name, b.total_amount_minor::int/100 AS made FROM utility_bills b JOIN meters m ON m.id=b.meter_id JOIN properties p ON p.id=m.property_id WHERE p.id=$1", [x.property]);
  assert.equal(made, 1200);
  assert.deepEqual([(await propertyEditor(admin, x.property))!.bill_minor, (await propertyEditor(admin, x.property))!.usage], [null, null], "MADE_UP_BILL_SHOWN");
  const checked = (await utilityReconciliation(admin, M1))!.find(row => row.property === name)!.reconciliation!;
  assert.deepEqual([checked.bill, checked.tenant, checked.difference], [110000, 110000, 0], "MADE_UP_BILL_COMPARED");
});

test("a correction changes only the room whose price is changed, and never needs a price for all", async () => {
  const x = await home(), run = await register(x, M1);
  assert.equal(await register(x, M1, { rates: [5, 5] }, "correct"), run);
  assert.deepEqual((await shown(run)).lines, ["A tenant 100×5=500", "B tenant 100×5=500"]);
  assert.deepEqual([electricity(await plan(x, 0, M2)), electricity(await plan(x, 1, M2))], [["100×500=50000"], ["100×500=50000"]]);
  assert.deepEqual((await many<{ rate: number }>("SELECT rate_per_kwh::float8 AS rate FROM rooms WHERE unit_id=$1 ORDER BY label", [x.unit])).map(row => row.rate), [5, 6], "房間資料 stays");
});

test("a room already on a bill: another room can be corrected; its own price can't change, unless the amount stays, and then its line does too", async () => {
  const x = await home(), run = await register(x, M1);
  await bill(x, 1, M2);
  await register(x, M1, { rates: [5.5, 6] }, "correct");
  assert.deepEqual((await shown(run)).lines, ["A tenant 100×5.5=550", "B tenant 100×6=600"]);
  await assert.rejects(review(x, M1, { rates: [5.5, 7] }, "correct"), flow("errors.utilityBilled"));
  assert.deepEqual((await shown(run)).lines, ["A tenant 100×5.5=550", "B tenant 100×6=600"]);
  await register(x, M1, { rates: [5, 6.001] }, "correct");
  assert.deepEqual((await shown(run)).lines, ["A tenant 100×5=500", "B tenant 100×6=600"], "600.1 is NT$600: what was charged stays as it was charged");
  // 120 × 5 is NT$600 too, but the next month would start from 120 and 20 kWh would never be charged.
  await assert.rejects(review(x, M1, { rates: [5, 5], kwh: [100, 120] }, "correct"), flow("errors.utilityBilled"));
  assert.deepEqual((await input(x, M2)).readings.map(row => row.rateMajor), [5, 6]);
  assert.equal((await readingView(admin, { unitId: x.unit, spaceIds: x.rooms, month: M2 }))!.last[x.rooms[1]].kwh, 100);
});

test("a room without a price, or with 0, is asked for one: nothing is registered, and the price typed for it stays in this registration", async () => {
  for (const none of [null, 0]) {
    const x = await home([5, none]);
    await assert.rejects(review(x, M1), flow("errors.amount"));
    assert.equal((await many("SELECT 1 FROM utility_allocation_runs WHERE unit_id=$1", [x.unit])).length, 0);
    assert.deepEqual((await shown(await register(x, M1, { rates: [5, 7.1234] }))).lines, ["A tenant 100×5=500", "B tenant 100×7.1234=712"]);
    assert.deepEqual(await many("SELECT rate_per_kwh::float8 AS rate FROM rooms WHERE id=$1", [x.rooms[1]]), [{ rate: none }]);
    assert.deepEqual(electricity(await plan(x, 1, M2)), ["100×712.34=71200"], "the bill has the price with its decimals");
  }
});

test("without a price of its own the room has the 戶別's; 0 is none, and doesn't take it", async () => {
  const x = await home([5, null], 6);
  assert.deepEqual((await input(x, M1)).readings.map(row => row.rateMajor), [5, 6]);
  await setRate(x.rooms[1], 0);
  assert.deepEqual((await input(x, M1)).readings.map(row => row.rateMajor), [5, 0]);
  await assert.rejects(review(x, M1), flow("errors.amount"));
});

test("an empty room: the owner bears its kWh at its own price", async () => {
  const x = await home([5, 6], null, [{}, null]);
  assert.deepEqual(await shown(await register(x, M1)), { lines: ["A tenant 100×5=500", "B owner 100×6=600"], public: [20, null], gap: 200, warn: false });
});

test("two tenants in one month and one room: each part at the room's price", async () => {
  const x = await home([5, 6], null, [{}, { end: `${M1}-15`, moved: `${M1}-15`, ended: true }]);
  await lease(x, x.rooms[1], { start: `${M1}-16` });
  const { lines } = await shown(await register(x, M1)), b = lines.filter(line => line.startsWith("B"));
  assert.equal(b.length, 2); assert.ok(b.every(line => line.includes("×6=")), JSON.stringify(b));
  assert.equal(b.reduce((sum, line) => sum + Number(line.split("=")[1]), 0), 600);
});

test("房間資料 changed between 試算 and 確認, and after it: the registration keeps the price that was shown", async () => {
  const x = await home(), { runId, review: id } = await review(x, M1);
  await setRate(x.rooms[1], 9);
  await confirmElectricityReview(admin, runId, id);
  assert.deepEqual((await shown(runId)).lines, ["A tenant 100×5=500", "B tenant 100×6=600"]);
  assert.deepEqual(electricity(await plan(x, 1, M2)), ["100×600=60000"]);
  assert.deepEqual((await input(x, M2)).readings.map(row => row.rateMajor), [5, 9]);
});

test("another tenant, another price: two registrations. Correcting the first one starts with the price it was made with", async () => {
  const x = await home([6]), first = await register(x, M1, { bill: null, total: null, kwh: [50], to: `${M1}-15` });
  await setRate(x.rooms[0], 7);
  const second = await register(x, M1, { bill: null, total: null, kwh: [50], start: 50, from: `${M1}-16` });
  assert.deepEqual([(await shown(first)).lines, (await shown(second)).lines], [["A tenant 50×6=300"], ["A tenant 50×7=350"]]);
  assert.deepEqual((await utilityRunDetail(admin, first))!.correctionSpaces.map(space => Number(space.rate)), [6]);
  assert.equal(Number((await readingView(admin, { unitId: x.unit, spaceIds: x.rooms, month: M2 }))!.lastRates?.[x.rooms[0]]), 7);
});

test("a bill far below: nobody is asked for a reason, nothing stops, and the text is the system's own", async () => {
  const x = await home();
  for (const typed of [{ bill: 100 }, { bill: 100, total: null }, { bill: 1, total: 100_000 }]) {
    const run = await register(x, M1, typed, (await many("SELECT 1 FROM utility_allocation_runs WHERE unit_id=$1 AND status<>'void'", [x.unit])).length ? "correct" : undefined);
    assert.deepEqual((await shown(run)).lines, ["A tenant 100×5=500", "B tenant 100×6=600"]);
    assert.equal((await raw(run)).reason, "系統自動記錄：帳單低於每度電價");
  }
});

/** As a registration was stored before MGT-241: one price on the run, in every line's explanation, and none of the new notes. */
async function older(runId: string) {
  await h.db.query("UPDATE utility_allocation_runs SET inputs=(inputs - 'rates' - 'totalTyped' - 'billTyped') || jsonb_build_object('readings',(SELECT jsonb_agg(row - 'rate') FROM jsonb_array_elements(inputs->'readings') row)) WHERE id=$1", [runId]);
}

test("a registration from before: its amounts, its price in every row and its text stay; a correction starts from it", async () => {
  const x = await home([5, 5]), run = await register(x, M1);
  await h.db.query("UPDATE utility_allocation_runs SET cap_override_reason='帳單低於每度電價，差額記入屋主', cap_overridden_by=$2 WHERE id=$1", [run, admin.userId]);
  await older(run);
  await setRate(x.rooms[1], 6);
  // NT$1,050 for 220 kWh was below the price, for the rooms' 200 kWh it isn't. Nothing changed, so its reason stays.
  await register(x, M1, { rates: [5, 5], bill: 1050 }, "correct");
  assert.equal((await raw(run)).reason, "帳單低於每度電價，差額記入屋主", "OLD_REASON_LOST");
  await older(run);
  const before = [await shown(run), await raw(run)];
  assert.deepEqual((await utilityRunDetail(admin, run))!.correctionSpaces.map(space => Number(space.rate)), [5, 5]);
  await register(x, M1, { rates: [5, 5], bill: 900 }, "correct");
  assert.equal((await raw(run)).reason, "帳單低於每度電價，差額記入屋主", "the old text stays");
  const now = await shown(run);
  assert.deepEqual([now.lines, now.public], [(before[0] as typeof now).lines, (before[0] as typeof now).public]);
  await register(x, M1, { rates: [5, 6] }, "correct");
  assert.deepEqual((await shown(run)).lines, ["A tenant 100×5=500", "B tenant 100×6=600"]);
});

test("a registration from before the question who pays Taipower, corrected without a bill: the made-up one is never offered as 台電帳單金額", async () => {
  const x = await home([5, 6]), run = await register(x, M1, { bill: null, total: null });
  await h.db.query("UPDATE utility_allocation_runs SET inputs=inputs-'taipower' WHERE id=$1", [run]);
  await register(x, M1, { bill: null, total: null }, "correct");
  const [{ asked }] = await many<{ asked: boolean }>("SELECT inputs ? 'taipower' AS asked FROM utility_allocation_runs WHERE id=$1", [run]);
  assert.deepEqual([asked, (await utilityRunDetail(admin, run))!.correctionBillMajor], [false, null], "MADE_UP_BILL_OFFERED");
});

test("the owner's report: Taipower's bill once, and the electricity the tenants paid, each at the room's price; without a bill no cost", async () => {
  const report = async (x: Home, month: string) => {
    const c = await tx(admin.userId, client => calculateStatement(client, ORG_ID, x.owner, month), { orgId: ORG_ID, environment: "live" });
    return [Number(c.companyUtility) / 100, Number(c.grossExpenses) / 100];
  };
  for (const [cost, typed] of [[1300, {}], [0, { bill: null }]] as const) {
    const x = await home();
    await register(x, M1, typed);
    for (const n of [0, 1]) {
      await bill(x, n, M2);
      const [{ amount }] = await many<{ amount: number }>("SELECT sum(l.amount_minor)::int/100 AS amount FROM invoice_lines l JOIN invoices i ON i.id=l.invoice_id WHERE i.lease_id=$1", [x.leases[n]]);
      assert.equal(amount, 10000 + [500, 600][n]);
      await recordPayment(admin, { leaseId: x.leases[n]!, amountMajor: amount, paidOn: `${M2}-05`, last5: "12345", reference: "", requestId: randomUUID() });
    }
    assert.deepEqual([await report(x, M1), await report(x, M2)], [[0, cost], [1100, 0]]);
  }
});

test("the last bill of a tenant who has left: 退租結算 has the price of that room", async () => {
  const x = await home([5, 6.5], null, [{}, { end: `${M1}-20`, moved: `${M1}-20`, ended: true }]);
  await register(x, M1, { total: null });
  const settlement = await loadR3mo(admin, async () => x.leases[1]!);
  assert.ok(settlement.state === "ready", JSON.stringify(settlement));
  assert.deepEqual(settlement.view.postLeaseElectricity!.map(part => [part.kwh, part.rateMinor, part.amountMinor]), [["100", "650", "65000"]]);
});

test("the migration's undo and the migration again: both functions are as they were, and stored registrations are the same", async () => {
  const x = await home(), run = await register(x, M1), stored = await raw(run);
  const text = async () => many("SELECT p.proname, md5(p.prosrc) AS body, p.proacl::text AS rights, p.prosecdef AS definer, p.proconfig::text AS config FROM pg_proc p WHERE p.oid IN ('app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text)'::regprocedure,'app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)'::regprocedure) ORDER BY 1");
  const now = await text();
  await h.db.query(readFileSync(`scripts/rollback/${FILE}`, "utf8"));
  const undone = await text();
  assert.deepEqual(undone.map(row => (row as { body: string }).body), ["f7545de434a50d8f57e8acb3f30d129b", "4b3507c92fc5bded2d9fd34aa3d8e54d"]);
  await h.db.query(readFileSync(`supabase/migrations/${FILE}`, "utf8"));
  assert.deepEqual(await text(), now); assert.deepEqual(await raw(run), stored);
  assert.deepEqual(undone.map(row => ({ ...row, body: null })), now.map(row => ({ ...row, body: null })), "rights and settings stay");
});

test("three months in a row, each room with its own price, and the owner's part each time", async () => {
  const x = await home([5, 6.25]);
  for (const [n, month] of [M1, M2, M3].entries()) {
    const page = await shown(await register(x, month, { start: n * 100, bill: 1500 }));
    assert.deepEqual([page.lines, page.gap], [["A tenant 100×5=500", "B tenant 100×6.25=625"], 375]);
  }
});
