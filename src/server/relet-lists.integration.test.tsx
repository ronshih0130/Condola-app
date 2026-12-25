// MGT-202-AC5b, AC5c and MGT-231-AC4 on the real readers: what a room, 單位與房間, 租約 and the room's page say of the present, the next and the
// former tenant, who reads it, and that no list asks more often or reads more rows. A cloned disposable database, synthetic data only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import ts from "typescript";
import { leaseDay, searchRows, status, summary as listSummary } from "../components/v3/m/lists/list";
import { mgt172RoomPerson, mgt172RoomStatus, owedWords, roomBills } from "../components/v3/m/properties/room-row-rules";
import { owedHref, propertySummary, roomRentWord, rowUrgencies } from "../components/v3/m/properties/overview-rules";
import { roomsUnder } from "../components/v4/property-rooms";
import { roomCells, roomPanels, todoRows } from "../components/v4/property-rules";
import type { Mgt172Rooms } from "../components/v3/m/properties/room-rows";
import { readMgt178Model } from "../components/v3/m/properties/room-host";
import { mgt178Parts } from "../components/v3/m/properties/room-page";
import { brandLeases } from "./b3-leases";
import { brandProperty } from "./b3-property";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { tx } from "./db";
import { knownStates, knowsOnly } from "./fixtures/known-tables";
import { moneyMonthBills } from "./b3-money-month";
import { USERS } from "./ids";
import { readMgt172RoomRows } from "./mgt172-room-rows";
import { readMgt175List } from "./mgt175-lists";
import { readMgt178Space } from "./mgt178-room";
import { readNextTenant } from "./next-tenant";
import { can, noPermHref } from "./perms";
import { formerOwedSql, propertyTargetsSql } from "./property-occupancy";
import { propertyDetail } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
(globalThis as { React?: typeof React }).React = React;
const ORG = randomUUID(), LOW = "00000000-0000-4000-8000-0000000000", HIGH = "ffffffff-ffff-4fff-bfff-ffffffffff";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, admin: Session, manager: Session, accountant: Session, today: string;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const flag = async (key: string, on: boolean) => {
  await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORG]);
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG, key, on]);
};
/** A day by the property's own calendar, in the way the pages write it. */
const day = (by: number) => new Date(Date.parse(`${today}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
const said = (by: number) => day(by).split("-").map(Number).join("/");

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','live')", [ORG]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active'),($1,$3,'accountant','active'),($1,$4,'manager','active')", [ORG, USERS.admin, USERS.accountant, USERS.manager]);
  for (const key of ["brand_v2", "brand_v3", "daily_ops_panel", "room_invite_v1"]) await flag(key, true);
  admin = await decisionSession(db, USERS.admin, "staff", "admin", ORG); accountant = await decisionSession(db, USERS.accountant, "staff", "accountant", ORG);
  manager = await decisionSession(db, USERS.manager, "staff", "manager", ORG);
  [{ d: today }] = await q<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS d");
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

/** At most 30 rooms in a unit, as the form allows. */
type At = { property: string; units: string[]; rooms: string[] };
const PER_UNIT = 30, unitOf = (at: At, room: string) => at.units[Math.floor(at.rooms.indexOf(room) / PER_UNIT)];
async function home(rooms: number): Promise<At> {
  const property = (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG, `Synthetic ${randomUUID().slice(0, 6)}`]))[0].id;
  const at: At = { property, units: [], rooms: [] };
  while (at.rooms.length < rooms) {
    const unit = (await q("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'by_room') RETURNING id::text", [ORG, property, `${at.units.length + 3}F`]))[0].id;
    // The list price, 13,000, is never the rent of a lease here, 12,000.
    const made = await q("INSERT INTO rooms(org_id,unit_id,label,base_rent_minor) SELECT $1,$2,'R'||lpad(n::text,3,'0'),1300000 FROM generate_series($3::int,$4::int) n RETURNING id::text", [ORG, unit, at.rooms.length + 1, Math.min(rooms, at.rooms.length + PER_UNIT)]);
    at.units.push(unit); at.rooms.push(...made.map(row => row.id));
  }
  return at;
}
type Given = { name: string; from: number; to: number; out?: number; status?: string; id?: string };
async function lease(at: At, room: string, { name, from, to, out, status: state = "active", id = randomUUID() }: Given) {
  const contact = (await q("INSERT INTO contacts(org_id,display_name,is_tenant,email) VALUES($1,$2,true,$3) RETURNING id::text", [ORG, name, `${randomUUID()}@example.test`]))[0].id;
  await q(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6::lease_status,'imported',$7,$8,$9,'TWD',1200000)`, [id, ORG, at.property, unitOf(at, room), room, state, day(from), day(to), out === undefined ? null : day(out)]);
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG, id, contact]);
  return id;
}
/** `thisMonth`: the bill of the month of today, whatever its due day. */
const bill = (at: At, id: string, minor: number, due: number, state = "open", thisMonth = false) => q(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,void_reason)
  VALUES($1,$2,$3,$4,'TWD',$5::date,date_trunc('month',$8::date)::date,$6::invoice_status,$7,$9) RETURNING id::text`, [ORG, at.property, id, randomUUID(), day(due), state, minor, thisMonth ? today : day(due), state === "void" ? "Synthetic" : null]);

/** A bill of this month that was paid and confirmed. */
async function paidBill(at: At, id: string, minor: number) {
  const [invoice] = await bill(at, id, minor, -20, "open", true);
  await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3::bigint,$3::bigint)", [ORG, invoice.id, minor]);
  const [payment] = await q("INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) VALUES($1,$2,$3,'TWD',$4,$5,'bank_transfer','confirmed','manager_entry',$6,now()) RETURNING id::text", [ORG, at.property, id, minor, day(-10), USERS.admin]);
  await q("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [ORG, payment.id, invoice.id, minor]);
  assert.deepEqual(await q("SELECT status::text,balance_minor::text AS left FROM invoices WHERE id=$1", [invoice.id]), [{ status: "paid", left: "0" }]);
}
/** A payment the tenant of a lease reported and nobody has decided on: without a chosen bill, or for one bill. */
async function report(at: At, id: string, minor: number, invoice?: string) {
  const [payment] = await q("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source) SELECT $1::uuid,$2::uuid,$3::uuid,contact_id,'TWD',$5::bigint,$4::date,'bank_transfer','submitted','tenant_portal' FROM lease_parties WHERE lease_id=$3::uuid RETURNING id::text", [ORG, at.property, id, day(-1), minor]);
  if (invoice) await q("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [ORG, payment.id, invoice, minor]);
  return payment.id;
}
/** The ways to a room's page, as the property's page gives them to this person (property.tsx): none for 會計, who then has no panel in 4.0. */
const waysTo = (as: Session, at: At) => can(as, "props.edit") ? Object.fromEntries(at.rooms.map(id => [id, `/m/units/room/${id}`])) : undefined;

async function pageRows(as: Session, at: At): Promise<Mgt172Rooms> {
  const data = await brandProperty(as, at.property); assert.ok(data.state === "ready");
  const rows = await readMgt172RoomRows(as, data, (await propertyDetail(as, at.property, true))!, true); assert.ok(rows); return rows;
}
/** One room as the property's page and 單位與房間 give it to the screen; both have to agree. */
async function row(as: Session, at: At, room: string) {
  const page = (await pageRows(as, at)).rows.find(item => item.id === room)!, units = await readMgt175List(as, "units"); assert.ok(units.state === "ready");
  const listed = units.rows.find(item => item.id === room)!.room!;
  const words = (from: typeof page) => ({ word: mgt172RoomStatus(from, "zh-TW").status, person: mgt172RoomPerson(from, "zh-TW"), lease: from.leaseId, owed: roomBills(from, "zh-TW")?.label ?? null, bills: from.owed?.leaseId ?? null });
  assert.deepEqual(words(page), words(listed)); assert.equal(roomBills(page, "zh-TW")?.href, page.owed && `/m/leases/${page.owed.leaseId}?tab=ledger`);
  if (as.role === "accountant") assert.equal(words(page).person, "—", "會計 reads no tenant's name in the lists");
  return words(page);
}
const model = async (as: Session, room: string) => { const space = await readMgt178Space(as, "room", room); assert.ok(space); const read = await readMgt178Model(as, space); assert.ok(read); return read; };
const listed = async (id: string) => { const list = await readMgt175List(admin, "leases"); assert.ok(list.state === "ready"); const found = list.rows.find(item => item.id === id)!;
  return [status(found, "zh-TW").status, leaseDay(found, "zh-TW")]; };

test("from the recorded day to the next tenant: the words of the room, of 租約 and of the room's page", async () => {
  const at = await home(1), [room] = at.rooms, old = await lease(at, room, { name: "走查甲", from: -300, to: 30 });
  assert.deepEqual([(await row(admin, at, room)).person, await listed(old)], [`走查甲・到期 ${said(30)}`, ["進行中", said(30)]]);
  // The day itself still counts: 「搬離」, and the lease is running.
  for (const out of [5, 0]) {
    await q("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [old, day(out)]);
    assert.deepEqual([await row(admin, at, room), await listed(old)], [{ word: "出租中", person: `走查甲・${said(out)} 搬離`, lease: old, owed: null, bills: null }, ["進行中", said(30)]], String(out));
  }
  const next = await lease(at, room, { name: "走查乙", from: 9, to: 400, status: "pending_signature" });
  let page = await model(admin, room);
  assert.deepEqual([page.lease?.tenant, page.nextLease, page.former], ["走查甲", { leaseId: next, day: day(9), tenant: "走查乙" }, undefined], "both leases on the room's page while the present tenant is there");
  // The day after: the next tenant's row, with their start; the former tenant on their line and in 租約.
  await q("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [old, day(-1)]);
  assert.deepEqual([await row(admin, at, room), await listed(old), await listed(next)], [{ word: "待簽署", person: `走查乙・${said(9)} 起租`, lease: next, owed: null, bills: null }, ["已結束", `${said(-1)} 已搬出`], ["待簽署", said(400)]]);
  page = await model(admin, room);
  assert.deepEqual([page.lease?.tenant, page.nextLease, page.former], ["走查乙", undefined, { leaseId: old, day: day(-1), tenant: "走查甲", owed: null }]);
  const older = await brandLeases(admin); assert.ok(older.state === "ready"); const one = older.rows.find(item => item.id === old)!;
  assert.deepEqual([one.ended, one.movedOutOn], [true, day(-1)]);
  // Once the next lease has started its end date stands again. Only the last former tenant is named.
  await q("UPDATE leases SET start_date=$2,status='active' WHERE id=$1", [next, today]);
  await lease(at, room, { name: "走查早先", from: -900, to: -500, out: -500, status: "ended" });
  assert.equal((await row(admin, at, room)).person, `走查乙・到期 ${said(400)}`);
  assert.equal((await model(admin, room)).former?.tenant, "走查甲");
  // Also when it is an earlier one who still owes: their bills stand below, without a name.
  const [{ id: earliest }] = await q("SELECT l.id::text FROM leases l WHERE l.target_room_id=$1 AND l.status='ended'", [room]); await bill(at, earliest, 250000, -500);
  page = await model(admin, room); assert.deepEqual([page.former, page.earlier], [{ leaseId: old, day: day(-1), tenant: "走查甲", owed: null }, { leaseId: earliest, owed: "250000" }]);
  // The day is removed: the earlier words come back.
  await q("DELETE FROM lease_parties WHERE lease_id=$1", [next]); await q("DELETE FROM leases WHERE id=$1", [next]); await q("UPDATE leases SET moved_out_on=NULL WHERE id=$1", [old]);
  assert.deepEqual([(await row(admin, at, room)).person, await listed(old)], [`走查甲・到期 ${said(30)}`, ["進行中", said(30)]]);
});

test("an old active lease that nobody closed, or whose written end overlaps the new one: the room shows the new one everywhere, in both orders of the ids", async () => {
  for (const [n, [first, second]] of [[LOW, HIGH], [HIGH, LOW]].entries()) for (const out of [undefined, -3]) {
    const at = await home(1), [room] = at.rooms, tail = `${n}${out ? 1 : 0}`;
    // Without a move-out day the database lets the new lease start only after the old one's written end.
    const old = await lease(at, room, { name: "舊租客", from: -300, to: out ? 200 : -3, out, id: first + tail }), now = await lease(at, room, { name: "新租客", from: -2, to: 360, id: second + tail });
    await bill(at, old, 500000, -40);
    const what = `${first.slice(0, 1)} first, move-out ${out ?? "not recorded"}`;
    assert.deepEqual(await row(admin, at, room), { word: "出租中", person: `新租客・到期 ${said(360)}`, lease: now, owed: null, bills: null }, what);
    const page = await model(admin, room);
    assert.deepEqual([page.lease?.tenant, page.nextLease, page.former?.leaseId, page.former?.owed], ["新租客", undefined, out ? old : undefined, out ? "500000" : undefined], what);
    // 會計 without the way to change leases gets the same lease, for the amounts of the row.
    assert.equal((await row(accountant, at, room)).lease, now, what);
  }
});

test("the tenant has left and nobody follows: what every free room offers, who is invited, and one 「已退租・待收」 to the former bills, with lease_end_invoices off and on", async () => {
  for (const on of [false, true]) {
    await flag("lease_end_invoices", on); const what = `lease_end_invoices ${on ? "on" : "off"}`;
    const at = await home(2), [room, other] = at.rooms, old = await lease(at, room, { name: "走查丙", from: -300, to: 30, out: -2 }); await lease(at, other, { name: "走查丁", from: -300, to: 300 });
    await bill(at, old, 1200000, -40); await bill(at, old, 345600, -3); await bill(at, old, 990000, -70, "void");
    const free = { word: "待出租", person: "—", lease: null, owed: "已退租・待收 NT$15,456", bills: old };
    assert.deepEqual([await row(admin, at, room), await row(accountant, at, room)], [free, free], `${what}: 管理員 and 會計 may see bills`);
    let found = (await pageRows(admin, at)).rows.find(item => item.id === room)!;
    assert.deepEqual([found.inviteAvailable, found.tenantHref, found.invite], [true, undefined, undefined], what);
    const page = await model(admin, room); assert.equal(page.former?.owed, "1545600", what); assert.notEqual(page.urgency?.kind, "overdue", `${what}: the amount stands beside the former tenant only`);
    assert.deepEqual(await listed(old), ["已結束", `${said(-2)} 已搬出`], what);
    // Somebody is invited: named in the row; whoever lived there never is.
    const contact = (await q("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'下一位',true) RETURNING id::text", [ORG]))[0].id;
    await q(`INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,expires_at,invited_by) VALUES($1,'tenant',$2,$3,$4,now()+interval '7 days',$5)`, [ORG, contact, room, randomUUID(), USERS.admin]);
    assert.deepEqual(await row(admin, at, room), { ...free, word: "已邀請・尚未加入", person: "下一位" }, what);
    found = (await pageRows(admin, at)).rows.find(item => item.id === room)!; assert.deepEqual([found.invite?.contactId, found.inviteAvailable], [contact, false], what);
    // Paid: nothing is owed any more, and no link is left.
    await q("UPDATE invoices SET paid_minor=total_minor WHERE lease_id=$1", [old]);
    assert.deepEqual([(await row(admin, at, room)).owed, (await model(admin, room)).former?.owed], [null, null], what);
  }
  await flag("lease_end_invoices", false);
});

test("「逾期未繳」 on the property's page counts and finds a former tenant's overdue bill: overdue, not due yet, another lease already, with lease_end_invoices off and on", async () => {
  const at = await home(6), [older, later, let_, both, month, lives] = at.rooms, left = (room: string, name: string) => lease(at, room, { name, from: -300, to: 30, out: -2 });
  await bill(at, await left(older, "走查子"), 100000, -70);
  await bill(at, await left(later, "走查丑"), 200000, 10);
  // Counts once, by the lease that is there now; the former tenant's amount is on the room's page.
  const gone = await left(let_, "走查寅"), now = await lease(at, let_, { name: "走查卯", from: -1, to: 300 }); await bill(at, gone, 300000, -40); await bill(at, now, 400000, -1, "open", true);
  const two = await left(both, "走查辰"); await bill(at, two, 500000, -40); await bill(at, two, 600000, 10);
  await bill(at, await left(month, "走查巳"), 700000, -1, "open", true);
  await lease(at, lives, { name: "走查午", from: -300, to: 300 });
  for (const on of [false, true]) for (const as of [admin, accountant]) {
    await flag("lease_end_invoices", on); const what = `lease_end_invoices ${on ? "on" : "off"}, ${as.role}`;
    const data = await brandProperty(as, at.property); assert.ok(data.state === "ready"); const rooms = await pageRows(as, at);
    const under = (from: Mgt172Rooms["rows"]) => from.filter(item => roomRentWord(item) === "overdue").map(item => item.id).sort(), expected = [older, let_, both, month].sort();
    assert.deepEqual(under(rooms.rows), expected, what);
    // 3.0 and 4.0 say the number in the same sentence; 4.0's filter shows its number and exactly those rooms.
    assert.equal(propertySummary(data.rows, rooms).counts.find(item => item.status === "overdue")?.count, 4, what);
    assert.deepEqual(roomsUnder(roomCells(data.rows, rooms, { locale: "zh-TW", today }), "overdue").map(cell => cell.id).sort(), expected, what);
    assert.deepEqual(rowUrgencies(rooms).filter(item => item.kind === "overdue").map(item => item.roomId).sort(), expected, `${what}: the things to do`);
    const units = await readMgt175List(as, "units"); assert.ok(units.state === "ready"); assert.deepEqual(under(units.rows.filter(item => at.rooms.includes(item.id)).map(item => item.room!)), expected, `${what}, 單位與房間`);
    assert.deepEqual(at.rooms.map(room => { const owed = rooms.rows.find(item => item.id === room)!.owed; return owed ? owedWords(owed, "zh-TW") : null; }),
      ["已退租・待收 NT$1,000", "已退租・待收 NT$2,000", null, "已退租・待收 NT$11,000", "已退租・待收 NT$7,000", null], `${what}: the amount is everything still open`);
  }
  await flag("lease_end_invoices", false);
  assert.equal((await model(admin, let_)).former?.owed, "300000");
});

// The row no longer leads to a tenant who has left (MGT-231-AC4, MGT-202-AC5c). The deposit is still to be settled on their lease.
test("a former tenant whose deposit isn't settled, without and with a next lease, before and after the nightly job: the room's page, 租約 and 收款 lead to their lease, for 管理員, 經理 and 會計", async () => {
  const homes: { at: At; name: string; old: string; next: string | null }[] = [];
  for (const follows of [false, true]) {
    const at = await home(1), [room] = at.rooms, name = follows ? "走查癸" : "走查壬", old = await lease(at, room, { name, from: -300, to: -2, out: -2 });
    await q("UPDATE leases SET deposit_amount_minor=1200000 WHERE id=$1", [old]); await bill(at, old, 345600, -3, "open", true);
    homes.push({ at, name, old, next: follows ? await lease(at, room, { name: "走查接手", from: 9, to: 400, status: "pending_signature" }) : null });
  }
  const ways = async (when: string, owes = true) => { for (const { at, name, old, next } of homes) for (const as of [admin, manager, accountant]) {
    const [room] = at.rooms, manages = as !== accountant, what = `${as.role}, ${next ? "with" : "without"} a next lease, ${when}`;
    // The row: who comes next or nobody, never who has left; what is owed only while no other lease is there.
    const shown = await row(as, at, room);
    assert.deepEqual([shown.lease, shown.person, shown.owed, shown.bills], next ? [next, manages ? `走查接手・${said(9)} 起租` : "—", null, null] : [null, "—", ...(owes ? ["已退租・待收 NT$3,456", old] : [null, null])], what);
    // The room's page: 「前一位租客」 with the way to the lease. 會計 doesn't get there, as before.
    assert.equal(noPermHref(`/m/units/room/${room}`, as), manages ? null : "/m/noperm?need=props.edit", what);
    if (manages) assert.deepEqual((await model(as, room)).former, { leaseId: old, day: day(-2), tenant: name, owed: owes ? "345600" : null }, what);
    // 租約: found by name and by room. 會計 has no 租約, as before.
    const list = await readMgt175List(as, "leases");
    if (!manages) assert.equal(list.state, "forbidden", what);
    else { assert.ok(list.state === "ready", what);
      for (const words of [name, "R001"]) assert.ok(searchRows("leases", list.rows, words, false, true).some(item => item.id === old), `${what}: ${words}`);
      // An overdue bill waits for others there (MGT-175-AC1); 租約 doesn't know of an open deposit.
      const found = list.rows.find(item => item.id === old)!; assert.deepEqual([status(found, "zh-TW").status, leaseDay(found, "zh-TW"), found.turn], ["已結束", `${said(-2)} 已搬出`, owes ? "waiting" : "rest"], what); }
    // 收款, for all three.
    if (owes) { const bills = await moneyMonthBills(as, { month: today.slice(0, 7), leaseIds: [old] }); assert.ok(bills.state === "ready", what);
      assert.deepEqual(bills.rows.map(item => [item.leaseId, item.remainingMinor]), [[old, "345600"]], what); }
  } };
  await ways("before the job");
  // Once the job has ended the lease, 收款 lists it with lease_end_invoices on, as on main.
  await q("SELECT public.expire_formed_leases()"); assert.deepEqual(await q("SELECT DISTINCT status::text FROM leases WHERE id=ANY($1::uuid[])", [homes.map(item => item.old)]), [{ status: "ended" }]);
  await flag("lease_end_invoices", true); await ways("after the job"); await flag("lease_end_invoices", false);
  // Everything is paid and only the deposit is open: the room's page and 租約 lead there as before.
  await q("UPDATE invoices SET paid_minor=total_minor WHERE lease_id=ANY($1::uuid[])", [homes.map(item => item.old)]); await ways("paid, only the deposit open", false);
});

// A payment the former tenant reported waits for staff first; the amount shows again once somebody has decided.
test("a free room's row: 「已回報・待確認」 while a payment is reported, then what is left once it is refused or confirmed in part, with the same link for 管理員 and 會計, before and after the nightly job", async () => {
  for (const job of [false, true]) {
    const at = await home(2), left: { room: string; lease: string; invoice: string; payment: string }[] = [];
    for (const room of at.rooms) {
      const id = await lease(at, room, { name: "走查辰", from: -300, to: -1, out: -1 }), [invoice] = await bill(at, id, 900000, -1, "open", true);
      await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',900000,900000)", [ORG, invoice.id]);
      left.push({ room, lease: id, invoice: invoice.id, payment: await report(at, id, 300000) });
    }
    if (job) await q("SELECT public.expire_formed_leases()");
    assert.deepEqual(await q("SELECT DISTINCT status::text FROM leases WHERE id=ANY($1::uuid[])", [left.map(item => item.lease)]), [{ status: job ? "ended" : "active" }]);
    const says = async (words: string[]) => { for (const as of [admin, accountant]) for (const [n, { room, lease: id }] of left.entries())
      assert.deepEqual(await row(as, at, room), { word: "待出租", person: "—", lease: null, owed: words[n], bills: id }, `${words[n]}, ${as.role}, ${job ? "after" : "before"} the job`); };
    await says(["已回報・待確認", "已回報・待確認"]);
    // The first is refused, the second is confirmed and pays a part of the bill.
    const [refused, part] = left;
    await q("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE id=$1", [refused.payment]);
    await q("UPDATE payments SET status='confirmed',confirmed_by=$2,confirmed_at=now() WHERE id=$1", [part.payment, USERS.admin]);
    await q("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,300000)", [ORG, part.payment, part.invoice]);
    await says(["已退租・待收 NT$9,000", "已退租・待收 NT$6,000"]);
  }
});

// The tenant leaves in December and reports the transfer in January: the money may have come in, so nobody is told to ask for it. That holds for every
// month, and it is one value (formerOwedSql) for the row, the numbers, the filter, the thing to do, the panel and the room's page.
test("a former tenant's reported payment stands before the amount whatever the month of its bill: last month's, two open months, a chosen bill, an earlier tenant's, before and after the nightly job", async () => {
  const go = { tenant: "租客", rent: "月租", due: "到期", empty: "—", create: "建立租約", lease: "租約", room: "看房間", confirm: "去確認", record: "記錄", leases: "租約" };
  for (const job of [false, true]) {
    const at = await home(6), [lastMonth, twoMonths, chosen, decided, silent, earlier] = at.rooms, owes: Record<string, string> = {};
    // More than 31 days ago is never this month.
    const open = async (id: string, minor: number, due: number) => { const [invoice] = await bill(at, id, minor, due);
      await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3::bigint,$3::bigint)", [ORG, invoice.id, minor]); return invoice.id; };
    for (const room of at.rooms) owes[room] = await lease(at, room, { name: "走查巳", from: -300, to: -1, out: -1 });
    await open(owes[lastMonth], 100000, -35); await report(at, owes[lastMonth], 100000);
    await open(owes[twoMonths], 200000, -75); await open(owes[twoMonths], 200000, -40); await report(at, owes[twoMonths], 200000);
    await open(owes[chosen], 300000, -75); await report(at, owes[chosen], 300000, await open(owes[chosen], 300000, -40));
    // A report on a bill that is already paid says nothing of the one still open.
    await paidBill(at, owes[decided], 50000); await open(owes[decided], 400000, -40);
    await report(at, owes[decided], 50000, (await q("SELECT id::text FROM invoices WHERE lease_id=$1 AND status='paid'", [owes[decided]]))[0].id);
    await open(owes[silent], 500000, -40);
    const last = owes[earlier]; owes[earlier] = await lease(at, earlier, { name: "走查午", from: -900, to: -400, out: -400, status: "ended" }); await open(owes[earlier], 600000, -420); await report(at, owes[earlier], 600000);
    if (job) await q("SELECT public.expire_formed_leases()");
    assert.equal((await q("SELECT status::text AS id FROM leases WHERE id=$1", [last]))[0].id, job ? "ended" : "active");
    const reported = [lastMonth, twoMonths, chosen, earlier], overdue = [decided, silent], amounts: Record<string, string> = { [decided]: "已退租・待收 NT$4,000", [silent]: "已退租・待收 NT$5,000" }, says = (room: string) => amounts[room] ?? "已回報・待確認";
    for (const on of [false, true]) for (const as of [admin, accountant]) {
      await flag("lease_end_invoices", on); const what = `${as.role}, ${job ? "after" : "before"} the job, lease_end_invoices ${on ? "on" : "off"}`;
      // The property's page and 單位與房間 agree (row).
      for (const room of at.rooms) assert.deepEqual(await row(as, at, room), { word: "待出租", person: "—", lease: null, owed: says(room), bills: owes[room] }, `${what}, room ${at.rooms.indexOf(room) + 1}`);
      const data = await brandProperty(as, at.property); assert.ok(data.state === "ready"); const rooms = await pageRows(as, at), units = await readMgt175List(as, "units"), homes = await readMgt175List(as, "properties"); assert.ok(units.state === "ready" && homes.state === "ready");
      const cells = roomCells(data.rows, rooms, { locale: "zh-TW", today, hrefs: waysTo(as, at) }), found = (word: "reported" | "overdue") => roomsUnder(cells, word).map(cell => cell.id).sort();
      assert.deepEqual(propertySummary(data.rows, rooms).counts, [{ status: "reported", count: 4 }, { status: "overdue", count: 2 }], what);
      assert.deepEqual([found("reported"), found("overdue")], [[...reported].sort(), [...overdue].sort()], what);
      for (const [word, those] of [["reported", reported], ["overdue", overdue]] as const) assert.deepEqual(units.rows.filter(item => at.rooms.includes(item.id) && roomRentWord(item.room) === word).map(item => item.id).sort(), [...those].sort(), `${what}, 單位與房間`);
      const one = homes.rows.find(item => item.id === at.property)!; assert.deepEqual([one.status, one.turn], ["reported", "mine"], `${what}, 物件`);
      const todos = todoRows(rowUrgencies(rooms), cells, rooms, go, "zh-TW"), panels = roomPanels("示範公寓", data.rows, cells, rooms, todos, go, "zh-TW");
      for (const room of at.rooms) { const [todo, ...more] = todos.filter(item => item.roomId === room), no = cells.find(cell => cell.id === room)!.no;
        assert.deepEqual([todo.text, todo.action?.label, todo.action?.href, more.length], [`${no} ${says(room)}`, reported.includes(room) ? "去確認" : "租約", owedHref(owes[room]), 0], what); }
      if (as === accountant) { assert.deepEqual(panels, {}, `${what}: 會計 has no panel in 4.0`); continue; }
      for (const room of at.rooms) {
        assert.deepEqual(panels[room].links[0], { label: says(room), href: owedHref(owes[room]) }, what); assert.equal(panels[room].main?.label, reported.includes(room) ? "去確認" : undefined, what);
        const page = await model(as, room), line = room === earlier ? page.earlier : page.former, urgent = page.urgency && "owed" in page.urgency ? page.urgency : undefined;
        assert.deepEqual([line?.leaseId, line?.reported ?? false, mgt178Parts(page, "zh-TW").row?.owed], [owes[room], reported.includes(room), undefined], what);
        assert.deepEqual(urgent && [urgent.kind, urgent.href, urgent.owed?.reported], reported.includes(room) ? ["reported", owedHref(owes[room]), true] : undefined, `${what}: the room's page has the same thing to do`);
      }
    }
    await flag("lease_end_invoices", false);
    // Who may see bills but not reported payments gets the amount, and the database doesn't send the report.
    for (const may of [true, false]) { const { length } = (await q<{ former: { reported?: true } | null }>(`SELECT ${formerOwedSql("$1", "$3::date", "false", String(may))} AS former FROM (${propertyTargetsSql("$1", "$2::uuid")}) t`, [ORG, at.property, today])).filter(item => item.former?.reported); assert.equal(length, may ? 4 : 0); }
  }
});

