// MGT-220: a second registration of the same unit and month, through the commands of 電費登記, the tenants' complete bills, the
// owner's reports and the move-out card, on a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withClient } from "./db";
import { FlowError } from "./errors";
import { getExpense, updateExpense } from "./expenses";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { monthBounds } from "./money";
import { addMonth } from "./owner-fee-rules";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import { calculateStatement } from "./statement-calculation";
import type { Session } from "./types";
import { confirmElectricityReview, costChanges, electricityReview, openElectricity, reviewElectricity, type Again } from "./utility-correction";
import { readingView } from "./utility-last-reading";
import { currentUtilityPeriod, utilityRunDetail, type UtilityRunInput } from "./utility-posting";

/** The page's own reader, by the id it opens. */
const registeredMonth = async (...[session, unit, month]: Parameters<typeof openElectricity>) => (await openElectricity(session, unit, month)).id;

let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session;
const flow = (key: string) => (e: unknown) => e instanceof FlowError && e.key === key;
const M1 = addMonth(currentUtilityPeriod().start.slice(0, 7), -4), [M2, M3] = [1, 2].map(n => addMonth(M1, n));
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

type Split = "whole" | "rooms" | "even";
/** A unit at NT$5 with one tenant; the company pays Taipower. Rooms: A is let, B is empty. */
async function home(split: Split = "whole", end: string | null = "2090-01-01") {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone,jurisdiction_id) SELECT $1,$2,'TW','TWD','Asia/Taipei',id FROM jurisdictions WHERE code='TW'", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await insert("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  await h.db.query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [ORG_ID, property, USERS.admin]);
  await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const method = split === "even" ? "even" : split === "rooms" ? "submeter" : "by_reading";
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'1F',$3,$4,5)", [ORG_ID, property, split === "whole" ? "whole_unit" : "by_room", method]);
  const spaces: string[] = split === "whole" ? [unit] : [];
  if (split !== "whole") for (const label of ["A", "B"]) spaces.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method,rate_per_kwh) VALUES($1,$2,$3,$4,5)", [ORG_ID, unit, label, method]));
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6::lease_status,'imported',$7,$8,NULL,'TWD',1000000)`, [ORG_ID, property, unit, split === "whole" ? unit : null, split === "whole" ? null : spaces[0], "active", `${M1}-01`, end]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  return { property, owner, unit, spaces, lease, tenant };
}
type Home = Awaited<ReturnType<typeof home>>;
type Typed = { pairs?: [prev: number, curr: number][]; bill?: number | null; total?: number | null; twoMeters?: boolean };
const input = (x: Home, month: string, { pairs = [], bill = null, total = null, twoMeters }: Typed): UtilityRunInput => ({ unitId: x.unit, periodStart: monthBounds(month).start, periodEnd: monthBounds(month).end,
  rateMajor: 5, totalKwh: total, billTotalMajor: bill, overrideReason: "", twoMeters, readings: pairs.map(([prev, curr], i) => ({ spaceId: x.spaces[i], kwh: curr - prev, previousKwh: prev, currentKwh: curr })) });
/** 試算, as the page sends it. */
const review = (x: Home, month: string, typed: Typed, again?: Again, who = admin) => reviewElectricity(who, input(x, month, typed), again);
/** The month's first registration. */
async function register(x: Home, month: string, typed: Typed) {
  const { runId, review: id } = await review(x, month, typed);
  await confirmElectricityReview(admin, runId, id);
  return runId;
}
async function again(x: Home, month: string, typed: Typed, answer: Again) {
  const { runId, review: id } = await review(x, month, typed, answer);
  await confirmElectricityReview(admin, runId, id);
  return id;
}
/** Everything that a person sees of the month, and the change log: equal before and after means that nothing happened. */
const state = async (x: Home) => rows("SELECT to_jsonb(r) AS run, (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM utility_allocation_lines l WHERE l.run_id=r.id) AS lines, (SELECT jsonb_agg(to_jsonb(b)) FROM utility_bills b WHERE b.id=r.utility_bill_id) AS bill, (SELECT jsonb_agg(to_jsonb(m)) FROM meters m WHERE m.id=r.meter_id) AS meter, (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM app.j32_electricity_registrations g WHERE g.run_id=r.id) AS due, (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM expenses e WHERE e.property_id=r.property_id) AS costs, (SELECT count(*)::int FROM audit_log a WHERE a.org_id=r.org_id AND (a.row_id=r.id::text OR a.row_id IN (SELECT id::text FROM expenses WHERE property_id=r.property_id))) AS log FROM (SELECT r.*, u.property_id FROM utility_allocation_runs r JOIN units u ON u.id=r.unit_id WHERE r.unit_id=$1) r ORDER BY r.id", [x.unit]);
const costs = (x: Home) => rows<{ id: string; amount: number; status: string; month: string }>("SELECT id::text, amount_minor::int/100 AS amount, status::text, to_char(coalesce(report_month,incurred_on),'YYYY-MM') AS month FROM expenses WHERE property_id=$1 ORDER BY created_at, id", [x.property]);
/** The next bill's electricity in NT$, as the page of the month's bills shows it. */
async function next(x: Home, month: string) {
  const c = await h.begin("admin");
  try {
    const preview = await h.call(c, "j32_full_bill_preview", [`${month}-01`]) as unknown as { rows: { leaseId: string; state: string; digest: string; lines: { chargeType?: string; charge_type?: string; amountMinor?: string; amount_minor?: string }[] }[] };
    const row = preview.rows.find(row => row.leaseId === x.lease);
    assert.equal(row?.state, "ready", JSON.stringify(row));
    return { digest: row!.digest, row: row! };
  } finally { await h.close(c); }
}
/** The month's complete bill. Returns its 電費 in NT$. */
async function bill(x: Home, month: string) {
  const { digest } = await next(x, month), c = await h.begin("admin");
  try {
    const issued = await h.call(c, "j32_full_bill_issue", [randomUUID(), x.lease, `${month}-01`, digest]) as unknown as { status: string; invoiceId: string };
    assert.equal(issued.status, "created");
    await c.query("COMMIT");
    return (await rows<{ n: number }>("SELECT coalesce(sum(amount_minor),0)::int/100 AS n FROM invoice_lines WHERE invoice_id=$1 AND charge_type='utility'", [issued.invoiceId]))[0].n;
  } finally { await h.close(c); }
}
const deducted = (x: Home, month: string) => withClient(async c => Number((await calculateStatement(c, ORG_ID, x.owner, month)).grossExpenses) / 100);
/** The owner's report of the month, with every cost that counts in it. */
const issueReport = async (x: Home, month: string) => {
  const report = await insert("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) VALUES($1,$2,'TWD',$3::date,($3::date + interval '1 month - 1 day')::date,'issued',now())", [ORG_ID, x.owner, `${month}-01`]);
  await h.db.query("INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor,expense_id) SELECT org_id,$2,property_id,'expense','Synthetic',amount_minor,id FROM expenses WHERE property_id=$1 AND status<>'void'", [x.property, report]);
};
const FIRST: Typed = { pairs: [[1000, 1120]], bill: 1000 };

test("MGT-220-AC1/AC2: the walk's case: 120 kWh and NT$1,000, then 40 kWh and NT$600. Without an answer it is refused, and 試算 changes nothing", async () => {
  const x = await home(), run = await register(x, M1, FIRST), before = await state(x);
  assert.equal(await registeredMonth(admin, x.unit, M1), run, "the page finds it by unit and month");
  for (const answer of [undefined, "", "other"] as const) await assert.rejects(reviewElectricity(admin, input(x, M1, { pairs: [[500, 540]], bill: 600 }), answer), flow("errors.utilityAgain"));
  assert.deepEqual(await state(x), before, "refused");
  // Reviewed as a correction, and left.
  const { review: id } = await review(x, M1, { pairs: [[500, 540]], bill: 600 }, "correct");
  assert.deepEqual(await state(x), before, "reviewed and left");
  const shown = (await electricityReview(admin, run, id!))!;
  assert.deepEqual([shown.again, shown.detail.lines.map(line => [line.tenant, line.amount]), shown.effect!.billMinor, shown.voided], ["correct", [["Synthetic tenant", "20000"]], 60000, null]);
  assert.equal(await electricityReview(admin, run, randomUUID()), null);
  assert.equal(await deducted(x, M1), 1000);
  assert.equal(await bill(x, M2), 600, "the tenant's bill has the registration that was left alone");
});

test("MGT-220-AC2/AC5: confirmed as a correction: one registration, the same cost in its month, and its page says what it was", async () => {
  const x = await home(), run = await register(x, M1, FIRST), [cost] = await costs(x);
  assert.deepEqual(await costChanges(admin, cost.id), [], "the first registration is no change");
  await again(x, M1, { pairs: [[500, 540]], bill: 600 }, "correct");
  assert.deepEqual(await costs(x), [{ ...cost, amount: 600 }]);
  const today = (await rows<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text d", []))[0].d;
  const changes = await costChanges(admin, cost.id), name = (await rows<{ n: string | null }>("SELECT coalesce(nullif(btrim(display_name),''), email::text) n FROM profiles WHERE id=$1", [USERS.admin]))[0].n;
  assert.deepEqual(changes, [{ amountMinor: 100000, name: name ?? "", day: today }]);
  assert.ok(await getExpense(admin, cost.id));
  // A change on 支出 is not one of these.
  await updateExpense(admin, cost.id, { propertyId: x.property, unitId: x.unit, category: "utility", amountText: "700", incurredOn: monthBounds(M1).end, description: "台電" });
  assert.deepEqual(await costChanges(admin, cost.id), changes);
  assert.equal((await utilityRunDetail(admin, run))!.correctionBillMajor, "700", "the next correction starts from the cost as it is");
  assert.equal(await deducted(x, M1), 700);
  assert.equal(await bill(x, M2), 200);
});

test("MGT-220-AC3: two meters in one unit: their sums on the tenant's bill and in the owner's report, still one registration and one cost", async () => {
  const x = await home(), run = await register(x, M1, FIRST), [cost] = await costs(x);
  await again(x, M1, { pairs: [[1500, 1660]], bill: 1600 }, "second");
  assert.equal((await utilityRunDetail(admin, run))!.twoMeters, true);
  assert.deepEqual(await costs(x), [{ ...cost, amount: 1600 }]);
  assert.equal((await rows("SELECT 1 FROM utility_allocation_runs WHERE unit_id=$1", [x.unit])).length, 1);
  assert.equal(await bill(x, M2), 800);
  assert.equal(await deducted(x, M1), 1600);
});

test("MGT-220-AC3: two meters where rooms have their own readings, and where the bill is split equally", async () => {
  const rooms = await home("rooms");
  await register(rooms, M1, { pairs: [[0, 60], [0, 20]], total: 100, bill: 500 });
  await again(rooms, M1, { pairs: [[0, 60], [0, 20]], total: 140, bill: 700 }, "second");
  assert.deepEqual((await costs(rooms)).map(row => row.amount), [700]);
  assert.equal(await bill(rooms, M2), 300, "the room's own reading");
  const even = await home("even");
  await register(even, M1, { bill: 1000 });
  await again(even, M1, { bill: 1600 }, "second");
  assert.deepEqual((await costs(even)).map(row => row.amount), [1600]);
  assert.equal(await bill(even, M2), 800);
});

test("MGT-220-AC3: two meters and a tenant who moved out: the move-out card offers the sum, once", async () => {
  const x = await home("whole", monthBounds(M1).end);
  await h.db.query("UPDATE leases SET status='ended' WHERE id=$1", [x.lease]);
  await register(x, M1, FIRST);
  await again(x, M1, { pairs: [[1500, 1660]], bill: 1600 }, "second");
  const call = async (name: string, args: unknown[]) => { const c = await h.begin("admin"); try { const result = await h.call(c, name, args); await c.query("COMMIT"); return result; } finally { await h.close(c); } };
  await call("b011_open", [randomUUID(), x.lease, null]);
  const view = await call("b011_view", ["staff", x.lease]) as unknown as { postLeaseElectricity?: { state: string; amountMinor: string }[] };
  assert.deepEqual(view.postLeaseElectricity?.map(row => [row.state, String(row.amountMinor)]), [["unbilled", "80000"]]);
});

test("MGT-220-AC4: a correction without the bill amount says which bill it voids, and only then voids it", async () => {
  const x = await home(), run = await register(x, M1, FIRST), [cost] = await costs(x);
  const { review: id } = await review(x, M1, { pairs: [[1000, 1130]] }, "correct");
  const shown = (await electricityReview(admin, run, id!))!;
  assert.deepEqual([shown.voided, shown.effect!.billMinor], [100000, null]);
  assert.deepEqual(await costs(x), [cost]);
  await confirmElectricityReview(admin, run, id!);
  assert.deepEqual(await costs(x), [{ ...cost, status: "void" }]);
  assert.deepEqual((await costChanges(admin, cost.id)).map(row => row.amountMinor), [100000], "on the voided cost's page too");
  assert.equal(await deducted(x, M1), 0);
});

test("a registration for the wrong unit can be corrected to 0 kWh without a bill: the tenant owes nothing and the owner bears nothing", async () => {
  const x = await home(), run = await register(x, M1, FIRST);
  await again(x, M1, { pairs: [[1000, 1000]] }, "correct");
  assert.deepEqual([await bill(x, M2), await deducted(x, M1)], [0, 0]);
  assert.deepEqual((await costs(x)).map(row => row.status), ["void"]);
  assert.equal((await utilityRunDetail(admin, run))!.run.status, "posted");
  // 平均分攤 has no readings: the bill amount is what is split, so it can't stay empty. 0 is the same way out.
  const even = await home("even");
  await register(even, M1, { bill: 1000 });
  await assert.rejects(review(even, M1, {}, "correct"), flow("errors.amount"));
  await again(even, M1, { bill: 0 }, "correct");
  assert.deepEqual([await bill(even, M2), await deducted(even, M1), (await costs(even)).map(row => row.status)], [0, 0, ["void"]]);
});

test("the same correction pressed twice, one after the other and at the same moment, is one correction", async () => {
  const x = await home(), run = await register(x, M1, FIRST), [cost] = await costs(x);
  const id = await again(x, M1, { pairs: [[1000, 1130]], bill: 1100 }, "correct"), after = await state(x);
  assert.deepEqual(await confirmElectricityReview(admin, run, id), { runId: run, changed: 0 });
  assert.deepEqual(await state(x), after);
  const { review: second } = await review(x, M1, { pairs: [[1000, 1140]], bill: 1200 }, "correct");
  await Promise.all([1, 2].map(() => confirmElectricityReview(admin, run, second!)));
  assert.deepEqual(await costs(x), [{ ...cost, amount: 1200 }]);
  assert.equal((await costChanges(admin, cost.id)).length, 2);
  assert.equal(await bill(x, M2), 700);
});

test("two people at once: the first correction counts, and the other one is asked to look again", async () => {
  const x = await home(), run = await register(x, M1, FIRST);
  const [{ review: a }, { review: b }] = [await review(x, M1, { pairs: [[1000, 1130]], bill: 1100 }, "correct"), await review(x, M1, { pairs: [[1500, 1660]], bill: 1600 }, "second")];
  const outcomes = await Promise.allSettled([confirmElectricityReview(admin, run, a!), confirmElectricityReview(admin, run, b!)]);
  const [won] = outcomes.flatMap((outcome, i) => outcome.status === "fulfilled" ? [i] : []), lost = outcomes.find(outcome => outcome.status === "rejected") as PromiseRejectedResult;
  assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
  assert.ok(flow("errors.utilityStale")(lost.reason), String(lost.reason));
  assert.equal(await electricityReview(admin, run, won ? a! : b!), null, "what it was compared with is gone");
  assert.deepEqual((await costs(x)).map(row => row.amount), [won ? 1600 : 1100]);
  assert.equal(await bill(x, M2), won ? 800 : 650);
});

test("a 試算 that waits while a colleague's correction is confirmed is asked to look again", async () => {
  const x = await home(), run = await register(x, M1, FIRST), before = await state(x);
  // The colleague began later and was first in line, so their correction has the later time.
  await h.db.query(`INSERT INTO audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row,reason,occurred_at)
    VALUES($1,$2,'app','auth_events','utility_charge_reposted','insert','utility_charge_reposted',jsonb_build_object('event','utility_charge_reposted','runId',$3::text),'synthetic',now()+interval '1 hour')`, [ORG_ID, USERS.manager, run]);
  await assert.rejects(review(x, M1, { pairs: [[1000, 1140]], bill: 1200 }, "correct"), flow("errors.utilityStale"));
  assert.deepEqual(await state(x), before);
});

test("what was shown no longer fits: another cost amount, or another tenant meanwhile", async () => {
  const x = await home(), run = await register(x, M1, FIRST), [cost] = await costs(x);
  const { review: a } = await review(x, M1, { pairs: [[1000, 1130]], bill: 1100 }, "correct");
  await updateExpense(admin, cost.id, { propertyId: x.property, unitId: x.unit, category: "utility", amountText: "900", incurredOn: monthBounds(M1).end, description: "台電" });
  await assert.rejects(confirmElectricityReview(admin, run, a!), flow("errors.utilityStale"));
  const { review: b } = await review(x, M1, { pairs: [[1000, 1130]], bill: 1100 }, "correct");
  // The tenant left on the 10th, and the next one came: they share the month.
  await h.db.query("UPDATE leases SET end_date=$2::date WHERE id=$1", [x.lease, `${M1}-10`]);
  const next = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported',$4,'2090-01-01','TWD',1000000)`, [ORG_ID, x.property, x.unit, `${M1}-11`]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, next, await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic next tenant',true)", [ORG_ID])]);
  const before = await state(x);
  await assert.rejects(confirmElectricityReview(admin, run, b!), flow("errors.utilityStale"));
  assert.deepEqual(await state(x), before);
});

