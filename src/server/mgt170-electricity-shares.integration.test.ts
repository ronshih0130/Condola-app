// MGT-170-AC8 through the app's own commands: 電費登記, 退租結算, complete bills and the owner's report. The bill is NT$1,200, the former
// tenant left on the 20th and the next lease starts on the 28th. Every share is charged once, on a bill or in a settlement, whoever comes first.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SentSettlementView } from "../components/v3/topup/sent";
import { blockedLines, byHandReason } from "../lib/r3mo-electricity";
import { receiptAction } from "./b011-receipts";
import { loadR3mo, r3moAction } from "./b011-r3mo";
import { closeStatus, monthCloseReadiness } from "./b3-month-close";
import { query, tx } from "./db";
import { undoOwnerReport, redoOwnerReport } from "./fixtures/undo-owner-report";
import { depositSettlementView } from "./deposit-settlement";
import { FlowError } from "./errors";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG_ID, USERS } from "./ids";
import { generateFullBills } from "./j32-full-bill-generate";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { sentSettlementOf } from "./sent-settlement";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { confirmUtilityRun, prepareUtilityRun, registeredElectricityGoesTo, utilityRunDetail, voidUtilityRun } from "./utility-posting";
import { confirmElectricityReview, reviewElectricity } from "./utility-correction";
import { utilityReconciliation } from "./utility-reconciliation";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
const nt = (minor: bigint | string) => Number(minor) / 100;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [staff.sessionId, staff.userId, randomUUID()]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"b135b_custodian_settings":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["billing_previews", "monthly_rent_posting", "deposit_settlement"]) {
    await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
    await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await enableFullBillForTest(db, ORG_ID);
});
test.after(async () => { try { await db?.end(); await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

const FROM = "2026-10-01", TO = "2026-10-31", BILL = "2026-11-01";
type Home = { property: string; unit: string; owner: string; former: string; next: string; method: string };
async function lease(h: { property: string; unit: string }, start: string, end: string | null, room: string | null = null) {
  const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor,deposit_amount_minor) VALUES($1,$2,$3,$7,$8,$4,'imported',$5,$6,$6,'TWD',2000000,0)`,
    [ORG_ID, h.property, h.unit, end ? "ended" : "active", start, end, room ? null : h.unit, room]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
  return id;
}
async function home(method: "by_reading" | "even"): Promise<Home> {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  await query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [ORG_ID, property, USERS.admin]);
  await query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'1F','whole_unit',$3,5)", [ORG_ID, property, method]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic rule','management_fee','percent','TWD',1000)", [ORG_ID]);
  await query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, owner, rule]);
  return { property, unit, owner, former: await lease({ property, unit }, "2026-01-01", "2026-10-20"), next: "", method };
}
const input = (h: Home, kwh = 240, from = FROM, to = TO) => ({ unitId: h.unit, periodStart: from, periodEnd: to, rateMajor: 5, totalKwh: null, billTotalMajor: kwh * 5, overrideReason: "",
  readings: h.method === "even" ? [] : [{ spaceId: h.unit, kwh }], taipowerPayer: "company" as const });
async function register(h: Home, from = FROM, to = TO) {
  const { runId } = await prepareUtilityRun(staff, input(h, 240, from, to));
  await confirmUtilityRun(staff, runId);
  return runId;
}
async function correct(h: Home, kwh = 240) {
  const { runId, review } = await reviewElectricity(staff, input(h, kwh), "correct");
  await confirmElectricityReview(staff, runId, review);
}
/** Registered with a share for each lease (1,000 and 200), or before the next lease existed: all 1,200 on the former tenant. */
async function start(method: "by_reading" | "even", shares: "split" | "whole") {
  const h = await home(method);
  if (shares === "split") h.next = await lease(h, "2026-10-28", null);
  const run = await register(h);
  if (shares === "whole") h.next = await lease(h, "2026-10-28", null);
  return { h, run };
}
const refused = (key: string) => (e: unknown) => e instanceof FlowError && e.key === key;
const view = async (h: Home) => { const v = await loadR3mo(staff, async () => h.former); assert.ok(v.state === "ready", JSON.stringify(v)); return v.view; };
const card = async (h: Home) => ((await view(h)).postLeaseElectricity ?? []).map(p => [nt(p.amountMinor), p.byHand ? "by hand" : "take", p.state]);
const shares = async (h: Home, run: string) => Object.fromEntries((await utilityRunDetail(staff, run))!.lines.map(l => [l.lease_id === h.former ? "former" : l.lease_id === h.next ? "next" : "owner", [nt(l.amount), l.deductedFromDeposit]]));
async function draft(h: Home) {
  if ((await view(h)).unsaved) assert.ok((await r3moAction(staff, async () => ({ action: "open", form: { requestId: randomUUID(), leaseId: h.former } }))).ok);
  return view(h);
}
/** 「從押金扣」, and the amount staff leave in the line; or 「新增電費扣款」 with their amount. */
async function deduct(h: Home, amount: number, how: "take" | "by hand") {
  let v = await draft(h);
  const row = v.postLeaseElectricity!.find(p => p.state === "unbilled")!;
  assert.equal(row.byHand ? "by hand" : "take", how);
  const same = { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), category: "電費", amountMinor: String(amount * 100), note: "10/1–10/31", op: "save_line" as const };
  if (how === "take") {
    const taken = await r3moAction(staff, async () => ({ action: "addElectricity", form: { requestId: randomUUID(), leaseId: h.former, settlementId: v.settlementId, registrationId: row.registrationId, expectedRevision: String(v.revision) } }), {}, "addElectricity");
    if (!taken.ok) return taken;
    v = await view(h);
    if (nt(row.amountMinor) === amount) return taken;
    const line = v.lines!.find(l => l.sourceElectricityRegistrationId === row.registrationId)!;
    return r3moAction(staff, async () => ({ action: "saveDraft", lines: [{ clientId: "a", form: { ...same, lineId: line.lineId, expectedRevision: String(v.revision) } }] }));
  }
  return r3moAction(staff, async () => ({ action: "saveDraft", lines: [{ clientId: "a", form: { ...same, registrationId: row.registrationId, expectedRevision: String(v.revision) } }] }));
}
/** `ticked`: staff confirmed that a line is above what was registered. */
async function send(h: Home, ticked = false) {
  const v = await view(h), total = v.lines!.reduce((a, l) => a + BigInt(l.amountMinor), BigInt(0));
  return r3moAction(staff, async () => ({ action: "send", uploadsPending: false, notReceived: true, electricityChecked: ticked ? v.lines!.map(l => ({ lineId: l.lineId, amountMinor: l.amountMinor })) : [], form: { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), expectedReceiptSourceRevision: String(v.receiptSourceRevision),
    expectedRevision: String(v.revision), expectedDepositMinor: v.totals?.depositMinor ?? "0", expectedTotalDeductionMinor: String(total), expectedLineCount: v.lines!.length } }) as never);
}
const NEXT_LEASE = "20261231235905_next_lease_and_short_months.sql", RATE_PER_ROOM = "20261231235920_rate_per_room.sql";
type Plan = { state: string; reason: string | null; totalMinor: string | null; digest: string | null; parts: { kind: string; state: string; amountMinor: string | null; reasonCode?: string | null; calculation?: Record<string, unknown> | null }[] } | null;
/** The next bill of a lease. The planner behind the page and the one that issuing asks give the same answer, to the byte. */
async function plan(id: string, month = BILL): Promise<Plan> {
  const [r] = (await query<{ one: Plan; same: boolean }>(`WITH t AS MATERIALIZED (SELECT (clock_timestamp() AT TIME ZONE timezone)::date AS d, set_config('request.jwt.claim.role','service_role',true) FROM organizations WHERE id=$1),
      one AS MATERIALIZED (SELECT app.j32_full_bill_plan($1,$2,$3::date,t.d) AS p FROM t), many AS MATERIALIZED (SELECT b.plan AS p FROM t, app.j32_full_bill_plans($1,ARRAY[$2::uuid],$3::date,t.d) b)
    SELECT one.p AS one, one.p::text IS NOT DISTINCT FROM (SELECT p::text FROM many) AS same FROM one`, [ORG_ID, id, month])).rows;
  assert.ok(r.same, "both planners agree");
  return r.one;
}
const electricity = async (id: string, month = BILL) => ((await plan(id, month))?.parts ?? []).filter(p => p.kind === "electricity").map(p => [p.state, p.amountMinor === null ? null : nt(p.amountMinor)]);
async function issue(h: Home, month = "2026-11") {
  const made = await generateFullBills(staff, { month, rows: [{ leaseId: h.next, digest: (await plan(h.next, `${month}-01`))!.digest ?? "0".repeat(64) }] });
  return made.outcomes[0].status;
}
const billed = async (id: string) => Number((await query<{ n: string }>("SELECT coalesce(sum(il.amount_minor),0)::text n FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id WHERE i.lease_id=$1 AND i.status<>'void' AND il.charge_type='utility'", [id])).rows[0].n) / 100;
const deducted = async (h: Home) => Number((await query<{ n: string }>(`SELECT coalesce(sum(x.amount_minor),0)::text n FROM app.deposit_settlement_lines x JOIN app.deposit_settlement_records r ON r.id=x.settlement_id AND r.sent_version=x.version_no
  WHERE r.lease_id=$1 AND x.removed_at IS NULL AND x.source_electricity_registration_id IS NOT NULL`, [h.former])).rows[0].n) / 100;
/** What the owner's report of October says the bill cost, and what it adds back from tenants. */
const report = (h: Home) => tx(staff.userId, async client => {
  const c = await calculateStatement(client, ORG_ID, h.owner, "2026-10");
  return { cost: c.expenses.reduce((a, e) => a + nt(e.assessed), 0), back: nt(c.companyUtility) };
}, { orgId: ORG_ID, environment: "live" });

for (const shape of ["split", "whole"] as const) for (const order of ["deduction first", "next bill first"] as const) for (const part of ["full", "partial"] as const)
  test(`MGT-170-AC8 own meter, ${shape}, ${order}, ${part}: every share is charged once and the parts add up to the bill`, async () => {
    const { h, run } = await start("by_reading", shape), own = shape === "split" ? 1000 : 1200, next = 1200 - own, amount = part === "full" ? own : 600;
    assert.deepEqual(await card(h), [[own, shape === "split" ? "take" : "by hand", "unbilled"]]);
    if (order === "next bill first") { assert.equal(await issue(h), "issued"); assert.deepEqual(await card(h), [[own, shape === "split" ? "take" : "by hand", "unbilled"]]); }
    assert.ok((await deduct(h, amount, shape === "split" ? "take" : "by hand")).ok);
    assert.ok((await send(h)).ok);
    if (order === "deduction first") { assert.deepEqual(await electricity(h.next), next ? [["ready", next]] : [["deferred", null]]); assert.equal(await issue(h), "issued"); }
    // What staff left out isn't charged to anybody: it stays in the owner's cost, where the bill stands as a whole.
    assert.deepEqual([await deducted(h), await billed(h.next), await billed(h.former)], [amount, next, 0]);
    assert.equal(amount + next + (own - amount), 1200);
    assert.deepEqual(await report(h), { cost: 1200, back: 0 });
    // Nothing of it comes back: not in the settlement, not on a later bill, and a second press issues nothing.
    assert.deepEqual((await card(h)).map(r => r[2]), ["deducted"]);
    assert.equal(await issue(h), "already_issued");
    assert.ok(!(await electricity(h.next, "2026-12-01")).some(([state]) => state === "ready"));
    assert.deepEqual((await electricity(h.former)).map(([state]) => state), ["deducted_from_deposit"]);
    assert.deepEqual(await shares(h, run), { former: [own, true], ...(next ? { next: [next, false] } : {}) });
  });

test("MGT-170-AC8 a corrected settlement: the part lowered, then the line removed; the next tenant's bill doesn't change", async () => {
  const { h } = await start("by_reading", "split");
  assert.ok((await deduct(h, 1000, "take")).ok); assert.ok((await send(h)).ok); assert.equal(await issue(h), "issued");
  const again = async () => assert.ok((await r3moAction(staff, async () => { const v = await view(h); return { action: "edit", form: { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision), op: "begin_correction" } }; })).ok);
  await again();
  const v = await view(h), line = v.lines![0];
  assert.ok((await r3moAction(staff, async () => ({ action: "saveDraft", lines: [{ clientId: "a", form: { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision), op: "save_line", lineId: line.lineId, category: "電費", amountMinor: "60000", note: line.note } }] }))).ok);
  assert.equal(await deducted(h), 1000, "until the correction is sent, the sent settlement counts");
  assert.ok((await send(h)).ok); assert.deepEqual([await deducted(h), await billed(h.next)], [600, 200]);
  await again();
  const w = await view(h);
  assert.ok((await r3moAction(staff, async () => ({ action: "edit", form: { leaseId: h.former, settlementId: w.settlementId, requestId: randomUUID(), expectedRevision: String(w.revision), op: "remove_line", lineId: w.lines![0].lineId } }) as never)).ok);
  assert.ok((await send(h)).ok); assert.deepEqual([await deducted(h), await billed(h.next)], [0, 200]);
  assert.deepEqual(await card(h), [[1000, "take", "sent_locked"]], "the share is open again, once");
});

test("MGT-170-AC8 a period can't be registered twice: same or overlapping days, before and after a sent deduction, and after a correction", async () => {
  // MGT-208: 平均分攤 has the former tenant's own 20 of 31 days from the start, so 更正 only adds the next tenant's 4 days.
  for (const [method, own] of [["by_reading", 1200], ["even", 774]] as const) {
    const { h, run } = await start(method, "whole");
    const twice = async () => {
      await assert.rejects(register(h), refused("errors.utilityAgain"));
      await assert.rejects(register(h, "2026-10-15", "2026-11-14"), refused("errors.utilityOverlap"));
      // Below the app the database allows one registration that isn't void for a unit and day, whatever meter it names.
      await assert.rejects(query(`INSERT INTO utility_allocation_runs(org_id,meter_id,utility_bill_id,period_start,period_end,split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,unit_id,approved_by,approved_at)
        SELECT org_id,meter_id,utility_bill_id,period_start,period_end-1,split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,'approved',unit_id,$2,now() FROM utility_allocation_runs WHERE id=$1`, [run, USERS.admin]), /unit_period_excl/);
    };
    await twice();
    assert.ok((await deduct(h, own, method === "even" ? "take" : "by hand")).ok); assert.ok((await send(h)).ok);
    await twice();
    await assert.rejects(voidUtilityRun(staff, run, "Synthetic"), refused("errors.utilityBilled"));
    if (method === "even") {
      await correct(h);
      assert.deepEqual([await deducted(h), await electricity(h.next)], [own, [["ready", 154]]]);
      continue;
    }
    await assert.rejects(correct(h));
    assert.deepEqual(await shares(h, run), { former: [own, true] });
    assert.deepEqual(await electricity(h.next), [["deferred", null]]);
  }
  // Without a deduction it can be voided and registered again. The new one replaces the old one, also for the two tenants.
  const { h, run } = await start("by_reading", "split");
  await voidUtilityRun(staff, run, "Synthetic");
  assert.deepEqual([await card(h), (await electricity(h.next)).map(([state]) => state)], [[], ["deferred"]]);
  const again = await register(h);
  assert.deepEqual(await shares(h, again), { former: [1000, false], next: [200, false] });
  await assert.rejects(register(h), refused("errors.utilityAgain"));
  assert.ok((await deduct(h, 1000, "take")).ok); assert.ok((await send(h)).ok); assert.equal(await issue(h), "issued");
  assert.deepEqual([await deducted(h), await billed(h.next)], [1000, 200]);
});

test("MGT-170-AC8 a room with a lease can't move to another unit, so its period can't be registered there again", async () => {
  const h = await home("by_reading");
  await query("UPDATE units SET rental_mode='by_room' WHERE id=$1", [h.unit]);
  const room = await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,'A','submeter',5)", [ORG_ID, h.unit]);
  await query("UPDATE leases SET target_unit_id=NULL,target_room_id=$2 WHERE id=$1", [h.former, room]);
  const first = await prepareUtilityRun(staff, { ...input(h), readings: [{ spaceId: room, kwh: 240 }] }); await confirmUtilityRun(staff, first.runId);
  assert.ok((await deduct(h, 1200, "take")).ok); assert.ok((await send(h)).ok);
  const other = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'2F','by_room','submeter',5)", [ORG_ID, h.property]);
  await assert.rejects(query("UPDATE rooms SET unit_id=$2 WHERE id=$1", [room, other]), /leases_unit_id_target_room_id_fkey/);
  assert.deepEqual([await deducted(h), await billed(h.former)], [1200, 0]);
  assert.deepEqual((await card(h)).map(r => r[2]), ["deducted"]);
});

const row = async (h: Home) => { const p = (await view(h)).postLeaseElectricity?.[0]; return p && [nt(p.amountMinor), p.byHand ? byHandReason(p, true) : "take", p.state]; };
const reason = async (id: string) => (await plan(id) as { reason?: string } | null)?.reason;
const leave = (h: Home, day: string | null) => query("UPDATE leases SET status=CASE WHEN $2::date IS NULL THEN 'active' ELSE 'ended' END::lease_status,moved_out_on=$2,end_date=$2 WHERE id=$1", [h.former, day]);
/** What the page sends for 「從押金扣」, however the row is marked. */
async function press(h: Home) {
  const v = await draft(h);
  return r3moAction(staff, async () => ({ action: "addElectricity", form: { requestId: randomUUID(), leaseId: h.former, settlementId: v.settlementId, registrationId: v.postLeaseElectricity![0].registrationId, expectedRevision: String(v.revision) } }), {}, "addElectricity");
}

test("MGT-170-AC8 平均分攤 for days after the tenant left is entered by hand; a meter of its own is taken with one press", async () => {
  const meter = await home("by_reading"); await register(meter);
  assert.deepEqual(await row(meter), [1200, "take", "unbilled"]);
  assert.ok((await press(meter)).ok); assert.ok((await send(meter)).ok); assert.equal(await deducted(meter), 1200);

  const h = await home("even"); await leave(h, null); await register(h);
  assert.equal(await row(h), undefined); assert.deepEqual(await electricity(h.former), [["ready", 1200]]);
  // Recorded after the registration, then moved to the last day and back, while a line taken with one press is in the draft.
  await leave(h, "2026-10-20"); assert.deepEqual(await row(h), [1200, "correct", "unbilled"]);
  assert.equal(await reason(h.former), "electricity_after_lease_end");
  assert.ok(!(await press(h)).ok);
  await leave(h, "2026-10-31"); assert.deepEqual(await row(h), [1200, "take", "unbilled"]);
  assert.ok((await press(h)).ok); assert.deepEqual(await row(h), [1200, "take", "added"]);
  await leave(h, "2026-10-20"); assert.deepEqual(await row(h), [1200, "correct", "unbilled"]);
  const refusedSend = await send(h); assert.ok(!refusedSend.ok); assert.equal(await deducted(h), 0);
  await leave(h, null); assert.ok(!(await send(h)).ok);
  // Removed, and entered by hand: 20 of 31 days.
  await leave(h, "2026-10-20");
  const v = await view(h);
  assert.ok((await r3moAction(staff, async () => ({ action: "edit", form: { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision), op: "remove_line", lineId: v.lines![0].lineId } }))).ok);
  assert.ok((await deduct(h, 774, "by hand")).ok); assert.deepEqual(await row(h), [1200, "correct", "added"]);
  assert.ok((await send(h)).ok); assert.equal(await deducted(h), 774);
});

test("MGT-170-AC8 the next lease isn't signed: not with one press; signed and corrected 1,000 and 200; cancelled or only drafted 1,200", async () => {
  const h = await home("by_reading"); h.next = await lease(h, "2026-10-28", null);
  const status = (to: string) => query("UPDATE leases SET status=$2::lease_status WHERE id=$1", [h.next, to]);
  await status("pending_signature"); const run = await register(h);
  assert.deepEqual(await row(h), [1200, "unsigned", "unbilled"]);
  assert.ok(!(await press(h)).ok);
  // 更正 changes nothing before it is signed.
  await correct(h); assert.deepEqual(await row(h), [1200, "unsigned", "unbilled"]);
  for (const none of ["draft", "cancelled"]) { await status(none); assert.deepEqual(await row(h), [1200, "take", "unbilled"]); }
  await status("active"); assert.deepEqual(await row(h), [1200, "correct", "unbilled"]);
  await correct(h); assert.deepEqual(await row(h), [1000, "take", "unbilled"]);
  assert.deepEqual(await shares(h, run), { former: [1000, false], next: [200, false] });
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.equal(await issue(h), "issued");
  assert.deepEqual([await deducted(h), await billed(h.next)], [1000, 200]);
});

test("MGT-170-AC8 the billing page: a period entered by hand waits for 退租結算, electricity that really changed says so", async () => {
  const { h, run } = await start("by_reading", "whole");
  assert.equal(await reason(h.former), "electricity_after_lease_end");
  await query("UPDATE utility_allocation_lines SET amount_minor=amount_minor-100 WHERE run_id=$1", [run]);
  assert.equal(await reason(h.former), "electricity_changed"); assert.deepEqual(await card(h), []);
});

test("MGT-170-AC8 更正 is refused only when a part that is already billed or deducted would change: 1,000 by hand and sent, then signed", async () => {
  const h = await home("by_reading"); h.next = await lease(h, "2026-10-28", null);
  await query("UPDATE leases SET status='pending_signature' WHERE id=$1", [h.next]);
  const run = await register(h);
  assert.ok((await deduct(h, 1000, "by hand")).ok); assert.ok((await send(h)).ok);
  await query("UPDATE leases SET status='active' WHERE id=$1", [h.next]);
  const state = async () => (await query("SELECT (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM utility_allocation_lines l WHERE l.run_id=$1) AS lines,(SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM app.j32_electricity_registrations g WHERE g.run_id=$1) AS registered,(SELECT count(*)::int FROM app.j32_electricity_withdrawals) AS withdrawn", [run])).rows[0];
  const before = await state();
  // The code compares with the registered 1,200, so the next tenant's 200 stay open (S17, on the later list).
  await assert.rejects(correct(h), refused("errors.utilityBilled"));
  assert.deepEqual(await state(), before);
  assert.deepEqual([await deducted(h), await electricity(h.next)], [1000, [["deferred", null]]]);
});

test("MGT-170-AC8 an amount by hand, then 更正: nothing is added beside it and nothing is sent until staff remove it", async () => {
  const { h } = await start("by_reading", "whole");
  assert.ok((await deduct(h, 1100, "by hand")).ok); await correct(h);
  const v = await view(h), line = v.lines![0];
  assert.deepEqual(v.postLeaseElectricity!.map(p => [nt(p.amountMinor), !!p.byHand, p.state, p.replaced]), [[1000, false, "unbilled", { lineId: line.lineId, byHand: true, periodStart: FROM, periodEnd: TO }]]);
  for (const answer of [await press(h), await send(h)]) assert.deepEqual([answer.ok, (answer as { reason?: string }).reason], [false, "electricity_replaced"]);
  assert.deepEqual((await view(h)).lines!.map(l => nt(l.amountMinor)), [1100]); assert.equal(await deducted(h), 0);
  assert.ok((await r3moAction(staff, async () => ({ action: "edit", form: { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision), op: "remove_line", lineId: line.lineId } }))).ok);
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.equal(await issue(h), "issued");
  assert.deepEqual([await deducted(h), await billed(h.next)], [1000, 200]);
});

test("MGT-170-AC8 更正 in 電費登記 gives each tenant their days, own meter", async () => {
  const { h, run } = await start("by_reading", "whole");
  assert.deepEqual(await card(h), [[1200, "by hand", "unbilled"]]);
  await correct(h);
  assert.deepEqual(await shares(h, run), { former: [1000, false], next: [200, false] });
  assert.deepEqual([await card(h), await electricity(h.next)], [[[1000, "take", "unbilled"]], [["ready", 200]]]);
  assert.equal(await issue(h), "issued");
  await correct(h);
  await assert.rejects(correct(h, 288), refused("errors.utilityBilled"));
  assert.ok((await deduct(h, 1000, "take")).ok); assert.ok((await send(h)).ok);
  assert.deepEqual([await deducted(h), await billed(h.next)], [1000, 200]);
  // After a sent settlement the former tenant's 1,200 can't change. A higher reading that leaves them as they are adds the next tenant's part.
  const sent = await start("by_reading", "whole");
  assert.ok((await deduct(sent.h, 600, "by hand")).ok); assert.ok((await send(sent.h)).ok);
  await assert.rejects(correct(sent.h), refused("errors.utilityBilled"));
  await correct(sent.h, 288);
  assert.deepEqual(await shares(sent.h, sent.run), { former: [1200, true], next: [240, false] });
  assert.equal(await issue(sent.h), "issued");
  assert.deepEqual([await deducted(sent.h), await billed(sent.h.next), 1200 - 600], [600, 240, 600]);
  assert.equal(600 + 240 + 600, 288 * 5);
});

test("MGT-170-AC8 before and after this migration: page and issuing agree or nothing is written, and what was sent or issued stays", async () => {
  // MGT-208 changed the planner later: undone first, applied last. MGT-157-AC9 adds a column to the bills compared here, so it is undone before all and applied after all.
  // Spec-Change: MGT-241 changed two of these functions last.
  const names = ["20261231235845_settlement_electricity_by_hand.sql", "20261231235855_even_split_by_days.sql", NEXT_LEASE, RATE_PER_ROOM], depositBills = ["20261231235850_deposit_settles_bills.sql"];
  const sql = (dir: string, files = names) => (dir === "scripts/rollback" ? [...files].reverse() : files).map(name => readFileSync(`${dir}/${name}`, "utf8")).join("\n");
  const { h, run } = await start("by_reading", "split"), other = await start("by_reading", "split");
  // Spec-Change: MGT-236 came after them, and its undo needs the records of this database gone.
  await undoOwnerReport(db); await db.query(sql("scripts/rollback", depositBills)); await db.query(sql("scripts/rollback"));
  // The old rule: no row in 退租結算. A deduction of the former tenant's share sent then took the next tenant's share out of their bill.
  const g = (await query<{ id: string }>("SELECT id::text FROM app.j32_electricity_registrations WHERE run_id=$1 AND lease_id=$2", [run, h.former])).rows[0].id;
  await query("UPDATE leases SET status='draft' WHERE id=$1", [h.next]);
  assert.ok((await deduct(h, 1000, "take")).ok); assert.ok((await send(h)).ok);
  await query("UPDATE leases SET status='active' WHERE id=$1", [h.next]);
  assert.ok(g);
  assert.deepEqual(await electricity(h.next), [["deducted_from_deposit", null]]);
  const stale = (await plan(h.next, "2026-12-01"))!.digest!, open = (await plan(other.h.next))!.digest!;
  assert.equal(await issue(h), "issued");
  const written = async () => (await query("SELECT (SELECT jsonb_agg(to_jsonb(il) ORDER BY il.id) FROM invoice_lines il) AS lines,(SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM invoices i) AS bills,(SELECT jsonb_agg(to_jsonb(x)-'amount_by_hand' ORDER BY x.id) FROM app.deposit_settlement_lines x) AS deductions")).rows[0];
  const before = await written(), press = async (leaseId: string, month: string, digest: string) => (await generateFullBills(staff, { month, rows: [{ leaseId, digest }] })).outcomes[0].status;
  await db.query(sql("supabase/migrations"));
  assert.deepEqual(await written(), before, "bills and settlements keep their amounts");
  // A page opened before: the plan has changed, so issuing refuses and writes nothing. Opened again it agrees with issuing.
  assert.equal(await press(h.next, "2026-12", stale), "failed");
  assert.deepEqual(await written(), before);
  // The share the old rule left out goes on the next tenant's next bill.
  assert.deepEqual(await electricity(h.next, "2026-12-01"), [["ready", 200]]);
  const later = (await plan(h.next, "2026-12-01"))!.digest!;
  await db.query(sql("scripts/rollback"));
  assert.equal(await press(h.next, "2026-12", later), "failed");
  assert.deepEqual(await written(), before);
  assert.equal(await press(other.h.next, "2026-11", open), "issued", "a bill without a deduction is the same on both sides");
  await db.query(sql("supabase/migrations")); await db.query(sql("supabase/migrations", depositBills)); await redoOwnerReport(db);
  assert.equal(await issue(h, "2026-12"), "issued");
  assert.deepEqual([await deducted(h), await billed(h.next)], [1000, 200]);
});

// The amounts of the product's own case table, November's bill: room 1 changes tenants, room 2 keeps its tenant (300 kWh), room 3 is empty.
const N = ["2026-11-01", "2026-11-30"] as const;
type Flat = Home & { room: string; second: string; empty: string; kwh: number };
async function flat(left: string, kwh = 240): Promise<Flat> {
  const base = await home("by_reading");
  await query("DELETE FROM lease_parties WHERE lease_id=$1", [base.former]); await query("DELETE FROM leases WHERE id=$1", [base.former]);
  await query("UPDATE units SET rental_mode='by_room' WHERE id=$1", [base.unit]);
  const rooms = [];
  for (const label of ["A", "B", "C"]) rooms.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,$3,'submeter',5)", [ORG_ID, base.unit, label]));
  await lease(base, "2026-01-01", null, rooms[1]);
  return { ...base, room: rooms[0], second: rooms[1], empty: rooms[2], kwh, former: await lease(base, "2026-01-01", left, rooms[0]) };
}
const november = (h: Flat, second = 300) => ({ unitId: h.unit, periodStart: N[0], periodEnd: N[1], rateMajor: 5, totalKwh: null, billTotalMajor: h.kwh * 5 + 2000, overrideReason: "",
  readings: [{ spaceId: h.room, kwh: h.kwh }, { spaceId: h.second, kwh: second }, { spaceId: h.empty, kwh: 0 }], taipowerPayer: "company" as const });
async function registerFlat(h: Flat) { const { runId } = await prepareUtilityRun(staff, november(h)); await confirmUtilityRun(staff, runId); return runId; }
async function correctFlat(h: Flat, second = 300) { const { runId, review } = await reviewElectricity(staff, november(h, second), "correct"); await confirmElectricityReview(staff, runId, review); }
/** Room 1's parts, what room 2 pays, and what stays with the owner of the whole bill. */
const divided = async (h: Flat) => {
  const lines = (await query<{ lease_id: string; room_id: string; amount: string }>(`SELECT al.lease_id::text,al.room_id::text,al.amount_minor::text amount FROM utility_allocation_lines al JOIN utility_allocation_runs r ON r.id=al.run_id
    WHERE r.unit_id=$1 AND r.status<>'void' AND al.bearer='tenant' AND al.lease_id IS NOT NULL`, [h.unit])).rows;
  const of = (id: string) => lines.filter(l => l.lease_id === id).reduce((a, l) => a + nt(l.amount), 0), others = lines.filter(l => l.room_id === h.second).reduce((a, l) => a + nt(l.amount), 0);
  return { former: of(h.former), next: h.next ? of(h.next) : 0, others, owner: h.kwh * 5 + 2000 - lines.reduce((a, l) => a + nt(l.amount), 0) };
};
async function nextIn(h: Flat, from: string, status = "active") { h.next = await lease(h, from, null, h.room); await query("UPDATE leases SET status=$2::lease_status WHERE id=$1", [h.next, status]); }

for (const c of [
  { id: "M1", left: "2026-11-25", next: "2026-11-26", kwh: 240, former: 1000, then: 200, owner: 500 },
  { id: "M3a", left: "2026-11-15", next: "2026-11-21", kwh: 240, former: 720, then: 480, owner: 500 },
  // 291.67 and 958.33: each part is rounded to the nearest dollar.
  { id: "M4", left: "2026-11-07", next: "2026-11-08", kwh: 250, former: 292, then: 958, owner: 500 },
]) test(`MGT-170-AC8 ${c.id}: a meter of its own is split over the days lived, ${c.former} and ${c.then}`, async () => {
  const h = await flat(c.left, c.kwh); await nextIn(h, c.next); await registerFlat(h);
  assert.deepEqual(await divided(h), { former: c.former, next: c.then, others: 1500, owner: c.owner });
  assert.deepEqual(await row(h), [c.former, "take", "unbilled"]);
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.equal(await issue(h, "2026-12"), "issued");
  assert.deepEqual([await deducted(h), await billed(h.next)], [c.former, c.then]);
});

test("MGT-170-AC8 M2, S6: the next lease comes after the registration; 更正 gives 1,000 and 200", async () => {
  const h = await flat("2026-11-25"); await registerFlat(h);
  assert.deepEqual(await divided(h), { former: 1200, next: 0, others: 1500, owner: 500 });
  assert.deepEqual(await row(h), [1200, "take", "unbilled"]);
  await nextIn(h, "2026-11-26"); assert.deepEqual(await row(h), [1200, "correct", "unbilled"]);
  await correctFlat(h);
  assert.deepEqual(await divided(h), { former: 1000, next: 200, others: 1500, owner: 500 });
  assert.deepEqual(await row(h), [1000, "take", "unbilled"]); assert.deepEqual(await electricity(h.next, "2026-12-01"), [["ready", 200]]);
});

test("MGT-170-AC8 M5, S13: the next lease isn't signed by everybody yet, 1,200 isn't offered with one press", async () => {
  const h = await flat("2026-11-25"); await nextIn(h, "2026-11-26", "pending_signature"); await registerFlat(h);
  assert.deepEqual(await divided(h), { former: 1200, next: 0, others: 1500, owner: 500 });
  assert.deepEqual(await row(h), [1200, "unsigned", "unbilled"]);
  const p = (await view(h)).postLeaseElectricity![0]; assert.deepEqual([p.nextLeaseStart, p.space], ["2026-11-26", "A"]);
  await query("UPDATE leases SET status='active' WHERE id=$1", [h.next]); await correctFlat(h);
  assert.deepEqual(await row(h), [1000, "take", "unbilled"]); assert.deepEqual(await electricity(h.next, "2026-12-01"), [["ready", 200]]);
});

test("MGT-170-AC8 S8: 1,200 deducted and sent, then the next lease starts in the period: 更正 is refused, the amounts stay", async () => {
  const h = await flat("2026-11-25"); await registerFlat(h);
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); await nextIn(h, "2026-11-26");
  await assert.rejects(correctFlat(h), refused("errors.utilityBilled"));
  assert.equal(await deducted(h), 1200); assert.deepEqual(await electricity(h.next, "2026-12-01"), [["deferred", null]]);
  assert.deepEqual((await view(h)).postLeaseElectricity!.map(p => [p.state, p.byHand, p.runId]), [["deducted", undefined, undefined]]);
});

/** 3,000 for the period and a deposit of 20,000; the former tenant left on the 15th and the next lease starts on the 16th, before the registration or after it.
 * With a meter of its own the two parts are 1,500 each, the amounts of 平均分攤 by days. Registered whole, all 3,000 are on the former tenant. */
async function fifteen(method: "by_reading" | "even", late = false, stayed = false) {
  const h = await home(method);
  await query("UPDATE leases SET end_date='2026-11-15',moved_out_on='2026-11-15',deposit_amount_minor=2000000 WHERE id=$1", [h.former]);
  assert.equal((await receiptAction(staff, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: h.former, amountMinor: "2000000", receivedOn: "2026-01-02" } }))).status, "saved");
  if (!late) h.next = await lease(h, "2026-11-16", null);
  if (stayed) await leave(h, null);
  const { runId } = await prepareUtilityRun(staff, input(h, 600, ...N)); await confirmUtilityRun(staff, runId);
  if (stayed) await leave(h, "2026-11-15");
  if (late) h.next = await lease(h, "2026-11-16", null);
  return { h, runId };
}
const totals = async (h: Home) => { const t = (await view(h)).totals!; return { back: nt(t.remainingRefundMinor!), owed: nt(t.remainingTopupMinor!) }; };
// Spec-Change: MGT-236-AC3: staff say what a deduction typed by hand is for before it is sent.
const other = async (h: Home, amount: number) => { const v = await view(h); return r3moAction(staff, async () => ({ action: "saveDraft", lines: [{ clientId: "b", form: { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision), op: "save_line", category: "修繕", amountMinor: String(amount * 100), ownerPart: "company" } }] })); };

// Own meter, and 平均分攤 by days (MGT-208): the same amounts.
const BOTH = [["by_reading", "own meter"], ["even", "平均分攤"]] as const;
for (const [method, kind] of BOTH) for (const order of ["S1: deducted first", "S2: billed first"] as const) test(`MGT-170-AC8 ${order}, ${kind}: 1,500 from the deposit, 18,500 back, 1,500 on December's bill`, async () => {
  const { h } = await fifteen(method);
  if (order.startsWith("S2")) assert.equal(await issue(h, "2026-12"), "issued");
  assert.deepEqual(await row(h), [1500, "take", "unbilled"]);
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.deepEqual(await totals(h), { back: 18500, owed: 0 });
  if (order.startsWith("S1")) assert.equal(await issue(h, "2026-12"), "issued");
  assert.deepEqual([await deducted(h), await billed(h.next), await billed(h.former)], [1500, 1500, 0]);
});

for (const [method, kind] of BOTH) test(`MGT-170-AC8 S3, ${kind}: staff lower the line to 1,000: 19,000 back, the next tenant's 1,500 unchanged`, async () => {
  const { h, runId } = await fifteen(method);
  assert.ok((await deduct(h, 1000, "take")).ok); assert.ok((await send(h)).ok); assert.equal(await issue(h, "2026-12"), "issued");
  assert.deepEqual([await totals(h), await deducted(h), await billed(h.next)], [{ back: 19000, owed: 0 }, 1000, 1500]);
  assert.equal(nt((await view(h)).postLeaseElectricity![0].deductedMinor!), 1000);
  assert.deepEqual(await shares(h, runId), { former: [1500, true], next: [1500, false] });
});

for (const [method, kind] of BOTH) test(`MGT-170-AC8 S4, ${kind}: with 19,000 of other deductions the tenant owes 500; 200 and then 300 received change no bill`, async () => {
  const { h } = await fifteen(method);
  assert.ok((await press(h)).ok); assert.ok((await other(h, 19000)).ok); assert.ok((await send(h)).ok); assert.equal(await issue(h, "2026-12"), "issued");
  assert.deepEqual(await totals(h), { back: 0, owed: 500 });
  const topup = async (amount: number) => assert.ok((await r3moAction(staff, async () => ({ action: "topup", form: { requestId: randomUUID(), leaseId: h.former, settlementId: (await view(h)).settlementId, amountMinor: String(amount * 100), receivedOn: "2026-12-10" } }))).ok);
  await topup(200); assert.equal((await totals(h)).owed, 300); await topup(300); assert.equal((await totals(h)).owed, 0);
  assert.deepEqual([await deducted(h), await billed(h.next)], [1500, 1500]);
});

test("MGT-170-AC8 S5: refunded before the bill came: after 「更正」 1,475 are still to collect, the refund stays", async () => {
  const h = await home("by_reading");
  await query("UPDATE leases SET end_date='2026-11-15',moved_out_on='2026-11-15',deposit_amount_minor=2000000 WHERE id=$1", [h.former]);
  assert.equal((await receiptAction(staff, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: h.former, amountMinor: "2000000", receivedOn: "2026-01-02" } }))).status, "saved");
  await draft(h); assert.ok((await send(h)).ok);
  const form = async () => { const v = await view(h); return { requestId: randomUUID(), leaseId: h.former, settlementId: v.settlementId, expectedRevision: String(v.revision) }; };
  assert.ok((await r3moAction(staff, async () => ({ action: "refund", form: { ...await form(), amountMinor: "2000000", paidOn: "2026-11-20", method: "cash" } }))).ok);
  const { runId } = await prepareUtilityRun(staff, input(h, 295, ...N)); await confirmUtilityRun(staff, runId);
  assert.deepEqual(await row(h), [1475, "take", "sent_locked"]); assert.ok(!(await press(h)).ok);
  assert.ok((await r3moAction(staff, async () => ({ action: "edit", form: { ...await form(), op: "begin_correction" } }))).ok);
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok);
  const t = (await view(h)).totals!; assert.deepEqual([await totals(h), nt(t.refundedMinor)], [{ back: 0, owed: 1475 }, 20000]); assert.equal(await billed(h.former), 0);
});