// MGT-202-AC5c: 「月租」 comes from the row's one lease as well. Every lease here says 12,000 or, the next one, 12,500; the list price is 13,000.
test("「月租」 of a room without a present or next lease is its list price, from the day after the move-out: paid or owing, with somebody joined, before and after the nightly job, in 3.0 and 4.0", async () => {
  const at = await home(8), [paid, owes, joined, joinedOwes, next, lives, unpriced, reported] = at.rooms, list = "1300000", old: string[] = [];
  for (const room of at.rooms) if (room !== lives) old.push(await lease(at, room, { name: "走查子", from: -300, to: -1, out: -1 }));
  await lease(at, lives, { name: "走查丑", from: -300, to: 300 });
  await q("UPDATE leases SET rent_amount_minor=1250000 WHERE id=$1", [await lease(at, next, { name: "走查寅", from: 9, to: 400, status: "pending_signature" })]);
  await q("UPDATE rooms SET base_rent_minor=NULL WHERE id=ANY($1::uuid[])", [[unpriced, reported]]);
  const of = (room: string) => old[at.rooms.filter(item => item !== lives).indexOf(room)];
  await paidBill(at, of(paid), 300000); await bill(at, of(owes), 400000, -20); await bill(at, of(joinedOwes), 500000, -20); await bill(at, of(reported), 600000, -1, "open", true);
  await report(at, of(reported), 600000);
  for (const room of [joined, joinedOwes]) {
    const user = randomUUID(); await q("INSERT INTO auth.users(id,email,role,aud,last_sign_in_at) VALUES($1,$2,'authenticated','authenticated',now())", [user, `${user}@example.test`]);
    const [{ id }] = await q("INSERT INTO contacts(org_id,user_id,display_name,is_tenant) VALUES($1,$2,'走查卯',true) RETURNING id::text", [ORG, user]);
    await q("INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,status,accepted_by,accepted_at,created_at,invited_by) VALUES($1,'tenant',$2,$3,$4,'accepted',$5,now()-interval '1 day',now()-interval '2 days',$6)", [ORG, id, room, randomUUID(), user, USERS.admin]);
  }
  const go = { tenant: "租客", rent: "月租", due: "到期", empty: "—", create: "建立租約", lease: "租約", room: "看房間", confirm: "去確認", record: "記錄", leases: "租約" };
  const check = async (when: string) => { for (const as of [admin, accountant]) {
    const what = `${as.role}, ${when}`, data = await brandProperty(as, at.property); assert.ok(data.state === "ready"); const rooms = await pageRows(as, at), units = await readMgt175List(as, "units"); assert.ok(units.state === "ready");
    const page = at.rooms.map(room => rooms.rows.find(item => item.id === room)!), listed = at.rooms.map(room => units.rows.find(item => item.id === room)!.room!);
    for (const rows of [page, listed]) {
      assert.deepEqual(rows.map(item => item.rent?.amount ?? null), [list, list, list, list, "1250000", "1200000", null, null], what);
      assert.deepEqual(rows.map(item => item.owed?.amount ?? null), [null, "400000", null, "500000", null, null, null, "600000"], what);
      assert.deepEqual(rows.map(item => item.owed?.reported ?? false), [false, false, false, false, false, false, false, true], `${what}: a room without a price keeps the word of a reported payment`);
      if (as === admin) assert.deepEqual([rows[2].invite?.state, rows[3].invite?.state], ["joined", "joined"], what);
    }
    const cells = roomCells(data.rows, rooms, { locale: "zh-TW", today, hrefs: waysTo(as, at) }), panels = roomPanels("示範公寓", data.rows, cells, rooms, [], go, "zh-TW");
    const said4 = ["NT$13,000", "NT$13,000", "NT$13,000", "NT$13,000", "NT$12,500", "NT$12,000", "", ""];
    assert.deepEqual(at.rooms.map(room => cells.find(cell => cell.id === room)!.amount), said4, what);
    if (as === accountant) assert.deepEqual(panels, {}, `${what}: 會計 has the cells, and no panel`);
    else assert.deepEqual(at.rooms.map(room => panels[room].facts.filter(([name]) => name === "月租").map(([, value]) => value)), said4.map(value => [value || "—"]), what);
    // The room's page: the row and, once the job has ended the lease, 房間資料 say the same amount.
    if (as === admin) for (const room of [paid, owes, joined, joinedOwes]) { const parts = mgt178Parts(await model(as, room), "zh-TW"), fact = parts.facts.find(item => item.key === "rent");
      assert.deepEqual([parts.row?.rent?.amount, fact?.value ?? "NT$13,000"], [list, "NT$13,000"], what); }
  } };
  await check("before the job"); await q("SELECT public.expire_formed_leases()");
  assert.deepEqual(await q("SELECT DISTINCT status::text FROM leases WHERE id=ANY($1::uuid[])", [old]), [{ status: "ended" }]); await check("after the job");
});