test("MGT-220-AC6: the months after two meters are asked for sums, until one is registered with one meter; pressing the link and leaving changes nothing", async () => {
  const x = await home();
  await register(x, M1, FIRST);
  const page = (month: string) => readingView(admin, { unitId: x.unit, spaceIds: x.spaces, month });
  assert.equal((await page(M2))!.sums, undefined);
  await again(x, M1, { pairs: [[1500, 1660]], bill: 1600 }, "second");
  const asked = (await page(M2))!;
  assert.deepEqual([asked.sums, asked.last[x.unit]], [M1, { kwh: 1660, month: M1, sameTenant: true, sums: true }], "the later month starts from the sum");
  assert.equal((await page(M1))!.sums, M1, "and so does a correction of that month");
  // 現在只有一個電表, then 試算, then leaving: a draft and nothing else.
  const { runId, review: id } = await review(x, M2, { pairs: [[1120, 1200]], twoMeters: false });
  assert.deepEqual([(await page(M2))!.one, (await page(M2))!.sums, (await page(M3))!.sums], [true, M1, M1]);
  await confirmElectricityReview(admin, runId, id);
  assert.deepEqual([(await page(M2))!.sums, (await page(M3))!.sums], [undefined, undefined]);
  assert.deepEqual((await page(M3))!.last[x.unit], { kwh: 1200, month: M2, sameTenant: true });
});

