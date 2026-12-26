// MGT-220: a second registration of the same unit and month, through the commands of 電費登記, the tenants' complete bills, the
// owner's reports and the move-out card, on a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withClient } from "./db";
import { FlowError } from "./errors";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { monthBounds } from "./money";
import { addMonth } from "./owner-fee-rules";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import { calculateStatement } from "./statement-calculation";
import type { Session } from "./types";
import { confirmElectricityReview, electricityReview, openElectricity, reviewElectricity, type Again } from "./utility-correction";
import { confirmUtilityRun, currentUtilityPeriod, prepareUtilityRun, type UtilityRunInput } from "./utility-posting";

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


// ---- #723's later month for a late owner's share, met by a correction (MGT-220) ----
/** A registration from before MGT-198: it keeps its own owner's shares (empty room, shared use, difference to the bill). A is let, B is empty. */
async function oldShares(x: Home, typed: Typed) {
  const brand = (on: boolean) => h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await brand(false);
  try {
    const { runId } = await prepareUtilityRun(admin, { ...input(x, M1, typed), overrideReason: "synthetic" });
    await confirmUtilityRun(admin, runId);
    return runId;
  } finally { await brand(true); }
}
/** One owner's report of the month, with the costs that count in it. */
const report = async (x: Home, month: string, owner = x.owner) => {
  const id = await insert("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) VALUES($1,$2,'TWD',$3::date,($3::date + interval '1 month - 1 day')::date,'issued',now())", [ORG_ID, owner, `${month}-01`]);
  await h.db.query("INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor,expense_id) SELECT org_id,$2,property_id,'expense','Synthetic',amount_minor,id FROM expenses WHERE property_id=$1 AND status<>'void' AND to_char(coalesce(report_month,incurred_on),'YYYY-MM')=$3", [x.property, id, month]);
};
const shares = async (x: Home) => (await rows<{ d: string; a: number; m: string }>("SELECT description d, amount_minor::int/100 a, to_char(coalesce(report_month,incurred_on),'YYYY-MM') m FROM expenses WHERE property_id=$1 AND status<>'void' ORDER BY created_at, id", [x.property])).map(r => [r.d.replace(/^.*（|）$/g, ""), r.a, r.m]);
/** What the books say, per month: every posting and every reversal. */
const books = async (x: Home) => (await rows<{ m: string; a: number; n: number }>("SELECT to_char(t.effective_date,'YYYY-MM') m, sum(e.amount_minor)::int/100 a, count(*)::int n FROM ledger_entries e JOIN ledger_transactions t ON t.id=e.transaction_id WHERE t.property_id=$1 AND e.account='expense' GROUP BY 1 ORDER BY 1", [x.property])).map(r => [r.m, r.a, r.n]);
const of = (month: string, owner: string) => withClient(async c => Number((await calculateStatement(c, ORG_ID, owner, month)).grossExpenses) / 100);
const redo = async (x: Home, typed: Typed, between?: () => Promise<unknown>) => {
  const { runId, review: id } = await reviewElectricity(admin, { ...input(x, M1, typed), overrideReason: "synthetic" }, "correct");
  await between?.();
  await confirmElectricityReview(admin, runId, id!);
};
const tenantOwes = async (x: Home) => (await rows<{ n: number }>("SELECT sum(l.amount_minor)::int/100 n FROM utility_allocation_lines l JOIN utility_allocation_runs r ON r.id=l.run_id WHERE r.unit_id=$1 AND l.bearer='tenant'", [x.unit]))[0].n;
const closed = (e: unknown) => /monthClosed|month is closed/.test(`${(e as { key?: string }).key} ${String(e)}`);

