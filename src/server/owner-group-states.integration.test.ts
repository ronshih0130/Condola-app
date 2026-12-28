// PLT-60 (20270101000040): how a rent stands in a month and whether a report is there, for a LINE group of owners and for the owner's page. The real functions; every name and id is made up.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { ownerUnit } from "./b092-owner-unit";
import { ownerUnits } from "./b092-owner-units";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { ownerGroupCopy as copy } from "@/i18n/lanes/line-owner-group";
import type { HelperEvent } from "./line/helper/events";
import { createOwnerGroup } from "./line/owner-group/respond";
import { OWNER_GROUP_NOTICE_VERSION as NOTICE, ownerGroupStore, type OwnerAsked } from "./line/owner-group/store";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, NAME = "20270101000040_owner_group_states", CHOICE = "20270101000060_owner_group_choice", POLICY = "test-policy-names-groups-and-ai";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, channel: string, today: string;
const q = async <T extends object = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const one = async <T = string>(sql: string, values: unknown[] = []) => Object.values((await q(sql, values))[0])[0] as T;
const hex = () => randomBytes(32).toString("hex"), ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
type Who = { user: string; org?: string; env?: string };
async function as<T>(who: Who | "service_role" | "anon", sql: string, values: unknown[] = []): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try {
    await c.query("BEGIN");
    if (typeof who === "object") await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)", [who.user, who.org ?? ORG_ID, who.env ?? "live"]);
    await asApiRole(c, typeof who === "object" ? "authenticated" : who);
    const value = (await c.query(sql, values)).rows[0]?.v as T; await c.query("COMMIT"); return value;
  } finally { await c.end(); }
}