test("MGT-170-AC8 S10, S11: 平均分攤 registered whole, 1,500 entered by hand; 3,100 only with the tick", async () => {
  // MGT-208: registered as a whole only while the tenant still lived there. 更正 would divide it; by hand stays possible.
  const { h } = await fifteen("even", true, true);
  assert.deepEqual(await row(h), [3000, "correct", "unbilled"]);
  assert.ok((await deduct(h, 3100, "by hand")).ok); assert.equal((await send(h) as { reason?: string }).reason, "electricity_unchecked");
  const v = await view(h), line = v.lines![0];
  assert.ok((await r3moAction(staff, async () => ({ action: "saveDraft", lines: [{ clientId: "a", form: { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision), op: "save_line", lineId: line.lineId, category: "電費", amountMinor: "150000", note: line.note } }] }))).ok);
  assert.ok((await send(h)).ok); assert.deepEqual([await deducted(h), await totals(h), await electricity(h.next, "2026-12-01")], [1500, { back: 18500, owed: 0 }, [["deferred", null]]]);
});

for (const c of [
  { what: "the same readings", kwh: 240, second: 300 }, { what: "another reading of this room", kwh: 246, second: 300 }, { what: "another reading of another room", kwh: 240, second: 310 },
]) test(`MGT-170-AC8 1,000 by hand while the next lease waits for signatures, then 更正 with ${c.what}: the line is named, removed, entered again and sent`, async () => {
  const h = await flat("2026-11-25"); await nextIn(h, "2026-11-26", "pending_signature"); await registerFlat(h);
  assert.ok((await deduct(h, 1000, "by hand")).ok);
  h.kwh = c.kwh; await correctFlat(h, c.second);
  assert.deepEqual(await row(h), [c.kwh * 5, "unsigned", "unbilled"]);
  let v = await view(h); const line = v.lines![0];
  assert.deepEqual(v.postLeaseElectricity![0].replaced, { lineId: line.lineId, byHand: true, periodStart: N[0], periodEnd: N[1] });
  assert.ok(!(await deduct(h, 1000, "by hand")).ok);
  const answer = await send(h); assert.deepEqual([answer.ok, (answer as { reason?: string }).reason], [false, "electricity_replaced"]);
  v = await view(h); assert.deepEqual(v.lines!.map(l => [l.lineId, nt(l.amountMinor)]), [[line.lineId, 1000]]); assert.equal(await deducted(h), 0);
  assert.ok((await r3moAction(staff, async () => ({ action: "edit", form: { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision), op: "remove_line", lineId: line.lineId } }))).ok);
  assert.ok((await deduct(h, 1000, "by hand")).ok); assert.ok((await send(h)).ok); assert.equal(await deducted(h), 1000);
});