test("a later month reviewed with one meter, while the earlier one becomes two: it is refused until somebody has seen that", async () => {
  const x = await home();
  await register(x, M1, FIRST);
  const { runId, review: id } = await review(x, M2, { pairs: [[1120, 1200]] });
  await again(x, M1, { pairs: [[1500, 1660]], bill: 1600 }, "second");
  await assert.rejects(confirmElectricityReview(admin, runId, id), flow("errors.utilityStale"));
  await confirmElectricityReview(admin, runId, (await review(x, M2, { pairs: [[1660, 1800]], twoMeters: true })).review);
  assert.equal((await readingView(admin, { unitId: x.unit, spaceIds: x.spaces, month: M3 }))!.sums, M2, "the reminder goes on");
});

test("a correction reviewed with one meter, while the month before becomes two: refused at 確認登記電費, which works it out again", async () => {
  const x = await home();
  await register(x, M1, FIRST);
  const run = await register(x, M2, { pairs: [[1120, 1200]] }), { review: id } = await review(x, M2, { pairs: [[1120, 1210]] }, "correct");
  await again(x, M1, { pairs: [[1500, 1660]], bill: 1600 }, "second");
  const before = await state(x);
  await assert.rejects(confirmElectricityReview(admin, run, id!), flow("errors.utilityStale"));
  assert.deepEqual(await state(x), before);
  await again(x, M2, { pairs: [[1120, 1210]] }, "correct");
});