/** Everything the lists, the numbers, the filters and the things to do say of a home, for one person. */
async function said_(as: Session, at: At, switched: boolean, reported: string) {
  const data = await brandProperty(as, at.property); assert.ok(data.state === "ready"); const rooms = await pageRows(as, at);
  const units = await readMgt175List(as, "units"), homes = await readMgt175List(as, "properties"); assert.ok(units.state === "ready" && homes.state === "ready");
  const own = units.rows.filter(item => at.rooms.includes(item.id)), at_ = (id: string) => at.rooms.indexOf(id), one = homes.rows.find(item => item.id === at.property)!;
  const words = (from: Mgt172Rooms["rows"]) => from.map(item => ({ room: at_(item.id), word: mgt172RoomStatus(item, "zh-TW").status, person: mgt172RoomPerson(item, "zh-TW"), lease: item.leaseId, owed: item.owed ?? null, rent: item.rent?.amount ?? null,
    month: item.rent?.status ?? null, counts: roomRentWord(item) ?? null, invite: item.invite?.contactId ?? null, invitable: item.inviteAvailable, tenant: item.tenantHref ?? null })).sort((a, b) => a.room - b.room);
  const cells = roomCells(data.rows, rooms, { locale: "zh-TW", today, hrefs: waysTo(as, at) });
  const go = { tenant: "租客", rent: "月租", due: "到期", empty: "—", create: "建立租約", lease: "租約", room: "看房間", confirm: "去確認", record: "記錄", leases: "租約" };
  const todos = todoRows(rowUrgencies(rooms), cells, rooms, go, "zh-TW"), page = words(rooms.rows);
  assert.deepEqual(page, words(own.map(item => item.room!)), "the property's page and 單位與房間 say the same");
  return { page, todos: todos.map(item => [at_(item.roomId), item.text, item.detail, item.action?.href]),
    sentence: (({ occupied, total, counts }) => ({ occupied, total, counts }))(propertySummary(data.rows, rooms)),
    filter: Object.fromEntries((["overdue", "reported", "ending", "vacant"] as const).map(key => [key, roomsUnder(cells, key).map(cell => at_(cell.id)).sort((a, b) => a - b)])),
    cells: cells.map(cell => [at_(cell.id), cell.word, cell.kind, cell.name, cell.owed ?? null, cell.amount]), panels: roomPanels("示範公寓", data.rows, cells, rooms, todos, go, "zh-TW"),
    units: listSummary("units", { ...units, rows: own }, "zh-TW"), turns: own.map(item => [at_(item.id), item.turn]), home: [one.status, one.turn, one.occupied, one.rooms],
    // While lease_end_invoices is off, 收款 doesn't list an ended lease. 租約 follows it with the part a lease stands in, and with 「已回報・待確認」, whose
    // button leads to 收款. 「已結束」 and the days don't change.
    leases: as.role === "admin" ? await (async () => { const list = await readMgt175List(admin, "leases"); assert.ok(list.state === "ready");
      return list.rows.filter(item => item.place?.startsWith(one.name) && (switched || item.id !== reported)).map(item => [item.id, status(item, "zh-TW").status, leaseDay(item, "zh-TW"), item.debt, ...(switched ? [item.turn] : [])]); })() : null };
}