test("MGT-170-AC8 a line by hand from before 更正, and the next lease is signed in between: first by hand again, then the tenant's own 1,000 with one press", async () => {
  const h = await flat("2026-11-25"); await nextIn(h, "2026-11-26", "pending_signature"); await registerFlat(h);
  assert.ok((await deduct(h, 900, "by hand")).ok); await correctFlat(h);
  const shown = async () => { const p = (await view(h)).postLeaseElectricity![0]; return [nt(p.amountMinor), !!p.byHand, p.replaced?.lineId]; }, line = (await view(h)).lines![0].lineId;
  assert.deepEqual(await shown(), [1200, true, line]);
  await query("UPDATE leases SET status='active' WHERE id=$1", [h.next]); assert.deepEqual(await shown(), [1200, true, line]);
  await correctFlat(h); assert.deepEqual(await shown(), [1000, false, line]);
});

test("MGT-170-AC8 S12: no move-out day recorded: the former tenant's days run to the day before the next lease, 800 and 400", async () => {
  // Over by its dates on 11/15, the next lease from 11/21: 20 and 10 days, the rule of app.electricity_stays.
  const h = await flat("2026-11-15"); await query("UPDATE leases SET status='active',moved_out_on=NULL WHERE id=$1", [h.former]); await nextIn(h, "2026-11-21");
  await registerFlat(h); assert.deepEqual(await divided(h), { former: 800, next: 400, others: 1500, owner: 500 });
});