test("an owner's share that a correction adds after the month's report counts in the next month; the reported one stays and can't change", async () => {
  const x = await home("rooms");
  await oldShares(x, { pairs: [[0, 60], [0, 20]], total: 80 });
  assert.deepEqual((await shares(x)).map(r => r.slice(1)), [[100, M1]]);
  await report(x, M1);
  // Only the tenant's reading: the reported share stays.
  await redo(x, { pairs: [[0, 70], [0, 20]], total: 90 });
  assert.deepEqual([(await shares(x)).map(r => r.slice(1)), await tenantOwes(x), await books(x)], [[[100, M1]], 350, [[M1, 100, 1]]]);
  // Another share of the empty room, alone or beside a new one: refused at 試算, nothing changes.
  const before = await state(x), booked = await books(x);
  for (const typed of [{ pairs: [[0, 70], [0, 30]], total: 100 }, { pairs: [[0, 70], [0, 30]], total: 150 }, { pairs: [[0, 70], [0, 0]], total: 150 }] as Typed[])
    await assert.rejects(redo(x, typed), flow("errors.expenseLocked"));
  assert.deepEqual([await state(x), await books(x)], [before, booked]);
  // A new share for shared use: 110 - 90 = 20 kWh, in the next month.
  await redo(x, { pairs: [[0, 70], [0, 20]], total: 110 });
  assert.deepEqual((await shares(x)).map(r => r.slice(1)), [[100, M1], [100, M2]]);
  assert.deepEqual([await of(M1, x.owner), await of(M2, x.owner), await of(M3, x.owner), await books(x)], [100, 100, 0, [[M1, 100, 1], [M2, 100, 1]]]);
  // Corrected while that month is open: the same cost in the same month, taken back once.
  await redo(x, { pairs: [[0, 70], [0, 20]], total: 102.2 });
  assert.deepEqual((await shares(x)).map(r => r.slice(1)), [[100, M1], [61, M2]]);
  assert.deepEqual([await of(M1, x.owner), await of(M2, x.owner)], [100, 61]);
  const booked2 = await books(x);
  assert.deepEqual([booked2.reduce((sum, row) => sum + Number(row[1]), 0), booked2.reduce((sum, row) => sum + Number(row[2]), 0)], [161, 4], "the old amount is taken back once");
  // That month is reported too; now the bill comes: the difference counts one month later still.
  await report(x, M2);
  await assert.rejects(redo(x, { pairs: [[0, 70], [0, 20]], total: 110 }), flow("errors.expenseLocked"));
  await redo(x, { pairs: [[0, 70], [0, 20]], total: 102.2, bill: 600 });
  assert.deepEqual((await shares(x)).map(r => r.slice(1)), [[100, M1], [61, M2], [89, M3]]);
  const sum = 100 + 61 + await of(M3, x.owner);
  assert.equal(sum + await tenantOwes(x), 600, "the owner's three reports and the tenant make the bill");
  assert.equal(await bill(x, M2), 350);
});

test("refused half way: the new share was written before the reported one is refused; none of it stays", async () => {
  const x = await home("rooms");
  await oldShares(x, { pairs: [[0, 60], [0, 0]], total: 60, bill: 350 }); // difference NT$50, no shared use
  const run = (await registeredMonth(admin, x.unit, M1))!, typed: Typed = { pairs: [[0, 60], [0, 0]], total: 70, bill: 400 + 7 };
  // Reported between 試算 and 確認登記電費.
  const { review: id } = await reviewElectricity(admin, { ...input(x, M1, typed), overrideReason: "synthetic" }, "correct");
  await report(x, M1);
  const before = await state(x), booked = await books(x);
  await assert.rejects(confirmElectricityReview(admin, run, id!), flow("errors.expenseLocked"));
  await assert.rejects(redo(x, typed), flow("errors.expenseLocked"));
  assert.deepEqual([await state(x), await books(x), await of(M1, x.owner), await of(M2, x.owner)], [before, booked, 50, 0]);
});

test("the report goes out between 試算 and 確認登記電費, and only a new share is added", async () => {
  const x = await home("rooms");
  await oldShares(x, { pairs: [[0, 60], [0, 20]], total: 80 });
  await redo(x, { pairs: [[0, 60], [0, 20]], total: 100 }, () => report(x, M1));
  assert.deepEqual([(await shares(x)).map(r => r.slice(1)), await of(M1, x.owner), await of(M2, x.owner)], [[[100, M1], [100, M2]], 100, 100]);
});