test("before and after the nightly job (expire_formed_leases) everything reads the same: rows, number, filters, things to do and 「已結束」, for 管理員 and 會計, with lease_end_invoices off and on", async () => {
  const at = await home(12), [late, later, paid, reported, older, both, joined, invited, paidInvited, next, never, lives] = at.rooms;
  // An on-time move-out: the last day of the lease is the day the tenant moved out, yesterday.
  const left = (room: string, name: string) => lease(at, room, { name, from: -300, to: -1, out: -1 }), before = (room: string, name: string) => lease(at, room, { name, from: -900, to: -400, out: -400, status: "ended" });
  const contactOf = async (id: string) => (await q("SELECT contact_id::text AS id FROM lease_parties WHERE lease_id=$1", [id]))[0].id;
  const ids = { late: await left(late, "甲一"), later: await left(later, "甲二"), paid: await left(paid, "甲三"), reported: await left(reported, "甲四"), older: await left(older, "甲五"), both: await left(both, "甲六"), joined: await left(joined, "甲七"),
    invited: await left(invited, "甲八"), paidInvited: await left(paidInvited, "甲九"), next: await left(next, "甲十") };
  const first = { older: await before(older, "早一"), both: await before(both, "早二") };
  const running = await lease(at, next, { name: "接手一", from: 9, to: 400, status: "pending_signature" }); await lease(at, lives, { name: "住一", from: -300, to: 300 });
  await bill(at, ids.late, 100000, -20); await bill(at, ids.later, 200000, 10); await bill(at, ids.reported, 400000, -1, "open", true); await bill(at, first.older, 500000, -420);
  await bill(at, first.both, 600000, -420); await bill(at, ids.both, 650000, -20); await bill(at, ids.joined, 700000, -20); await bill(at, ids.invited, 800000, -20); await bill(at, ids.next, 900000, -20);
  for (const id of [ids.paid, ids.paidInvited, ids.older]) await paidBill(at, id, 300000);
  await q("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source) VALUES($1,$2,$3,$4,'TWD',400000,$5,'bank_transfer','submitted','tenant_portal')", [ORG, at.property, ids.reported, await contactOf(ids.reported), day(-1)]);
  // 甲七 came by an invitation to this very room, and stays a former tenant. For two rooms the next tenant is invited, and for one that was never let.
  await q("UPDATE contacts SET user_id=$2 WHERE id=$1", [await contactOf(ids.joined), USERS.tenant]);
  await q("INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,status,accepted_by,accepted_at,created_at,invited_by) VALUES($1,'tenant',$2,$3,$4,'accepted',$5,now()-interval '310 days',now()-interval '311 days',$6)", [ORG, await contactOf(ids.joined), joined, randomUUID(), USERS.tenant, USERS.admin]);
  const waiting: string[] = [];
  for (const room of [invited, paidInvited, never]) {
    waiting.push((await q("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'下一位',true) RETURNING id::text", [ORG]))[0].id);
    await q("INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,expires_at,invited_by) VALUES($1,'tenant',$2,$3,$4,now()+interval '7 days',$5)", [ORG, waiting.at(-1), room, randomUUID(), USERS.admin]);
  }
  const all = async () => { const out: Record<string, Awaited<ReturnType<typeof said_>>> = {};
    for (const on of [false, true]) { await flag("lease_end_invoices", on); for (const as of [admin, accountant]) out[`lease_end_invoices ${on ? "on" : "off"}, ${as.role}`] = await said_(as, at, on, ids.reported); }
    await flag("lease_end_invoices", false); return out; };
  const former = async () => Promise.all([late, older, both, next].map(async room => (({ former: last, earlier }) => ({ last, earlier }))(await model(admin, room)))), states = () => q("SELECT id::text,status::text FROM leases WHERE id=ANY($1::uuid[]) AND status='active'", [Object.values(ids)]);
  const were = await all(), lines = await former(); assert.equal((await states()).length, 10);
  await q("SELECT public.expire_formed_leases()"); assert.deepEqual(await states(), [], "the job has ended every one of them");
  const now = await all();
  for (const [what, then] of Object.entries(were)) for (const part of Object.keys(then) as (keyof typeof then)[]) assert.deepEqual(now[what][part], then[part], `${part}, ${what}`);
  assert.deepEqual(await former(), lines, "the room's page: the former tenant and what they owe");
  // Always the last tenant who has left. 甲五 owes nothing; what 早一 owed before them stands on its own.
  assert.deepEqual(lines.map(({ last, earlier }) => [last?.leaseId, last?.tenant, last?.owed, earlier]), [[ids.late, "甲一", "100000", undefined], [ids.older, "甲五", null, { leaseId: first.older, owed: "500000" }], [ids.both, "甲六", "650000", undefined], [ids.next, "甲十", "900000", undefined]]);
  // And what it is that stays: with one former tenant or several, the latest who still owes.
  for (const [what, home_] of Object.entries(now)) {
    const row_ = (room: string) => { const { word, owed } = home_.page[at.rooms.indexOf(room)]; return [word, owed ? owedWords(owed, "zh-TW") : null, owed?.leaseId ?? null]; }, manages = what.endsWith("admin");
    assert.deepEqual([late, later, paid, older, both].map(row_), [["待出租", "已退租・待收 NT$1,000", ids.late], ["待出租", "已退租・待收 NT$2,000", ids.later], ["待出租", null, null], ["待出租", "已退租・待收 NT$5,000", first.older], ["待出租", "已退租・待收 NT$6,500", ids.both]], what);
    assert.deepEqual([joined, invited, paidInvited, never, next].map(row_), [["待出租", "已退租・待收 NT$7,000", ids.joined], [manages ? "已邀請・尚未加入" : "待出租", "已退租・待收 NT$8,000", ids.invited],
      ...[0, 1].map(() => [manages ? "已邀請・尚未加入" : "待出租", null, null]), ["待簽署", null, null]], what);
    assert.equal(home_.page[at.rooms.indexOf(next)].lease, running, what); assert.equal(home_.page[at.rooms.indexOf(reported)].counts, "reported", what);
    const overdue = [late, older, both, joined, invited].map(room => at.rooms.indexOf(room)), free = at.rooms.filter(room => room !== next && room !== lives).map(room => at.rooms.indexOf(room));
    assert.deepEqual([home_.filter.overdue, home_.filter.reported, home_.filter.vacant], [overdue, [3], free], what);
    assert.deepEqual(home_.sentence.counts.filter(item => item.status === "overdue" || item.status === "reported").map(item => [item.status, item.count]), [["reported", 1], ["overdue", 5]], what);
    assert.match(home_.units, /出租 1 間，10 間待出租/, what);
    // Whose bill it is: the name for 管理員, none for 會計.
    assert.deepEqual(home_.todos.filter(item => String(item[1]).includes("已退租")).map(item => item[2]).sort(), manages ? ["甲一", "早一", "甲六", "甲七", "甲八"].sort() : ["", "", "", "", ""], what);
  }
  const words = Object.fromEntries((await Promise.all(Object.values(ids).map(async id => [id, await listed(id)]))) as [string, string[]][]);
  for (const [id, [word, when]] of Object.entries(words)) assert.deepEqual([word, when], ["已結束", `${said(-1)} 已搬出`], id);
  await flag("lease_end_invoices", true); assert.equal((await listed(ids.late))[0], "已結束", "also while 收款 lists the lease with its overdue bill"); await flag("lease_end_invoices", false);
});