/** What staff do on the page: the line goes, then the period is taken or entered again. */
const remove = async (h: Home) => { const v = await view(h); return r3moAction(staff, async () => ({ action: "edit", form: { leaseId: h.former, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision), op: "remove_line", lineId: v.lines![0].lineId } })); };
const why = (answer: { ok: boolean }) => answer.ok ? "sent" : (answer as { reason?: string }).reason;
const blocked = async (h: Home) => { const v = await view(h); return blockedLines(v.lines!, v.postLeaseElectricity, v.replacedElectricity).map(b => [b.kind, b.byHand, b.periodStart, b.periodEnd, nt(b.line.amountMinor), b.row ? nt(b.row.amountMinor) : null]); };
const day = (id: string, to: string) => query("UPDATE leases SET status='ended',moved_out_on=$2,end_date=$2 WHERE id=$1", [id, to]);
const parts = async (h: Flat, ...ids: string[]) => { const lines = (await query<{ lease_id: string; amount: string }>(`SELECT al.lease_id::text,al.amount_minor::text amount FROM utility_allocation_lines al JOIN utility_allocation_runs r ON r.id=al.run_id
  WHERE r.unit_id=$1 AND r.status<>'void' AND al.room_id=$2 AND al.lease_id IS NOT NULL`, [h.unit, h.room])).rows; return ids.map(id => lines.filter(l => l.lease_id === id).reduce((a, l) => a + nt(l.amount), 0)); };
/** 800 and 400 registered for 20 and 10 days. */
async function twenty() { const h = await flat("2026-11-20"); await nextIn(h, "2026-11-21"); await registerFlat(h); assert.deepEqual(await divided(h), { former: 800, next: 400, others: 1500, owner: 500 }); return h; }

test("MGT-170-AC8 S12: the move-out day becomes 11/15 after the registration: no press for 800, after 更正 exactly 720, then once", async () => {
  const h = await twenty(); assert.deepEqual(await row(h), [800, "take", "unbilled"]);
  await leave(h, "2026-11-15"); assert.deepEqual(await row(h), [800, "correct", "unbilled"]); assert.equal((await view(h)).postLeaseElectricity![0].ownShare, true);
  assert.ok(!(await press(h)).ok);
  await correctFlat(h); assert.deepEqual(await divided(h), { former: 720, next: 480, others: 1500, owner: 500 });
  assert.deepEqual(await row(h), [720, "take", "unbilled"]);
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.equal(await issue(h, "2026-12"), "issued");
  assert.deepEqual([await deducted(h), await billed(h.next)], [720, 480]);
});