test("the month is closed", async () => {
  const x = await home("rooms"), y = await home("rooms"), z = await home();
  for (const one of [x, y]) await oldShares(one, { pairs: [[0, 60], [0, 20]], total: 80 });
  await register(z, M1, { pairs: [[1000, 1120]] });
  await report(x, M1);
  await h.db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${M1}-01`, USERS.admin]);
  try {
    for (const one of [x, y]) {
      const before = await state(one);
      for (const typed of [{ pairs: [[0, 60], [0, 20]], total: 100 }, { pairs: [[0, 60], [0, 30]], total: 90 }] as Typed[]) await assert.rejects(redo(one, typed), closed);
      assert.deepEqual(await state(one), before, "refused at 試算");
      await redo(one, { pairs: [[0, 70], [0, 20]], total: 90 });
      assert.deepEqual([(await shares(one)).map(r => r.slice(1)), await books(one), await tenantOwes(one)], [[[100, M1]], [[M1, 100, 1]], 350], "only the tenant's reading");
    }
    // The whole bill of a registration of today goes to the first open month, and a correction leaves it there.
    for (const bill of [900, 950]) {
      await again(z, M1, { pairs: [[1000, 1120]], bill }, "correct");
      assert.deepEqual((await shares(z)).map(r => r.slice(1)), [[bill, M2]]);
    }
  } finally { await h.db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); }
});

test("two owners at once, and one after the other", async () => {
  const x = await home("rooms");
  const second = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner 2',true)", [ORG_ID]);
  await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,is_primary) VALUES($1,$2,$3,'2020-01-01',false)", [ORG_ID, x.property, second]);
  await oldShares(x, { pairs: [[0, 60], [0, 0]], total: 60 });
  await report(x, M1, second); await report(x, M2);
  await redo(x, { pairs: [[0, 60], [0, 0]], total: 80 });
  assert.deepEqual((await shares(x)).map(r => r.slice(1)), [[100, M3]], "the first month open for both");
  for (const owner of [x.owner, second]) assert.deepEqual([await of(M1, owner), await of(M2, owner), await of(M3, owner)], [0, 0, 100]);
  // The property changed hands after the month: the difference is the former owner's.
  const y = await home("rooms"), next = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic new owner',true)", [ORG_ID]);
  await oldShares(y, { pairs: [[0, 60], [0, 20]], total: 80 });
  await report(y, M1);
  await h.db.query("UPDATE property_owners SET effective_to=$2::date WHERE property_id=$1", [y.property, monthBounds(M1).end]);
  await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,$4)", [ORG_ID, y.property, next, `${M2}-01`]);
  await redo(y, { pairs: [[0, 60], [0, 20]], total: 100 });
  assert.deepEqual((await shares(y)).map(r => r.slice(1)), [[100, M1], [100, M2]]);
  assert.deepEqual([await of(M1, y.owner), await of(M2, y.owner), await of(M2, next)], [100, 100, 0]);
});

test("a registration of today: the bill added by the correction after the report", async () => {
  const x = await home(), run = await register(x, M1, { pairs: [[1000, 1120]] });
  await report(x, M1);
  const { review: id } = await review(x, M1, { pairs: [[1000, 1120]], bill: 900 }, "correct");
  assert.equal((await electricityReview(admin, run, id!))!.effect!.countsIn, M2, "shown before it is saved");
  await report(x, M2);
  await assert.rejects(confirmElectricityReview(admin, run, id!), flow("errors.utilityStale"), "another month than the one shown");
  await again(x, M1, { pairs: [[1000, 1120]], bill: 900 }, "correct");
  assert.deepEqual([await of(M1, x.owner), await of(M2, x.owner), await of(M3, x.owner), await books(x)], [0, 0, 900, [[M3, 900, 1]]]);
});