test("the next tenant joined, and their lease was made and cancelled: the row keeps their name while the former lease is active and once the job has ended it", async () => {
  const at = await home(2), [early, onTime] = at.rooms, joined: string[] = [];
  for (const [room, to] of [[early, 200], [onTime, -1]] as const) {
    await lease(at, room, { name: "走查酉", from: -300, to, out: -1 });
    const [{ id }] = await q("SELECT contact_id::text AS id FROM lease_parties WHERE lease_id=$1", [await lease(at, room, { name: "走查戌", from: 9, to: 400, status: "cancelled" })]), user = randomUUID();
    await q("INSERT INTO auth.users(id,email,role,aud,last_sign_in_at) VALUES($1,$2,'authenticated','authenticated',now())", [user, `${user}@example.test`]);
    await q("UPDATE contacts SET user_id=$2 WHERE id=$1", [id, user]);
    await q("INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,status,accepted_by,accepted_at,created_at,invited_by) VALUES($1,'tenant',$2,$3,$4,'accepted',$5,now()-interval '1 day',now()-interval '2 days',$6)", [ORG, id, room, randomUUID(), user, USERS.admin]);
    joined.push(id);
  }
  const keeps = async (what: string) => { const rows = (await pageRows(admin, at)).rows;
    for (const [n, room] of at.rooms.entries()) {
      assert.deepEqual(await row(admin, at, room), { word: "已加入・尚未建立租約", person: "走查戌", lease: null, owed: null, bills: null }, `${what}, room ${n + 1}`);
      const found = rows.find(item => item.id === room)!; assert.deepEqual([found.invite?.contactId, found.inviteAvailable], [joined[n], false], `${what}, room ${n + 1}: 「邀請租客」 isn't offered again`);
    } };
  await keeps("before the job");
  await q("SELECT public.expire_formed_leases()");
  assert.deepEqual(await q("SELECT target_room_id::text AS id,status::text FROM leases WHERE property_id=$1 AND status<>'cancelled' ORDER BY end_date DESC", [at.property]), [{ id: early, status: "active" }, { id: onTime, status: "ended" }]);
  await keeps("after the job");
  assert.deepEqual((await readNextTenant(admin, early))?.people.map(person => [person.contactId, person.state]), [[joined[0], "joined"]], "the room's page names them too");
});