test("MGT-170-AC8 three leases in one period, the second leaves after five days: its 480 aren't taken, the first one's 720 are; 更正 gives 720, 240 and 240", async () => {
  const h = await flat("2026-11-15"); await nextIn(h, "2026-11-16"); await day(h.next, "2026-11-25"); await registerFlat(h);
  const first = h.former, second = h.next, two = { ...h, former: second };
  assert.deepEqual(await parts(h, first, second), [720, 480]);
  await day(second, "2026-11-20"); assert.deepEqual(await row(two), [480, "correct", "unbilled"]); assert.deepEqual(await row(h), [720, "correct", "unbilled"]);
  await nextIn(h, "2026-11-26"); const third = h.next;
  assert.deepEqual(await row(two), [480, "correct", "unbilled"]); assert.deepEqual(await row(h), [720, "correct", "unbilled"]);
  for (const who of [h, two]) assert.ok(!(await press(who)).ok);
  await correctFlat(h); assert.deepEqual(await parts(h, first, second, third), [720, 240, 240]);
  for (const who of [h, two]) { assert.ok((await press(who)).ok); assert.ok((await send(who)).ok); }
  assert.equal(await issue(h, "2026-12"), "issued");
  assert.deepEqual([await deducted(h), await deducted(two), await billed(third)], [720, 240, 240]);
});

test("MGT-170-AC8 the same number of days in all, 15, 5 and 5, then 10, 5 and 10: no press before 更正, for none of them", async () => {
  const h = await flat("2026-11-15"); await nextIn(h, "2026-11-16"); await day(h.next, "2026-11-20"); const second = h.next;
  await nextIn(h, "2026-11-21"); await day(h.next, "2026-11-25"); const third = h.next; await registerFlat(h);
  assert.deepEqual(await parts(h, h.former, second, third), [720, 240, 240]);
  await day(h.former, "2026-11-10"); await day(third, "2026-11-30");
  const last = { ...h, former: third }, middle = { ...h, former: second };
  assert.deepEqual(await row(h), [720, "correct", "unbilled"]); assert.deepEqual(await row(last), [240, "correct", "unbilled"]); assert.deepEqual(await row(middle), [240, "correct", "unbilled"]);
  for (const who of [h, middle, last]) assert.ok(!(await press(who)).ok);
  await correctFlat(h); assert.deepEqual(await parts(h, h.former, second, third), [480, 240, 480]);
  for (const who of [h, middle, last]) assert.equal((await row(who))![1], "take");
});

test("MGT-170-AC8 a tenant who was alone keeps one press for the whole reading, before and after 更正; then a next lease from 11/21", async () => {
  const h = await flat("2026-11-30"); await registerFlat(h); await leave(h, "2026-11-15");
  assert.deepEqual(await row(h), [1200, "take", "unbilled"]);
  await correctFlat(h); assert.deepEqual(await row(h), [1200, "take", "unbilled"]);
  await nextIn(h, "2026-11-21"); assert.deepEqual(await row(h), [1200, "correct", "unbilled"]); assert.equal((await view(h)).postLeaseElectricity![0].ownShare, undefined);
  await correctFlat(h); assert.deepEqual(await row(h), [720, "take", "unbilled"]);
});

test("MGT-170-AC8 更正 is refused because the next tenant's part is billed: no press, no link, entered by hand", async () => {
  const h = await twenty(); assert.equal(await issue(h, "2026-12"), "issued"); await leave(h, "2026-11-15");
  assert.deepEqual(await row(h), [800, "settled", "unbilled"]); await assert.rejects(correctFlat(h), refused("errors.utilityBilled"));
  assert.ok(!(await press(h)).ok); assert.ok((await deduct(h, 720, "by hand")).ok); assert.ok((await send(h)).ok);
  assert.deepEqual([await deducted(h), await billed(h.next)], [720, 400]);
});

test("MGT-170-AC8 800 in the draft, then 11/15 is recorded: not sent; after 更正 the old line is named, and 720 are sent once", async () => {
  const h = await twenty(); assert.ok((await press(h)).ok); assert.deepEqual(await blocked(h), []);
  await leave(h, "2026-11-15"); assert.deepEqual(await blocked(h), [["changed", false, N[0], N[1], 800, 800]]);
  assert.equal(why(await send(h)), "electricity_replaced"); assert.equal(await deducted(h), 0);
  await correctFlat(h); assert.deepEqual(await blocked(h), [["corrected", false, N[0], N[1], 800, 720]]);
  for (const answer of [await press(h), await send(h)]) assert.equal(why(answer), "electricity_replaced");
  assert.deepEqual((await view(h)).lines!.map(l => nt(l.amountMinor)), [800]);
  assert.ok((await remove(h)).ok); assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.equal(await issue(h, "2026-12"), "issued");
  assert.deepEqual([await deducted(h), await billed(h.next)], [720, 480]);
});

test("MGT-170-AC8 800 in the draft, then 11/15, and 更正 is refused: removed, entered by hand, sent", async () => {
  const h = await twenty(); assert.equal(await issue(h, "2026-12"), "issued"); assert.ok((await press(h)).ok); await leave(h, "2026-11-15");
  await assert.rejects(correctFlat(h), refused("errors.utilityBilled")); assert.equal(why(await send(h)), "electricity_replaced");
  assert.deepEqual((await view(h)).postLeaseElectricity!.map(p => byHandReason(p, true)), ["settled"]);
  assert.ok((await remove(h)).ok); assert.ok((await deduct(h, 720, "by hand")).ok); assert.ok((await send(h)).ok); assert.equal(await deducted(h), 720);
});

test("MGT-170-AC8 the day set back to what was registered: sending works again; an amount by hand is never held back", async () => {
  const h = await twenty(); assert.ok((await press(h)).ok); await leave(h, "2026-11-15"); assert.ok(!(await send(h)).ok);
  await leave(h, "2026-11-20"); assert.deepEqual(await blocked(h), []); assert.ok((await send(h)).ok); assert.equal(await deducted(h), 800);
  const hand = await twenty(); await leave(hand, "2026-11-15"); assert.ok((await deduct(hand, 700, "by hand")).ok); await leave(hand, "2026-11-10");
  assert.deepEqual(await blocked(hand), []); assert.ok((await send(hand)).ok); assert.equal(await deducted(hand), 700);
});

for (const [who, to] of [["former", "2026-11-15"], ["next", "2026-11-25"]] as const) test(`MGT-170-AC8 a day is recorded in another window at the moment of sending (${who}): the send waits for it and refuses, nothing is sent`, async () => {
  const h = await twenty(); assert.ok((await press(h)).ok);
  const other = new Client({ connectionString: clone!.url }); await other.connect();
  try {
    await other.query("BEGIN"); await other.query("SELECT 1 FROM leases WHERE id=$1 FOR UPDATE", [h[who]]);
    await other.query("UPDATE leases SET status='ended',moved_out_on=$2,end_date=$2 WHERE id=$1", [h[who], to]);
    const sending = send(h); await new Promise(done => setTimeout(done, 700));
    assert.equal(await Promise.race([sending, Promise.resolve("waiting")]), "waiting"); await other.query("COMMIT");
    assert.equal(why(await sending), "electricity_replaced");
  } finally { await other.end(); }
  assert.equal(await deducted(h), 0);
});

