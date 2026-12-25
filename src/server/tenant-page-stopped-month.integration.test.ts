// MGT-157-AC15 on the page of one tenant and on the 繳款 tab of one lease: a month whose bill was written off after a part had been received shows there
// what 收款 shows, the same amount and the same state. The pages are asked for the same leases and months. The real step 「不再收這筆」 stops the bills. A cloned disposable
// database, synthetic data only, and one captured instant for all pages.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { stopLeaseEndBill, type StopKind } from "./b124-lease-end";
import { moneyMonthBills, type MoneyMonthBill } from "./b3-money-month";
import { tenantOverview } from "./b3-tenant-one";
import { USERS } from "./ids";
import { readMgt180Bills } from "./mgt180-lease-page";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ORG = randomUUID(), NOW = new Date("2026-06-15T04:00:00Z"), LEFT = "2026-06-10";
/** The six months of the page, and the one before them. */
const SHOWN = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"], TOO_OLD = "2025-12";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, admin: Session;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment,feature_flags) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','live','{\"brand_v2\":true,\"brand_v3\":true,\"lease_end_invoices\":true}')", [ORG]);
  for (const key of ["brand_v2", "brand_v3", "lease_end_invoices"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORG]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [ORG, USERS.admin]);
  admin = await decisionSession(db, USERS.admin, "staff", "admin", ORG);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

type Lease = { id: string; property: string };
const person = async () => (await q("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true) RETURNING id::text", [ORG]))[0].id;
async function lease(contact: string): Promise<Lease> {
  const property = (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG, `Synthetic ${randomUUID().slice(0, 8)}`]))[0].id;
  const unit = (await q("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','whole_unit') RETURNING id::text", [ORG, property]))[0].id;
  const id = (await q("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2025-01-01','2099-12-31','TWD',0) RETURNING id::text", [ORG, property, unit]))[0].id;
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG, id, contact]);
  return { id, property };
}
/** A bill of one month, in NT$, and what was received for it. */
async function bill(of: Lease, month: string, amount: number, received = 0, charge = "rent") {
  const id = (await q("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,($5::date+interval '1 month - 1 day')::date,'open') RETURNING id::text", [ORG, of.property, of.id, randomUUID(), `${month}-01`]))[0].id;
  await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,$3::charge_type,'Synthetic',$4::bigint,$4::bigint)", [ORG, id, charge, amount * 100]);
  if (received) {
    const payment = (await q("INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) VALUES($1,$2,$3,'TWD',$4,$5::date,'bank_transfer','confirmed','manager_entry',$6,now()) RETURNING id::text", [ORG, of.property, of.id, received * 100, `${month}-01`, USERS.admin]))[0].id;
    await q("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [ORG, payment, id, received * 100]);
  }
  return id;
}
/** What a sent 退租結算 took from the deposit for the bill, set by hand: deposit-settles-bills.integration.test.ts has the real way. */
async function fromDeposit(invoice: string, amount: number) {
  await q("ALTER TABLE invoices DISABLE TRIGGER USER"); try { await q("UPDATE invoices SET deposit_settled_minor=$2 WHERE id=$1", [invoice, amount * 100]); } finally { await q("ALTER TABLE invoices ENABLE TRIGGER USER"); }
}
const moveOut = (of: Lease) => q("UPDATE leases SET status='ended',moved_out_on=$2::date WHERE id=$1", [of.id, LEFT]);
async function stop(of: Lease, month: string, kind: StopKind, invoice: string) {
  const done = await stopLeaseEndBill(admin, { requestId: randomUUID(), leaseId: of.id, month, kind, reason: "Synthetic", invoiceIds: [invoice] });
  assert.deepEqual(done, { ok: true, status: "stopped", replayed: false }, JSON.stringify(done));
}