/** What the page names beside a review, per room or for the whole unit. */
const named = async (x: Home, month: string, run?: string, id?: string | null) => (await readingView(admin, { unitId: x.unit, spaceIds: x.spaces, month, reviewed: id ? (await electricityReview(admin, run!, id))!.inputs : undefined }))!.overlaps;
/** Tenant kWh on the next bill, at NT$5. */
const kwh = async (x: Home) => Number((await rows<{ n: string }>(`SELECT coalesce(sum(g.amount_minor),0)/500 AS n FROM app.j32_electricity_registrations g JOIN utility_allocation_runs r ON r.id=g.run_id
  WHERE r.unit_id=$1 AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.registration_id=g.id)`, [x.unit]))[0].n);

test("a room's readings are its own, however many main meters there are: compared with every other month", async t => {
  const order = flow("errors.utilityOrder"), room = (prev: number, curr: number, twoMeters?: boolean): Typed => ({ pairs: [[prev, curr], [0, 0]], total: 200, twoMeters }), lines: string[] = [];
  // June 0 to 60, August 60 to 90. The total of June was wrong: corrected with the second meter, with the room's same readings.
  const x = await home("rooms"), [a] = x.spaces;
  await register(x, M1, room(0, 60));
  await register(x, M3, room(60, 90));
  await again(x, M1, room(0, 60), "second");
  const july = await review(x, M2, room(60, 80));
  await assert.rejects(confirmElectricityReview(admin, july.runId, july.review), order, "August has 60 to 90 already");
  assert.equal(await kwh(x), 90);
  const other = await review(x, M2, room(70, 80));
  assert.deepEqual(await named(x, M2), { [a]: [M3] });
  lines.push(`June 0-60 (two meters), August 60-90, July 60-80: ${await kwh(x)} kWh`);
  assert.equal(other.runId, july.runId);

  // June 0 to 60 with two meters, July typed 0 to 90 with one.
  const y = await home("rooms");
  await register(y, M1, room(0, 60, true));
  const { runId } = await review(y, M2, room(0, 90));
  assert.deepEqual(await named(y, M2), { [y.spaces[0]]: [M1] });
  const view = (await readingView(admin, { unitId: y.unit, spaceIds: y.spaces, month: M2 }))!;
  assert.deepEqual([view.sums, view.last[y.spaces[0]]], [M1, { kwh: 60, month: M1, sameTenant: true }], "the main meter's sum, the room's own figure");
  const { review: next } = await review(y, M2, room(60, 90));
  assert.equal(await named(y, M2), undefined);
  await confirmElectricityReview(admin, runId, next);
  lines.push(`June 0-60 (two meters), July 60-90: ${await kwh(y)} kWh`);
  assert.equal(await kwh(y), 90);

  // What is refused as a correction is refused as the second meter.
  const z = await home("rooms");
  const june = await register(z, M1, room(0, 60));
  await register(z, M2, room(60, 90));
  for (const answer of ["correct", "second"] as const) {
    const { review: id } = await review(z, M1, room(60, 80), answer);
    await assert.rejects(confirmElectricityReview(admin, june, id!), order, answer);
    assert.deepEqual((await readingView(admin, { unitId: z.unit, spaceIds: z.spaces, month: M1, error: "errors.utilityOrder", reviewed: (await electricityReview(admin, june, id!))!.inputs }))!.order, { kind: "later", month: M1, other: M2, runId: (await registeredMonth(admin, z.unit, M2))!, spaces: [z.spaces[0]] });
    const partly = await review(z, M1, room(0, 70), answer);
    assert.deepEqual(await named(z, M1, june, partly.review), { [z.spaces[0]]: [M2] }, answer);
  }
  assert.equal(await kwh(z), 90);
  lines.forEach(line => t.diagnostic(line));
});