// ---- the cost ------------------------------------------------------------------------------------------------------------
const wire = Client.prototype as unknown as { query: (...args: unknown[]) => Promise<{ rows: { n: number }[] }> }, send = wire.query;
let log: { statements: number; rows: number; plans: Look[] } | null = null;
type Node = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; "Total Cost": number; "Actual Rows": number; "Actual Loops": number; "Rows Removed by Filter"?: number; Plans?: Node[] };
type Explained = { Plan: Node; "Planning Time": number; "Execution Time": number; JIT?: { Timing?: { Total?: number } } };
/** Milliseconds, with the database compiling the statement first (on) and not (off, as on staging). */
type Look = { cost?: number; off?: { ms: number }; on?: { ms: number; jit: number | null }; most?: string[]; planned?: string[]; stopped?: string[] };
/** Every node with what it read or passed on in all its loops, as the database counted. */
const nodes = (node: Node): { name: string; rows: number; cost: number }[] => [{ cost: Math.round(node["Total Cost"]), name: [node["Node Type"], node["Index Name"] ?? node["Relation Name"]].filter(Boolean).join(" "),
  rows: Math.round((node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"]) }, ...(node.Plans ?? []).flatMap(nodes)];
const named = (list: { name: string; rows: number }[]) => list.map(node => `${node.name}: ${node.rows}`);
/** Only to be read: the statement's cost, time and largest nodes, in its own transaction, which stays as it was. */
async function look(client: unknown, sql: string, values: unknown): Promise<Look> {
  const ask = (text: string, given?: unknown) => send.call(client, text, given), out: Look = {};
  const explain = async (how: string) => ((await ask(`EXPLAIN (${how}FORMAT JSON) ${sql}`, values)).rows as unknown as { "QUERY PLAN": Explained[] }[])[0]["QUERY PLAN"][0];
  const plan = (await explain("")).Plan; out.cost = Math.round(plan["Total Cost"]);
  for (const jit of ["off", "on"] as const) {
    if (out.stopped) break;
    await ask("SAVEPOINT look");
    try {
      await ask("SET LOCAL statement_timeout = '40s'"); await ask(`SET LOCAL jit = ${jit}`); const ran = await explain("ANALYZE, "), ms = Math.round(ran["Execution Time"]);
      if (jit === "on") out.on = { ms, jit: Math.round(ran.JIT?.Timing?.Total ?? 0) || null };
      else { out.off = { ms }; out.most = named(nodes(ran.Plan).sort((a, b) => b.rows - a.rows).slice(0, 12)); }
    } catch (error) {
      // Not even in 40 seconds: then the dearest nodes of the estimate say where to look.
      (out.stopped ??= []).push(`jit ${jit}: ${(error as Error).message}`); out.planned = nodes(plan).sort((a, b) => b.cost - a.cost).slice(0, 12).map(node => `${node.name}: ${node.cost}`);
    }
    await ask("ROLLBACK TO SAVEPOINT look");
  }
  return out;
}
const READ = "SELECT sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::float8 AS n FROM pg_stat_xact_all_tables WHERE schemaname='public' AND relname IN ('leases','invoices','lease_parties','contacts')";
wire.query = function (this: unknown, ...args) {
  const sql = args[0]; if (!log || this === db || typeof sql !== "string") return send.apply(this, args);
  const current = log; current.statements++;
  if (!sql.startsWith("WITH pins AS")) return send.apply(this, args);
  // Then the list runs as the app runs it, with its own limit of eight seconds and as this database is set up: too slow here is a fault as well.
  return (async () => { current.plans.push(await look(this, sql, args[1]));
    const from = Number((await send.call(this, READ)).rows[0].n), result = await send.apply(this, args); current.rows += Number((await send.call(this, READ)).rows[0].n) - from; return result; })();
};
test.after(() => { wire.query = send; });
async function cost<T>(run: () => Promise<T>) { const mine: { statements: number; rows: number; plans: Look[] } = log = { statements: 0, rows: 0, plans: [] }; try { await run(); return mine; } finally { log = null; } }
/** The lists as they were on main before this change: the files that build their statements from there, everything else as it is now. */
const MAIN = "901227830859f68cd9a119154135f8ab5ad6681b", BUILD = ["mgt175-lists", "b3-property", "property-occupancy", "b3-leases", "b3-money-month", "room-invite"];
const here = createRequire(import.meta.url), were = new Map<string, Record<string, unknown>>();
function onMain(name: string): Record<string, unknown> {
  const known = were.get(name); if (known) return known;
  const mine: Record<string, unknown> = {}; were.set(name, mine);
  const source = execFileSync("git", ["show", `${MAIN}:src/server/${name}.ts`], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
  new Function("require", "exports", outputText)((asked: string) => BUILD.includes(asked.replace(/^\.\//, "")) ? onMain(asked.replace(/^\.\//, "")) : here(asked), mine);
  return mine;
}
/** Every third room: a tenant who has left with a bill, one who has left with a next lease, one who lives there. */
async function many(rooms: number) {
  const at = await home(rooms);
  await q(`WITH r AS (SELECT id,unit_id,row_number() OVER (ORDER BY label) AS n FROM rooms WHERE unit_id=ANY($3::uuid[])),
    l AS (INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
      SELECT $1,$2,unit_id,id,'active','imported',CASE k WHEN 0 THEN $4::date-300 ELSE $4::date+9 END,CASE k WHEN 0 THEN $4::date+200 ELSE $4::date+300 END,
        CASE WHEN k=0 AND n%3<2 THEN $4::date-2 END,'TWD',1200000+100000*k FROM r CROSS JOIN generate_series(0,1) k WHERE k=0 OR n%3=1 RETURNING id),
    c AS (INSERT INTO contacts(org_id,display_name,is_tenant) SELECT $1,'Synthetic '||n,true FROM generate_series(1,(SELECT count(*) FROM l)) n RETURNING id),
    p AS (INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,x.id,y.id,'primary' FROM (SELECT id,row_number() OVER () AS n FROM l) x JOIN (SELECT id,row_number() OVER () AS n FROM c) y USING(n))
    INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor) SELECT $1,$2,id,gen_random_uuid()::text,'TWD',$4::date-40,date_trunc('month',$4::date-40)::date,'open',100000 FROM l`,
    [ORG, at.property, at.units, today]);
  await q("ANALYZE"); return at;
}
/** Ten years of former leases for every room, each with twelve paid bills. Rows only, without what the app does for a new lease or bill. */
async function years(at: At) {
  const tables = ["leases", "contacts", "lease_parties", "invoices"];
  for (const table of tables) await q(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  try {
    await q(`WITH l AS (INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
        SELECT $1,$2,unit_id,id,'ended','imported',$4::date-300-365*y,$4::date+64-365*y,$4::date+64-365*y,'TWD',1200000 FROM rooms CROSS JOIN generate_series(1,10) y WHERE unit_id=ANY($3::uuid[]) RETURNING id,start_date),
      c AS (INSERT INTO contacts(org_id,display_name,is_tenant) SELECT $1,'Former '||n,true FROM generate_series(1,(SELECT count(*) FROM l)) n RETURNING id),
      p AS (INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,x.id,y.id,'primary' FROM (SELECT id,row_number() OVER () AS n FROM l) x JOIN (SELECT id,row_number() OVER () AS n FROM c) y USING(n))
      INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor)
        SELECT $1,$2,id,gen_random_uuid()::text,'TWD',d+4,d,'paid',1200000,1200000 FROM l CROSS JOIN generate_series(0,11) m CROSS JOIN LATERAL (SELECT (date_trunc('month',start_date)+m*interval '1 month')::date AS d) f`,
      [ORG, at.property, at.units, today]);
  } finally { for (const table of tables) await q(`ALTER TABLE ${table} ENABLE TRIGGER USER`); }
  await q("ANALYZE");
}
test("the lists ask as often for 600 leases as for 60 and read no more rows for each; the property's page asks once for all rooms whose tenant has left", async t => {
  const size = async () => Number((await q<{ n: string }>("SELECT count(*) AS n FROM leases WHERE org_id=$1", [ORG]))[0].n), found: Record<string, { leases: number; statements: number; rows: number }[]> = { units: [], leases: [], properties: [] }, states: string[] = [];
  // Without the older files (a checkout without its history) only the comparison is missing.
  let before: typeof readMgt175List | null = null;
  try { before = onMain("mgt175-lists").readMgt175List as typeof readMgt175List; } catch (error) { t.diagnostic(`as on main: missing, ${(error as Error).message}`); }
  for (const more of [45, 405]) {
    await many(more); const leases = await size();
    for (const kind of ["units", "leases", "properties"] as const) {
      let state = ""; const { statements, rows, plans } = await cost(async () => { state = (await readMgt175List(admin, kind)).state; });
      found[kind].push({ leases, statements, rows: Math.round(rows / leases * 10) / 10 }); states.push(state);
      t.diagnostic(`${kind}, ${leases} leases: ${state}, ${rows} rows, ${JSON.stringify(plans)}`);
      // Only to be read, at both sizes: the same list of the same leases as main asks for it. Whatever comes of it, this test goes on.
      if (before) try {
        const older = before; let then = ""; const old = await cost(async () => { then = (await older(admin, kind)).state; });
        t.diagnostic(`${kind}, ${leases} leases, as on main: ${then}, ${old.statements} statements, ${old.rows} rows, ${JSON.stringify(old.plans)}`);
      } catch (error) { t.diagnostic(`${kind}, ${leases} leases, as on main: missing, ${(error as Error).message}`); }
    }
  }
  t.diagnostic(`rows of leases, lease_parties, contacts and invoices per lease: ${JSON.stringify(found)}`);
  assert.deepEqual(states, Array(6).fill("ready")); assert.ok(found.units[0].leases >= 60 && found.units[1].leases >= 600, JSON.stringify(found));
  for (const [kind, [small, large]] of Object.entries(found)) { assert.equal(large.statements, small.statements, kind); assert.ok(large.rows <= small.rows + 5, `${kind}: ${small.rows} and ${large.rows} rows for each lease`); }
  // A room whose tenant has left costs the page no statement of its own.
  const at = await home(8); for (const room of at.rooms) await lease(at, room, { name: "走查戊", from: -300, to: 200 });
  const page = async () => (await cost(() => pageRows(admin, at))).statements, letNow = await page();
  await q("UPDATE leases SET moved_out_on=$2 WHERE property_id=$1 AND target_room_id=$3", [at.property, day(-2), at.rooms[0]]); const oneLeft = await page();
  await q("UPDATE leases SET moved_out_on=$2 WHERE property_id=$1", [at.property, day(-2)]); const allLeft = await page();
  t.diagnostic(`statements of a property's page with 8 rooms: all let ${letNow}, one free after a move-out ${oneLeft}, all free after a move-out ${allLeft}`);
  assert.ok(allLeft <= oneLeft, `${oneLeft} and ${allLeft}`);
  // Only to be read, without a limit: what years of former leases add to 單位與房間 and 物件.
  const lived = await many(30), read = async () => { const out: Record<string, number> = {}; for (const kind of ["units", "properties"] as const) { const { rows, plans } = await cost(() => readMgt175List(admin, kind)); out[kind] = rows; t.diagnostic(`${kind}: ${rows} rows, ${JSON.stringify(plans)}`); } return out; };
  const young = await read(); await years(lived); const old = await read();
  t.diagnostic(`30 rooms, first without and then with ten ended leases each, twelve paid bills a lease: 單位與房間 ${young.units} and ${old.units} rows, 物件 ${young.properties} and ${old.properties}`);
});

// The database counts its tables whenever it gets to it; right after an import it knows nothing of them. Joined in one go, the bills of a room's
// former lease were then looked for among all bills of the company, once for each room.
test("what a former tenant owes is read by the lease's own number, whatever the database knows about its tables", async t => {
  const size = async () => Number((await q<{ n: string }>("SELECT count(*) AS n FROM invoices WHERE org_id=$1", [ORG]))[0].n); if (await size() < 600) await many(450);
  const at = await many(30), tables = ["properties", "units", "rooms", "leases", "invoices", "lease_parties", "contacts"], bills = await size(), found: [string, number][] = [], plans = new Map<string, string[]>();
  assert.ok(bills >= 600, `${bills} bills in the company; at least 600 are needed to tell a lease's own from all`);
  for (const [about, known] of knownStates(tables)) found.push([about, await tx(accountant.userId, async client => {
    const read = async () => Number((await client.query<{ n: number }>(READ.replace(/relname IN \(.*?\)/, "relname='invoices'"))).rows[0].n), from = await read();
    const sql = `SELECT ${formerOwedSql("$1", "$3::date", "false", "true")} AS former FROM (${propertyTargetsSql("$1", "$2::uuid")}) t`, values = [ORG, at.property, today];
    const { rows } = await client.query<{ former: { amount: string } | null }>(sql, values);
    assert.equal(rows.filter(row => row.former?.amount === "100000").length, 20, about);
    const spent = await read() - from, [plan] = (await client.query<{ "QUERY PLAN": Explained[] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, values)).rows[0]["QUERY PLAN"], way = named(nodes(plan.Plan)).join(", ");
    plans.set(way, [...(plans.get(way) ?? []), about]); await client.query("ROLLBACK"); return spent;
  }, { orgId: ORG, environment: "live" }, { first: client => knowsOnly(client, tables, known) })]);
  t.diagnostic(`bills read for the 20 former leases of 30 rooms, ${bills} bills in the company: ${JSON.stringify(found)}`);
  for (const [way, states] of plans) t.diagnostic(`known: ${states.join("; ")}: ${way}`);
  // One bill for each lease. Looked for among the company's, they would be all of them for each of the 20.
  for (const [about, rows] of found) assert.ok(rows > 0 && rows < bills, `${about}: ${rows}`);
});
