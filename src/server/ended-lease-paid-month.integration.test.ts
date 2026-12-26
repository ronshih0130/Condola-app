// MGT-157-AC15: money received stays in its month after the lease has ended. The table of the story, read as 收款, 今天 (both ways it is read) and
// 月結 read it, before the move-out, after it and after writing off. The real step 「不再收這筆」 stops
// the bills. Without lease_end_invoices every page answers as it did before. A cloned disposable database, synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { monthlyBillTotals } from "../lib/b3-today";
import { stopLeaseEndBill } from "./b124-lease-end";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { moneyMonthBills, type MoneyMonthBill } from "./b3-money-month";
import { monthCloseReadiness, monthToClose } from "./b3-month-close";
import { todayMonthCloseTurn } from "./b3-today-kinds";
import { closeMonth } from "./domain";
import { USERS } from "./ids";
import { moneyBillMatchesTab, readMoneyPage } from "./money-page";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { inRequest } from "./test-request-cache";
import { readTodayPage } from "./today-page-load";
import { readTodayMonthlyTurn } from "./today-v3";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ORGS = Array.from({ length: 15 }, () => randomUUID()); let used = 0;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, month: string;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const earlier = (by: number) => { const [y, m] = month.split("-").map(Number), at = new Date(Date.UTC(y, m - 1 - by, 1)); return at.toISOString().slice(0, 7); };

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  for (const id of ORGS) await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment,feature_flags) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','live','{\"brand_v2\":true,\"brand_v3\":true,\"today_home\":true,\"today_dash\":true}')", [id]);
  for (const key of ["brand_v2", "brand_v3", "today_home", "today_dash", "lease_end_invoices"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',to_jsonb($2::text[]))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORGS]);
  month = (await q<{ m: string }>("SELECT to_char((now() AT TIME ZONE 'Asia/Taipei')::date,'YYYY-MM') m"))[0].m;
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

type Company = { org: string; admin: Session };
async function company(): Promise<Company> {
  const org = ORGS[used++]; assert.ok(org, "one more company needed");
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, USERS.admin]);
  return { org, admin: await decisionSession(db, USERS.admin, "staff", "admin", org) };
}
const ends = (c: Company, on: boolean) => q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('lease_end_invoices',$2::boolean) WHERE id=$1", [c.org, on]);
type Home = { property: string; unit: string };
async function home(c: Company): Promise<Home> {
  const property = (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [c.org, `Synthetic ${randomUUID().slice(0, 8)}`]))[0].id;
  return { property, unit: (await q("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','whole_unit') RETURNING id::text", [c.org, property]))[0].id };
}
async function lease(c: Company, at: Home, start = "2025-01-01") {
  const contact = (await q("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true) RETURNING id::text", [c.org]))[0].id;
  const id = (await q("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',$4,'2099-12-31','TWD',0) RETURNING id::text", [c.org, at.property, at.unit, start]))[0].id;
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [c.org, id, contact]);
  return id;
}
/** Amounts in NT$, as the story has them. */
async function bill(c: Company, at: Home, leaseId: string, amount: number, charge = "rent", of = month) {
  const id = (await q("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,($5::date+interval '1 month - 1 day')::date,'open') RETURNING id::text", [c.org, at.property, leaseId, randomUUID(), `${of}-01`]))[0].id;
  await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,$3::charge_type,'Synthetic',$4::bigint,$4::bigint)", [c.org, id, charge, amount * 100]);
  return id;
}
async function pay(c: Company, at: Home, leaseId: string, invoice: string, amount: number, of = month) {
  const id = (await q("INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) VALUES($1,$2,$3,'TWD',$4,$5::date,'bank_transfer','confirmed','manager_entry',$6,now()) RETURNING id::text", [c.org, at.property, leaseId, amount * 100, `${of}-01`, USERS.admin]))[0].id;
  await q("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [c.org, id, invoice, amount * 100]);
  return id;
}
const moveOut = (leaseId: string, status = "ended") => q("UPDATE leases SET status=$2::lease_status,moved_out_on=current_date,terminated_on=CASE WHEN $2='terminated' THEN current_date END WHERE id=$1", [leaseId, status]);
/** 「不再收這筆」, as the page sends it. */
async function stop(c: Company, leaseId: string, kind: "void" | "written_off", invoices: string[], of = month) {
  await ends(c, true);
  const done = await stopLeaseEndBill(c.admin, { requestId: randomUUID(), leaseId, month: of, kind, reason: "Synthetic", invoiceIds: invoices });
  assert.deepEqual(done, { ok: true, status: "stopped", replayed: false }, JSON.stringify(done));
}
const major = (minor: string | bigint | undefined) => Number(minor ?? 0) / 100;
type Figure = { due: number; confirmed: number; paid: number; bills: number };
const NOTHING: Figure = { due: 0, confirmed: 0, paid: 0, bills: 0 };
async function money(c: Company, on: boolean, of = month) {
  const page = await moneyMonthBills(c.admin, { month: of }, { leaseEnd: async () => on });
  assert.ok(page.state === "ready", page.state); assert.ok(page.totals.length < 2);
  const [t] = page.totals, figure: Figure = t ? { due: major(t.totalMinor), confirmed: major(t.confirmedMinor), paid: t.paidRows, bills: t.billedRows } : NOTHING;
  assert.deepEqual([page.counts.paid, page.counts.all], [figure.paid, figure.bills], "the headline counts what the totals add up");
  return { page, figure };
}
/** The three pages, for this month: 收款, 今天 (its two ways), 月結. Every one of them with the company's own switch set. */
async function read(c: Company, on: boolean) {
  await ends(c, on);
  const { page, figure } = await money(c, on), of = (monthly: { rows: Parameters<typeof monthlyBillTotals>[0] } | undefined): Figure => {
    assert.ok(monthly, "今天 has no figure"); const [sum, ...more] = monthlyBillTotals(monthly.rows, "TWD"); assert.equal(more.length, 0);
    return sum ? { due: major(sum[1].due), confirmed: major(sum[1].received), paid: sum[1].paid, bills: sum[1].total } : NOTHING;
  };
  const alone = await inRequest(() => readTodayMonthlyTurn(c.admin)), together = await inRequest(() => readTodayPage(c.admin)), close = await monthCloseReadiness(c.admin, month);
  assert.ok(alone.state === "ready" && close?.totals && close.totals.length < 2);
  const [t] = close.totals; if (t) assert.deepEqual(t.issues, []);
  return { page, money: figure, today: of(alone.data), todayPage: of(together.monthly), close: { due: major(t?.billed), confirmed: major(t?.confirmed), open: major(t?.open) } };
}
const row = (page: { rows: MoneyMonthBill[] }, leaseId: string) => page.rows.find((r) => r.leaseId === leaseId);

type Case = { name: string; rent: number; paid?: number; power?: number; stop?: "void" | "written_off"; want: Figure; status: string; received: number; chip?: string;
  /** What 月結 has said until now, and still says without the switch: a written-off bill is in no total. */ closeOff: number };
const TABLE: Case[] = [
  { name: "5,600 paid of 5,600", rent: 5600, paid: 5600, want: { due: 5600, confirmed: 5600, paid: 1, bills: 1 }, status: "paid", received: 5600, closeOff: 5600 },
  { name: "4,000 paid of 9,000, 5,000 written off", rent: 9000, paid: 4000, stop: "written_off", want: { due: 4000, confirmed: 4000, paid: 1, bills: 1 }, status: "stopped", received: 4000, closeOff: 0 },
  { name: "9,000 written off, nothing paid", rent: 9000, stop: "written_off", want: NOTHING, status: "stopped", received: 0, closeOff: 0 },
  { name: "9,000 voided", rent: 9000, stop: "void", want: NOTHING, status: "stopped", received: 0, closeOff: 0 },
  { name: "rent 9,000 paid, electricity 600 voided", rent: 9000, paid: 9000, power: 600, stop: "void", want: { due: 9000, confirmed: 9000, paid: 1, bills: 1 }, status: "paid", received: 9000, chip: "void", closeOff: 9000 },
];
for (const [n, k] of TABLE.entries()) test(`${k.name}: the same number in 收款, 今天 and 月結, before the move-out, after it and after the stop`, async () => {
  const c = await company(), at = await home(c), id = await lease(c, at), rent = await bill(c, at, id, k.rent);
  if (k.paid) await pay(c, at, id, rent, k.paid);
  const power = k.power ? await bill(c, at, id, k.power, "utility") : null, owed = k.rent - (k.paid ?? 0) + (k.power ?? 0);
  const confirmed = k.paid ?? 0, all = (r: Awaited<ReturnType<typeof read>>) => [r.money.confirmed, r.today.confirmed, r.todayPage.confirmed, r.close.confirmed];
  assert.deepEqual(all(await read(c, false)), [confirmed, confirmed, confirmed, confirmed], "before the move-out");
  await moveOut(id, n % 2 ? "terminated" : "ended");
  for (const on of [false, true]) {
    const r = await read(c, on);
    if (on) { assert.deepEqual(all(r), [confirmed, confirmed, confirmed, confirmed], "after the move-out"); assert.equal(r.money.due, confirmed + owed); assert.deepEqual([r.today, r.todayPage], [r.money, r.money], "今天 is what 收款 shows"); }
    else assert.deepEqual([r.money, r.today, r.todayPage, r.page.rows], [NOTHING, NOTHING, NOTHING, []], "switch off: the lease leaves 收款 and 今天, as before");
    assert.deepEqual([r.close.due, r.close.open], [confirmed + owed, owed], "月結 always has what is still owed");
  }
  if (k.stop) await stop(c, id, k.stop, [power ?? rent]);
  for (const on of [false, true]) {
    const r = await read(c, on), one = row(r.page, id);
    assert.equal(r.page.outstanding.leaseCount, 0, "nothing is owed");
    if (!on) { assert.deepEqual([r.money, r.today, r.todayPage, one, r.close], [NOTHING, NOTHING, NOTHING, undefined, { due: k.closeOff, confirmed: k.closeOff, open: 0 }], "switch off: same answers as before"); continue; }
    assert.deepEqual([r.money, r.today, r.todayPage], [k.want, k.want, k.want]);
    assert.deepEqual(r.close, { due: k.want.due, confirmed: k.want.confirmed, open: 0 });
    assert.equal(one?.status, k.status); assert.equal(major(one?.confirmedMinor), k.received);
    assert.equal(one!.leaseEnd!.ended, true); assert.equal(one!.leaseEnd!.stop?.kind ?? null, k.stop ?? null); if (k.chip) assert.equal(one!.leaseEnd!.stop!.items[0].charge, "utility");
    // Nothing left to collect: neither 寄提醒 nor 不再收這筆.
    assert.deepEqual([one!.leaseEnd!.bills, one!.leaseEnd!.canStop, major(one!.remainingMinor)], [[], false, 0]);
    // The row stands under the filter that counts it.
    const paidTab = await readMoneyPage(c.admin, { month, tab: "paid" }, { leaseEnd: true, fullBill: async () => false }); assert.ok(paidTab.bills.state === "ready");
    assert.deepEqual([paidTab.bills.rows.map((r) => r.leaseId), paidTab.bills.filteredCount], k.received ? [[id], 1] : [[], 0]);
  }
});

test("a written-off part and a bill that is still owed, in one row: each by its own rule, then added up", async () => {
  const c = await company(), at = await home(c), id = await lease(c, at), rent = await bill(c, at, id, 9000); await pay(c, at, id, rent, 4000);
  const power = await bill(c, at, id, 600, "utility"); await moveOut(id); await stop(c, id, "written_off", [rent]);
  const on = await read(c, true), want = { due: 4600, confirmed: 4000, paid: 0, bills: 1 };
  assert.deepEqual([on.money, on.today, on.todayPage, on.close], [want, want, want, { due: 4600, confirmed: 4000, open: 600 }]);
  const one = row(on.page, id)!; assert.equal(major(one.remainingMinor), 600); assert.deepEqual(one.leaseEnd!.bills.map((b) => b.id), [power]); assert.equal(one.leaseEnd!.stop!.items[0].kind, "written_off");
  const off = await read(c, false); assert.deepEqual([off.money, off.today, off.todayPage, off.close], [NOTHING, NOTHING, NOTHING, { due: 600, confirmed: 0, open: 600 }], "switch off: same answers as before");
});

test("a new tenant in the same home and month stands next to the former one, each once; a reversed payment leaves the number", async () => {
  const c = await company(), at = await home(c), former = await lease(c, at), first = await bill(c, at, former, 5600), payment = await pay(c, at, former, first, 5600);
  await q("UPDATE leases SET status='ended',moved_out_on=$2::date WHERE id=$1", [former, `${month}-01`]);
  const next = await lease(c, at, `${month}-02`), second = await bill(c, at, next, 7000); await pay(c, at, next, second, 3000);
  for (const on of [false, true]) {
    const r = await read(c, on), want = on ? { due: 12600, confirmed: 8600, paid: 1, bills: 2 } : { due: 7000, confirmed: 3000, paid: 0, bills: 1 }; assert.deepEqual([r.money, r.today, r.todayPage], [want, want, want], `switch ${on}`);
    assert.deepEqual(r.close, { due: 12600, confirmed: 8600, open: 4000 }); assert.deepEqual(r.page.rows.map((x) => x.leaseId).sort(), on ? [former, next].sort() : [next]);
  }
  await q("UPDATE payments SET status='reversed' WHERE id=$1", [payment]);
  for (const on of [false, true]) { const r = await read(c, on); assert.deepEqual([r.money.confirmed, r.today.confirmed, r.todayPage.confirmed, r.close.confirmed], [3000, 3000, 3000, 3000]); assert.equal(r.money.due, on ? 12600 : 7000); }
});

test("the number stays when the home is archived or let by the room since", async () => {
  const c = await company(), one = await home(c), two = await home(c), a = await lease(c, one), b = await lease(c, two);
  await pay(c, one, a, await bill(c, one, a, 5600), 5600); await pay(c, two, b, await bill(c, two, b, 7000), 7000); await moveOut(a); await moveOut(b);
  await q("UPDATE properties SET archived_at=now() WHERE id=$1", [one.property]); await q("UPDATE units SET rental_mode='by_room' WHERE id=$1", [two.unit]); await q("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'1')", [c.org, two.unit]);
  for (const on of [false, true]) { const r = await read(c, on), want = on ? { due: 12600, confirmed: 12600, paid: 2, bills: 2 } : NOTHING; assert.deepEqual([r.money, r.today, r.todayPage, r.close], [want, want, want, { due: 12600, confirmed: 12600, open: 0 }], `switch ${on}`); }
});

test("a bill that is only marked as paid, with no confirmed payment, is no new debt of a lease that is over", async () => {
  const c = await company(), at = await home(c), id = await lease(c, at), old = await bill(c, at, id, 5600); await moveOut(id);
  await q("ALTER TABLE invoices DISABLE TRIGGER USER"); try { await q("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE id=$1", [old]); } finally { await q("ALTER TABLE invoices ENABLE TRIGGER USER"); }
  for (const on of [false, true]) assert.deepEqual((await money(c, on)).figure, NOTHING, `switch ${on}`);
});

test("older months: a closed one stays closed with its record as it was; an open one shows the money again and can be closed", async () => {
  const c = await company(), at = await home(c), id = await lease(c, at), [closed, open] = [earlier(3), earlier(2)];
  await pay(c, at, id, await bill(c, at, id, 5600, "rent", closed), 5600, closed); const part = await bill(c, at, id, 9000, "rent", closed); await pay(c, at, id, part, 4000, closed);
  const rest = await bill(c, at, id, 9000, "rent", open); await pay(c, at, id, rest, 4000, open); await moveOut(id); await stop(c, id, "written_off", [part], closed); await stop(c, id, "written_off", [rest], open);
  await q("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2::date,$3)", [c.org, `${closed}-01`, USERS.admin]);
  const kept = () => q<{ row: unknown }>("SELECT to_jsonb(m) AS row FROM month_closes m WHERE org_id=$1", [c.org]), before = await kept();
  // The close holds no amount that could differ from what the pages say now.
  assert.deepEqual(Object.keys(before[0].row as object).filter((key) => /minor|amount|total|billed|confirmed/.test(key)), []);
  const old = await monthCloseReadiness(c.admin, closed); assert.ok(old?.closedAt); assert.equal(old.totals, null);
  assert.equal(await monthToClose(c.admin), open, "the closed month is not asked for again");
  const now = await monthCloseReadiness(c.admin, open); assert.equal(now?.closedAt, null); assert.equal(now?.earlier, null);
  assert.deepEqual(now?.totals, [{ currency: "TWD", billed: "400000", confirmed: "400000", open: "0", issues: [] }]);
  assert.deepEqual([(await money(c, true, closed)).figure, (await money(c, true, open)).figure], [{ due: 9600, confirmed: 9600, paid: 1, bills: 1 }, { due: 4000, confirmed: 4000, paid: 1, bills: 1 }]);
  assert.deepEqual(await kept(), before);
});

// MGT-157-AC9. The settled part itself is written by the settlement's own functions (deposit-settles-bills.integration.test.ts); here it is set by hand.
for (const [name, paid, want, status] of [
  ["9,000 settled from the deposit", 0, NOTHING, "settled"],
  ["4,000 paid of 9,000, 5,000 settled from the deposit", 4000, { due: 4000, confirmed: 4000, paid: 1, bills: 1 }, "settled"],
] as const) test(`${name}: neither due nor received, and the same open amount in 收款, 今天 and 月結`, async () => {
  const c = await company(), at = await home(c), id = await lease(c, at), rent = await bill(c, at, id, 9000); if (paid) await pay(c, at, id, rent, paid); await moveOut(id);
  const open = (r: Awaited<ReturnType<typeof read>>) => [r.page.outstanding.currencies.reduce((sum, o) => sum + major(o.amountMinor), 0), r.money.due - r.money.confirmed, r.today.due - r.today.confirmed, r.todayPage.due - r.todayPage.confirmed, r.close.open];
  const owed = 9000 - paid; assert.deepEqual(open(await read(c, true)), [owed, owed, owed, owed, owed], "before");
  await q("ALTER TABLE invoices DISABLE TRIGGER USER"); try { await q("UPDATE invoices SET deposit_settled_minor=$2,status='paid' WHERE id=$1", [rent, owed * 100]); } finally { await q("ALTER TABLE invoices ENABLE TRIGGER USER"); }
  const on = await read(c, true); assert.deepEqual([on.money, on.today, on.todayPage], [want, want, want]); assert.deepEqual(open(on), [0, 0, 0, 0, 0], "after");
  assert.deepEqual(on.close, { due: 9000, confirmed: paid, open: 0 });
  assert.equal((await monthCloseReadiness(c.admin, month))?.totals?.[0].deducted, String(owed * 100), "月結 shows what makes the difference");
  const one = row(on.page, id)!; assert.deepEqual([one.status, major(one.totalMinor), major(one.confirmedMinor), major(one.remainingMinor)], [status, 9000, paid, 0]);
  assert.equal(moneyBillMatchesTab(one, "paid"), want.paid === 1, "the tab 已繳 shows the row that it counts");
});

for (const since of ["archived", "let by the room"] as const) test(`a home that is ${since} since, with 5,000 of 9,000 still owed on the ended lease: 收款, 今天 and 月結 show the same amounts`, async () => {
  const c = await company(), at = await home(c), id = await lease(c, at); await pay(c, at, id, await bill(c, at, id, 9000), 4000); await moveOut(id);
  if (since === "archived") await q("UPDATE properties SET archived_at=now() WHERE id=$1", [at.property]);
  else { await q("UPDATE units SET rental_mode='by_room' WHERE id=$1", [at.unit]); await q("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'1')", [c.org, at.unit]); }
  const on = await read(c, true), want = { due: 9000, confirmed: 4000, paid: 0, bills: 1 }, close = { due: 9000, confirmed: 4000, open: 5000 };
  assert.deepEqual({ money: on.money, today: on.today, todayPage: on.todayPage, close: on.close }, { money: want, today: want, todayPage: want, close });
  assert.equal(major(row(on.page, id)!.remainingMinor), 5000);
  const off = await read(c, false); assert.deepEqual([off.money, off.today, off.todayPage, off.close], [NOTHING, NOTHING, NOTHING, close], "switch off: same answers as before");
});

test("a month closed with a paid bill, the lease ends afterwards: the same 5,600 in 收款, and nobody asks for the month again", async () => {
  const c = await company(), at = await home(c), id = await lease(c, at), other = await home(c), stays = await lease(c, other), [closed, open] = [earlier(3), earlier(2)];
  await pay(c, at, id, await bill(c, at, id, 5600, "rent", closed), 5600, closed); await bill(c, other, stays, 7000, "rent", open); await ends(c, true);
  const want = { due: 5600, confirmed: 5600, paid: 1, bills: 1 }, asks = async () => {
    const turn = await todayMonthCloseTurn(c.admin), page = (await inRequest(() => readTodayPage(c.admin))).turns?.monthClose; assert.ok(turn.state === "ready" && page?.state === "ready");
    return { today: turn.row?.period, todayPage: page.row?.period, close: await monthToClose(c.admin), before: (await monthCloseReadiness(c.admin, open))?.earlier };
  }, record = () => q("SELECT to_jsonb(m) AS row FROM month_closes m WHERE org_id=$1", [c.org]);
  assert.deepEqual((await money(c, true, closed)).figure, want, "before the close"); assert.deepEqual(await asks(), { today: closed, todayPage: closed, close: closed, before: closed });
  await closeMonth(c.admin, closed, "Synthetic"); const kept = await record(); assert.equal(kept.length, 1);
  assert.deepEqual((await money(c, true, closed)).figure, want, "closed"); assert.deepEqual(await asks(), { today: open, todayPage: open, close: open, before: null });
  await moveOut(id); const after = await money(c, true, closed);
  assert.deepEqual(after.figure, want, "closed, and the lease has ended"); assert.deepEqual([row(after.page, id)?.status, row(after.page, id)?.leaseEnd?.ended], ["paid", true]);
  assert.deepEqual(await asks(), { today: open, todayPage: open, close: open, before: null }); assert.ok((await monthCloseReadiness(c.admin, closed))?.closedAt); assert.deepEqual(await record(), kept);
});