test("MGT-170-AC8 the order of the locks: sending, issuing a bill, recording a day and adding a lease wait for the unit's key before they hold a registration or the settlement's rows", async () => {
  const h = await twenty(); assert.ok((await press(h)).ok);
  const record = (await view(h)).settlementId, runs = (await query<{ id: string }>("SELECT id::text FROM utility_allocation_runs WHERE unit_id=$1", [h.unit])).rows.map(r => r.id);
  const later = async (c: Client) => {
    for (const key of [...runs.map(id => `utility-post:${id}`), `utility-deposit-unit:${h.unit}`]) await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
    await c.query("SELECT 1 FROM app.deposit_settlement_records WHERE id=$1 FOR UPDATE", [record]);
  };
  const digest = (await plan(h.next, "2026-12-01"))!.digest!, writer = new Client({ connectionString: clone!.url }), holder = new Client({ connectionString: clone!.url });
  await writer.connect(); await holder.connect();
  const raw = async (sql: string, values: unknown[]) => { await writer.query("BEGIN"); try { await writer.query(sql, values); } finally { await writer.query("ROLLBACK"); } };
  try {
    for (const [name, start] of [
      ["recording a day", () => raw("UPDATE leases SET moved_out_on='2026-11-15',end_date='2026-11-15' WHERE id=$1", [h.former])],
      ["adding a lease", () => raw(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
        SELECT org_id,property_id,unit_id,target_room_id,'active','imported','2024-01-01','2024-12-31',currency,rent_amount_minor,deposit_amount_minor FROM leases WHERE id=$1`, [h.next])],
      ["issuing", () => generateFullBills(staff, { month: "2026-12", rows: [{ leaseId: h.next, digest }] })],
      ["sending", () => send(h)],
    ] as [string, () => Promise<unknown>][]) {
      await holder.query("BEGIN"); await holder.query("SET LOCAL lock_timeout='1s'"); await holder.query("SELECT app.mgt202_space_lock($1)", [h.unit]);
      let done = false; const running = start().finally(() => { done = true; });
      await new Promise(go => setTimeout(go, 700)); assert.equal(done, false, `${name} waits for the unit's key`);
      await assert.doesNotReject(later(holder), `${name} holds none of the later keys while it waits`);
      await holder.query("COMMIT"); await running;
    }
  } finally { await writer.end(); await holder.end(); }
  assert.deepEqual([await deducted(h), await billed(h.next)], [800, 400]);
});

test("MGT-170-AC8 the corrected registration leaves nothing for this tenant: the old line is named and has to go", async () => {
  const h = await twenty(); assert.ok((await press(h)).ok); await leave(h, "2026-10-31"); await correctFlat(h);
  assert.deepEqual((await view(h)).postLeaseElectricity, []); assert.deepEqual(await blocked(h), [["corrected", false, N[0], N[1], 800, null]]);
  assert.equal(why(await send(h)), "electricity_replaced"); assert.ok((await remove(h)).ok); assert.deepEqual(await blocked(h), []);
  assert.ok((await send(h)).ok); assert.equal(await deducted(h), 0);
});

test("MGT-170-AC8 S9: a wrong bill amount after a sent deduction: refused when it changes the tenants' parts, accepted when only the owner's cost changes", async () => {
  const { h, runId } = await fifteen("by_reading");
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok);
  const again = async () => { const { runId: id, review } = await reviewElectricity(staff, { ...input(h, 660, ...N) }, "correct"); await confirmElectricityReview(staff, id, review); };
  await assert.rejects(again(), (e: unknown) => e instanceof FlowError);
  assert.deepEqual(await shares(h, runId), { former: [1500, true], next: [1500, false] });
  const meter = await flat("2026-11-25"); await registerFlat(meter); assert.ok((await press(meter)).ok); assert.ok((await send(meter)).ok);
  const { runId: id, review } = await reviewElectricity(staff, { ...november(meter), billTotalMajor: 3400 }, "correct"); await confirmElectricityReview(staff, id, review);
  assert.deepEqual([await deducted(meter), (await query<{ n: string }>("SELECT amount_minor::text n FROM expenses WHERE utility_run_id=$1 AND status<>'void'", [id])).rows.map(e => nt(e.n))], [1200, [3400]]);
});

const correctNovember = async (h: Home) => { const { runId, review } = await reviewElectricity(staff, input(h, 600, ...N), "correct"); await confirmElectricityReview(staff, runId, review); };
test("MGT-208 the move-out on 11/15 is recorded after the registration: 更正 makes 1,500 an ordinary row; an own meter stays 3,000 with one press", async () => {
  for (const method of ["by_reading", "even"] as const) {
    const h = await home(method); await leave(h, null);
    const { runId } = await prepareUtilityRun(staff, input(h, 600, ...N)); await confirmUtilityRun(staff, runId);
    await leave(h, "2026-11-15");
    if (method === "by_reading") { assert.deepEqual(await row(h), [3000, "take", "unbilled"]); continue; }
    assert.deepEqual(await row(h), [3000, "correct", "unbilled"]);
    assert.ok(!(await press(h)).ok); assert.equal((await plan(h.former, "2026-12-01") as { reason?: string } | null)?.reason, "electricity_after_lease_end");
    await correctNovember(h); assert.deepEqual(await row(h), [1500, "take", "unbilled"]);
    assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.equal(await deducted(h), 1500);
  }
});

/** 3,000 for all of November, 平均分攤; the former tenant left on `day`. With `next`, a lease from 11/21. */
async function evenly(day: string, next = false) {
  const h = await home("even"); await leave(h, day); if (next) h.next = await lease(h, "2026-11-21", null);
  const { runId } = await prepareUtilityRun(staff, input(h, 600, ...N)); await confirmUtilityRun(staff, runId);
  return h;
}

for (const [was, is, before, after] of [["10", "20", 1000, 2000], ["20", "10", 2000, 1000]] as const)
  test(`MGT-208 平均分攤, 11/${was} is corrected to 11/${is}: no press for ${before}, the sentence and the link; after 更正 ${after} with one press`, async () => {
    const h = await evenly(`2026-11-${was}`); assert.deepEqual(await row(h), [before, "take", "unbilled"]);
    await leave(h, `2026-11-${is}`); assert.deepEqual(await row(h), [before, "correct", "unbilled"]); assert.ok(!(await press(h)).ok);
    assert.equal(byHandReason((await view(h)).postLeaseElectricity![0], false), "ask");
    await correctNovember(h); assert.deepEqual(await row(h), [after, "take", "unbilled"]);
    assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.equal(await deducted(h), after);
  });

test("MGT-208 平均分攤, 更正 is refused because the next tenant's billed part would change: by hand, and the row says why", async () => {
  const h = await evenly("2026-11-10", true); assert.equal(await issue(h, "2026-12"), "issued"); assert.equal(await billed(h.next), 1000);
  await leave(h, "2026-11-15"); await query("UPDATE leases SET status='ended',moved_out_on='2026-11-25',end_date='2026-11-25' WHERE id=$1", [h.next]);
  assert.deepEqual(await row(h), [1000, "settled", "unbilled"]); await assert.rejects(correctNovember(h), refused("errors.utilityBilled"));
  assert.ok(!(await press(h)).ok); assert.ok((await deduct(h, 1500, "by hand")).ok); assert.ok((await send(h, true)).ok);
  assert.deepEqual([await deducted(h), await billed(h.next)], [1500, 1000]);
});

test("MGT-208 平均分攤, the next tenant's part is billed and stays the same: the link, and 更正 changes only the former tenant's part", async () => {
  const h = await evenly("2026-11-10", true); assert.equal(await issue(h, "2026-12"), "issued");
  await leave(h, "2026-11-15"); assert.deepEqual(await row(h), [1000, "correct", "unbilled"]);
  await correctNovember(h); assert.deepEqual(await row(h), [1500, "take", "unbilled"]);
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.deepEqual([await deducted(h), await billed(h.next)], [1500, 1000]);
});

test("MGT-208 平均分攤, the day is set back to what was registered: one press again without 更正, and sending works again", async () => {
  const h = await evenly("2026-11-10"); await leave(h, "2026-11-20"); assert.deepEqual(await row(h), [1000, "correct", "unbilled"]);
  await leave(h, "2026-11-10"); assert.deepEqual(await row(h), [1000, "take", "unbilled"]); assert.ok((await press(h)).ok);
  for (const day of ["2026-11-20", "2026-11-05"]) {
    await leave(h, day); assert.equal(why(await send(h)), "electricity_replaced"); assert.equal(await deducted(h), 0);
  }
  await leave(h, "2026-11-10"); assert.deepEqual(await blocked(h), []); assert.ok((await send(h)).ok); assert.equal(await deducted(h), 1000);
});

test("MGT-208 平均分攤, 1,000 in the draft and the day changes: not sent until 更正 and the new line; by hand is never held back", async () => {
  const h = await evenly("2026-11-10"); assert.ok((await press(h)).ok); await leave(h, "2026-11-20"); assert.ok(!(await send(h)).ok);
  await correctNovember(h); assert.ok(!(await send(h)).ok); assert.ok((await remove(h)).ok); assert.ok((await press(h)).ok);
  assert.ok((await send(h)).ok); assert.equal(await deducted(h), 2000);
  const hand = await evenly("2026-11-10"); await leave(hand, "2026-11-20"); assert.ok((await deduct(hand, 1900, "by hand")).ok);
  await leave(hand, "2026-11-15"); assert.ok((await send(hand, true)).ok); assert.equal(await deducted(hand), 1900);
});

test("MGT-208 平均分攤, E6: a next lease that is signed later changes no day of the former tenant: 1,500 keep their press and are sent", async () => {
  const h = await evenly("2026-11-15"); h.next = await lease(h, "2026-11-21", null); assert.deepEqual(await row(h), [1500, "take", "unbilled"]);
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.equal(await deducted(h), 1500);
});

test("MGT-208 the next lease isn't signed: the row names its days, which the owner bears; gone once it is signed or cancelled", async () => {
  const { h } = await fifteen("even"), status = (to: string) => query("UPDATE leases SET status=$2::lease_status WHERE id=$1", [h.next, to]);
  const next = async () => (await view(h)).postLeaseElectricity![0].unsignedNext;
  assert.equal(await next(), undefined);
  await query("UPDATE leases SET start_date='2026-11-21' WHERE id=$1", [h.next]);
  await status("pending_signature"); await correctNovember(h);
  assert.deepEqual([await row(h), await next()], [[1500, "take", "unbilled"], { start: "2026-11-21", end: "2026-11-30", space: "1F" }]);
  await status("cancelled"); assert.equal(await next(), undefined);
  await status("pending_signature"); assert.ok(await next());
  await query("UPDATE leases SET end_date='2026-11-25' WHERE id=$1", [h.next]); assert.equal((await next())!.end, "2026-11-25");
  await query("UPDATE leases SET end_date=NULL WHERE id=$1", [h.next]);
  // Sent, then signed: 更正 is accepted, 1,500 stays, and the next tenant gets 1,000.
  assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); assert.ok(await next());
  await status("active"); assert.equal(await next(), undefined);
  await correctNovember(h); assert.deepEqual([await deducted(h), await electricity(h.next, "2026-12-01")], [1500, [["ready", 1000]]]);
});

test("MGT-170-AC8 two halves: 625.50 each of a whole bill of 1,251 are 626 and 626; the dollar too much is shown once, to staff", async () => {
  // Without 總表度數 the comparison on 月結 shows it, with 總表度數 the result table of 電費登記.
  for (const [total, table, compared] of [[null, 0, -1], [250.2, -1, 0]] as const) {
    const h = await home("by_reading");
    await query("UPDATE leases SET end_date='2026-10-15',moved_out_on='2026-10-15' WHERE id=$1", [h.former]);
    h.next = await lease(h, "2026-10-17", null);
    const { runId } = await prepareUtilityRun(staff, { ...input(h, 250.2), totalKwh: total, billTotalMajor: 1251 }); await confirmUtilityRun(staff, runId);
    assert.deepEqual(await shares(h, runId), { former: [626, false], next: [626, false] });
    const d = (await utilityRunDetail(staff, runId))!, book = (await utilityReconciliation(staff, "2026-10"))?.find(x => x.id === runId)?.reconciliation;
    assert.deepEqual([d.adjustments.billGapMinor / 100, book && book.difference / 100], [table, compared]);
    assert.deepEqual(await report(h), { cost: 1251, back: 0 });
  }
  // The comparison is only for reading: what a month needs to close doesn't ask it.
  assert.deepEqual(Object.keys(closeStatus((await monthCloseReadiness(staff, "2026-10"))!).passed), ["bank", "statements", "expenses", "reports", "totals"]);
});

// MGT-208-AC9: a registered share on the next bill, after the days changed. 1,200 for November with a meter of its own, 800 and 400 registered.
const DEC = "2026-12-01", JAN = "2027-01-01";
/** The electricity of a lease's bill, as the page, the planner of one lease and the planner of all give it: always the same. */
async function sees(id: string, month = DEC) {
  const short = (parts: { kind: string; state: string; amountMinor: string | null; reasonCode?: string | null }[]) => parts.filter(p => p.kind === "electricity").map(p => [p.state, p.amountMinor === null ? null : nt(p.amountMinor), p.reasonCode ?? null]);
  const planned = short((await plan(id, month))!.parts), page = await readFullBillPreview(staff, month.slice(0, 7));
  assert.ok(page.state === "ready"); assert.deepEqual(short(page.rows.find(r => r.leaseId === id)!.parts), planned, "the page shows what is issued");
  return planned;
}
const off = (reason: string) => [["pending_confirmation", null, `electricity_${reason}`]], on = (amount: number, reason: string | null = null) => [["ready", amount, reason && `electricity_${reason}`]];
/** 「電費度數尚未登記，下期列入」 */
const LATER = [["deferred", null, "not_registered"]];
const bill = async (id: string, month = DEC) => (await generateFullBills(staff, { month: month.slice(0, 7), rows: [{ leaseId: id, digest: (await plan(id, month))!.digest ?? "0".repeat(64) }] })).outcomes[0].status;
const starts = (id: string, from: string) => query("UPDATE leases SET start_date=$2 WHERE id=$1", [id, from]);
const rentOf = async (id: string) => (await query<{ n: string }>("SELECT coalesce(sum(il.amount_minor),0)::text n FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id WHERE i.lease_id=$1 AND i.status<>'void' AND il.charge_type='rent'", [id])).rows.map(r => nt(r.n))[0];
/** Taken with one press, before the days change. */
const settled = async (h: Home) => { assert.ok((await press(h)).ok); assert.ok((await send(h)).ok); };
const byHand = async (h: Home, amount: number) => { assert.ok((await deduct(h, amount, "by hand")).ok); assert.ok((await send(h, true)).ok); };
/** Spec-Change: a bill from before MGT-169 item 9. Since then a lease that is over gets none once the next lease of its room has started. */
const earlier = async <T>(make: () => Promise<T>) => {
  await db.query(readFileSync(`scripts/rollback/${NEXT_LEASE}`, "utf8"));
  try { return await make(); } finally { await db.query(readFileSync(`supabase/migrations/${NEXT_LEASE}`, "utf8")); }
};
/** The lease was to end that day, and nobody recorded that the tenant left. */
const unrecorded = (id: string, end: string) => query("UPDATE leases SET status='active',moved_out_on=NULL,end_date=$2 WHERE id=$1", [id, end]);

test("MGT-208-AC9 own meter, 800 and 400, then 11/15 is recorded: the bill goes out with the rent and without the 400; after 更正 480 on the next bill, once", async () => {
  const h = await twenty(); assert.deepEqual(await sees(h.next), on(400)); const before = (await plan(h.next, DEC))!;
  await leave(h, "2026-11-15"); assert.deepEqual(await sees(h.next), off("correct_first"));
  const now = (await plan(h.next, DEC))!, rest = (p: Plan) => p!.parts.filter(x => x.kind !== "electricity");
  assert.deepEqual(rest(now), rest(before)); assert.equal(BigInt(before.totalMinor!) - BigInt(now.totalMinor!), BigInt(40000));
  assert.deepEqual(Object.keys(now.parts.find(p => p.kind === "electricity")!.calculation!), ["runId"]);
  assert.equal(await bill(h.next), "issued"); assert.deepEqual([await billed(h.next), await rentOf(h.next)], [0, 20000]);
  assert.deepEqual(await sees(h.next, JAN), [...off("correct_first"), ...LATER]);
  await correctFlat(h); assert.deepEqual(await sees(h.next, JAN), on(480));
  assert.equal(await bill(h.next, JAN), "issued"); assert.equal(await billed(h.next), 480);
  assert.ok(!(await sees(h.next, "2027-02-01")).some(([state]) => state === "ready"));
  // Not issued yet: after 更正 it stands on the same bill.
  const same = await twenty(); await leave(same, "2026-11-15"); await correctFlat(same); assert.deepEqual(await sees(same.next), on(480));
});

test("MGT-208-AC9 a share that stays off doesn't hide that a new month isn't registered; once it is, its own share goes out", async () => {
  const h = await twenty(); await settled(h); await leave(h, "2026-11-15"); await starts(h.next, "2026-11-26");
  // December's bill is for November, which is registered. January's is for December, which isn't.
  assert.deepEqual(await sees(h.next), off("held_deducted")); assert.deepEqual(await sees(h.next, JAN), [...off("held_deducted"), ...LATER]);
  const { runId } = await prepareUtilityRun(staff, { ...november(h), periodStart: "2026-12-01", periodEnd: "2026-12-31" }); await confirmUtilityRun(staff, runId);
  assert.deepEqual(await sees(h.next, JAN), [...off("held_deducted"), ...on(1200)]);
});

test("MGT-208-AC9 平均分攤: another tenant's day changes nothing; the tenant's own changes, and the share waits for 更正", async () => {
  const h = await evenly("2026-11-15", true); assert.deepEqual(await sees(h.next), on(1000));
  await leave(h, "2026-11-10"); assert.deepEqual(await sees(h.next), on(1000));
  await starts(h.next, "2026-11-16"); assert.deepEqual(await sees(h.next), off("correct_first"));
  assert.equal(await bill(h.next), "issued"); assert.deepEqual([await billed(h.next), await rentOf(h.next)], [0, 20000]);
  await correctNovember(h); assert.deepEqual(await sees(h.next, JAN), on(1500));
  assert.equal(await bill(h.next, JAN), "issued"); assert.equal(await billed(h.next), 1500);
});

test("MGT-208-AC9 the day set back, and equal shares with another divisor: the registered share goes out without a step", async () => {
  const h = await twenty(), before = await plan(h.next, DEC);
  await leave(h, "2026-11-15"); assert.deepEqual(await sees(h.next), off("correct_first"));
  await leave(h, "2026-11-20"); assert.deepEqual(await plan(h.next, DEC), before);
  // 20 and 10 of 30 days, then 10 and 5 of 15.
  await leave(h, "2026-11-10"); await starts(h.next, "2026-11-26"); assert.deepEqual(await sees(h.next), on(400));
  assert.equal(await bill(h.next), "issued"); assert.equal(await billed(h.next), 400);
});

test("MGT-208-AC9 the former part is deducted and 更正 is refused: 400 of today's 480 go out once, and never more than the meter counted", async () => {
  for (const [amount, answer, sum] of [[800, on(400, "as_registered"), 1200], [600, on(400, "as_registered"), 1000], [801, on(400, "as_registered"), 1201], [802, off("held_deducted"), 802], [900, off("held_deducted"), 900]] as const) {
    const h = await twenty();
    if (amount === 800) { await settled(h); await leave(h, "2026-11-15"); } else { await leave(h, "2026-11-15"); await byHand(h, amount); }
    await assert.rejects(correctFlat(h), refused("errors.utilityBilled"));
    assert.deepEqual(await sees(h.next), answer, String(amount)); assert.equal(await bill(h.next), "issued");
    assert.deepEqual([await deducted(h), await billed(h.next)], [amount, sum - amount]);
    assert.ok(!(await sees(h.next, JAN)).some(([state]) => state === "ready"));
    if (sum === amount) assert.deepEqual(await sees(h.next, JAN), [...off("held_deducted"), ...LATER], "it comes back with every month");
  }
  // In a draft nothing is taken yet, so 更正 is possible and comes first.
  const h = await twenty(); await leave(h, "2026-11-15"); assert.ok((await deduct(h, 900, "by hand")).ok); assert.deepEqual(await sees(h.next), off("correct_first"));
});

test("MGT-208-AC9 平均分攤, the former part is deducted: 1,000 of today's 1,500 go out, 1,000 of today's 500 don't", async () => {
  for (const [from, answer, paid] of [["2026-11-16", on(1000, "as_registered"), 1000], ["2026-11-26", off("held_deducted"), 0]] as const) {
    const h = await evenly("2026-11-20", true); await settled(h); assert.equal(await deducted(h), 2000);
    await leave(h, "2026-11-15"); await starts(h.next, from);
    assert.deepEqual(await sees(h.next), answer); assert.equal(await bill(h.next), "issued"); assert.equal(await billed(h.next), paid);
  }
});

test("MGT-208-AC9 400 registered, 300 by today's days: off the bill, whether the former part is deducted or billed; billed wins", async () => {
  const h = await twenty(); await settled(h); await leave(h, "2026-11-15"); await starts(h.next, "2026-11-26");
  assert.deepEqual(await sees(h.next), off("held_deducted")); assert.equal(await bill(h.next), "issued"); assert.equal(await billed(h.next), 0);
  // Two former tenants, one part on a bill and one taken from the deposit.
  const three = await thirds(); assert.equal(await earlier(() => bill(three.second)), "issued"); assert.deepEqual(await row(three), [400, "take", "unbilled"]); await settled(three);
  await leave(three, "2026-11-05"); await day(three.second, "2026-11-13"); await starts(three.third, "2026-11-29");
  assert.deepEqual(await sees(three.third), off("held_billed"));
});

test("MGT-208-AC9 the days of nobody are the owner's: with 800, 400 and 100 registered and 900 by hand, the 400 stay off", async () => {
  const thirteen = async () => {
    const h = await home("even"); await leave(h, "2026-11-08"); h.next = await lease(h, "2026-11-10", null);
    const { runId } = await prepareUtilityRun(staff, input(h, 260, "2026-11-01", "2026-11-13")); await confirmUtilityRun(staff, runId);
    assert.deepEqual(await shares(h, runId), { former: [800, false], next: [400, false], owner: [100, false] });
    return h;
  };
  const h = await thirteen(); await leave(h, "2026-11-07"); await starts(h.next, "2026-11-09"); await byHand(h, 900);
  assert.deepEqual(await sees(h.next), off("held_deducted"));
  const fair = await thirteen(); await leave(fair, "2026-11-07"); await starts(fair.next, "2026-11-09"); await byHand(fair, 700);
  assert.deepEqual(await sees(fair.next), on(400, "as_registered"));
});

/** Three tenants of one room, ten days and 400 each. Nobody recorded that the second one left. */
async function thirds() {
  const h = await flat("2026-11-10"); await nextIn(h, "2026-11-11"); const second = h.next; await unrecorded(second, "2026-11-20"); await nextIn(h, "2026-11-21"); await registerFlat(h);
  assert.deepEqual(await parts(h, h.former, second, h.next), [400, 400, 400]);
  return { ...h, second, third: h.next, otherRoom: h.second };
}
for (const order of ["second first", "third first"] as const) test(`MGT-208-AC9 three tenants, ${order}: 500 by hand for the first keep both others off, with 300 both go out`, async () => {
  for (const [amount, answer, each] of [[500, off("held_deducted"), 0], [300, on(400, "as_registered"), 400]] as const) {
    const h = await thirds(); await leave(h, "2026-11-05"); await byHand(h, amount);
    for (const id of order === "second first" ? [h.second, h.third] : [h.third, h.second]) {
      // Spec-Change: MGT-169 item 9, the second one's bill can only be from before; today there is none.
      if (id === h.second) assert.equal((await plan(id, DEC))!.reason, "next_lease_room");
      const made = async () => { assert.deepEqual(await sees(id), answer, String(amount)); assert.equal(await bill(id), "issued"); assert.equal(await billed(id), each); };
      await (id === h.second ? earlier(made) : made());
    }
    assert.ok(await deducted(h) + await billed(h.second) + await billed(h.third) <= 1200);
  }
});

const notices = async () => Object.fromEntries(await Promise.all(["public.notifications", "public.deliveries", "public.email_log", "public.messages", "public.line_push_usage", "app.b028_notification_events", "app.b028_delivery_attempts", "app.b033_push_reservations"]
  .map(async table => [table, Number((await query<{ n: string }>(`SELECT count(*)::text n FROM ${table}`)).rows[0].n)])));
/** What the former tenant reads on 退租結算 (/t/settlement) once a version is sent. */
const reads = async (h: Home) => {
  const read = await depositSettlementView(staff, h.former); assert.ok(read.state === "ready");
  return renderToStaticMarkup(createElement(SentSettlementView, { view: sentSettlementOf(read.view, "Synthetic"), kind: "tenant", locale: "zh-TW" })).replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
};

for (const refund of ["not refunded", "19,100 refunded after the first settlement", "20,000 refunded in between"] as const) test(`MGT-208-AC9 the way out when 900 were deducted, ${refund}: the line removed and sent, 更正, 720 added and sent, then 480 on the bill`, async t => {
  const h = await home("by_reading");
  await query("UPDATE leases SET end_date='2026-11-20',moved_out_on='2026-11-20',deposit_amount_minor=2000000 WHERE id=$1", [h.former]);
  assert.equal((await receiptAction(staff, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: h.former, amountMinor: "2000000", receivedOn: "2026-01-02" } }))).status, "saved");
  h.next = await lease(h, "2026-11-21", null); const { runId } = await prepareUtilityRun(staff, input(h, 240, ...N)); await confirmUtilityRun(staff, runId);
  assert.deepEqual(await shares(h, runId), { former: [800, false], next: [400, false] });
  const form = async () => { const v = await view(h); return { requestId: randomUUID(), leaseId: h.former, settlementId: v.settlementId, expectedRevision: String(v.revision) }; };
  const reopen = async () => assert.ok((await r3moAction(staff, async () => ({ action: "edit", form: { ...await form(), op: "begin_correction" } }))).ok);
  const pay = async (amount: number) => assert.ok((await r3moAction(staff, async () => ({ action: "refund", form: { ...await form(), amountMinor: String(amount * 100), paidOn: "2026-12-01", method: "cash" } }))).ok);
  const again = async () => { const { runId: id, review } = await reviewElectricity(staff, input(h, 240, ...N), "correct"); await confirmElectricityReview(staff, id, review); };
  const quiet = await notices();
  await leave(h, "2026-11-15"); await byHand(h, 900); assert.deepEqual(await totals(h), { back: 19100, owed: 0 }); assert.deepEqual(await sees(h.next), off("held_deducted"));
  t.diagnostic(`version 1: ${await reads(h)}`);
  if (refund.startsWith("19,100")) await pay(19100);
  await assert.rejects(again(), refused("errors.utilityBilled"));
  await reopen(); assert.ok((await remove(h)).ok);
  await assert.rejects(again(), refused("errors.utilityBilled")); assert.deepEqual(await sees(h.next), off("held_deducted"), "until the settlement without the line is sent, the old one counts");
  assert.ok((await send(h)).ok); assert.deepEqual(await totals(h), { back: refund.startsWith("19,100") ? 900 : 20000, owed: 0 });
  t.diagnostic(`version 2: ${await reads(h)}`);
  if (refund.startsWith("20,000")) await pay(20000);
  assert.deepEqual(await sees(h.next), off("correct_first"));
  await again(); assert.deepEqual(await shares(h, runId), { former: [720, false], next: [480, false] });
  assert.deepEqual(await row(h), [720, "take", "sent_locked"]);
  await reopen(); assert.ok((await press(h)).ok); assert.ok((await send(h)).ok);
  t.diagnostic(`version 3: ${await reads(h)}`);
  assert.deepEqual(await totals(h), refund.startsWith("19,100") ? { back: 180, owed: 0 } : refund.startsWith("20,000") ? { back: 0, owed: 720 } : { back: 19280, owed: 0 });
  assert.deepEqual(await sees(h.next), on(480)); assert.equal(await bill(h.next), "issued");
  assert.deepEqual([await deducted(h), await billed(h.next)], [720, 480]);
  assert.deepEqual(await notices(), quiet, "no notice, mail or LINE message for the tenant");
});