test("MGT-220-AC7: a cost in an issued report: another amount or none is refused at 試算, the same amount goes through", async () => {
  const x = await home();
  await register(x, M1, FIRST);
  await issueReport(x, M1);
  const before = await state(x);
  for (const typed of [{ pairs: [[1000, 1130]], bill: 1100 }, { pairs: [[1000, 1130]] }] as Typed[]) for (const answer of ["correct", "second"] as const) {
    await assert.rejects(review(x, M1, typed, answer), flow("errors.expenseLocked"));
  }
  assert.deepEqual(await state(x), before);
  await again(x, M1, { pairs: [[1000, 1130]], bill: 1000 }, "correct");
  assert.deepEqual((await costs(x)).map(row => row.amount), [1000]);
  assert.equal(await bill(x, M2), 650);
  // The report went out between 試算 and 確認登記電費.
  const y = await home(), other = await register(y, M1, FIRST), { review: id } = await review(y, M1, { pairs: [[1000, 1130]], bill: 1100 }, "correct");
  await issueReport(y, M1);
  await assert.rejects(confirmElectricityReview(admin, other, id!), flow("errors.expenseLocked"));
  assert.deepEqual((await costs(y)).map(row => row.amount), [1000]);
});

test("electricity on a bill stays refused, before anything changes", async () => {
  const x = await home();
  await register(x, M1, FIRST);
  assert.equal(await bill(x, M2), 600);
  const before = await state(x);
  for (const answer of ["correct", "second"] as const) await assert.rejects(review(x, M1, { pairs: [[1500, 1660]], bill: 1600 }, answer), flow("errors.utilityBilled"));
  assert.deepEqual(await state(x), before);
});