type Row = { lease: string; month: string; status: string; total: number; received: number; left: number; due: string; stop: StopKind | null };
type Amounts = { leaseId: string; month: string; status: string; totalMinor: string; confirmedMinor: string; remainingMinor: string; dueDate: string };
const major = (minor: string) => Number(minor) / 100, order = (rows: Row[]) => rows.sort((a, b) => b.month.localeCompare(a.month) || a.lease.localeCompare(b.lease));
const row = (r: Amounts, kind: StopKind | null): Row => ({ lease: r.leaseId, month: r.month, status: r.status, total: major(r.totalMinor), received: major(r.confirmedMinor), left: major(r.remainingMinor), due: r.dueDate, stop: kind });
/** 收款, month by month. It names the stop of every stopped month; the tenant's page only where money had been received. */
async function onMoneyPage(leases: Lease[], on: boolean) {
  const rows: Row[] = [];
  for (const month of SHOWN) {
    const page = await moneyMonthBills(admin, { month }, { leaseEnd: async () => on, now: () => NOW }); assert.ok(page.state === "ready", page.state);
    for (const r of page.rows) if (leases.some(l => l.id === r.leaseId)) rows.push(row(r, r.status === "stopped" && BigInt(r.confirmedMinor) > BigInt(0) ? r.leaseEnd!.stop!.kind : null));
  }
  return order(rows);
}
async function onTenantPage(contact: string, on: boolean) {
  const page = await tenantOverview(admin, contact, { enabled: async () => true, leaseEnd: async () => on, now: () => NOW });
  assert.ok(page.state === "ready" && page.payments?.state === "ready");
  return order(page.payments.months.map(m => row(m, m.stopKind ?? null)));
}
/** 繳款 of one lease against 收款, with the stopped bills that each of them names. The lease page lists the months of any age. */
async function onLeasePage(of: Lease) {
  const page = await readMgt180Bills(admin, of.id, { leaseEnd: async () => true, now: () => NOW }); assert.ok(page.state === "ready", page.state); return page.months;
}
async function leasePageAgrees(of: Lease) {
  const facts = (r: MoneyMonthBill) => ({ ...row(r, r.leaseEnd!.stop?.kind ?? null), currency: r.currency, today: r.propertyToday, counted: r.leaseEnd!.counted, ended: r.leaseEnd!.ended, endDate: r.leaseEnd!.endDate, stopped: r.leaseEnd!.stop });
  const months = await onLeasePage(of), money: MoneyMonthBill[] = [];
  for (const { month } of months) {
    const page = await moneyMonthBills(admin, { month }, { leaseEnd: async () => true, now: () => NOW }); assert.ok(page.state === "ready", page.state);
    money.push(...page.rows.filter(r => r.leaseId === of.id));
  }
  assert.ok(months.length); assert.deepEqual(months.map(facts), money.map(facts), "the lease page says what 收款 says");
}
/** The tenant's page and 收款 agree, and this is what they say. */
async function both(contact: string, leases: Lease[], want: Omit<Row, "due">[]) {
  const tenant = await onTenantPage(contact, true);
  assert.deepEqual(tenant, await onMoneyPage(leases, true), "the tenant's page says what 收款 says");
  assert.deepEqual(tenant, order(want.map(r => ({ ...r, due: `${r.month}-01` }))));
  assert.deepEqual([await onTenantPage(contact, false), await onMoneyPage(leases, false)], [[], []], "without lease_end_invoices an ended lease is on neither, as before");
}

test("written off after a part had been received: the received amount and 「已轉呆帳」; without money, or voided: nothing, as before", async () => {
  const who = await person(), of = await lease(who);
  const part = await bill(of, "2026-05", 9000, 4000), none = await bill(of, "2026-04", 9000), wrong = await bill(of, "2026-03", 9000), old = await bill(of, TOO_OLD, 9000, 4000);
  await moveOut(of);
  await stop(of, "2026-05", "written_off", part); await stop(of, "2026-04", "written_off", none); await stop(of, "2026-03", "void", wrong); await stop(of, TOO_OLD, "written_off", old);
  const nothing = { lease: of.id, status: "stopped", total: 0, received: 0, left: 0, stop: null };
  await both(who, [of], [{ lease: of.id, month: "2026-05", status: "stopped", total: 4000, received: 4000, left: 0, stop: "written_off" }, { ...nothing, month: "2026-04" }, { ...nothing, month: "2026-03" }]);
});

test("a written-off bill and one that is still owed, in one month: what was received for the first is in the row", async () => {
  const who = await person(), of = await lease(who), rent = await bill(of, "2026-05", 9000, 4000); await bill(of, "2026-05", 600, 0, "utility");
  await bill(of, "2026-04", 9000, 9000); const power = await bill(of, "2026-04", 600, 0, "utility");
  await moveOut(of); await stop(of, "2026-05", "written_off", rent); await stop(of, "2026-04", "void", power);
  await both(who, [of], [{ lease: of.id, month: "2026-05", status: "overdue", total: 4600, received: 4000, left: 600, stop: null },
    { lease: of.id, month: "2026-04", status: "paid", total: 9000, received: 9000, left: 0, stop: null }]);
});