test("MGT-208: a refused 更正 names the parts that were taken from a deposit, and none as soon as a part on a bill would change too", async () => {
  /** The tenants whose parts the refusal names. */
  const named = async (correction: () => Promise<unknown>) => {
    const error = await correction().then(() => assert.fail("更正 was accepted"), (e: unknown) => e);
    assert.ok(error instanceof FlowError && error.key === "errors.utilityBilled", String(error));
    if (error.vars === undefined) return null;
    return (await query<{ lease: string }>("SELECT lease_id::text lease FROM utility_allocation_lines WHERE id=ANY($1::uuid[])", [String(error.vars.held).split(",")])).rows.map(r => r.lease).sort();
  };
  const deposit = await twenty(); await settled(deposit); await leave(deposit, "2026-11-15");
  assert.deepEqual(await named(() => correctFlat(deposit)), [deposit.former], "from a deposit only");
  const onBill = await twenty(); assert.equal(await issue(onBill, "2026-12"), "issued"); await leave(onBill, "2026-11-15");
  assert.equal(await named(() => correctFlat(onBill)), null, "on a bill only");
  const both = await thirds(); assert.equal(await earlier(() => bill(both.second)), "issued"); await settled(both); await leave(both, "2026-11-05");
  assert.equal(await named(() => correctFlat({ ...both, second: both.otherRoom })), null, "one on a bill, another from a deposit");
  // 平均分攤: the next tenant's 1,000 are on a bill and stay 1,000. Only the former one's part changes.
  const kept = await evenly("2026-11-10", true); assert.equal(await issue(kept, "2026-12"), "issued"); await settled(kept); await leave(kept, "2026-11-15");
  assert.deepEqual(await named(() => correctNovember(kept)), [kept.former], "a part on a bill that stays the same isn't in the way");
  const two = await flat("2026-11-15"); await nextIn(two, "2026-11-16"); await day(two.next, "2026-11-25"); await registerFlat(two);
  await settled(two); await settled({ ...two, former: two.next }); await day(two.next, "2026-11-20");
  assert.deepEqual(await named(() => correctFlat(two)), [two.former, two.next].sort(), "from two deposits");
});