test("a correction that charges another month's kWh again is shown and refused at 確認登記電費, with nothing changed", async () => {
  const x = await home();
  await register(x, M1, FIRST);
  const run = await register(x, M2, { pairs: [[1120, 1200]], bill: 400 });
  await register(x, M3, { pairs: [[1200, 1300]], bill: 500 });
  const before = await state(x), { review: id } = await review(x, M2, { pairs: [[1200, 1250]], bill: 250 }, "correct");
  await assert.rejects(confirmElectricityReview(admin, run, id!), flow("errors.utilityOrder"));
  assert.deepEqual(await state(x), before);
  const shown = (await electricityReview(admin, run, id!))!;
  const help = (await readingView(admin, { unitId: x.unit, spaceIds: x.spaces, month: M2, error: "errors.utilityOrder", reviewed: shown.inputs }))!.order;
  assert.equal(help?.other, M3);
});

test("管理員 and 管理者 each register a month, correct it and read it; 會計 reads it", async () => {
  const as = (role: "manager" | "accountant") => ({ ...admin, userId: USERS[role], sessionId: h.sessions[role], role }) as Session;
  for (const who of [admin, as("manager")]) {
    const x = await home(), first = await review(x, M1, FIRST, undefined, who);
    await confirmElectricityReview(who, first.runId, first.review);
    const second = await review(x, M1, { pairs: [[1000, 1130]], bill: 1100 }, "correct", who);
    assert.ok(await electricityReview(who, second.runId, second.review), who.role!);
    await confirmElectricityReview(who, second.runId, second.review);
    for (const reader of [who, as("accountant")]) {
      const run = await registeredMonth(reader, x.unit, M1), detail = await utilityRunDetail(reader, run!);
      assert.deepEqual([run, detail?.lines.map(line => [line.previousKwh, line.currentKwh].map(Number))], [second.runId, [[1000, 1130]]], `${who.role}'s correction, read by ${reader.role}`);
    }
  }
});