test("one tenant with two ended leases: the paid months stay, each lease has its own amounts, and another tenant's are not here", async () => {
  const who = await person(), one = await lease(who), two = await lease(who), other = await person(), foreign = await lease(other);
  await bill(one, "2026-01", 5600, 5600); await bill(one, "2026-02", 5600, 5600);
  const part = await bill(two, "2026-02", 7000, 1000), theirs = await bill(foreign, "2026-02", 8000, 3000);
  for (const l of [one, two, foreign]) await moveOut(l);
  await stop(two, "2026-02", "written_off", part); await stop(foreign, "2026-02", "written_off", theirs);
  const paid = { lease: one.id, status: "paid", total: 5600, received: 5600, left: 0, stop: null };
  await both(who, [one, two], [{ ...paid, month: "2026-01" }, { ...paid, month: "2026-02" }, { lease: two.id, month: "2026-02", status: "stopped", total: 1000, received: 1000, left: 0, stop: "written_off" }]);
  await both(other, [foreign], [{ lease: foreign.id, month: "2026-02", status: "stopped", total: 3000, received: 3000, left: 0, stop: "written_off" }]);
});

test("繳款 of the lease: every month as on 收款, what was received before a write-off and what is no longer collected, however old", async () => {
  const of = await lease(await person()), stops: [string, StopKind, string][] = [];
  stops.push(["2026-05", "written_off", await bill(of, "2026-05", 9000, 4000)], ["2026-04", "written_off", await bill(of, "2026-04", 9000)], ["2026-03", "void", await bill(of, "2026-03", 9000)]);
  stops.push(["2026-02", "written_off", await bill(of, "2026-02", 9000, 4000)]); await bill(of, "2026-02", 600, 0, "utility");
  await bill(of, "2026-01", 5600, 5600); stops.push(["2026-01", "void", await bill(of, "2026-01", 600, 0, "utility")], [TOO_OLD, "written_off", await bill(of, TOO_OLD, 9000, 4000)]);
  await moveOut(of); for (const [month, kind, invoice] of stops) await stop(of, month, kind, invoice);
  await leasePageAgrees(of);
  assert.deepEqual((await onLeasePage(of)).map(r => [r.month, r.status, major(r.totalMinor), major(r.confirmedMinor), major(r.remainingMinor), r.leaseEnd!.stop!.kind, major(r.leaseEnd!.stop!.amountMinor)]), [
    ["2026-05", "stopped", 4000, 4000, 0, "written_off", 5000], ["2026-04", "stopped", 0, 0, 0, "written_off", 9000], ["2026-03", "stopped", 0, 0, 0, "void", 9000],
    ["2026-02", "overdue", 4600, 4000, 600, "written_off", 5000], ["2026-01", "paid", 5600, 5600, 0, "void", 600], [TOO_OLD, "stopped", 4000, 4000, 0, "written_off", 5000]]);
});

test("a part taken from the deposit (MGT-157-AC9) and the rest written off: all three pages the same; the deposit's part is not received", async () => {
  const who = await person(), of = await lease(who);
  const three = await bill(of, "2026-05", 9000, 4000), unpaid = await bill(of, "2026-04", 9000), mixed = await bill(of, "2026-03", 9000, 4000), settled = await bill(of, "2026-02", 9000, 4000); await bill(of, "2026-03", 600, 0, "utility");
  await moveOut(of); await fromDeposit(three, 3000); await fromDeposit(unpaid, 3000); await fromDeposit(mixed, 3000); await fromDeposit(settled, 5000);
  await q("ALTER TABLE invoices DISABLE TRIGGER USER"); try { await q("UPDATE invoices SET status='paid' WHERE id=$1", [settled]); } finally { await q("ALTER TABLE invoices ENABLE TRIGGER USER"); }
  await stop(of, "2026-05", "written_off", three); await stop(of, "2026-04", "written_off", unpaid); await stop(of, "2026-03", "written_off", mixed);
  await both(who, [of], [{ lease: of.id, month: "2026-05", status: "stopped", total: 7000, received: 4000, left: 0, stop: "written_off" }, { lease: of.id, month: "2026-04", status: "stopped", total: 3000, received: 0, left: 0, stop: null },
    { lease: of.id, month: "2026-03", status: "overdue", total: 7600, received: 4000, left: 600, stop: null }, { lease: of.id, month: "2026-02", status: "settled", total: 9000, received: 4000, left: 0, stop: null }]);
  await leasePageAgrees(of);
  // What is no longer collected, on the lease page as on 收款.
  assert.deepEqual((await onLeasePage(of)).map(r => r.leaseEnd!.stop && major(r.leaseEnd!.stop.amountMinor)), [2000, 6000, 2000, null]);
});