test("MGT-208-AC9 the former part is on a bill: this share stays off every bill, and stands once in this tenant's own 退租結算, by hand", async () => {
  const h = await flat("2026-11-20"); await unrecorded(h.former, "2026-11-20"); await nextIn(h, "2026-11-21"); await registerFlat(h);
  assert.equal(await earlier(() => bill(h.former)), "issued"); assert.equal(await billed(h.former), 800);
  await leave(h, "2026-11-15"); await starts(h.next, "2026-11-26");
  assert.deepEqual(await sees(h.next), off("held_billed")); assert.equal(await bill(h.next), "issued"); assert.deepEqual(await sees(h.next, JAN), [...off("held_billed"), ...LATER]);
  await assert.rejects(correctFlat(h), refused("errors.utilityBilled"));
  await day(h.next, "2026-12-20"); const own = { ...h, former: h.next };
  assert.deepEqual(await card(own), [[400, "by hand", "unbilled"]], "「新增電費扣款」, not 「從押金扣」"); assert.deepEqual(await row(own), [400, "settled", "unbilled"]);
  assert.ok(!(await press(own)).ok); await byHand(own, 300);
  assert.deepEqual([await deducted(own), await billed(h.next), await billed(h.former)], [300, 0, 800]);
  assert.deepEqual((await card(own)).map(r => r[2]), ["deducted"]);
});

test("MGT-169 item 9: no bill for the former tenant once the next lease has started; the day recorded, their electricity comes out once, and the next tenant never gets it", async () => {
  const h = await flat("2026-11-20"); await unrecorded(h.former, "2026-11-20"); await nextIn(h, "2026-11-21"); const run = await registerFlat(h);
  // 電費登記 doesn't promise a bill that never comes; the other tenants of the registration get theirs.
  assert.equal(await registeredElectricityGoesTo(staff, run), "someUnrecorded");
  assert.deepEqual(await divided(h), { former: 800, next: 400, others: 1500, owner: 500 });
  // December: no bill for the former tenant, and nothing of theirs on the next one's.
  const none = (await plan(h.former, DEC))!; assert.deepEqual([none.state, none.reason], ["unsupported", "next_lease_room"]);
  // The row names it with the days of the electricity bill, as a bill's own line does, every month until it is dealt with, and carries no amount.
  const waits = async (month: string) => ((await plan(h.former, month))?.parts ?? []).map(p => { const q = p as typeof p & { periodStart: string; periodEnd: string }; return [q.kind, q.state, q.amountMinor, q.periodStart, q.periodEnd, q.reasonCode]; });
  for (const month of [DEC, JAN]) assert.deepEqual(await waits(month), [["electricity", "pending_confirmation", null, "2026-11-01", "2026-11-30", "electricity_after_lease_end"]], month);
  // What 退租結算 wouldn't list, because the room is no longer metered: it still waits, and the page doesn't send anybody there.
  await query("UPDATE rooms SET electricity_method='tenant_direct' WHERE id=$1", [h.room]); assert.equal((await waits(DEC))[0][5], "electricity_changed"); await query("UPDATE rooms SET electricity_method='submeter' WHERE id=$1", [h.room]);
  assert.equal(await bill(h.former), "failed"); assert.deepEqual(await sees(h.next), on(400)); assert.equal(await bill(h.next), "issued");
  assert.deepEqual([await billed(h.former), await billed(h.next), await deducted(h)], [0, 400, 0]);
  // The day is recorded: 800 are taken from the deposit, once.
  await leave(h, "2026-11-20"); assert.deepEqual(await row(h), [800, "take", "unbilled"]);
  assert.equal(await registeredElectricityGoesTo(staff, run), "both");
  await settled(h); assert.equal(await deducted(h), 800); assert.ok(!(await press(h)).ok);
  assert.ok(!(await waits(JAN)).some(([, state]) => state === "pending_confirmation"), "nothing waits any more");
  for (const month of [DEC, JAN]) {
    assert.ok(!((await plan(h.former, month))?.parts ?? []).some(p => p.state === "ready"), month); assert.equal(await bill(h.former, month), "failed");
    assert.ok(!(await sees(h.next, month)).some(([state]) => state === "ready"), month);
  }
  assert.deepEqual([await billed(h.former), await billed(h.next), await deducted(h)], [0, 400, 800], "800 and 400, as registered");
});

test("MGT-169 item 9: where 電費登記 sends the electricity of a lease that ends with the month, by what is known of the tenant", async () => {
  const h = await home("by_reading"), goes = () => registeredElectricityGoesTo(staff, run); await unrecorded(h.former, N[1]);
  const run = await register(h, N[0], N[1]);
  assert.equal(await goes(), "bill", "nobody else yet: the tenant stays");
  h.next = await lease(h, "2027-01-01", null); assert.equal(await goes(), "bill", "December is still the first one's month");
  await query("UPDATE leases SET start_date='2026-12-31' WHERE id=$1", [h.next]);
  assert.equal(await goes(), "unrecorded"); assert.equal((await plan(h.former, DEC))!.reason, "next_lease_unit", "the planner says the same");
  await query("UPDATE leases SET moved_out_on=start_date WHERE id=$1", [h.next]); assert.equal(await goes(), "bill", "a lease made by mistake");
  await query("UPDATE leases SET moved_out_on=NULL WHERE id=$1", [h.next]);
  // An announced day keeps its own rules, as in the planner, and another room's next lease says nothing about this room.
  await query(`WITH n AS (INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1))
    INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,notice_on,recorder_user_id) VALUES($1,$2,1,'active',$3,'staff','2026-11-01',$4)`, [ORG_ID, h.former, N[1], USERS.admin]);
  assert.equal(await goes(), "bill", "announced"); assert.equal((await plan(h.former, DEC))!.reason, "move_out_unconfirmed", "the planner says the same");
  await query("UPDATE leases SET status='ended',moved_out_on=$2 WHERE id=$1", [h.former, N[1]]); assert.equal(await goes(), "settlement");
  const f = await flat("2026-11-20"); await unrecorded(f.former, "2026-11-20"); const other = await registerFlat(f);
  const next = await lease(f, "2026-12-01", null, f.empty); assert.equal(await registeredElectricityGoesTo(staff, other), "bill", "the next lease of another room");
  await query("UPDATE leases SET target_room_id=$2 WHERE id=$1", [next, f.room]); assert.equal(await registeredElectricityGoesTo(staff, other), "someUnrecorded");
});

test("MGT-208-AC9 a former part on a voided bill counts as nothing charged, but 更正 stays refused", async () => {
  const h = await flat("2026-11-20"); await unrecorded(h.former, "2026-11-20"); await nextIn(h, "2026-11-21"); await registerFlat(h); assert.equal(await earlier(() => bill(h.former)), "issued");
  // The page voids a bill only after the lease has ended; here only the voided bill itself matters.
  await db.query("ALTER TABLE invoices DISABLE TRIGGER b124_invoice_stop_guard");
  try { await db.query("UPDATE invoices SET status='void',voided_at=now(),void_reason='Synthetic' WHERE lease_id=$1", [h.former]); } finally { await db.query("ALTER TABLE invoices ENABLE TRIGGER b124_invoice_stop_guard"); }
  await leave(h, "2026-11-15"); assert.deepEqual(await sees(h.next), on(400, "as_registered")); await assert.rejects(correctFlat(h), refused("errors.utilityBilled"));
});

test("MGT-208-AC9 every other lease gets the bill it had, row by row: only shares whose days changed differ", async () => {
  const leases = (await query<{ id: string; days: boolean }>(`SELECT l.id::text,EXISTS (SELECT 1 FROM app.j32_electricity_registrations g WHERE g.lease_id=l.id AND g.calculation ? 'days') AS days FROM leases l WHERE l.org_id=$1 ORDER BY l.id`, [ORG_ID])).rows;
  const all = async () => new Map((await Promise.all([DEC, JAN].map(async month => (await db.query<{ id: string; plan: Plan }>(`WITH t AS MATERIALIZED (SELECT set_config('request.jwt.claim.role','service_role',true))
    SELECT $3||b.lease_id::text AS id,b.plan FROM t, app.j32_full_bill_plans($1,$2::uuid[],$3::text::date,'2026-12-24'::date) b`, [ORG_ID, leases.map(l => l.id), month])).rows))).flat().map(r => [r.id, r.plan]));
  // Spec-Change: MGT-169 item 9 changed both planners after this migration, and MGT-241 two other functions, so they are undone first and applied again at the end.
  const last = (dir: string) => db.query((dir === "scripts/rollback" ? [RATE_PER_ROOM, NEXT_LEASE] : [NEXT_LEASE, RATE_PER_ROOM]).map(name => readFileSync(`${dir}/${name}`, "utf8")).join("\n")); await last("scripts/rollback");
  const script = (dir: string) => db.query(readFileSync(`${dir}/20261231235855_even_split_by_days.sql`, "utf8")), now = await all();
  // Without this migration; and, for 平均分攤 by days, which it doesn't know, with the migration but without the comparison.
  await script("scripts/rollback"); const before = await all(); await script("supabase/migrations");
  await db.query("BEGIN"); let without: typeof now;
  try {
    await db.query("CREATE OR REPLACE FUNCTION app.j32_electricity_on_bill(p_org uuid,p_registration uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS 'SELECT NULL::text'");
    without = await all();
  } finally { await db.query("ROLLBACK"); }
  const count = { same: 0, days: 0, changed: 0 };
  for (const month of [DEC, JAN]) for (const { id, days } of leases) {
    const key = month + id;
    if ((now.get(key)?.parts ?? []).some(p => /^electricity_(correct_first|as_registered|held_)/.test(p.reasonCode ?? ""))) { count.changed++; continue; }
    count[days ? "days" : "same"]++; assert.deepEqual(now.get(key), (days ? without : before).get(key));
  }
  assert.ok(count.same > 20 && count.days > 10 && count.changed > 2, JSON.stringify(count));
  assert.deepEqual(await all(), now); await last("supabase/migrations");
});