type Link = { line: string; identity: string };
type Person = Link & { contact: string; user: string; home: string };
type Group = { id: string; hash: string };
const home = (org = ORG_ID) => one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [org, `Synthetic ${randomUUID()}`]);
const owns = (contact: string, property: string, org = ORG_ID) => q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from) VALUES($1,$2,$3,false,$4::date-400)", [org, property, contact, today]);
/** Connected, with a number the server could ask LINE about. It is no real one: only its form is right. */
async function connect(contact: string, user: string, persona: string, org = ORG_ID): Promise<Link> {
  const line = hex(), identity = await one("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,$4) RETURNING id::text", [channel, line, user, persona]);
  const link = await one("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,identity_verified_at,persona,is_friend) VALUES($1,$2,$3,'linked',now(),$4,now(),$5,true) RETURNING id::text", [org, contact, channel, identity, persona]);
  await q("INSERT INTO app.b137_line_recipients(link_id,identity_id,provider_user_hash,provider_id,recipient_id) SELECT $1,$2,$3,line_provider_id,$4 FROM line_channels WHERE id=$5", [link, identity, line, `v1:${"A".repeat(82)}`, channel]);
  return { line, identity };
}
async function owner(org = ORG_ID): Promise<Person> {
  const made = await syntheticOwner(db, org), user = made.session.userId, property = await home(org); await owns(made.contact, property, org);
  return { contact: made.contact, user, home: property, ...await connect(made.contact, user, "owner", org) };
}
/** Somebody who rents this home and is connected as a tenant. */
async function tenantOf(property: string, contact?: string) {
  const unit = await one("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,left(gen_random_uuid()::text,8)) RETURNING id::text", [ORG_ID, property]);
  const lease = await one("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,status,esign_status) VALUES($1,$2,$3,$3,$4::date-30,$4::date+300,'TWD',0,'active','imported') RETURNING id::text", [ORG_ID, property, unit, today]);
  let person: { contact: string; user: string } & Partial<Link>;
  if (contact) person = { contact, user: await one("SELECT user_id::text FROM contacts WHERE id=$1", [contact]) };
  else { const made = await syntheticOwner(db); person = { contact: made.contact, user: made.session.userId }; await q("UPDATE contacts SET is_owner=false,is_tenant=true WHERE id=$1", [made.contact]); Object.assign(person, await connect(made.contact, person.user, "tenant")); }
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, person.contact]); return { ...person, lease } as { contact: string; user: string; lease: string } & Link;
}
async function vendorAccount(contact: string, user: string) {
  const invite = await one("INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 day') RETURNING id::text", [ORG_ID, contact, user, hex(), USERS.admin]);
  await q("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, contact, user, invite]);
}
/** A bill that was withdrawn or written off: only with its record, in one transaction. */
async function withdraw(invoice: string, kind: "void" | "written_off" = "void") {
  await q("BEGIN"); try {
    const request = randomUUID(); await q("INSERT INTO app.b124_stop_commands(org_id,actor_id,request_id,lease_id,bill_month,kind,reason_digest,invoice_ids,outcome) SELECT org_id,$2,$3,lease_id,date_trunc('month',period_start)::date,$5,$4,ARRAY[id],'stopped' FROM invoices WHERE id=$1", [invoice, USERS.admin, request, "a".repeat(64), kind]);
    await q("INSERT INTO app.b124_invoice_stops(org_id,lease_id,invoice_id,bill_month,actor_id,request_id,kind,reason,amount_minor,currency,tx_id) SELECT org_id,lease_id,id,date_trunc('month',period_start)::date,$2,$3,$4,'Synthetic',1200000,'TWD',txid_current() FROM invoices WHERE id=$1", [invoice, USERS.admin, request, kind]);
    await q(kind === "void" ? "UPDATE invoices SET status='void',voided_at=clock_timestamp(),void_reason='b124:stopped' WHERE id=$1" : "UPDATE invoices SET status='written_off' WHERE id=$1", [invoice]); await q("COMMIT");
  } catch (problem) { await q("ROLLBACK"); throw problem; }
}
/** A group that is started and told an hour ago. */
async function group(hash = hex()): Promise<Group> {
  return { hash, id: await one(`INSERT INTO app.owner_groups(org_id,line_channel_id,group_hash,token_hash,joined_at,shown_name,started_at,told_version,told_at)
    VALUES($1,$2,$3,$4,now()-interval '30 hours','Synthetic group',now()-interval '29 hours',$5,now()-interval '29 hours') RETURNING id::text`, [ORG_ID, channel, hash, hex(), NOTICE]) };
}
const heard = (g: Group, line: string | null, at = new Date(), policies = [POLICY]) => as<{ do: string; stop?: boolean } | null>("service_role", "SELECT app.owner_group_heard($1,$2,$3,$4,$5,$6) v", [channel, g.hash, line, at, NOTICE, policies]);
const moved = (g: { hash: string }, people: string[], left: boolean, at = new Date()) => as<{ do: string; round?: number } | null>("service_role", "SELECT app.owner_group_moved($1,$2,$3,$4,$5) v", [channel, g.hash, people, left, at]);
const asked = (g: Group, inside: string[], outside: string[], at = new Date()) => as("service_role", "SELECT app.owner_group_asked($1,$2::uuid[],$3::uuid[],$4) v", [g.id, inside, outside, at]);
test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  for (const key of ["line_platform", "owner_group", "vendor_account"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"owner_group":true,"vendor_account":true,"brand_v2":true,"brand_v3":true,"brand_v4":true}'::jsonb WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  channel = await one("SELECT id::text FROM line_channels WHERE mode='platform_default' AND is_active");
  await q("UPDATE line_channels SET liff_id_tenant='local-tenant' WHERE id=$1", [channel]); await q("SELECT app.b033_channel_verify($1)", [channel]);
  today = await one("SELECT (now() AT TIME ZONE timezone)::date::text FROM organizations WHERE id=$1", [ORG_ID]); await decisionSession(db, USERS.admin, "staff", "admin");
});
test.after(async () => { await db?.end(); try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

/** YYYY-MM-DD, the n-th month from this one. */
const month = (n: number, day = "01") => `${new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7)}-${day}`;
const unit = (property: string, label: string, mode = "whole_unit") => one("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,$4) RETURNING id::text", [ORG_ID, property, label, mode]);
const room = (of: string, label: string) => one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,$3) RETURNING id::text", [ORG_ID, of, label]);
const lease = (property: string, of: string, into: string | null = null, { status = "active", start = "2001-01-01" } = {}) => one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
  VALUES($1,$2,$3,$4,$5,$6,'imported',$7::date,'2099-12-31','TWD',1200000) RETURNING id::text`, [ORG_ID, property, of, into ? null : of, into, status, start]);
/** A sent bill of one month, `due` days from today. */
async function bill(of: string, from = month(0), { total = 1200000, due = -3, to = "", status = "open" } = {}) {
  const id = await one(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status)
    SELECT $1,property_id,id,$3,'TWD',$4::date+$5::int,$6::date,coalesce(nullif($7,'')::date,($6::date+interval '1 month')::date-1),$8 FROM leases WHERE id=$2 RETURNING id::text`, [ORG_ID, of, randomUUID(), today, due, from, to, status]);
  await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3::bigint,$3::bigint)", [ORG_ID, id, total]); return id;
}
async function paid(of: string, invoice: string | null, amount: number, on: string, status = "confirmed") {
  const id = await one(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at,rejected_reason)
    SELECT $1,property_id,id,'TWD',$3,$4::date,'bank_transfer',$5::payment_status,CASE WHEN $5='confirmed' THEN 'manager_entry' ELSE 'tenant_portal' END::payment_source,CASE WHEN $5='confirmed' THEN $6::uuid END,CASE WHEN $5='confirmed' THEN now() END,CASE WHEN $5='rejected' THEN 'Synthetic' END
    FROM leases WHERE id=$2 RETURNING id::text`, [ORG_ID, of, amount, on, status, USERS.admin]);
  if (invoice) await q("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [ORG_ID, id, invoice, amount]); return id;
}
type State = { unit: string; room: string | null; state: string; day: string | null; billed: boolean; rest: string | null };
const states = (homes: string[], months: string[] | null = null) => q<State>("SELECT unit_id::text unit,room_id::text room,state,day::text,billed,rest_minor::text rest FROM app.owner_space_month($1,$2::uuid[],$3::date[])", [ORG_ID, homes, months]);
const state = async (home: string, months: string[] | null = null) => { const rows = await states([home], months); assert.equal(rows.length, 1); return [rows[0].state, rows[0].day, rows[0].rest]; };

type Room = { name: string; month?: string; state: string; day?: string; rest?: string; currency?: string };
type Repair = { name: string; what: string; state: string; day: string };
type Facts = { kind: string; where?: string[]; until?: string; or?: string; paid?: number; spaces?: number; name?: string; blank?: number; empty?: string[]; n?: number; loose?: number; repairs?: Repair[]; room?: boolean; month?: string; rooms?: Room[]; state?: string; day?: string; sum?: string; currency?: string };
type Ask = { question?: string; month?: string | null; until?: string | null; open?: boolean; units?: string[] | null; rooms?: (string | null)[] | null; one?: boolean; kind?: string | null; sums?: boolean; line?: string | null; policies?: string[] };
const args = (g: Group, { question = "paid", month: when = null, until = null, open = false, units = null, rooms = units && units.map(() => null), one: single = false, kind = null, sums = false, line = null, policies = [POLICY] }: Ask) => [channel, g.hash, line, new Date(), NOTICE, policies, question, when, until, open, units, rooms, single, kind, sums];
const reply = (g: Group, ask: Ask = {}) => as<{ id: string; orgId: string; facts: Facts } | null>("service_role", "SELECT app.owner_group_reply($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::uuid[],$12::uuid[],$13,$14,$15) v", args(g, ask));
const holds = (g: Group, id: string, ask: Ask = {}) => as<boolean>("service_role", "SELECT app.owner_group_reply_holds($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::uuid[],$13::uuid[],$14,$15,$16) v", [id, ...args(g, ask)]);
/** The facts alone, as if nothing had been asked before. */
const facts = async (g: Group, ask: Ask = {}) => { await q("DELETE FROM app.owner_group_answers"); await q("DELETE FROM app.owner_group_days"); return bare((await reply(g, ask))?.facts ?? null); };
/** Every answer names its homes, and every room comes with its home before it. That is held here once for all, so the tests below can name the rooms alone. */
function bare(got: Facts | null): Facts | null {
  if (!got || ["button", "which", "which_year", "which_month", "which_report", "nowhere"].includes(got.kind)) { if (!got) return null; const { where: _, ...rest } = got; return rest; }
  const { where, ...rest } = got; assert.ok(where?.length && where.every(name => name.startsWith("Synthetic ")), JSON.stringify(got));
  const strip = (name: string) => { const home = where.find(one => name.startsWith(`${one} `)); assert.ok(home, `${name} of ${where}`); return name.slice(home.length + 1); };
  return { ...rest, ...rest.name && { name: strip(rest.name) }, ...rest.empty && { empty: rest.empty.map(strip) }, ...rest.rooms && { rooms: rest.rooms.map(row => ({ ...row, name: strip(row.name) })) }, ...rest.repairs && { repairs: rest.repairs.map(row => ({ ...row, name: strip(row.name) })) } };
}
/** A group with these owners in it, just seen there. */
async function groupOf(...people: Person[]) { const g = await group(); for (const person of people) await heard(g, person.line); return g; }
const amounts = async (on: boolean) => {
  await q("INSERT INTO platform_settings(key,value) VALUES('owner_group_amounts',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify({ enabled: on, allowed_org_ids: [ORG_ID] })]);
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('owner_group_amounts',$2::boolean) WHERE id=$1", [ORG_ID, on]);
};

test("PLT-60 a room in a month: paid, open, a part, a waiting report, no bill, nobody there", async () => {
  const at = await home(), of = await unit(at, "302"); assert.deepEqual(await state(at), ["vacant", null, null]); const rents = await lease(at, of); assert.deepEqual(await state(at), ["no_bill", null, null]);
  await bill(rents, month(0), { status: "draft" }); assert.deepEqual(await state(at), ["no_bill", null, null], "a draft is no bill");
  const due = await one("SELECT ($1::date-3)::text", [today]), before = await one("SELECT ($1::date-1)::text", [today]), one_ = await bill(rents); assert.deepEqual(await state(at), ["open", due, null]);
  await paid(rents, null, 1200000, before, "rejected"); assert.deepEqual((await state(at))[0], "open", "a refused report isn't waiting"); const waits = await paid(rents, null, 1200000, before, "submitted"); assert.deepEqual(await state(at), ["reported", before, null]);
  assert.deepEqual(await state(at, [month(-1)]), ["none", null, null], "a past month without a bill"); assert.deepEqual(await state(at, [month(-40)]), ["none", null, null]); await q("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE id=$1", [waits]);
  await paid(rents, one_, 800000, before); assert.deepEqual(await state(at), ["partial", due, null], "past its day the owner's page names no sum"); const later = await bill(rents, month(0), { total: 100000, due: 5 }); assert.deepEqual(await state(at), ["partial", due, null], "two bills of a month are one answer, with the first day due");
  await paid(rents, one_, 400000, today); assert.deepEqual(await state(at), ["partial", await one("SELECT ($1::date+5)::text", [today]), "100000"]); await paid(rents, later, 100000, before); assert.deepEqual(await state(at), ["paid", today, null], "the day of the last payment");
  await paid(rents, null, 5000, today, "submitted"); assert.equal((await state(at))[0], "paid", "what is fully confirmed stays so"); assert.deepEqual((await states([at], [month(0), month(-1), month(0, "15")])).length, 2, "each month once");
});
test("PLT-60 a room in a month: where the words would be wrong it says so, and doesn't guess", async () => {
  const fresh = async () => { const at = await home(), of = await unit(at, "302"), rents = await lease(at, of); return { at, of, rents }; };
  const a = await fresh(), used = await bill(a.rents); await q("ALTER TABLE invoices DISABLE TRIGGER USER"); try { await q("UPDATE invoices SET deposit_settled_minor=100 WHERE id=$1", [used]); } finally { await q("ALTER TABLE invoices ENABLE TRIGGER USER"); } assert.equal((await state(a.at))[0], "unclear", "a deposit was used");
  const w = await fresh(), given = await bill(w.rents); assert.equal((await state(w.at))[0], "open"); await withdraw(given, "written_off"); assert.equal((await state(w.at))[0], "unclear", "a bill that was written off isn't owed, and isn't paid either"); await bill(w.rents); assert.equal((await state(w.at))[0], "unclear", "nor beside another one");
  const b = await fresh(); await bill(b.rents, month(-1), { to: month(1, "05") }); assert.equal((await state(b.at))[0], "unclear", "one bill for several months"); assert.equal((await state(b.at, [month(-1)]))[0], "open");
  const c = await fresh(), old = await lease(c.at, c.of, null, { status: "ended", start: "2000-01-01" }); await bill(c.rents); assert.equal((await state(c.at))[0], "open"); await bill(old); assert.equal((await state(c.at))[0], "unclear", "two leases with a bill in the month");
  const d = await home(), empty = await unit(d, "303"); await lease(d, empty, null, { start: month(1) }); assert.equal((await state(d))[0], "unclear", "somebody is about to move in");
  const e = await fresh(), before = await lease(e.at, e.of, null, { status: "ended", start: "2000-01-01" }), due = await bill(e.rents); assert.equal((await state(e.at))[0], "open"); await paid(before, null, 1200000, today, "submitted"); assert.equal((await state(e.at))[0], "unclear", "a report that waits on the lease before may be about this month"); await paid(e.rents, due, 1200000, today); assert.equal((await state(e.at))[0], "paid", "what is confirmed is certain");
  const past = await fresh(), former = await lease(past.at, past.of, null, { status: "ended", start: "2000-01-01" }); await bill(past.rents); await paid(former, null, 1200000, month(-3), "submitted"); assert.equal((await state(past.at))[0], "open", "a report from long ago holds nothing back");
  // The first bill of an older lease carries the whole lease as its period. With a period on its rent line it is meant like that.
  const first = await fresh(), whole = await bill(first.rents, month(-4), { to: "2099-12-31", status: "paid" }); await bill(first.rents); assert.equal((await state(first.at))[0], "unclear", "a bill for all these months"); await q("UPDATE invoices SET source='move_in' WHERE id=$1", [whole]); assert.equal((await state(first.at))[0], "open"); assert.deepEqual([(await state(first.at, [month(-2)]))[0], (await state(first.at, [month(-4)]))[0]], ["none", "open"], "it stands for its first month alone");
  await q("UPDATE invoice_lines SET service_period=daterange('2001-01-01','2099-12-31','[]') WHERE invoice_id=$1", [whole]); assert.equal((await state(first.at))[0], "unclear");
  const f = await fresh(); await paid(await lease(f.at, f.of, null, { status: "ended", start: "2000-01-01" }), null, 5000, today, "submitted"); assert.equal((await state(f.at))[0], "unclear", "nor is there no bill then");
  const h = await fresh(); await bill(h.rents, month(-1, "15"), { to: month(0, "14") }); assert.equal((await state(h.at))[0], "unclear", "a bill from the 15th to the 14th is about this month too, so it isn't without one");
});
test("PLT-60 a month that is over is told by the lease that was billed then", async () => {
  const at = await home(), of = await unit(at, "302"), old = await lease(at, of, null, { status: "ended", start: "2000-01-01" }), now = await lease(at, of), then = await bill(old, month(-9), { due: -270 }), day = month(-9, "03"); await paid(old, then, 1200000, day); await bill(now);
  assert.deepEqual(await state(at, [month(-9)]), ["paid", day, null], "somebody else lives there now"); assert.equal((await state(at))[0], "open"); assert.equal((await state(at, [month(-8)]))[0], "none");
  await bill(now, month(-9)); assert.equal((await state(at, [month(-9)]))[0], "unclear", "two leases with a bill in it"); await bill(old, month(-6), { to: month(-5, "14") }); assert.equal((await state(at, [month(-5)]))[0], "unclear", "a bill from the month before runs into it");
  const next = await home(), room302 = await unit(next, "302"), ahead = await lease(next, room302), coming = await bill(ahead, month(1), { due: 40 }); assert.equal((await state(next, [month(1)]))[0], "open"); await withdraw(coming); assert.equal((await state(next, [month(1)]))[0], "none");
});
test("PLT-60 rooms of one flat stand for themselves, archived ones are left out, and only the homes that were asked for", async () => {
  const at = await home(), other = await home(), flat = await unit(at, "3F", "by_room"), a = await room(flat, "A"), b = await room(flat, "B"), gone = await room(flat, "X"); await unit(other, "1F"); await q("UPDATE rooms SET archived_at=now() WHERE id=$1", [gone]);
  await bill(await lease(at, flat, a)); assert.deepEqual((await states([at])).map(row => [row.room, row.state, row.billed]).sort(), [[a, "open", true], [b, "vacant", false]].sort()); assert.equal((await states([at, other])).length, 3); assert.deepEqual(await states([]), []);
  await q("UPDATE properties SET archived_at=now() WHERE id=$1", [other]); assert.equal((await states([at, other])).length, 2); assert.equal((await q("SELECT 1 FROM app.owner_space_month($1,$2::uuid[],NULL)", [ORG2_ID, [at]])).length, 0, "another company");
});
test("PLT-60 the group hears how its rooms stand: one, a home, all; sums only when the switch and the notice both say so", async () => {
  const a = await owner(), of = await unit(a.home, "302"), next = await unit(a.home, "305"), rents = await lease(a.home, of), invoice = await bill(rents, month(0), { due: 3 }), g = await groupOf(a), due = await one("SELECT ($1::date+3)::text", [today]), now = month(0).slice(0, 7); await paid(rents, invoice, 800000, today);
  assert.deepEqual(await facts(g, { units: [of] }), { kind: "rooms", month: now, rooms: [{ name: "302", state: "partial", day: due, billed: true }] }); assert.deepEqual((await facts(g))!.rooms!.map(row => [row.name, row.state]), [["302", "partial"], ["305", "vacant"]]);
  await amounts(true);
  try { assert.equal((await facts(g, { units: [of] }))!.rooms![0].rest, undefined, "not without the notice"); assert.deepEqual((await facts(g, { units: [of], sums: true }))!.rooms![0], { name: "302", state: "partial", day: due, billed: true, rest: "400000", currency: "TWD" }); } finally { await amounts(false); }
  assert.equal((await facts(g, { units: [of], sums: true }))!.rooms![0].rest, undefined, "not without the switch"); assert.doesNotMatch(JSON.stringify(await reply(g, { units: [next], sums: true })), /1200000|400000|Synthetic (?:owner|rent)/);
  const b = await owner(), second = await unit(b.home, "302"); await heard(g, b.line); await q("DELETE FROM app.owner_group_answers"); const whole = (await reply(g))!.facts, both = whole.rooms!; assert.equal(both.length, 3); assert.equal(whole.where!.length, 2); assert.ok(both.every(row => / 30[25]$/.test(row.name) && row.name.startsWith("Synthetic ")), "with two homes each room says which");
  assert.deepEqual(await facts(g, { units: [of, second], one: true }), { kind: "which" }, "302 is two rooms"); assert.equal((await facts(g, { units: [of, second] }))!.rooms!.length, 2, "two were named");
});
test("PLT-60 a home that isn't this group's gets the same words as one that doesn't exist, whatever is handed in", async () => {
  const a = await owner(), b = await owner(), mine = await unit(a.home, "302"), theirs = await unit(b.home, "302"), flat = await unit(a.home, "3F", "by_room"), inside = await room(flat, "A"), g = await groupOf(a); await bill(await lease(b.home, theirs));
  for (const units of [[theirs], [randomUUID()], []]) for (const question of ["paid", "report"]) assert.deepEqual(await facts(g, { units, question }), { kind: "nowhere" }, question);
  assert.deepEqual((await facts(g, { units: [mine, theirs] }))!.rooms!.map(row => row.name), ["302"]); assert.deepEqual(await facts(g, { units: [mine], rooms: [inside] }), { kind: "nowhere" }, "a room of another flat"); assert.equal((await facts(g, { units: [flat], rooms: [inside] }))!.rooms![0].name, "3F A");
  const places = await as<{ unit: string; room: string | null; name: string }[]>("service_role", "SELECT app.owner_group_places($1) v", [g.id]); assert.deepEqual(places.map(row => row.room ?? row.unit).sort(), [mine, inside].sort());
  await q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff',shown_name=NULL WHERE id=$1", [g.id]); assert.equal(await as("service_role", "SELECT app.owner_group_places($1) v", [g.id]), null); assert.equal(await reply(g), null);
});
test("PLT-60 no state while a tenant may read it, while LINE has to be asked, or when the last sign is too old", async () => {
  const a = await owner(), of = await unit(a.home, "302"); await bill(await lease(a.home, of)); const g = await groupOf(a), button = { kind: "button", month: month(0).slice(0, 7) }; assert.equal((await facts(g))!.kind, "rooms");
  const tenant = await tenantOf(a.home); assert.deepEqual(await facts(g), button, "nobody has asked LINE about this tenant"); await asked(g, [], [tenant.identity]); assert.equal((await facts(g))!.kind, "rooms", "not in the group");
  await moved(g, [tenant.line], false); await q("UPDATE app.owner_groups SET told_at=now()-interval '1 minute',told_version=$2 WHERE id=$1", [g.id, NOTICE]); assert.deepEqual(await facts(g), button, "in the group"); assert.deepEqual(await facts(g, { question: "report" }), { ...button, month: month(-1).slice(0, 7) });
  assert.deepEqual(await facts(g, { units: [randomUUID()] }), button, "and then nothing says whether a home is here"); await moved(g, [tenant.line], true); assert.equal((await facts(g))!.kind, "rooms");
  await q("UPDATE app.owner_group_people SET seen_at=seen_at-interval '25 hours' WHERE group_id=$1 AND identity_id=$2", [g.id, a.identity]); assert.deepEqual(await facts(g), button, "an owner we haven't seen for a day"); await heard(g, a.line); assert.equal((await facts(g))!.kind, "rooms");
  await moved(g, [a.line], true); assert.equal(await facts(g), null, "no owner left"); assert.equal(await facts(await group()), null);
});
/** From LINE's event to the words of the reply, with the real responder, store and database. Only what the AI would have understood is handed in, and the policy that lets people be read; no policy in force does so yet. */
function group60(g: Group, members: () => Promise<void> = async () => {}) {
  const sums = (asked: OwnerAsked) => ({ month: asked.month && `${asked.month}-01`, until: null, open: false, units: asked.about.units, rooms: asked.about.rooms, one: false, kind: asked.broken, question: asked.question, sums: true });
  let units: string[] | null = null;
  const pick = async () => { const spaces = units && await Promise.all(units.map(async unit => ({ home: await one("SELECT property_id::text FROM units WHERE id=$1", [unit]), unit, room: null }))); return { question: "paid" as const, homes: spaces && spaces.map(space => space.home), spaces, month: today.slice(0, 7) }; };
  const owners = createOwnerGroup({ log: () => {}, members, look: async () => null, keep: async run => run(), read: async ({ mayRead }) => await mayRead() ? { pick: await pick(), sure: true } : null,
    store: { ...ownerGroupStore, heard: (_channel, _group, line, at) => heard(g, line, at) as never, reply: (_channel, _group, line, _at, asked) => reply(g, { ...sums(asked), line }) as never, replyHolds: (id, _channel, _group, line, _at, asked) => holds(g, id, { ...sums(asked), line }),
      card: (_channel, _group, line, at, text, picks) => as("service_role", "SELECT app.owner_group_card($1,$2,$3,$4,$5,$6,$7,$8::jsonb) v", [channel, g.hash, line, at, NOTICE, [POLICY], text, JSON.stringify(picks)]), cardHolds: (id, _channel, _group, line, at) => as("service_role", "SELECT app.owner_group_card_holds($1,$2,$3,$4,$5,$6,$7) v", [id, channel, g.hash, line, at, NOTICE, [POLICY]]) } });
  const say = (event: Partial<HelperEvent> & { kind: string }, person: string | null, people: string[] = [], at = new Date()) => owners({ at, groupId: `C${"0".repeat(32)}`, userId: null, ...event } as HelperEvent, { channelId: channel, group: g.hash, person, pepper: "local", people }, true);
  return { say,
    /** Everything the group reads after somebody asked about these rooms by @, as it would stand right before LINE is called. */
    hear: async (person: string | null, about: string[] | null = null) => {
      await q("DELETE FROM app.owner_group_answers"); await q("DELETE FROM app.owner_group_days"); units = about; const got = await say({ kind: "message", messageId: "1", text: "302繳了嗎", raw: "302繳了嗎", mentioned: true, others: false, called: true } as Partial<HelperEvent> & { kind: string }, person);
      return !got?.messages.length || got.still && !await got.still() ? null : JSON.stringify(got.messages);
    } };
}
/** One of the sentences that say nothing about any home, or silence. */
const nothing = (said: string | null, why: string) => { assert.ok(said === null || [copy.paid, copy.nowhere, copy.called, copy.whichHome, copy.none.replace("{month}", "")].some(words => said.includes(words)), `${why}: ${said}`); assert.doesNotMatch(said ?? "", /已確認|尚未確認|已回報|還差|帳單|待出租|Synthetic|12,000/, why); };
const open302 = async (person: Person, label = "302") => { const of = await unit(person.home, label); await bill(await lease(person.home, of), month(0), { due: 3 }); return of; };

test("PLT-60 through to the answer: with a vendor, a tenant or an owner who rents here in the group, nobody reads a state, whoever asks and whatever they name", async () => {
  const a = await owner(), b = await owner(), of = await open302(a), theirs = await open302(b), g = await groupOf(a), line = group60(g), quiet = async (why: string, ...people: Link[]) => { for (const who of [a.line, hex(), null, ...people.map(one => one.line)]) for (const units of [null, [of], [theirs]]) nothing(await line.hear(who, units), why); };
  const open = async (why: string) => { assert.match((await line.hear(hex(), [of]))!, /302：.*尚未確認繳款/, why); nothing(await line.hear(a.line, [theirs]), "the home of an owner who isn't here"); }; await open("only the owner is here");
  // A connected vendor who has never written: silence until LINE has been asked, and as long as they are in it.
  const made = await syntheticOwner(db); await q("UPDATE contacts SET is_owner=false,is_vendor=true WHERE id=$1", [made.contact]); await vendorAccount(made.contact, made.session.userId); const vendor = await connect(made.contact, made.session.userId, "vendor");
  try { await quiet("nobody has asked LINE about the vendor"); await asked(g, [vendor.identity], []); await quiet("the vendor is in it", vendor); await moved(g, [vendor.line], true, new Date(Date.now() + 2000)); await open("the vendor has left"); }
  finally { /* Every other group would have to ask LINE about them too. */ await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [made.contact]); }
  // A tenant who wrote here, and whom LINE says it can't find.
  const tenant = await tenantOf(a.home); await heard(g, tenant.line); await asked(g, [], [tenant.identity], new Date(Date.now() + 3000)); await quiet("LINE's no takes no writer out", tenant); await moved(g, [tenant.line], true, new Date(Date.now() + 4000)); await open("the tenant has left");
  // An owner of the company who rents a home that is shown.
  await tenantOf(a.home, b.contact); await quiet("nobody has asked LINE about this renter"); await asked(g, [b.identity], [], new Date(Date.now() + 5000)); await quiet("an owner who rents here is in it", b); await moved(g, [b.line], true, new Date(Date.now() + 9000)); await open("they have left");
});
test("PLT-60 through to the answer: who has left, stopped or came to an earlier start brings no home, however LINE's news arrive", async () => {
  const a = await owner(), b = await owner(), c = await owner(), of = await open302(a), theirs = await open302(b), third = await open302(c), g = await groupOf(a, b), when = Date.now();
  // LINE is asked last, and its answer is older than the leaving it overlapped with.
  const line = group60(g, async () => { await asked(g, [b.identity], [], new Date(when + 1000)); }), hears = async (unit: string) => (await line.hear(hex(), [unit]))!; assert.match(await hears(theirs), /尚未確認繳款/);
  const told = (await line.say({ kind: "joined", people: [] } as never, null, [hex()], new Date(when)))!; assert.ok(told.after, "LINE is asked only after the other events"); assert.deepEqual((await line.say({ kind: "parted", people: [] } as never, null, [b.line], new Date(when + 1000)))!.messages, []); await told.accepted!(); await told.after!(performance.now() + 10_000); await q("UPDATE app.owner_groups SET told_at=now()-interval '1 minute' WHERE id=$1", [g.id]);
  nothing(await line.hear(hex(), [theirs]), "they have left"); assert.match(await hears(of), /尚未確認繳款/); assert.doesNotMatch((await line.hear(a.line))!, new RegExp(await one("SELECT name FROM properties WHERE id=$1", [b.home])));
  // A late "joined" from before the account came.
  await line.say({ kind: "joined", people: [] } as never, null, [c.line], ago(60 * 31)); await q("UPDATE app.owner_groups SET told_version=$2,told_at=now()-interval '1 minute' WHERE id=$1", [g.id, NOTICE]); nothing(await line.hear(hex(), [third]), "an earlier start");
  // The end is the person's, also when the company enters them a second time with another home.
  const words = await line.say({ kind: "message", messageId: "2", text: copy.stopSentence, raw: copy.stopSentence, mentioned: false, others: false, called: false } as never, a.line); assert.match(JSON.stringify(words!.messages), new RegExp(copy.stopped)); nothing(await line.hear(a.line, [of]), "stopped");
  await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [a.contact]); await q("UPDATE contacts SET user_id=NULL WHERE id=$1", [a.contact]); const again = await one("INSERT INTO contacts(org_id,display_name,is_owner,user_id) VALUES($1,'Synthetic second',true,$2) RETURNING id::text", [ORG_ID, a.user]), second = await home(); await owns(again, second);
  await q("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,identity_verified_at,persona,is_friend) VALUES($1,$2,$3,'linked',now(),$4,now(),'owner',true)", [ORG_ID, again, channel, a.identity]); const room = await open302({ ...a, home: second });
  await moved(g, [b.line], false, new Date(when + 5000)); await q("UPDATE app.owner_groups SET told_at=now()-interval '1 minute',told_version=$2 WHERE id=$1", [g.id, NOTICE]); assert.match(await hears(theirs), /尚未確認繳款/, "whoever is back is answered about"); for (const units of [[of], [room]]) nothing(await line.hear(a.line, units), "entered a second time");
});
test("PLT-60 any month since the home is theirs, no report of one that isn't over, and nothing about one to come", async () => {
  const a = await owner(), of = await unit(a.home, "302"), rents = await lease(a.home, of), g = await groupOf(a), ym = (n: number) => month(n).slice(0, 7), ask = (n: number, more: Ask = {}) => facts(g, { month: month(n), ...more });
  const old = await bill(rents, month(-9), { due: -270 }); await paid(rents, old, 1200000, month(-9, "03")); await bill(rents, month(-15), { due: -450 });
  assert.deepEqual((await ask(-9))!.rooms, [{ name: "302", state: "paid", day: month(-9, "03"), billed: true }]); assert.deepEqual(await ask(-8), { kind: "none", month: ym(-8) }); assert.deepEqual(await ask(1), { kind: "none", month: ym(1) });
  // They own it for 400 days. What was before is told like a month without anything.
  assert.deepEqual(await ask(-15), { kind: "none", month: ym(-15) }); assert.equal((await states([a.home], [month(-15)]))[0].state, "open", "though there is a bill"); await q("UPDATE property_owners SET effective_from=$2::date WHERE owner_contact_id=$1", [a.contact, month(-15)]); assert.equal((await ask(-15))!.rooms![0].state, "open");
  for (const question of ["paid", "report"]) assert.deepEqual(await ask(-11, { question, open: true }), { kind: "which_year", month: ym(-11), or: ym(1) }); assert.equal((await ask(-11, { question: "repair", open: true }))!.kind, "no_repair", "a repair to come can't be meant");
  assert.deepEqual(await ask(0, { question: "report" }), { kind: "running", month: ym(0) }); assert.equal((await facts(g, { question: "report" }))!.month, ym(-1), "without a month the last full one"); assert.deepEqual(await facts(g, { question: "repair", kind: "quote" }), { kind: "button" });
  for (const question of ["called", "rents", ""]) assert.equal(await facts(g, { question }), null, question); assert.equal(await facts(g, { policies: [] }), null, "no policy says so");
});
test("PLT-60 several months: at most twelve, how many are confirmed, and what isn't", async () => {
  const a = await owner(), of = await unit(a.home, "302"), rents = await lease(a.home, of), g = await groupOf(a), ym = (n: number) => month(n).slice(0, 7), ask = (from: number, to: number, more: Ask = {}) => facts(g, { month: month(from), until: month(to), ...more });
  await q("UPDATE property_owners SET effective_from=$2::date WHERE owner_contact_id=$1", [a.contact, month(-30)]); for (const n of [-13, -4, -3, -1]) await paid(rents, await bill(rents, month(n), { due: n * 30 }), 1200000, month(n, "03")); const open = await bill(rents, month(-2), { due: -50 });
  const three = await ask(-4, -1); assert.deepEqual({ ...three, rooms: three!.rooms!.map(row => [row.month, row.state]) }, { kind: "span", month: ym(-4), until: ym(-1), paid: 3, n: 1, blank: 0, empty: [], spaces: 1, name: "302", rooms: [[ym(-2), "open"]] });
  const year = (await ask(-20, 5))!; assert.deepEqual([year.month, year.until, year.paid, year.n, year.blank], [ym(-11), ym(0), 3, 2, 7], "the last twelve that aren't to come"); assert.deepEqual(year.rooms!.map(row => row.state), ["open", "no_bill"]);
  assert.deepEqual(await ask(-4, -1, { question: "report" }), { kind: "button" }); assert.deepEqual(await ask(-9, -7), { kind: "none", month: ym(-9), until: ym(-7) }); assert.deepEqual(await ask(2, 4), { kind: "none", month: ym(2) }); assert.deepEqual(await ask(-1, -1), await facts(g, { month: month(-1) }), "one month is one month");
  const never = await unit(a.home, "309"), beside = (await ask(-4, -3, { units: [of, never] }))!; assert.deepEqual([beside.paid, beside.spaces, beside.name, beside.blank, beside.empty], [2, 1, "302", 0, ["309"]], "a room that was named and has nothing is said by its own name"); await q("UPDATE units SET archived_at=now() WHERE id=$1", [never]);
  const next = await unit(a.home, "305"), others = await lease(a.home, next); for (const n of [-4, -3, -2, -1]) await bill(others, month(n), { due: n * 30 }); await withdraw(open); for (let n = -7; n < -4; n++) await bill(others, month(n), { due: n * 30 });
  const both = (await ask(-7, -1))!; assert.deepEqual([both.paid, both.n, both.spaces, both.rooms!.length, both.rooms![0].month], [3, 7, 2, 5, ym(-1)], "five by name, the newest first"); assert.deepEqual(await ask(-4, -1, { units: [of, next], one: true }), { kind: "which" }); assert.deepEqual(await ask(-4, -1, { units: [randomUUID()] }), { kind: "nowhere" });
  const first = (await reply(g, { month: month(-4), until: month(-1) }))!; assert.ok(first); assert.ok(await reply(g, { month: month(-4) }), "one month is another question"); assert.equal(await holds(g, first.id, { month: month(-4), until: month(-1) }), true);
});
async function report(contact: string, homes: string[], { status = "issued", closing = null as string | null, at = month(-1), currency = "TWD" } = {}) {
  // The real details are made by closing a month. Here only what the reader looks at is there, so their own check is off for this one row.
  await q("BEGIN");
  try {
    await q("ALTER TABLE app.owner_statement_details DISABLE TRIGGER USER");
    const id = await one("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) SELECT $1,$2,$3,$4::date,($4::date+interval '1 month')::date-1,$5::statement_status,CASE WHEN $5='issued' THEN now() END RETURNING id::text", [ORG_ID, contact, currency, at, status]);
    for (const property of homes) await q("INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor) VALUES($1,$2,$3,'adjustment','Synthetic',0)", [ORG_ID, id, property]);
    if (closing !== null) await q(`INSERT INTO app.owner_statement_details(org_id,statement_id,version_id,detail) SELECT $1,s.id,NULL,jsonb_build_object('owner_contact_id',s.owner_contact_id,'properties',$3::jsonb,'lines','[]'::jsonb,'receipts','[]'::jsonb,'transfers','[]'::jsonb,'deposits','[]'::jsonb,'deposit','0',
      'snapshot',jsonb_build_object('statement_id',s.id,'currency',s.currency,'period_start',s.period_start,'period_end',s.period_end,'closing_minor',$4::text,'calculation_policy','calc-s3-v1')) FROM owner_statements s WHERE s.id=$2`, [ORG_ID, id, JSON.stringify(homes), closing]);
    await q("ALTER TABLE app.owner_statement_details ENABLE TRIGGER USER"); await q("COMMIT"); return id;
  } catch (error) { await q("ROLLBACK"); throw error; }
}
test("PLT-60 a report: ready with its day, not yet, or the button; its sum is one owner's and never below zero", async () => {
  const a = await owner(), of = await unit(a.home, "302"), g = await groupOf(a), when = month(-1).slice(0, 7), ask = { question: "report" }, button = { kind: "button", month: when }, none = { kind: "none", month: when };
  assert.deepEqual(await facts(g, ask), none, "nothing was let"); const rents = await lease(a.home, of); assert.deepEqual(await facts(g, ask), none, "nothing was billed, so no report is to come"); await bill(rents, month(-1)); assert.deepEqual(await facts(g, ask), { kind: "report", month: when, state: "not_yet" });
  const draft = await report(a.contact, [a.home], { status: "draft" }); assert.deepEqual(await facts(g, ask), button, "a draft"); await q("UPDATE owner_statements SET status='void' WHERE id=$1", [draft]); assert.deepEqual(await facts(g, ask), button, "withdrawn");
  await report(a.contact, [a.home], { closing: "3245000" }); const ready = { kind: "report", month: when, state: "ready", day: today }; assert.deepEqual(await facts(g, ask), ready); assert.deepEqual(await facts(g, { ...ask, units: [of] }), ready, "asked with a room");
  await amounts(true);
  try {
    assert.deepEqual(await facts(g, { ...ask, sums: true }), { ...ready, sum: "3245000", currency: "TWD" });
    for (const closing of ["-100", null]) { const b = await owner(), h = await groupOf(b); await lease(b.home, await unit(b.home, "1")); await report(b.contact, [b.home], { closing }); assert.deepEqual(await facts(h, { ...ask, sums: true }), ready, `${closing}: its page leads with no sum we could say`); }
    const c = await owner(); await bill(await lease(c.home, await unit(c.home, "7")), month(-1)); await heard(g, c.line); assert.deepEqual(await facts(g, { ...ask, sums: true }), { kind: "which_report", month: when }, "one has it, the other doesn't"); await report(c.contact, [c.home], { closing: "100" });
    assert.deepEqual(await facts(g, { ...ask, sums: true }), { kind: "which_report", month: when }, "two sums are two answers"); assert.deepEqual(await facts(g, ask), ready, "without sums it is the same sentence for both"); assert.equal((await facts(g, { ...ask, sums: true, units: [of] }))!.sum, "3245000");
    // Two owners of one home: its name can't tell their reports apart, so nobody is asked for it again and again.
    const x = await owner(), y = await owner(), flat = await unit(x.home, "1"); await lease(x.home, flat); await owns(y.contact, x.home); const both = await groupOf(x, y); await report(x.contact, [x.home], { closing: "100" }); await report(y.contact, [x.home], { closing: "200" });
    assert.deepEqual(await facts(both, { ...ask, sums: true }), { kind: "which_report", month: when }); assert.deepEqual(await facts(both, { ...ask, sums: true, units: [flat] }), button);
    // Two homes of one name: adding the name again wouldn't help.
    const u = await owner(), w = await owner(), [f1, f2] = [await unit(u.home, "1"), await unit(w.home, "1")]; await lease(u.home, f1); await lease(w.home, f2); const same = await groupOf(u, w); await report(u.contact, [u.home], { closing: "100" }); await report(w.contact, [w.home], { closing: "200" });
    const asked = { ...ask, sums: true, units: [f1, f2], rooms: [null, null], one: true }; assert.deepEqual(await facts(same, asked), { kind: "which_report", month: when }); await q("UPDATE properties SET name='範例小屋' WHERE id=ANY($1::uuid[])", [[u.home, w.home]]); assert.deepEqual(await facts(same, asked), button);
  } finally { await amounts(false); }
  const d = await owner(), hidden = await home(), h = await groupOf(d); await lease(d.home, await unit(d.home, "1")); await report(d.contact, [d.home, hidden]); assert.deepEqual(await facts(h, ask), button, "it is also about a home that isn't theirs");
  const e = await owner(), k = await groupOf(e); await bill(await lease(e.home, await unit(e.home, "1")), month(-1)); assert.equal((await facts(k, ask))!.state, "not_yet"); await q("UPDATE property_owners SET effective_from=$2::date WHERE owner_contact_id=$1", [e.contact, month(0)]); assert.deepEqual(await facts(k, ask), none, "no report is to come for a month before the home was theirs");
  const f = await owner(), m = await groupOf(f), kept = await lease(f.home, await unit(f.home, "1")); for (const n of [-5, -3]) await bill(kept, month(n)); await report(f.contact, [f.home], { at: month(-3) }); assert.equal((await facts(m, { ...ask, month: month(-3) }))!.state, "ready", "an old one"); assert.deepEqual(await facts(m, { ...ask, month: month(-5) }), { kind: "button", month: month(-5).slice(0, 7) }, "a later month has one, so nobody says it is still to come"); assert.deepEqual(await facts(m, { ...ask, month: month(-4) }), { kind: "none", month: month(-4).slice(0, 7) });
});
let number = 800_000;
const repair = (property: string, of: string | null, into: string | null = null, { what = null as string | null, category = "other", status = "open", reported = `${month(0)} 12:00+08`, done = null as string | null, title = "Synthetic title" } = {}) => one(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,unit_id,room_id,category,repair_category,status,title,created_at,resolved_at,closed_at)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8::ticket_status,$9,$10::timestamptz,$11::timestamptz,CASE WHEN $8='closed' THEN $11::timestamptz END) RETURNING id::text`, [ORG_ID, number++, property, of, into, category, what, status, title, reported, done]);
test("PLT-60 repairs: the open ones and those finished lately, an older one when it is alone, any month by name, by kind, never a title", async () => {
  const a = await owner(), of = await unit(a.home, "302"), next = await unit(a.home, "305"), g = await groupOf(a), ask = (more: Ask = {}) => facts(g, { question: "repair", ...more }), named = { units: [of] };
  assert.deepEqual(await ask(), { kind: "repairs", n: 0, repairs: [] }); assert.deepEqual(await ask({ kind: "hvac" }), { kind: "no_repair" }); assert.deepEqual(await ask({ ...named, kind: "hvac" }), { kind: "no_repair", room: true }); assert.deepEqual(await ask(named), { kind: "no_repair", room: true });
  const air = await repair(a.home, of, null, { what: "冷氣", category: "hvac", status: "in_progress" }), line = { name: "302", what: "冷氣", state: "in_progress", day: month(0) };
  for (const more of [{}, { kind: "hvac" }, named, { ...named, kind: "hvac" }, { ...named, kind: "other" }, { ...named, one: true }]) assert.deepEqual(await ask(more), { kind: "repairs", n: 1, repairs: [line] }, JSON.stringify(more));
  assert.deepEqual(await ask({ month: month(0) }), { kind: "repairs", n: 1, repairs: [line], month: month(0).slice(0, 7) }, "a month that was asked for is said"); assert.deepEqual(await ask({ month: month(-1), until: month(0) }), { kind: "repairs", n: 1, repairs: [line], month: month(-1).slice(0, 7), until: month(0).slice(0, 7) });
  assert.deepEqual(await ask({ kind: "plumbing" }), { kind: "no_repair" }); assert.deepEqual(await ask({ kind: "other" }), { kind: "no_repair" }); assert.deepEqual(await ask({ ...named, kind: "plumbing" }), { kind: "no_repair", room: true }); assert.deepEqual(await ask({ ...named, kind: "quote" }), { kind: "button" });
  const other = await repair(a.home, of, null, { status: "assigned" }), both = await ask({ ...named, kind: "plumbing" }); assert.deepEqual(both!.repairs!.map(row => row.what), ["other"], "it may be the one that is meant"); assert.equal((await ask({ ...named, kind: "hvac" }))!.n, 2); assert.equal((await ask({ kind: "hvac" }))!.n, 1);
  await repair(a.home, next, null, { category: "hvac", status: "resolved", done: `${month(-1)} 00:30+08` }); assert.deepEqual(await ask({ kind: "hvac" }), { kind: "which" }, "two rooms"); assert.deepEqual((await ask({ units: [next] }))!.repairs, [{ name: "305", what: "hvac", state: "resolved", day: month(-1) }], "by the home's own day");
  assert.equal((await ask())!.n, 2, "all: only what is open"); await q("UPDATE maintenance_tickets SET resolved_at=resolved_at-interval '1 hour' WHERE unit_id=$1", [next]); const older = { name: "305", what: "hvac", state: "resolved", day: await one("SELECT ($1::date-1)::text", [month(-1)]) }; assert.deepEqual(await ask({ units: [next] }), { kind: "repairs", n: 1, repairs: [older] }, "longer ago, and the only one"); assert.equal((await ask({ kind: "hvac" }))!.repairs![0].name, "302", "one that is open comes first");
  // Reported this month in the made-up row, so its months are set by hand.
  await q("UPDATE maintenance_tickets SET created_at=$2::timestamptz WHERE unit_id=$1", [next, `${month(-3)} 12:00+08`]); for (const n of [-3, -2]) assert.deepEqual((await ask({ month: month(n), units: [next] }))!.repairs, [older], "it was open then"); assert.deepEqual(await ask({ month: month(-1), units: [next] }), { kind: "no_repair", room: true, month: month(-1).slice(0, 7) }); assert.deepEqual(await ask({ month: month(-6), until: month(-4) }), { kind: "no_repair", month: month(-6).slice(0, 7), until: month(-4).slice(0, 7) }); assert.deepEqual((await ask({ month: month(-4), until: month(-3) }))!.n, 1);
  const twice = await repair(a.home, next, null, { category: "hvac", status: "closed", reported: `${month(-9)} 12:00+08`, done: `${month(-8)} 12:00+08` }); assert.deepEqual(await ask({ units: [next], kind: "hvac" }), { kind: "which_month" }); assert.equal((await ask({ units: [next], kind: "hvac", month: month(-8) }))!.n, 1);
  await q("UPDATE property_owners SET effective_from=$2::date WHERE owner_contact_id=$1", [a.contact, month(-5)]); assert.deepEqual(await ask({ units: [next], kind: "hvac", month: month(-8) }), { kind: "no_repair", room: true, month: month(-8).slice(0, 7) }, "finished before the home was theirs"); await q("UPDATE maintenance_tickets SET status='cancelled' WHERE id=$1", [twice]);
  await q("UPDATE maintenance_tickets SET status='cancelled' WHERE id=$1", [other]); await q("UPDATE maintenance_tickets SET status='closed',resolved_at=now(),closed_at=now() WHERE id=$1", [air]); assert.deepEqual((await ask({ kind: "hvac" }))!.repairs, [{ ...line, state: "closed", day: today }]); assert.deepEqual(await ask(), { kind: "repairs", n: 0, repairs: [] });
  for (let n = 0; n < 7; n++) await repair(a.home, of, null, { category: "pest" }); const many = (await ask(named))!; assert.deepEqual([many.n, many.repairs!.length, many.repairs!.every(row => row.state === "open")], [8, 5, true], "open first"); assert.doesNotMatch(JSON.stringify(many), /Synthetic/);
});
test("PLT-60 repairs: one entered for the whole home or flat is counted and never said to be a room's", async () => {
  const a = await owner(), b = await owner(), flat = await unit(a.home, "3F", "by_room"), [A, B] = [await room(flat, "A"), await room(flat, "B")], g = await groupOf(a), ask = (more: Ask = {}) => facts(g, { question: "repair", ...more }), mine = { units: [flat], rooms: [A] };
  await repair(a.home, null, null, { category: "hvac" }); await repair(a.home, flat, null, { what: "漏水", category: "plumbing" }); await repair(a.home, flat, B, { category: "hvac" }); await repair(b.home, await unit(b.home, "1"), null, { category: "hvac" });
  assert.deepEqual(await ask(mine), { kind: "no_repair", room: true, loose: 2 }); assert.deepEqual(await ask({ ...mine, kind: "hvac" }), { kind: "no_repair", room: true, loose: 1 }); assert.deepEqual(await ask({ kind: "hvac" }), { kind: "repairs", n: 1, loose: 1, repairs: [{ name: "3F B", what: "hvac", state: "open", day: month(0) }] });
  assert.equal((await ask())!.loose, 2); assert.deepEqual(await ask({ units: [flat, flat], rooms: [A, B], one: true }), { kind: "which" }); assert.deepEqual(await ask({ units: [await unit(b.home, "2")] }), { kind: "nowhere" });
  await q("UPDATE rooms SET archived_at=now() WHERE id=$1", [B]); assert.deepEqual(await ask({ kind: "hvac" }), { kind: "no_repair", loose: 2 }, "with one room left the home's own repair still isn't said to be about it, and the archived room's stands for no room"); assert.deepEqual(await ask(mine), { kind: "no_repair", room: true, loose: 2 }, "asked with a room only what could be about it is counted");
});
test("PLT-60 repairs: a month before the home was theirs has none, also when one from then is still open", async () => {
  const a = await owner(), of = await unit(a.home, "302"), g = await groupOf(a), ask = (n: number) => facts(g, { question: "repair", units: [of], month: month(n) }); await q("UPDATE property_owners SET effective_from=$2::date WHERE owner_contact_id=$1", [a.contact, month(-2)]);
  await repair(a.home, of, null, { category: "hvac", reported: `${month(-4)} 12:00+08` }); assert.equal((await ask(-4))!.kind, "no_repair"); assert.equal((await ask(-1))!.n, 1, "it was open in a month of theirs"); assert.equal((await facts(g, { question: "repair", units: [of] }))!.n, 1, "and their page shows it too");
});
test("PLT-60 the owner's page: the day of each month and the finished repairs, only with its switch, only of their own home and their own time", async () => {
  const made = await syntheticOwner(db), stranger = await syntheticOwner(db), at = await home(), of = await unit(at, "302"), rents = await lease(at, of), v3 = async () => true; await owns(made.contact, at); await owns(stranger.contact, await home());
  await paid(rents, await bill(rents), 1200000, today); await bill(rents, month(-1), { due: 5 }); await repair(at, of, null, { title: "Open tap" });
  const done = await repair(at, of, null, { title: "Finished tap", status: "resolved", done: `${month(-1)} 12:00+08` }); await repair(at, of, null, { title: "Before they owned it", status: "closed", reported: "2001-01-01 12:00+08", done: "2001-02-01 12:00+08" });
  const page = async () => { const got = await ownerUnit(made.session, of, null, { v3 }); assert.ok(got.state === "ready", JSON.stringify(got)); return got.unit; }, list = async () => { const got = await ownerUnits(made.session, { v3 }); assert.ok(got.state === "ready", JSON.stringify(got)); return got.rows.find(row => row.unitId === of); };
  const without = await page(); assert.ok(!without.finished && without.months.every(one => !one.payment)); assert.ok(!(await list())!.payment);
  await q("INSERT INTO platform_settings(key,value) VALUES('owner_home_days',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]); await q("UPDATE organizations SET feature_flags=feature_flags||'{\"owner_home_days\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  try {
    const got = await page(); assert.deepEqual(got.finished, [{ id: done, title: "Finished tap", status: "resolved", day: month(-1) }]);
    assert.deepEqual(got.months.filter(one => one.payment).map(one => [one.month, one.payment!.state]).sort(), [[month(-1).slice(0, 7), "open"], [month(0).slice(0, 7), "paid"]]); assert.deepEqual((await list())!.payment, { state: "paid", day: today, today: true });
    assert.equal((await ownerUnit(stranger.session, of, null, { v3 })).state, "forbidden"); const others = await ownerUnits(stranger.session, { v3 }); assert.ok(others.state !== "ready" || !others.rows.some(row => row.unitId === of));
  } finally { await q("UPDATE organizations SET feature_flags=feature_flags-'owner_home_days' WHERE id=$1", [ORG_ID]); }
});
test("PLT-60 with a tenant in the group, a home that isn't here gets the button, and without a month nobody is sure of", async () => {
  const a = await owner(), g = await groupOf(a); await lease(a.home, await unit(a.home, "302")); await tenantOf(a.home); const gone = { units: [], rooms: [] };
  for (const question of ["paid", "report"]) { assert.deepEqual(await facts(g, { ...gone, question }), { kind: "button" }); assert.deepEqual(await facts(g, { ...gone, question, month: month(-2) }), { kind: "button", month: month(-2).slice(0, 7) }); }
});
test("PLT-60 the same question isn't answered twice in ten minutes, another room and another state are; what changed stops the reply", async () => {
  const a = await owner(), of = await unit(a.home, "302"), other = await unit(a.home, "305"), rents = await lease(a.home, of), invoice = await bill(rents); await lease(a.home, other); const g = await groupOf(a), ask = { units: [of] };
  const first = (await reply(g, ask))!; assert.equal(first.orgId, ORG_ID); assert.equal(await reply(g, ask), null, "on its way"); assert.ok(await reply(g, { units: [other] }), "another room"); assert.equal(await holds(g, first.id, ask), true); assert.equal(await holds(g, first.id, { units: [other] }), false); assert.equal(await holds(await groupOf(a), first.id, ask), false, "another group");
  await as("service_role", "SELECT app.owner_group_answered($1) v", [first.id]); assert.equal(await holds(g, first.id, ask), false, "sent once"); await q("UPDATE app.owner_group_answers SET created_at=created_at-interval '9 minutes',accepted_at=accepted_at-interval '9 minutes'"); assert.equal(await reply(g, ask), null);
  await paid(rents, invoice, 1200000, today); const second = (await reply(g, ask))!; assert.equal(second.facts.rooms![0].state, "paid", "news is said at once"); await bill(rents, month(0), { total: 5000 }); assert.equal(await holds(g, second.id, ask), false, "changed since");
  const third = (await reply(g, ask))!; assert.equal(await holds(g, third.id, ask), true); const tenant = await tenantOf(a.home); assert.equal(await holds(g, third.id, ask), false, "a tenant nobody has asked LINE about"); await asked(g, [], [tenant.identity]); assert.equal(await holds(g, third.id, ask), true);
  await q("UPDATE app.owner_group_days SET answer_count=60 WHERE group_id=$1", [g.id]); assert.equal(await reply(g), null, "the day is full"); assert.deepEqual(Object.keys((await q("SELECT * FROM app.owner_group_answers"))[0]).sort(), ["about", "accepted_at", "created_at", "group_id", "id", "month", "options", "question", "said"]);
});
test("PLT-60 an answer names the homes it is about: the one that was asked, all of them, and for a report all homes of its owner here", async () => {
  const a = await owner(), b = await owner(), of = await unit(a.home, "302"), theirs = await unit(b.home, "302"), more = await home(); await owns(a.contact, more); await unit(more, "101"); await bill(await lease(a.home, of), month(-1)); await bill(await lease(b.home, theirs), month(-1)); const g = await groupOf(a, b), name = (id: string) => one("SELECT name FROM properties WHERE id=$1", [id]);
  const where = async (ask: Ask) => { await q("DELETE FROM app.owner_group_answers"); await q("DELETE FROM app.owner_group_days"); return (await reply(g, ask))!.facts.where; }, [first, second, third] = [await name(a.home), await name(b.home), await name(more)];
  for (const question of ["paid", "repair"]) { assert.deepEqual(await where({ question, units: [of] }), [first], question); assert.deepEqual(await where({ question }), [first, second, third].sort(), question); }
  assert.deepEqual(await where({ question: "report", units: [of] }), [first, third].sort()); assert.deepEqual(await where({ question: "report", units: [theirs] }), [second]); assert.deepEqual(await where({ units: [theirs], month: month(3) }), [second], "nothing known"); assert.deepEqual(await where({ question: "report", units: [of], month: month(0) }), [first, third].sort(), "not over");
});
test("PLT-60 the names that are taken out of a message: who rents or rented these homes, their owners and the staff, nobody else, and none once nothing may be read", async () => {
  const a = await owner(), b = await owner(), tenant = await tenantOf(a.home), stranger = await tenantOf(b.home), g = await groupOf(a), names = () => as<string[] | null>("service_role", "SELECT app.owner_group_names($1) v", [g.id]);
  const call = async (contact: string, name: string) => { await q("UPDATE contacts SET display_name=$2 WHERE id=$1", [contact, name]); return name; }, [mine, rents, other, ofOther] = [await call(a.contact, "Synthetic owner one"), await call(tenant.contact, "Synthetic tenant one"), await call(b.contact, "Synthetic owner two"), await call(stranger.contact, "Synthetic tenant two")];
  await q("UPDATE contacts SET legal_name='Synthetic legal one' WHERE id=$1", [tenant.contact]); await q("UPDATE leases SET status='ended' WHERE id=$1", [tenant.lease]).catch(() => {}); await asked(g, [], [tenant.identity]);
  const got = (await names())!; for (const name of [mine, rents, "Synthetic legal one"]) assert.ok(got.includes(name), name); for (const name of [other, ofOther]) assert.ok(!got.includes(name), name);
  const staffName = await one("SELECT display_name FROM profiles WHERE id=$1", [USERS.manager]); if (staffName) assert.ok(got.includes(staffName));
  await q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff',shown_name=NULL WHERE id=$1", [g.id]); assert.equal(await names(), null);
});
test("PLT-60 only the server has these doors, and the undo takes them away and leaves the rest", async () => {
  const a = await owner(), g = await groupOf(a), SERVER = ["owner_group_names", "owner_group_places", "owner_group_reply", "owner_group_reply_holds", "owner_space_month", "owner_space_repairs"], INSIDE = ["owner_group_amounts_on", "owner_group_facts", "owner_group_repairs", "owner_group_report", "owner_report_shown", "owner_space_bills", "owner_space_long", "staff_line_alone"];
  const doors = () => q("SELECT proname::text name,has_function_privilege('anon',oid,'EXECUTE') a,has_function_privilege('authenticated',oid,'EXECUTE') u,has_function_privilege('service_role',oid,'EXECUTE') s FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=ANY($1) ORDER BY 1", [[...SERVER, ...INSIDE]]);
  const now = await doors(); assert.deepEqual(now, [...SERVER, ...INSIDE].sort().map(name => ({ name, a: false, u: false, s: SERVER.includes(name) }))); for (const who of [{ user: a.user }, "anon"] as const) await assert.rejects(as(who, `SELECT app.owner_group_places('${g.id}') v`), { code: "42501" });
  const both = async () => (await q<{ body: string }>("SELECT prosrc body FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=ANY($1) ORDER BY proname", [["owner_group_tap", "owner_group_waiting", "staff_line_status"]])).map(row => row.body), later = await both(); assert.ok(later.slice(0, 2).every(body => body.includes("app.owner_group_amounts_on(")), "no start without the switch for amounts");
  // The choice (20270101000060) stands on it, so it goes first and comes back last.
  await db.query(readFileSync(`scripts/rollback/${CHOICE}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${NAME}.sql`, "utf8")); assert.deepEqual(await doors(), []); const old = await both(); for (const [n, file] of ["20270101000020_staff_line", "20261231235985_owner_groups", "20270101000020_staff_line"].entries()) assert.ok(readFileSync(`supabase/migrations/${file}.sql`, "utf8").includes(old[n]), file); assert.equal((await heard(g, a.line))!.do, "read", "the group goes on");
  assert.ok(await as("service_role", "SELECT app.owner_group_answer($1,$2,$3,now(),$4,$5,'paid',NULL) v", [channel, g.hash, a.line, NOTICE, [POLICY]]), "and so do the answers of the version before");
  await db.query(readFileSync(`supabase/migrations/${NAME}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${CHOICE}.sql`, "utf8")); assert.deepEqual(await doors(), now); assert.deepEqual(await both(), later);
});
