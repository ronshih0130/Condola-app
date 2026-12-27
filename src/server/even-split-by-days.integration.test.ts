// MGT-208: 平均分攤 by the days each tenant lived there, against a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { tenantPayView } from "./b090-tenant-pay";
import { buildStoredConsent } from "./consent";
import { tx } from "./db";
import { generateStatement, recordPayment } from "./domain";
import { FlowError } from "./errors";
import { enableFullBillForTest, reconcileUnbilledElectricityForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { tenantLeaseMoney } from "./queries";
import { scheduleHarness, ORG_ID, USERS } from "./r34-handover-schedule-fixtures";
import { calculateStatement } from "./statement-calculation";
import type { Session } from "./types";
import { confirmUtilityRun, prepareUtilityRun, registeredElectricityGoesTo, utilityRunDetail, voidUtilityRun } from "./utility-posting";

const NOV = ["2026-11-01", "2026-11-30"] as const, DEC = ["2026-12-01", "2026-12-31"] as const, BOTH = ["2026-11-01", "2026-12-31"] as const;
const JANUARY = "2027-01-01";
type Period = readonly [string, string];
let h: Awaited<ReturnType<typeof scheduleHarness>>;
let admin: Session;
const flow = (key: string) => (e: unknown) => e instanceof FlowError && e.key === key;
const insert = async (sql: string, values: unknown[]) => (await h.db.query(`${sql} RETURNING id::text`, values)).rows[0].id as string;
const many = async <T,>(sql: string, values: unknown[]) => (await h.db.query(sql, values)).rows as T[];

async function fullBill(on: boolean) {
  if (on) await enableFullBillForTest(h.db, ORG_ID);
  else await reconcileUnbilledElectricityForTest(h.db, ORG_ID);
  for (const [key, value] of [["full_bill_v1", on], ["billing_previews", true], ["monthly_rent_posting", true]] as const) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)) WHERE key=$1", [key, value, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, value]);
  }
}
/** A home with 平均分攤: the whole unit, or as many rooms as named. */
async function home(rooms = 0, method: "even" | "by_reading" = "even", payer: "owner" | "company" = "owner") {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  await h.db.query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,$4,$3)", [ORG_ID, property, USERS.admin, payer]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'1F',$3,$4)", [ORG_ID, property, rooms ? "by_room" : "whole_unit", method]);
  const ids: string[] = [];
  for (let n = 0; n < rooms; n++) ids.push(await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,$3,$4)", [ORG_ID, unit, `R${n + 1}`, method]));
  return { property, unit, owner, rooms: ids };
}
type Home = Awaited<ReturnType<typeof home>>;
/** Spec-Change: MGT-169 item 9 changed both planners after this migration, and MGT-241 two of its functions: undone first, applied last. */
const scripts = (dir: string) => { const files = ["20261231235855_even_split_by_days.sql", "20261231235905_next_lease_and_short_months.sql", "20261231235920_rate_per_room.sql"]; return (dir === "scripts/rollback" ? files.reverse() : files).map((f) => readFileSync(`${dir}/${f}`, "utf8")).join("\n"); };
type Stay = { start: string; end?: string | null; moved?: string; status?: string; name?: string; room?: string; user?: boolean };
async function lease(at: Home, l: Stay) {
  const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6,'imported',$7,$8,$9,'TWD',1000000)`,
  [ORG_ID, at.property, at.unit, l.room ? null : at.unit, l.room ?? null, l.status ?? (l.moved ? "ended" : "active"), l.start, l.end ?? null, l.moved ?? null]);
  const contact = l.user ? (await many<{ id: string }>("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant LIMIT 1", [ORG_ID, USERS.tenant]))[0].id
    : await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,$2,true)", [ORG_ID, l.name ?? "Synthetic tenant"]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, contact]);
  return id;
}
/** The usual pair: one tenant leaves on the day, the next one moves in on the other. */
async function change(left: string, next: string, both = false, user = false) {
  const at = await home();
  const old = await lease(at, { start: "2025-12-01", end: left, moved: left, status: both ? "active" : "ended", name: "Synthetic Former", user });
  return { at, old, next: await lease(at, { start: next, end: "2028-11-30", name: "Synthetic Following" }) };
}
const input = (at: Home, [periodStart, periodEnd]: Period, billTotalMajor: number, sourceRunId?: string) =>
  ({ unitId: at.unit, periodStart, periodEnd, rateMajor: 5, totalKwh: null, billTotalMajor, overrideReason: "", readings: [], ...(sourceRunId ? { sourceRunId } : {}) });
const work = (at: Home, period: Period, bill: number, source?: string, kwh?: number[]) =>
  prepareUtilityRun(admin, { ...input(at, period, bill, source), ...(kwh ? { readings: at.rooms.map((spaceId, n) => ({ spaceId, kwh: kwh[n] })) } : {}) });
async function register(at: Home, period: Period, bill: number, source?: string, kwh?: number[]) {
  const { runId } = await work(at, period, bill, source, kwh);
  await confirmUtilityRun(admin, runId);
  return runId;
}
/** Each line of the run: [lease or "owner", days, dollars], the tenant's days beside it. */
async function shares(runId: string) {
  const rows = await many<{ who: string; days: number; amount: string }>(`SELECT CASE WHEN bearer='owner' THEN 'owner' ELSE lease_id::text END AS who, days_occupied AS days, amount_minor::text AS amount
    FROM utility_allocation_lines WHERE run_id=$1 ORDER BY room_id, bearer, explanation->>'from' NULLS LAST`, [runId]);
  return rows.map((r) => [r.who, Number(r.days), Number(r.amount) / 100]);
}
const remainder = async (runId: string) => Number((await many<{ m: string }>("SELECT coalesce(inputs->>'remainderMinor','0') AS m FROM utility_allocation_runs WHERE id=$1", [runId]))[0].m) / 100;
type Registration = { id: string; lease_id: string; period_start: string; period_end: string; amount: string; days: string | null; open: boolean };
const registrations = (runId: string) => many<Registration>(`SELECT g.id::text, g.lease_id::text, g.period_start::text, g.period_end::text, g.amount_minor::text AS amount, g.calculation->>'days' AS days,
    NOT EXISTS (SELECT 1 FROM app.j32_electricity_withdrawals w WHERE w.registration_id=g.id) AS open
  FROM app.j32_electricity_registrations g WHERE g.run_id=$1 ORDER BY g.period_start, g.registered_at`, [runId]);
const open = async (runId: string) => (await registrations(runId)).filter((g) => g.open).map((g) => [g.lease_id, g.period_start, g.period_end, Number(g.amount) / 100, g.days]);
/** Electricity on the bills of a lease, after corrections: its lines and their sum. */
async function billed(leaseId: string) {
  const rows = await many<{ description: string; amount: string }>(`SELECT il.description, il.amount_minor::text AS amount FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id
    WHERE i.lease_id=$1 AND i.status<>'void' AND (il.allocation_line_id IS NOT NULL OR il.charge_type='utility' OR il.description LIKE '%電費%') ORDER BY i.created_at, il.line_no`, [leaseId]);
  return { texts: rows.map((r) => r.description), total: rows.reduce((sum, r) => sum + Number(r.amount), 0) / 100 };
}
async function call<T>(name: string, args: unknown[], commit = true) {
  const c = await h.begin("admin");
  try { const result = await h.call(c, name, args); if (commit) await c.query("COMMIT"); return result as unknown as T; } finally { await h.close(c); }
}
type Row = { leaseId: string; state: string; reason: string | null; digest: string | null; parts: { kind: string; state: string; amountMinor: string | null; sourceId: string | null }[] };
async function planned(leaseId: string, month = JANUARY) {
  const p = await call<{ status: string; rows: Row[] }>("j32_full_bill_preview", [month], false);
  assert.equal(p.status, "ready");
  return p.rows.find((r) => r.leaseId === leaseId);
}
async function issue(leaseId: string, month = JANUARY) {
  const row = await planned(leaseId, month);
  assert.equal(row?.state, "ready", JSON.stringify(row));
  const done = await call<{ status: string; invoiceId: string }>("j32_full_bill_issue", [randomUUID(), leaseId, month, row!.digest]);
  assert.equal(done.status, "created", JSON.stringify(done));
  return done.invoiceId;
}
type Settlement = { postLeaseElectricity: { registrationId: string; state: string; amountMinor: string; byHand: boolean }[]; draft: { snapshot: { lines: { note: string; amountMinor: string }[] } } };
const settlement = (leaseId: string) => call<Settlement>("b011_view", ["staff", leaseId], false);
/** 退租結算 of a tenant who left: its electricity, taken with one press, and sent. */
async function settle(leaseId: string, registrationId: string, amount: number) {
  const opened = await call<{ settlementId: string; revision: number }>("b011_open", [randomUUID(), leaseId, null]);
  assert.deepEqual((await settlement(leaseId)).postLeaseElectricity.map((p) => [p.registrationId, p.state, p.amountMinor, p.byHand]), [[registrationId, "unbilled", String(amount * 100), false]]);
  const added = await call<{ status: string; revision: number }>("b011_edit_draft", [randomUUID(), leaseId, opened.settlementId, opened.revision, "add_electricity", registrationId, null, null, null, null, null]);
  assert.equal(added.status, "saved", JSON.stringify(added));
  const [line] = (await settlement(leaseId)).draft.snapshot.lines;
  assert.equal(line.amountMinor, String(amount * 100));
  const sent = await call<{ status: string }>("b011_send", [randomUUID(), leaseId, opened.settlementId, added.revision, "0", String(amount * 100), 1, "0"]);
  assert.equal(sent.status, "saved", JSON.stringify(sent));
  return line.note;
}
const sign = (leaseId: string) => h.db.query("UPDATE leases SET status='active' WHERE id=$1", [leaseId]);
/** Everything a refused correction must leave alone. */
const written = async (runId: string) => JSON.stringify([await shares(runId), await registrations(runId), await many("SELECT status::text, inputs, total_amount_minor::text FROM utility_allocation_runs WHERE id=$1", [runId])]);
const consent = buildStoredConsent("signup");
const tenant = (leaseId: string): Session => ({ userId: USERS.tenant, sessionId: h.sessions.tenant, email: "tenant@example.invalid", name: "Synthetic", kind: "tenant", role: null,
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId, consent });

test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
    liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
});
test.after(async () => { await h?.cleanup(); });

test("E6: the next lease isn't signed: its days are 屋主負擔, the former part is one press; settled, then signed, 更正 adds the next part once", async () => {
  await fullBill(true);
  const { at, changing: [old], staying } = await building(4, [{ from: "2026-11-01", to: "2026-11-15" }], NOV);
  const next = await lease(at, { room: at.rooms[0], start: "2026-11-16", status: "pending_signature" });
  const runId = await register(at, NOV, 12000), former = (await registrations(runId)).find((g) => g.lease_id === old)!;
  const owner = async () => (await shares(runId)).filter((l) => l[0] === "owner").reduce((sum, l) => sum + Number(l[2]), 0) + await remainder(runId);
  assert.deepEqual((await open(runId)).filter((g) => !staying.includes(String(g[0]))), [[old, "2026-11-01", "2026-11-15", 1500, "15"]]);
  assert.equal(await owner(), 4500);
  await settle(old, former.id, 1500);
  await sign(next);
  await register(at, NOV, 12000, runId);
  assert.deepEqual((await open(runId)).filter((g) => !staying.includes(String(g[0]))), [[old, "2026-11-01", "2026-11-15", 1500, "15"], [next, "2026-11-16", "2026-11-30", 1500, "15"]]);
  assert.equal((await registrations(runId)).find((g) => g.lease_id === old)!.id, former.id, "the settled part is the same registration");
  assert.equal(await owner(), 3000);
  await issue(next);
  assert.equal((await billed(next)).total, 1500);
  assert.equal((await planned(next, "2027-02-01"))!.parts.filter((p) => p.kind === "electricity" && p.state === "ready").length, 0, "once");
  assert.deepEqual(await billed(old), { texts: [], total: 0 });
});

test("S18: the other rooms are billed already, then the next lease is signed: 更正 is accepted, with 平均分攤 and with own meters", async () => {
  await fullBill(true);
  for (const [method, bill, kwh, day, start, before, after] of [["even", 12000, undefined, "2026-11-15", "2026-11-16", [1500], [1500, 1500]], ["by_reading", 3200, [240, 300, 20, 0], "2026-11-25", "2026-11-26", [1200], [1000, 200]]] as const) {
    const at = await home(4, method), old = await lease(at, { room: at.rooms[0], start: "2025-12-01", end: day, moved: day });
    const others = [await lease(at, { room: at.rooms[1], start: "2025-12-01" }), await lease(at, { room: at.rooms[2], start: "2025-12-01" })];
    const next = await lease(at, { room: at.rooms[0], start, status: "pending_signature" });
    const runId = await register(at, NOV, bill, undefined, kwh && [...kwh]);
    const amounts = async () => (await open(runId)).filter((g) => g[0] === old || g[0] === next).sort((a, b) => Number(b[0] === old) - Number(a[0] === old)).map((g) => g[3]);
    assert.deepEqual(await amounts(), before, method);
    for (const id of others) await issue(id, "2026-12-01");
    const billedBefore = await Promise.all(others.map(billed));
    await sign(next);
    await register(at, NOV, bill, runId, kwh && [...kwh]);
    assert.deepEqual(await amounts(), after, method);
    assert.deepEqual(await Promise.all(others.map(billed)), billedBefore, method);
  }
});

for (const payer of ["company", "owner"] as const) for (const issuedFirst of [false, true])
  test(`the former part is settled, ${issuedFirst ? "the owner's report is issued, " : ""}then a next lease is signed from 11/21: 更正 gives it 1,000, the owner gets it once (${payer} pays 台電)`, async (t) => {
    await fullBill(true);
    const { at, changing: [old], staying } = await building(4, [{ from: "2026-11-01", to: "2026-11-15" }], NOV, false, payer);
    const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,percent_bp,currency) VALUES($1,'Synthetic fee','management_fee','percent',0,'TWD')", [ORG_ID]);
    await h.db.query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, at.owner, rule]);
    const runId = await register(at, NOV, 12000), former = (await registrations(runId)).find((g) => g.lease_id === old)!;
    const owner = async () => (await shares(runId)).filter((l) => l[0] === "owner").reduce((sum, l) => sum + Number(l[2]), 0) + await remainder(runId);
    assert.equal(await owner(), 4500);
    await settle(old, former.id, 1500);
    const sent = () => many("SELECT to_jsonb(x) AS row FROM app.deposit_settlement_lines x WHERE lease_id=$1 ORDER BY id", [old]);
    const costs = () => many("SELECT description, amount_minor::text, incurred_on::text, report_month::text, status::text FROM expenses WHERE property_id=$1 ORDER BY id", [at.property]);
    const report = () => many("SELECT to_jsonb(s) AS row FROM owner_statements s WHERE owner_contact_id=$1 ORDER BY period_start", [at.owner]);
    const calculated = (month: string) => tx(admin.userId, (client) => calculateStatement(client, ORG_ID, at.owner, month), { orgId: ORG_ID, environment: "live" });
    const calc = async (month: string) => { const c = await calculated(month);
      return { rent: Number(c.rent) / 100, electricity: Number(c.companyUtility) / 100, expenses: Number(c.expenseTotal) / 100, open: c.expenses.reduce((sum, e) => sum + Number(e.open), 0) / 100, closing: Number(c.closing) / 100 }; };
    if (issuedFirst) await generateStatement(admin, { ownerContactId: at.owner, month: "2026-11", previewFingerprint: (await calculated("2026-11")).fingerprint });
    const before = { settlement: await sent(), costs: await costs(), report: await report(), november: await calc("2026-11"), december: await calc("2026-12") };
    assert.equal(before.report.length, issuedFirst ? 1 : 0);

    const next = await lease(at, { room: at.rooms[0], start: "2026-11-21" });
    await register(at, NOV, 12000, runId);
    const lines = await shares(runId), paid = (who: string) => lines.filter((l) => l[0] === who).reduce((sum, l) => sum + Number(l[2]), 0);
    assert.deepEqual([paid(old), paid(next), staying.reduce((sum, who) => sum + paid(who), 0), await owner()], [1500, 1000, 6000, 3500]);
    assert.equal(lines.reduce((sum, l) => sum + Number(l[2]), 0) + await remainder(runId), 12000, "the sum is the Taipower bill");
    assert.deepEqual({ settlement: await sent(), costs: await costs(), report: await report(), november: await calc("2026-11"), december: await calc("2026-12") }, before, "nothing that was sent, spent or reported changes");

    await issue(next, "2026-12-01");
    const bill = Number((await many<{ v: string }>("SELECT sum(il.amount_minor)::text AS v FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id WHERE i.lease_id=$1", [next]))[0].v) / 100;
    assert.equal((await billed(next)).total, 1000);
    assert.equal((await recordPayment(admin, { leaseId: next, amountMajor: bill, paidOn: "2026-12-24", last5: "12345", reference: "", requestId: randomUUID() })).status, "confirmed");
    const december = await calc("2026-12");
    t.diagnostic(JSON.stringify({ payer, issuedFirst, bill, costs: before.costs, report: before.report, november: before.november, decemberBefore: before.december, december }));
    // Company pays: 台電's 12,000 are November's cost once, not covered there because no money came in, and not in December a second time.
    const nothing = { rent: 0, electricity: 0, expenses: 0, open: 0, closing: 0 };
    assert.deepEqual([bill, before.november, before.december, december], [11000, { ...nothing, open: payer === "company" ? 12000 : 0 }, nothing, { ...nothing, rent: 10000, electricity: 1000, closing: 11000 }]);
    assert.equal(december.electricity - before.december.electricity, 1000, "the owner's credit is in the report of the month it was paid");
    assert.deepEqual(await calc("2026-11"), before.november);
    assert.deepEqual(await report(), before.report);
    assert.deepEqual(await costs(), before.costs);
  });

test("the counter-check: a correction that would change a billed or a deducted part is refused and writes nothing", async () => {
  await fullBill(true);
  const deducted = await change("2026-11-15", "2026-11-16"), one = await register(deducted.at, NOV, 3000);
  await settle(deducted.old, (await registrations(one))[0].id, 1500);
  const billedOnly = await change("2026-11-15", "2026-11-16"), two = await register(billedOnly.at, NOV, 3000);
  await issue(billedOnly.next);
  for (const [c, runId] of [[deducted, one], [billedOnly, two]] as const) {
    const before = await written(runId);
    await assert.rejects(register(c.at, NOV, 3300, runId), flow("errors.utilityBilled"));
    assert.equal(await written(runId), before);
  }
  // The same bill, but the days of the settled part have changed.
  await h.db.query("UPDATE leases SET moved_out_on='2026-11-10', end_date='2026-11-10' WHERE id=$1", [deducted.old]);
  const before = await written(one);
  await assert.rejects(register(deducted.at, NOV, 3000, one), flow("errors.utilityBilled"));
  assert.equal(await written(one), before);
});

for (const bothActive of [false, true]) test(`AC1: the three examples of the story${bothActive ? ", with both leases active" : ""}`, async () => {
  await fullBill(true);
  const a = await change("2026-11-15", "2026-11-16", bothActive), first = await register(a.at, NOV, 3000);
  assert.deepEqual(await shares(first), [[a.old, 15, 1500], [a.next, 15, 1500]]);
  assert.equal(await remainder(first), 0);
  assert.deepEqual(await open(first), [[a.old, "2026-11-01", "2026-11-15", 1500, "15"], [a.next, "2026-11-16", "2026-11-30", 1500, "15"]]);

  const b = await change("2026-11-15", "2026-11-21", bothActive), second = await register(b.at, NOV, 3000);
  assert.deepEqual(await shares(second), [[b.old, 15, 1500], [b.next, 10, 1000], ["owner", 5, 500]]);
  assert.equal(await remainder(second), 0);
  assert.deepEqual(await open(second), [[b.old, "2026-11-01", "2026-11-15", 1500, "15"], [b.next, "2026-11-21", "2026-11-30", 1000, "10"]]);

  const c = await change("2026-11-15", "2026-11-16", bothActive), third = await register(c.at, BOTH, 6000);
  assert.deepEqual(await shares(third), [[c.old, 15, 1475], [c.next, 46, 4524]]);
  assert.equal(await remainder(third), 1);

  // Over two months, with empty days in the second one: 3,934 + 1,180 + 885 + 1 = 6,000.
  const d = await change("2026-12-10", "2026-12-20", bothActive), fourth = await register(d.at, BOTH, 6000);
  assert.deepEqual(await shares(fourth), [[d.old, 40, 3934], [d.next, 12, 1180], ["owner", 9, 885]]);
  assert.equal(await remainder(fourth), 1);
  assert.deepEqual(await open(fourth), [[d.old, "2026-11-01", "2026-12-10", 3934, "40"], [d.next, "2026-12-20", "2026-12-31", 1180, "12"]]);
});

test("AC1: one room's change leaves the other rooms' shares and the room count alone", async () => {
  await fullBill(true);
  const at = await home(4), [one, two, three] = at.rooms;
  const old = await lease(at, { room: one, start: "2025-12-01", end: "2026-11-15", moved: "2026-11-15" }), next = await lease(at, { room: one, start: "2026-11-21" });
  const stays = await lease(at, { room: two, start: "2025-12-01" }), late = await lease(at, { room: three, start: "2026-11-30" });
  const runId = await register(at, NOV, 12000);
  const own = (await shares(runId)).sort();
  assert.deepEqual(own, [[old, 15, 1500], [next, 10, 1000], ["owner", 5, 500], [stays, 30, 3000], [late, 1, 100], ["owner", 29, 2900], ["owner", 0, 3000]].sort());
  assert.equal(own.reduce((sum, r) => sum + Number(r[2]), 0) + await remainder(runId), 12000);
});

test("AC1: tenants' parts and 屋主負擔 add up to the share, whoever lived there", async () => {
  await fullBill(true);
  let seed = 208;
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const day = (n: number) => new Date(Date.UTC(2026, 9, 20 + n)).toISOString().slice(0, 10);
  for (let round = 0; round < 12; round++) {
    const at = await home(), from = random(20), to = from + 14 + random(45), bill = 1 + random(9000);
    const ids: string[] = [];
    let next = random(30);
    for (let n = 0; n <= round % 3; n++) {
      const last = next + 2 + random(20);
      ids.push(await lease(at, { start: day(next), end: day(last), moved: day(last) }));
      next = last + 1 + random(2) * random(9);
    }
    const { runId } = await work(at, [day(from), day(to)], bill), lines = await shares(runId), left = await remainder(runId);
    assert.equal(lines.reduce((sum, r) => sum + Number(r[2]), 0) + left, bill, `round ${round}`);
    if (lines.some((r) => r[0] !== "owner")) assert.equal(lines.reduce((sum, r) => sum + Number(r[1]), 0), to - from + 1, `round ${round}: every day once`);
    for (const [who, days, amount] of lines) if (who !== "owner") { assert.ok(ids.includes(String(who))); assert.equal(amount, Math.floor(bill * Number(days) / (to - from + 1))); }
  }
});

/** Four rooms: room 1 changes tenants, rooms 2 and 3 keep theirs, room 4 is empty. E5 has three rooms and no empty one. */
async function building(rooms: number, parts: { from: string; to: string }[], period: Period, overlap = false, payer: "owner" | "company" = "owner") {
  const at = await home(rooms, "even", payer), changing: string[] = [], staying: string[] = [];
  for (const room of [at.rooms[1], at.rooms[2]]) staying.push(await lease(at, { room, start: "2025-12-01" }));
  for (const [n, part] of parts.entries()) {
    const last = n === parts.length - 1 && part.to === period[1];
    changing.push(await lease(at, { room: at.rooms[0], start: n ? part.from : "2025-12-01", ...(last ? {} : { end: overlap ? "2026-11-16" : part.to, moved: overlap ? "2026-11-16" : part.to }) }));
  }
  return { at, changing, staying };
}
// Worked out from the story alone, by somebody who hadn't seen the code: former and next tenant, the other two tenants together, 屋主負擔.
const CASES: [string, number, number, Period, [string, string, number][], number, number][] = [
  ["E1 no gap", 4, 12000, NOV, [["2026-11-01", "2026-11-15", 1500], ["2026-11-16", "2026-11-30", 1500]], 6000, 3000],
  ["E2 five empty days", 4, 12000, NOV, [["2026-11-01", "2026-11-15", 1500], ["2026-11-21", "2026-11-30", 1000]], 6000, 3500],
  ["E3 no next lease yet", 4, 12000, NOV, [["2026-11-01", "2026-11-15", 1500]], 6000, 4500],
  ["E4 both leases claim 11/16", 4, 12000, NOV, [["2026-11-01", "2026-11-15", 1500], ["2026-11-16", "2026-11-30", 1500]], 6000, 3000],
  ["E5 rounding", 3, 10000, NOV, [["2026-11-01", "2026-11-10", 1111], ["2026-11-11", "2026-11-30", 2222]], 6666, 1],
  ["T1 two months, change in the first", 4, 24000, BOTH, [["2026-11-01", "2026-11-15", 1475], ["2026-11-16", "2026-12-31", 4524]], 12000, 6001],
  ["T2 two months, change in the second", 4, 24000, BOTH, [["2026-11-01", "2026-12-15", 4426], ["2026-12-16", "2026-12-31", 1573]], 12000, 6001],
  ["T3 two months, five empty days", 4, 24000, BOTH, [["2026-11-01", "2026-11-15", 1475], ["2026-11-21", "2026-12-31", 4032]], 12000, 6493],
  ["T4 two months, two changes", 4, 24000, BOTH, [["2026-11-01", "2026-11-15", 1475], ["2026-11-16", "2026-12-15", 2950], ["2026-12-16", "2026-12-31", 1573]], 12000, 6002],
];
for (const [name, rooms, bill, period, parts, others, owner] of CASES) test(`the expected amounts, ${name}`, async () => {
  await fullBill(true);
  const overlap = name.startsWith("E4");
  // E4 can't be entered any more (MGT-202-AC5d); rows saved before that rule can still look like this.
  if (overlap) await h.db.query("ALTER TABLE public.leases DISABLE TRIGGER trg_mgt202_space_guard");
  const { at, changing, staying } = await building(rooms, parts.map(([from, to]) => ({ from, to })), period, overlap)
    .finally(() => overlap ? h.db.query("ALTER TABLE public.leases ENABLE TRIGGER trg_mgt202_space_guard") : undefined);
  const runId = await register(at, period, bill), lines = await shares(runId);
  const paid = (who: string) => lines.filter((l) => l[0] === who).reduce((sum, l) => sum + Number(l[2]), 0);
  assert.deepEqual(changing.map(paid), parts.map((p) => p[2]));
  assert.equal(staying.reduce((sum, who) => sum + paid(who), 0), others);
  assert.equal(paid("owner") + await remainder(runId), owner);
  assert.equal(lines.reduce((sum, l) => sum + Number(l[2]), 0) + await remainder(runId), bill);
  const registered = await open(runId);
  for (const [n, [from, to, amount]] of parts.entries()) assert.deepEqual(registered.filter((g) => g[0] === changing[n]).map((g) => g.slice(1, 4)), [[from, to, amount]]);
});

test("one rounding, at the end: a bill of 1,000, six rooms, 20 of 30 days are 111", async () => {
  await fullBill(true);
  const at = await home(6), late = await lease(at, { room: at.rooms[0], start: "2026-11-11" });
  for (const room of at.rooms.slice(1)) await lease(at, { room, start: "2025-12-01" });
  const { runId } = await work(at, NOV, 1000), lines = await shares(runId);
  assert.deepEqual(lines.filter((l) => l[0] === late || l[0] === "owner"), [[late, 20, 111], ["owner", 10, 55]]);
  assert.equal(await remainder(runId), 4);
});

test("更正 counts the days again: a next lease entered after the registration, a move-out day recorded after it", async () => {
  await fullBill(true);
  const at = await home(), old = await lease(at, { start: "2025-12-01", end: "2026-11-15", moved: "2026-11-15" }), runId = await register(at, NOV, 3000);
  assert.deepEqual(await shares(runId), [[old, 15, 1500], ["owner", 15, 1500]]);
  const next = await lease(at, { start: "2026-11-21" });
  assert.deepEqual(await shares(runId), [[old, 15, 1500], ["owner", 15, 1500]], "nothing changes by itself");
  await register(at, NOV, 3000, runId);
  assert.deepEqual(await shares(runId), [[old, 15, 1500], [next, 10, 1000], ["owner", 5, 500]]);
  assert.deepEqual(await open(runId), [[old, "2026-11-01", "2026-11-15", 1500, "15"], [next, "2026-11-21", "2026-11-30", 1000, "10"]]);

  // Registered for the whole month, then the move-out day comes, and changes twice more.
  const leaving = await home(), tenantOf = await lease(leaving, { start: "2025-12-01" }), month = await register(leaving, NOV, 3000);
  assert.deepEqual(await open(month), [[tenantOf, "2026-11-01", "2026-11-30", 3000, "30"]]);
  for (const [day, days, amount] of [["2026-11-15", 15, 1500], ["2026-11-10", 10, 1000], ["2026-11-20", 20, 2000]] as const) {
    await h.db.query("UPDATE leases SET moved_out_on=$2, end_date=$2, status='ended' WHERE id=$1", [tenantOf, day]);
    await register(leaving, NOV, 3000, month);
    assert.deepEqual(await open(month), [[tenantOf, "2026-11-01", day, amount, String(days)]], day);
  }
});

test("a lease that is cancelled after the registration: its share never moves to another tenant", async () => {
  await fullBill(true);
  for (const [status, ended] of [["terminated", "2026-11-14"], ["cancelled", null]] as const) {
    const c = await change("2026-11-15", "2026-11-16"), runId = await register(c.at, NOV, 3000), before = await open(runId);
    await h.db.query("UPDATE leases SET status=$2::lease_status, terminated_on=$3 WHERE id=$1", [c.next, status, ended]);
    assert.deepEqual(await open(runId), before, `${status}: it stays where it was`);
    assert.deepEqual((await planned(c.old))?.parts.filter((p) => p.kind === "electricity" && p.state === "ready" && p.amountMinor !== "150000") ?? [], []);
    await register(c.at, NOV, 3000, runId);
    assert.deepEqual(await shares(runId), [[c.old, 15, 1500], ["owner", 15, 1500]], `${status}: 更正 gives it to the owner`);
  }
  // A lease that still waits for a signature has no share at all.
  const w = await home(), old = await lease(w, { start: "2025-12-01", end: "2026-11-15", moved: "2026-11-15" });
  await lease(w, { start: "2026-11-16", status: "pending_signature" });
  assert.deepEqual(await shares((await work(w, NOV, 3000)).runId), [[old, 15, 1500], ["owner", 15, 1500]]);
});

test("AC2: the move-out day before, on the edges of, inside and after the bill; the next lease a day later", async () => {
  await fullBill(true);
  for (const [left, next, expected] of [
    ["2026-10-31", "2026-11-01", { next: [30, 3000] }],
    ["2026-10-31", "2026-11-11", { next: [20, 2000], owner: [10, 1000] }],
    ["2026-11-01", "2026-11-02", { old: [1, 100], next: [29, 2900] }],
    ["2026-11-29", "2026-11-30", { old: [29, 2900], next: [1, 100] }],
    ["2026-11-30", "2026-12-01", { old: [30, 3000] }],
    ["2026-12-05", "2026-12-06", { old: [30, 3000] }],
  ] as const) {
    const c = await change(left, next), { runId } = await work(c.at, NOV, 3000);
    const names = { [c.old]: "old", [c.next]: "next", owner: "owner" };
    assert.deepEqual(Object.fromEntries((await shares(runId)).map(([who, days, amount]) => [names[who as string], [days, amount]])), expected, left);
  }
});

test("AC2: a last day that nobody recorded stops the 試算 and stores nothing; an overstay is the old tenant's", async () => {
  await fullBill(true);
  const at = await home(), old = await lease(at, { start: "2025-12-01", end: null, status: "ended" });
  await assert.rejects(work(at, NOV, 3000), flow("errors.leaseEndUnknown"));
  assert.equal((await many("SELECT 1 FROM utility_allocation_runs WHERE unit_id=$1", [at.unit])).length, 0);
  await h.db.query("UPDATE leases SET moved_out_on='2026-11-10' WHERE id=$1", [old]);
  assert.deepEqual(await shares((await work(at, NOV, 3000)).runId), [[old, 10, 1000], ["owner", 20, 2000]]);
  // Past the end date without a move-out day: the stay runs until the next lease starts.
  const over = await home(), stays = await lease(over, { start: "2025-11-01", end: "2026-10-31" }), next = await lease(over, { start: "2026-11-16" });
  assert.deepEqual(await shares((await work(over, NOV, 3000)).runId), [[stays, 15, 1500], [next, 15, 1500]]);
});

for (const [method, name] of [["by_reading", "own meter"], ["even", "平均分攤"]] as const) {
  test(`AC8, AC3, ${name}: 分攤結果 says when no move-out day is recorded, and only then`, async () => {
    await fullBill(true);
    const rooms = async (end: string, moved?: string) => {
      const at = await home(1, method), room = at.rooms[0];
      // A day that reaches into the next lease can't be entered any more (MGT-202-AC5d); rows saved before that rule can.
      await h.db.query("ALTER TABLE public.leases DISABLE TRIGGER trg_mgt202_space_guard");
      try {
        const old = await lease(at, { room, start: "2025-12-01", end, name: "Synthetic Former", status: "active" });
        await lease(at, { room, start: "2026-11-21", name: "Synthetic Following" });
        if (moved) await h.db.query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [old, moved]);
        return { at, old };
      } finally { await h.db.query("ALTER TABLE public.leases ENABLE TRIGGER trg_mgt202_space_guard"); }
    };
    const result = async (at: Home) => (await utilityRunDetail(admin, (await work(at, NOV, 1200, undefined, method === "even" ? undefined : [240])).runId))!.lines
      .filter((l) => l.bearer === "tenant").map((l) => [l.tenant, l.part?.from, l.part?.to, l.part?.days, Number(l.amount) / 100, l.noMoveOut ?? false]);
    const former = (to: string, days: number, amount: number, said: boolean) => ["Synthetic Former", "2026-11-01", to, days, amount, said];
    const following = (amount: number) => ["Synthetic Following", "2026-11-21", "2026-11-30", 10, amount, false];
    // S12: over by its dates on 11/15, nothing recorded.
    const { at, old } = await rooms("2026-11-15");
    assert.deepEqual(await result(at), [former("2026-11-20", 20, 800, true), following(400)]);
    // It locks nothing.
    const registered = await register(at, NOV, 1200, undefined, method === "even" ? undefined : [240]);
    assert.deepEqual((await utilityRunDetail(admin, registered))!.lines.filter((l) => l.noMoveOut).length, 1);
    if (method === "by_reading") assert.deepEqual((await open(registered)).map(([, from, to]) => [from, to]), [NOV, NOV], "an own meter is registered with the bill's period");
    // Recorded later: the sentence goes, and 更正 counts 15 days.
    await h.db.query("UPDATE leases SET moved_out_on='2026-11-15',status='ended' WHERE id=$1", [old]);
    assert.deepEqual((await utilityRunDetail(admin, registered))!.lines.filter((l) => l.noMoveOut).length, 0);
    const early = await rooms("2026-11-15", "2026-11-15");
    assert.deepEqual(await result(early.at), [former("2026-11-15", 15, method === "even" ? 600 : 720, false), following(method === "even" ? 400 : 480)]);
    // Recorded for 11/25, after the next lease begins: the last day is 11/20 all the same, and the sentence would be untrue.
    const late = await rooms("2026-11-15", "2026-11-25");
    assert.deepEqual(await result(late.at), [former("2026-11-20", 20, 800, false), following(400)]);
    // Announced and not confirmed yet.
    const told = await rooms("2026-11-15");
    await h.db.query("BEGIN");
    await h.db.query("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [ORG_ID, told.old]);
    await h.db.query("INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,notice_on,recorder_user_id) VALUES($1,$2,1,'active','2026-11-25','staff','2026-11-01',$3)", [ORG_ID, told.old, USERS.admin]);
    await h.db.query("COMMIT");
    assert.deepEqual(await result(told.at), [former("2026-11-20", 20, 800, false), following(400)]);
  });
}

test("two tenants on one lease have one part", async () => {
  await fullBill(true);
  const c = await change("2026-11-15", "2026-11-16");
  const second = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic second',true)", [ORG_ID]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, c.next, second]);
  assert.deepEqual(await open(await register(c.at, NOV, 3000)), [[c.old, "2026-11-01", "2026-11-15", 1500, "15"], [c.next, "2026-11-16", "2026-11-30", 1500, "15"]]);
});

test("AC3: 分攤結果 has one line per part, and one tenant for the whole bill reads as before", async () => {
  await fullBill(true);
  const at = await home(), old = await lease(at, { start: "2025-12-01", end: "2026-11-10", moved: "2026-11-10", name: "Synthetic Former" });
  await lease(at, { start: "2026-11-16", end: "2026-11-25", moved: "2026-11-25", name: "Synthetic Middle" });
  const { runId } = await work(at, NOV, 3000), detail = await utilityRunDetail(admin, runId);
  assert.deepEqual(detail?.lines.map((l) => [l.bearer, l.tenant, l.amount, l.part, l.empty]), [
    ["tenant", "Synthetic Former", "100000", { from: "2026-11-01", to: "2026-11-10", days: 10 }, undefined],
    ["tenant", "Synthetic Middle", "100000", { from: "2026-11-16", to: "2026-11-25", days: 10 }, undefined],
    ["owner", null, "100000", undefined, [{ from: "2026-11-11", to: "2026-11-15", days: 5, amountMinor: 50000 }, { from: "2026-11-26", to: "2026-11-30", days: 5, amountMinor: 50000 }]],
  ]);
  assert.equal(detail?.lines[0].lease_id, old);
  const alone = await home(); await lease(alone, { start: "2025-12-01" });
  const whole = await utilityRunDetail(admin, (await work(alone, NOV, 3000)).runId);
  assert.deepEqual(whole?.lines.map((l) => [l.bearer, l.amount, "part" in l, "empty" in l]), [["tenant", "300000", false, false]]);
});

test("AC4: with complete bills each tenant's bill has their own days, once, and nothing of the other", async () => {
  await fullBill(true);
  const c = await change("2026-11-15", "2026-11-16", true, true), runId = await register(c.at, NOV, 3000);
  const [oldPart, nextPart] = await registrations(runId);
  const next = (await planned(c.next))!;
  assert.deepEqual(next.parts.filter((p) => p.kind === "electricity").map((p) => [p.state, p.amountMinor, p.sourceId]), [["ready", "150000", nextPart.id]], JSON.stringify(next));
  const invoice = await issue(c.next);
  assert.deepEqual(await billed(c.next), { texts: ["電費（平均分攤，11/16 至 11/30，共 15 天）"], total: 1500 });
  const proof = await many<{ same: boolean }>(`SELECT il.description=al.posted_description AND t.description=al.posted_description AS same FROM utility_allocation_lines al
    JOIN invoice_lines il ON il.id=al.posted_invoice_line_id JOIN ledger_transactions t ON t.id=al.posted_ledger_transaction_id WHERE al.run_id=$1 AND il.invoice_id=$2`, [runId, invoice]);
  assert.deepEqual(proof, [{ same: true }]);
  assert.equal((await planned(c.next, "2027-02-01"))!.parts.filter((p) => p.kind === "electricity" && p.state === "ready").length, 0, "not twice");
  // The former tenant's part is untouched and isn't on anybody's bill.
  assert.deepEqual((await registrations(runId)).map((g) => [g.id, g.open]), [[oldPart.id, true], [nextPart.id, true]]);
  assert.deepEqual(await billed(c.old), { texts: [], total: 0 });

  // A tenant of the whole bill keeps today's text.
  const at = await home(), alone = await lease(at, { start: "2025-12-01" });
  await register(at, NOV, 3000); await issue(alone);
  assert.deepEqual(await billed(alone), { texts: ["電費"], total: 3000 });
});

test("AC4: the tenant reads their own days, and never the other tenant", async () => {
  await fullBill(true);
  const at = await home();
  await lease(at, { start: "2025-12-01", end: "2026-11-15", moved: "2026-11-15", name: "Synthetic Former" });
  const mine = await lease(at, { start: "2026-11-16", user: true });
  await register(at, NOV, 3000); await issue(mine);
  // The 3.0 page (its English: tenant-several-months.test.tsx), then the one outside it.
  await h.db.query("INSERT INTO platform_settings(key,value) VALUES('tenant_payment_history',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [ORG_ID]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"tenant_payment_history\":true}' WHERE id=$1", [ORG_ID]);
  await h.db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [USERS.tenant, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const text = "電費（平均分攤，11/16 至 11/30，共 15 天）", page = await tenantPayView(tenant(mine), mine);
  assert.equal(page.state, "ready", JSON.stringify(page));
  assert.deepEqual(page.state === "ready" && page.detail?.rows.filter((row) => row.key === "utility").map((row) => [row.amountMinor, row.text]), [[150000, text]]);
  const older = await tenantLeaseMoney(tenant(mine), mine);
  assert.deepEqual(older?.utilityLines.map((l) => [Number(l.amount), l.description]), [[150000, text]]);
  assert.doesNotMatch(JSON.stringify([page, older]), /Synthetic Former|11\/15|11\/1 |2026-11-15/);
});

test("AC5: the part of the tenant who left goes to 退租結算 with its own days and amount; the next tenant is still billed", async () => {
  await fullBill(true);
  const c = await change("2026-11-15", "2026-11-16"), runId = await register(c.at, NOV, 3000), [part] = await registrations(runId);
  assert.equal(await registeredElectricityGoesTo(admin, runId), "both");
  assert.match(await settle(c.old, part.id, 1500), /^11\/1–11\/15/);
  assert.deepEqual((await planned(c.next))!.parts.filter((p) => p.kind === "electricity").map((p) => [p.state, p.amountMinor]), [["ready", "150000"]]);
  await issue(c.next);
  assert.equal((await billed(c.next)).total, 1500);
  // Deducted and billed: a correction with another bill is refused and writes nothing.
  const before = await written(runId);
  await assert.rejects(work(c.at, NOV, 3300, runId), (e) => e instanceof FlowError);
  assert.equal(await written(runId), before);
});

test("a correction replaces both parts and charges nothing twice, with complete bills on and off", async () => {
  await fullBill(true);
  const on = await change("2026-11-15", "2026-11-16"), runId = await register(on.at, NOV, 3000);
  await register(on.at, NOV, 3600, runId);
  assert.deepEqual(await open(runId), [[on.old, "2026-11-01", "2026-11-15", 1800, "15"], [on.next, "2026-11-16", "2026-11-30", 1800, "15"]]);
  // Other days, the same amount for one of them: that part is registered again too.
  await h.db.query("UPDATE leases SET moved_out_on='2026-11-10', end_date='2026-11-10' WHERE id=$1", [on.old]);
  await register(on.at, NOV, 3600, runId);
  assert.deepEqual(await open(runId), [[on.old, "2026-11-01", "2026-11-10", 1200, "10"], [on.next, "2026-11-16", "2026-11-30", 1800, "15"]]);
  const before = (await registrations(runId)).length;
  await register(on.at, NOV, 3600, runId);
  assert.equal((await registrations(runId)).length, before, "the same figures again write nothing");
  await issue(on.next);
  assert.equal((await billed(on.next)).total, 1800);

  await fullBill(false);
  const off = await change("2026-11-15", "2026-11-21"), posted = await register(off.at, NOV, 3000);
  assert.deepEqual([await billed(off.old), await billed(off.next)], [{ texts: ["電費（平均分攤，11/1 至 11/15，共 15 天）"], total: 1500 }, { texts: ["電費（平均分攤，11/21 至 11/30，共 10 天）"], total: 1000 }]);
  await register(off.at, NOV, 3600, posted);
  assert.deepEqual([(await billed(off.old)).total, (await billed(off.next)).total], [1800, 1200]);
  assert.deepEqual(await shares(posted), [[off.old, 15, 1800], [off.next, 10, 1200], ["owner", 5, 600]]);
  await voidUtilityRun(admin, posted, "Synthetic");
  assert.deepEqual([(await billed(off.old)).total, (await billed(off.next)).total], [0, 0]);
});

test("AC6: a registration from before keeps its split when it is corrected; a 試算 from before is worked out again", async () => {
  // As the app wrote it before: the share on the lease that started last, no days of its own.
  const before = (runId: string) => h.db.query(`WITH run AS (UPDATE utility_allocation_runs SET inputs=inputs-'evenByDays' WHERE id=$1)
    UPDATE utility_allocation_lines SET explanation=explanation-'from'-'to' WHERE run_id=$1`, [runId]);
  await fullBill(true);
  const at = await home(), only = await lease(at, { start: "2025-12-01" }), { runId } = await work(at, NOV, 3000);
  await before(runId);
  await assert.rejects(confirmUtilityRun(admin, runId), flow("errors.utilityStale"));
  assert.equal(await register(at, NOV, 3000), runId, "a new 試算 takes its place");
  await fullBill(false); await fullBill(true);

  const kept = await home(), moved = await lease(kept, { start: "2025-12-01" }), registered = await register(kept, DEC, 3000);
  await before(registered);
  await h.db.query("ALTER TABLE app.j32_electricity_registrations DISABLE TRIGGER USER");
  await h.db.query("UPDATE app.j32_electricity_registrations SET calculation=calculation-'days' WHERE run_id=$1", [registered]);
  await h.db.query("ALTER TABLE app.j32_electricity_registrations ENABLE TRIGGER USER");
  assert.deepEqual((await planned(moved))!.parts.filter((p) => p.kind === "electricity").map((p) => p.state), ["ready"], "it is billed as before");
  await h.db.query("UPDATE leases SET start_date='2026-12-20' WHERE id=$1", [moved]);
  await register(kept, DEC, 3600, registered);
  assert.deepEqual((await shares(registered)).map((r) => [r[0], r[2]]), [[moved, 3600]]);
  assert.deepEqual(await open(registered), [[moved, "2026-12-01", "2026-12-31", 3600, null]]);
  assert.ok(only);
});

test("other companies: no part of theirs, and none for them to read", async () => {
  await fullBill(true);
  const c = await change("2026-11-15", "2026-11-16"), runId = await register(c.at, NOV, 3000);
  const other = { ...admin, userId: USERS.coastAdmin, sessionId: h.sessions.coastAdmin, orgId: ORG2_ID, liveOrgId: ORG2_ID } as Session;
  assert.equal(await utilityRunDetail(other, runId), null);
  await assert.rejects(confirmUtilityRun(other, runId), (e) => e instanceof FlowError);
  await assert.rejects(prepareUtilityRun(other, input(c.at, NOV, 3000)), (e) => e instanceof FlowError);
  assert.deepEqual(await many("SELECT 1 FROM app.j32_electricity_registrations WHERE org_id=$1 AND lease_id=ANY($2::uuid[])", [ORG2_ID, [c.old, c.next]]), []);
});

test("both planners name the same parts of the same leases", async (t) => {
  await fullBill(true);
  const c = await change("2026-11-15", "2026-11-16", true); await register(c.at, NOV, 3000);
  await h.db.query("SELECT set_config('request.jwt.claim.role','service_role',false)");
  t.after(() => h.db.query("SELECT set_config('request.jwt.claim.role','',false)"));
  for (const id of [c.old, c.next]) {
    const [{ one }] = await many<{ one: unknown }>("SELECT app.j32_full_bill_plan($1,$2,$3::date,'2026-12-24'::date) AS one", [ORG_ID, id, JANUARY]);
    const all = await many<Record<string, unknown>>("SELECT to_jsonb(p) AS row FROM app.j32_full_bill_plans($1,ARRAY[$2::uuid],$3::date,'2026-12-24'::date) p", [ORG_ID, id, JANUARY]);
    assert.ok(JSON.stringify(all).includes(JSON.stringify((one as { parts: unknown }).parts)), JSON.stringify([one, all]));
  }
});

test("a registration without stored days has nothing to compare: neither planner asks for its days, and it is billed as registered", async () => {
  await fullBill(true);
  const c = await change("2026-11-15", "2026-11-16", true), runId = await register(c.at, NOV, 3000);
  // Without a role app.electricity_stays refuses to answer, so a plan that comes back never asked it.
  await h.db.query("SELECT set_config('request.jwt.claim.role','',false)");
  const both = [["app.j32_full_bill_plan($1,$2::uuid,$3::date,'2026-12-24'::date)", "one lease"], ["(SELECT p.plan FROM app.j32_full_bill_plans($1,ARRAY[$2::uuid],$3::date,'2026-12-24'::date) p)", "all leases"]] as const;
  const electricity = async (call: string) => (await many<{ plan: { parts: { kind: string; state: string; amountMinor: string | null; reasonCode: string | null }[] } }>(`SELECT ${call} AS plan`, [ORG_ID, c.next, JANUARY]))[0]
    .plan.parts.filter((p) => p.kind === "electricity").map((p) => [p.state, p.amountMinor, p.reasonCode]);
  for (const [call, name] of both) await assert.rejects(electricity(call), /Electricity stays unavailable/, `${name}: with stored days they are asked for`);
  await h.db.query("UPDATE utility_allocation_lines SET days_occupied=NULL WHERE run_id=$1", [runId]);
  for (const [call, name] of both) assert.deepEqual(await electricity(call), [["ready", "150000", null]], name);
});

/** As right after an import: many leases with registered electricity, and no statistics yet. */
async function seed(count: number) {
  const at = await home();
  await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) SELECT $1,$2,'S'||n,'whole_unit','even' FROM generate_series(1,$3::int) n", [ORG_ID, at.property, count]);
  const of = "FROM leases l WHERE l.org_id=$1 AND l.property_id=$2";
  await h.db.query("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) SELECT org_id,property_id,id,id,'active','imported','2026-11-16','TWD',1000000 FROM units WHERE org_id=$1 AND property_id=$2 AND label LIKE 'S%'", [ORG_ID, at.property]);
  await h.db.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT l.org_id,l.id,(SELECT id FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant LIMIT 1),'primary' ${of}`, [ORG_ID, at.property, USERS.tenant]);
  await h.db.query(`INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit) SELECT l.org_id,l.property_id,l.unit_id,'electricity','tenant','even','fixed_rate',500 ${of}`, [ORG_ID, at.property]);
  await h.db.query("INSERT INTO utility_bills(org_id,meter_id,period_start,period_end,currency,total_usage,total_amount_minor) SELECT org_id,id,'2026-11-01','2026-11-30','TWD',600,300000 FROM meters WHERE org_id=$1 AND property_id=$2", [ORG_ID, at.property]);
  await h.db.query(`INSERT INTO utility_allocation_runs(org_id,meter_id,unit_id,utility_bill_id,period_start,period_end,split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by,approved_at)
    SELECT b.org_id,b.meter_id,m.unit_id,b.id,b.period_start,b.period_end,'even','fixed_rate','TWD',600,500,300000,'approved',$3,now() FROM utility_bills b JOIN meters m ON m.id=b.meter_id WHERE m.org_id=$1 AND m.property_id=$2`, [ORG_ID, at.property, USERS.admin]);
  await h.db.query(`INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,share_ratio,allocated_usage,amount_minor,bearer,days_occupied,explanation)
    SELECT r.org_id,r.id,l.id,1,0,150000,'tenant',15,'{"method":"even","from":"2026-11-16","to":"2026-11-30"}' FROM utility_allocation_runs r JOIN leases l ON l.unit_id=r.unit_id WHERE l.org_id=$1 AND l.property_id=$2`, [ORG_ID, at.property]);
  await h.db.query(`INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,period_start,period_end,amount_minor,currency,calculation,registered_by)
    SELECT al.org_id,al.lease_id,al.run_id,al.id,'2026-11-16','2026-11-30',150000,'TWD','{"kwh":"0","method":"even","shared":true,"days":15}',$3 FROM utility_allocation_lines al JOIN leases l ON l.id=al.lease_id WHERE l.org_id=$1 AND l.property_id=$2`, [ORG_ID, at.property, USERS.admin]);
  return at.property;
}