test("only those who may register electricity, only in 3.0, and nobody reads the reviews directly", async () => {
  const x = await home(), run = await register(x, M1, FIRST);
  const maintenance = { ...admin, userId: USERS.maintenance, sessionId: h.sessions.maintenance, role: "maintenance" } as Session;
  await assert.rejects(review(x, M1, { pairs: [[1000, 1130]] }, "correct", maintenance));
  const { review: id } = await review(x, M1, { pairs: [[1000, 1130]], bill: 1100 }, "correct");
  await assert.rejects(confirmElectricityReview(maintenance, run, id!));
  const accountant = { ...admin, userId: USERS.accountant, sessionId: h.sessions.accountant, role: "accountant" } as Session;
  for (const who of [maintenance, accountant]) await assert.rejects(electricityReview(who, run, id), flow("errors.forbidden"), who.role!);
  const c = await h.begin("admin", true);
  try { await assert.rejects(c.query("SELECT 1 FROM app.utility_reviews"), { code: "42501" }); } finally { await h.close(c); }
  assert.doesNotMatch(JSON.stringify(await rows("SELECT typed, shown FROM app.utility_reviews WHERE id=$1", [id])), /Synthetic tenant/, "no names in the table");
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v3\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  try {
    await assert.rejects(review(x, M1, { pairs: [[1000, 1130]] }, "correct"), flow("errors.notFound"));
    await assert.rejects(confirmElectricityReview(admin, run, id!), flow("errors.notFound"));
    assert.deepEqual([await registeredMonth(admin, x.unit, M1), await electricityReview(admin, run, id!)], [null, null]);
  } finally { await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]); }
});