test("rows read for one lease don't grow with the company, for the planner and for one bill", async (t) => {
  await fullBill(true);
  const c = await change("2026-11-15", "2026-11-16", true); await register(c.at, NOV, 3000);
  const all = await home(), whole = await lease(all, { start: "2025-12-01" }); await register(all, NOV, 3000);
  const measure = async (who: string) => {
    const wanted = (await planned(who))!.digest, result: Record<string, { rows: number; ms: number; tables: [string, number][] }> = {};
    for (const [name, args] of [["plans", null], ["issue", [randomUUID(), who, JANUARY, wanted]]] as const) {
      // The planner is private: only the owner of the database may call it on its own.
      const client = args ? await h.begin("admin") : h.db;
      if (!args) await client.query("BEGIN; SELECT set_config('request.jwt.claim.role','service_role',true)");
      try {
        await client.query("SET LOCAL jit=off"); // As on staging.
        const read = async () => new Map((await client.query("SELECT relname::text AS t, coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0) AS v FROM pg_stat_xact_all_tables WHERE schemaname IN ('public','app')")).rows.map((r) => [r.t as string, Number(r.v)]));
        const before = await read(), start = performance.now();
        if (args) assert.equal((await h.call(client, "j32_full_bill_issue", [...args])).status, "created");
        else assert.equal((await client.query("SELECT * FROM app.j32_full_bill_plans($1,ARRAY[$2::uuid],$3::date,'2026-12-24'::date)", [ORG_ID, who, JANUARY])).rowCount, 1);
        const ms = Math.round(performance.now() - start);
        const tables = [...await read()].map(([table, v]) => [table, v - (before.get(table) ?? 0)] as [string, number]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
        result[name] = { rows: tables.reduce((sum, [, v]) => sum + v, 0), ms, tables };
      } finally { if (args) await h.close(client); else await client.query("ROLLBACK"); }
    }
    return result;
  };
  /** Every lease of the company at once, as the page asks. */
  const page = async () => {
    const ids = (await many<{ id: string }>("SELECT id::text FROM leases WHERE org_id=$1 AND status='active'", [ORG_ID])).map((r) => r.id);
    await h.db.query("BEGIN; SET LOCAL jit=off; SELECT set_config('request.jwt.claim.role','service_role',true)");
    try { const start = performance.now(); await h.db.query("SELECT * FROM app.j32_full_bill_plans($1,$2::uuid[],$3::date,'2026-12-24'::date)", [ORG_ID, ids, JANUARY]); return [ids.length, Math.round(performance.now() - start)]; } finally { await h.db.query("ROLLBACK"); }
  };
  // Rows are compared with statistics: without them PostgreSQL chooses anew from run to run, and may read a small table once for each row.
  const analyze = () => h.db.query("ANALYZE");
  /** Leases of another company: the table is one for all of them. */
  const elsewhere = async (count: number) => {
    const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG2_ID, `Synthetic ${randomUUID()}`]);
    await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) SELECT $1,$2,'S'||n,'whole_unit','even' FROM generate_series(1,$3::int) n", [ORG2_ID, property, count]);
    await h.db.query("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) SELECT org_id,property_id,id,id,'active','imported','2026-11-16','TWD',1000000 FROM units WHERE org_id=$1 AND property_id=$2", [ORG2_ID, property]);
  };
  await seed(60); await analyze(); const small = await measure(c.next), smallWhole = await measure(whole);
  await seed(600); const pages: Record<string, number[]> = { fresh: await page() }, fresh = await measure(c.next);
  await analyze(); pages.analyzed = await page(); const middle = await measure(whole);
  await elsewhere(3000); await analyze(); const large = await measure(c.next), largeWhole = await measure(whole);
  const script = (dir: string) => h.db.query(scripts(dir));
  await script("scripts/rollback"); let reviewed: Awaited<ReturnType<typeof measure>>;
  try { pages.before = await page(); reviewed = await measure(whole); } finally { await script("supabase/migrations"); }
  t.diagnostic(`pages ${JSON.stringify(pages)}`);
  for (const [name, value] of Object.entries({ small, smallWhole, fresh, middle, large, largeWhole, reviewed })) t.diagnostic(name + JSON.stringify(Object.entries(value).map(([k, v]) => [k, v.rows, v.ms, v.tables.slice(0, 6)])));
  for (const name of ["plans", "issue"]) {
    // The days of the one space are looked up for the registered share, by index. With under about 1,000 leases in the whole table PostgreSQL may
    // read that small table once instead (as it does for app.electricity_stays anywhere); nothing else grows, and past that size nothing does.
    const of = (m: typeof small, wanted: string) => m[name].tables.find(([table]) => table === wanted)?.[1] ?? 0, besides = (m: typeof small) => m[name].rows - of(m, "leases");
    // Whether a stay has a main tenant is looked up for the leases of this space, never in the whole table.
    for (const at of [middle, large, largeWhole]) assert.ok(of(at, "lease_parties") <= of(reviewed, "lease_parties") + 20, `${name}, main tenants: ${JSON.stringify([of(reviewed, "lease_parties"), of(at, "lease_parties")])}`);
    assert.ok(besides(middle) <= reviewed[name].rows * 1.1 + 150 && middle[name].rows - besides(middle) < 1100, `${name}: ${JSON.stringify([reviewed, middle])}`);
    assert.ok(largeWhole[name].rows <= reviewed[name].rows * 1.1 + 150, `${name}: ${JSON.stringify([reviewed, largeWhole])}`);
    assert.ok(large[name].rows <= small[name].rows * 2, `${name}: ${JSON.stringify([small, large])}`);
    for (const at of [fresh, large]) assert.ok(at[name].ms < 2000, name);
  }
  for (const [n, ms] of Object.values(pages)) assert.ok(n > 600 && ms < 5000, JSON.stringify(pages));
});

test("rows read and time for a whole company of 60, 200, 600 and 1,200 leases, with and without this migration", async (t) => {
  await fullBill(true);
  const undo = scripts("scripts/rollback").replace(/^(BEGIN|COMMIT);$/gm, "");
  const properties: string[] = []; let made = 0;
  for (const size of [60, 200, 600, 1200]) {
    properties.push(await seed(size - made)); made = size; await h.db.query("ANALYZE");
    const ids = (await many<{ id: string }>("SELECT id::text FROM leases WHERE property_id=ANY($1::uuid[]) ORDER BY id", [properties])).map((r) => r.id);
    assert.equal(ids.length, size);
    const read = async (wanted: string[], before: boolean) => {
      await h.db.query("BEGIN; SET LOCAL jit=off; SELECT set_config('request.jwt.claim.role','service_role',true)");
      try {
        if (before) await h.db.query(undo);
        const count = async () => Number((await many<{ n: string }>("SELECT coalesce(sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0)),0)::text AS n FROM pg_stat_xact_all_tables WHERE schemaname IN ('public','app')", []))[0].n);
        const from = await count(), start = performance.now();
        const plans = await h.db.query("SELECT * FROM app.j32_full_bill_plans($1,$2::uuid[],$3::date,'2026-12-24'::date)", [ORG_ID, wanted, JANUARY]);
        const ms = Math.round(performance.now() - start);
        assert.ok(plans.rows.length > 0);
        return { bills: plans.rows.length, rows: await count() - from, ms };
      } finally { await h.db.query("ROLLBACK"); }
    };
    t.diagnostic(`${size} leases ${JSON.stringify({ company: await read(ids, false), companyBefore: await read(ids, true), one: await read(ids.slice(0, 1), false), oneBefore: await read(ids.slice(0, 1), true) })}`);
  }
});

test("the undo brings the reviewed functions back; the migration applies again and changes no right", async () => {
  const sql = scripts;
  const texts = () => many<{ proname: string; body: string; rights: string }>(`SELECT proname, md5(prosrc) AS body, concat(proacl, prosecdef, provolatile, proconfig, proowner) AS rights FROM pg_proc
    WHERE pronamespace='app'::regnamespace AND proname IN ('j32_electricity_sync','j32_registration_current','j32_full_bill_plan','j32_full_bill_plans','j32_full_bill_issue','j32_postlease_offerable','j32_other_share_settled','j32_postlease_rows') ORDER BY proname`, []);
  const now = await texts();
  assert.equal(now.length, 8);
  await h.db.query(sql("scripts/rollback"));
  const old = await texts();
  for (const [n, f] of old.entries()) { assert.notEqual(f.body, now[n].body, f.proname); assert.equal(f.rights, now[n].rights, f.proname); }
  await assert.rejects(h.db.query(sql("scripts/rollback")), /differs from the reviewed text/);
  await h.db.query("ROLLBACK");
  await h.db.query(sql("supabase/migrations"));
  assert.deepEqual(await texts(), now);
});
