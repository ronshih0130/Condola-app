// PLT-60 (20270101000050): owners whom the manager adds to a LINE group of owners by hand. The real functions; every name and id is made up.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { OWNER_GROUP_NOTICE_VERSION as NOTICE } from "./line/owner-group/store";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, NAME = "20270101000050_owner_group_by_hand", CHOICE = "20270101000060_owner_group_choice", POLICY = "test-policy-names-groups-and-ai";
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
/** A group that is started and told an hour ago. */
async function group(hash = hex()): Promise<Group> {
  return { hash, id: await one(`INSERT INTO app.owner_groups(org_id,line_channel_id,group_hash,token_hash,joined_at,shown_name,started_at,told_version,told_at)
    VALUES($1,$2,$3,$4,now()-interval '30 hours','Synthetic group',now()-interval '29 hours',$5,now()-interval '29 hours') RETURNING id::text`, [ORG_ID, channel, hash, hex(), NOTICE]) };
}
const heard = (g: Group, line: string | null, at = new Date(), policies = [POLICY]) => as<{ do: string; stop?: boolean } | null>("service_role", "SELECT app.owner_group_heard($1,$2,$3,$4,$5,$6) v", [channel, g.hash, line, at, NOTICE, policies]);
const moved = (g: { hash: string }, people: string[], left: boolean, at = new Date()) => as<{ do: string; round?: number } | null>("service_role", "SELECT app.owner_group_moved($1,$2,$3,$4,$5) v", [channel, g.hash, people, left, at]);
const said = (g: Group, line: string | null) => as<string | null>("service_role", "SELECT app.owner_group_stop_said($1,$2,$3) v", [channel, g.hash, line]);
const homes = async (g: Group) => (await q<{ id: string; fresh: boolean }>("SELECT property_id::text id,fresh FROM app.owner_group_homes($1)", [g.id])).sort((a, b) => a.id.localeCompare(b.id));
const ids = async (g: Group) => (await homes(g)).map(row => row.id), sorted = (...all: string[]) => all.sort((a, b) => a.localeCompare(b));
const others = (g: Group) => one<boolean>("SELECT app.owner_group_others($1)", [g.id]);
async function toAsk(g: Group, version = NOTICE) {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try { await c.query("BEGIN"); await asApiRole(c, "service_role"); const rows = (await c.query("SELECT identity_id::text id,needed FROM app.owner_group_to_ask($1,$2,$3)", [channel, g.hash, version])).rows as { id: string; needed: boolean }[]; await c.query("COMMIT"); return rows; } finally { await c.end(); }
}
/** Only the people of this test: other tests leave owners behind, and LINE would be asked about them too. */
const about = async (g: Group, ...people: Link[]) => Object.fromEntries((await toAsk(g)).filter(row => people.some(p => p.identity === row.id)).map(row => [people.findIndex(p => p.identity === row.id), row.needed]));
type Own = { id: string; name: string | null; stopped: boolean; paused?: boolean; homes: string[] };
const own = (who: Who) => as<Own[]>(who, "SELECT app.owner_group_own() v"), save = (who: Who, g: Group, stop: boolean | null) => as<boolean>(who, "SELECT app.owner_group_own_save($1,$2) v", [g.id, stop]);

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  for (const key of ["line_platform", "owner_group", "vendor_account"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"owner_group":true,"vendor_account":true,"brand_v2":true,"brand_v3":true,"brand_v4":true}'::jsonb WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  channel = await one("SELECT id::text FROM line_channels WHERE mode='platform_default' AND is_active");
  await q("UPDATE line_channels SET liff_id_tenant='local-tenant' WHERE id=$1", [channel]); await q("SELECT app.b033_channel_verify($1)", [channel]);
  today = await one("SELECT (now() AT TIME ZONE timezone)::date::text FROM organizations WHERE id=$1", [ORG_ID]); await decisionSession(db, USERS.admin, "staff", "admin");
});
test.after(async () => { await db?.end(); try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

const add = (g: Group, contact: string, told: boolean | null = true, who: Who = { user: USERS.admin }) => as<string>(who, "SELECT app.owner_group_hand_add($1,$2,$3,$4) v", [who.org ?? ORG_ID, g.id, contact, told]);
const seen = async (g: Group, contact: string) => (await listed(g)).hand.find(row => row.id === contact)?.seen ?? "";
/** `page` = what the page showed; without it the manager has just opened it. */
const keep = async (g: Group, contact: string, still: boolean | null, page?: string) => as<string>({ user: USERS.admin }, "SELECT app.owner_group_hand_keep($1,$2,$3,$4,$5) v", [ORG_ID, g.id, contact, still, page ?? await seen(g, contact)]);
type Listed = { id: string; unclear: { at: string; seen: string } | null; owners: { id: string; name: string; homes: number }[]; hand: { id: string; off?: string; seen: string; informedAt?: string }[] };
const listed = async (g: Group) => (await as<Listed[]>({ user: USERS.admin }, "SELECT app.owner_group_list($1) v", [ORG_ID])).find(row => row.id === g.id)!, hand = async (g: Group) => (await listed(g)).hand.map(row => [row.id, row.off ?? null]);
const log = (g: Group) => q("SELECT event_type what,actor_user_id::text who,new_row \"row\" FROM audit_log WHERE table_name='owner_groups' AND row_id=$1 ORDER BY occurred_at,id", [g.id]);
const told = (g: Group) => q("UPDATE app.owner_groups SET told_version=$2,told_at=now()-interval '1 minute' WHERE id=$1", [g.id, NOTICE]);
/** An owner of the company who has never connected LINE. */
async function plain(): Promise<{ contact: string; user: string; home: string }> { const made = await syntheticOwner(db), property = await home(); await owns(made.contact, property); return { contact: made.contact, user: made.session.userId, home: property }; }

test("PLT-60 by hand: the manager adds an owner after telling them; who and when is kept, and the group is told first", async () => {
  const a = await plain(), g = await group(), before = await one<number>("SELECT told_round FROM app.owner_groups WHERE id=$1", [g.id]);
  for (const no of [false, null]) assert.equal(await add(g, a.contact, no), "not_told"); assert.deepEqual([await ids(g), await log(g)], [[], []]);
  assert.equal(await add(g, a.contact), "ok"); assert.deepEqual(await homes(g), [{ id: a.home, fresh: true }]); assert.deepEqual(await log(g), [{ what: "owner_group_owner_added", who: USERS.admin, row: { contact: a.contact, informed: true } }]);
  assert.deepEqual(await one("SELECT jsonb_build_array(informed_by,informed_at>now()-interval '1 minute') FROM app.owner_group_hand WHERE group_id=$1", [g.id]), [USERS.admin, true]);
  assert.deepEqual(await heard(g, hex()), { do: "tell", round: before + 1, stop: true }, "nothing is answered before the group has been told again"); await told(g); assert.equal((await heard(g, hex()))!.do, "read");
  assert.equal(await add(g, a.contact), "ok", "pressed twice"); assert.equal((await heard(g, hex()))!.do, "read", "and that tells nobody again"); assert.equal((await log(g)).length, 1); assert.deepEqual(await hand(g), [[a.contact, null]]);
  assert.equal(await others(g), false); const tenant = await tenantOf(a.home); assert.deepEqual(await about(g, tenant), { 0: true }, "LINE is asked about the tenants of their homes as well");
});
test("PLT-60 by hand: only an owner of this company with a home, only by admin and manager, and never against the owner's own end", async () => {
  const a = await plain(), abroad = await owner(ORG2_ID), g = await group(), sold = await plain(); await q("UPDATE property_owners SET effective_to=$2::date WHERE owner_contact_id=$1", [sold.contact, today]);
  for (const contact of [abroad.contact, sold.contact, randomUUID()]) assert.equal(await add(g, contact), "missing"); assert.equal(await add({ ...g, id: randomUUID() }, a.contact), "missing");
  for (const who of [{ user: a.user }, { user: USERS.admin, env: "sandbox" }]) await assert.rejects(add(g, a.contact, true, who), { code: "42501" }); assert.deepEqual(await ids(g), []);
  const b = await owner(); await heard(g, b.line); assert.equal(await add(g, b.contact), "known"); assert.deepEqual([await hand(g), (await listed(g)).owners.map(row => row.id)], [[], [b.contact]], "LINE shows them there already"); await said(g, b.line); assert.equal(await add(g, b.contact), "stopped"); assert.deepEqual(await ids(g), []);
  await add(g, a.contact); assert.deepEqual((await own(a)).map(row => [row.id, row.homes.length]), [[g.id, 1]], "and they see it on their page"); assert.equal(await save(a, g, true), true); assert.deepEqual([await ids(g), await hand(g)], [[], [[a.contact, "stopped"]]]);
  assert.equal(await add(g, a.contact), "stopped"); assert.equal(await keep(g, a.contact, true), "ok"); assert.deepEqual(await ids(g), [], "the manager's word doesn't bring them back"); assert.equal(await save(a, g, false), true); assert.deepEqual(await ids(g), [a.home]);
  await q("UPDATE properties SET archived_at=now() WHERE id=$1", [a.home]); assert.deepEqual([await ids(g), await hand(g)], [[], [[a.contact, "gone"]]]);
});
test("PLT-60 by hand: an owner nobody can recognise ends it with the same sentence, and the manager asks them", async () => {
  const a = await plain(), b = await owner(), g = await group(), stranger = hex(); assert.equal((await heard(g, stranger))!.stop, undefined, "nobody there by hand"); assert.equal(await said(g, stranger), "unclear");
  await add(g, a.contact); await told(g); await heard(g, b.line); for (const who of [stranger, null]) assert.equal((await heard(g, who))!.stop, true); assert.equal(await said(g, stranger), "paused"); assert.deepEqual([await ids(g), await hand(g)], [[b.home], [[a.contact, "asked"]]], "whom LINE shows goes on");
  assert.equal(await said(g, null), "paused", "said again, also when LINE doesn't say by whom"); assert.equal(await one("SELECT unclear_told_at FROM app.owner_groups WHERE id=$1", [g.id]), null); assert.deepEqual((await log(g)).map(row => [row.what, row.who]), [["owner_group_owner_added", USERS.admin], ["owner_group_stop_asked", null], ["owner_group_stop_asked", null]]); await moved(g, [stranger], true, new Date(Date.now() + 15_000)); assert.deepEqual(await hand(g), [[a.contact, "asked"]], "leaving doesn't hide that somebody asked");
  assert.equal(await add(g, a.contact), "paused", "from an older page"); assert.equal(await keep(g, a.contact, true), "ok"); assert.deepEqual(await ids(g), sorted(a.home, b.home)); assert.equal(await said(g, b.line), "stopped", "an owner we know ends their own"); assert.deepEqual([await ids(g), await hand(g)], [[a.home], [[a.contact, null]]]);
});
test("PLT-60 by hand: who may have asked for the end stays out, whatever LINE shows, until the manager or they themselves say otherwise", async () => {
  const a = await plain(), b = await owner(), shared = await home(), g = await group(), stranger = hex(), out = async (why: string) => assert.deepEqual(await ids(g), [b.home], why); for (const who of [a, b]) await owns(who.contact, shared);
  await add(g, a.contact); await told(g); await heard(g, b.line); assert.deepEqual(await ids(g), sorted(a.home, b.home, shared)); assert.equal(await said(g, stranger), "paused"); await out("with the home they share"); assert.deepEqual((await own(a)).map(row => [row.id, row.stopped, row.paused, row.homes]), [[g.id, false, true, []]], "and it stands on their page, as somebody's request and not as their own end");
  const link = await connect(a.contact, a.user, "owner"); await heard(g, link.line); await out("connecting LINE lifts nothing"); assert.deepEqual(await hand(g), [[a.contact, "asked"]], "and the manager still sees it");
  assert.equal(await save(a, g, false), true); assert.deepEqual([await ids(g), await hand(g)], [sorted(a.home, b.home, shared), [[a.contact, null]]], "their own word does");
  assert.equal((await heard(g, stranger))!.stop, undefined); assert.equal(await said(g, stranger), "unclear", "now they would be recognised, so it is surely somebody else"); assert.deepEqual(await hand(g), [[a.contact, null]]); assert.equal(await said(g, null), "paused", "unless LINE doesn't say who it was"); await out("asked");
  await moved(g, [link.line], true, new Date(Date.now() + 15_000)); assert.deepEqual(await hand(g), [[a.contact, "asked"]], "the request is still on the page"); assert.equal((await listed(g)).hand[0].informedAt, undefined, "without the entry"); await moved(g, [link.line], false, new Date(Date.now() + 20_000)); await told(g); await heard(g, link.line, new Date(Date.now() + 21_000)); await out("they left and came back");
  assert.equal(await add(g, a.contact), "paused", "adding them again says so"); await told(g); await out("added again"); assert.deepEqual(await hand(g), [[a.contact, "asked"]]); assert.equal(await keep(g, a.contact, true), "ok"); assert.deepEqual(await ids(g), sorted(a.home, b.home, shared), "the manager has seen it and asked them");
});
test("PLT-60 by hand: removing an owner lifts no request, and neither does a new start of the group", async () => {
  const a = await plain(), g = await group(), stranger = hex(), stops = () => q("SELECT asked FROM app.owner_group_stops WHERE contact_id=$1", [a.contact]); await add(g, a.contact); await told(g); await said(g, stranger);
  assert.equal(await keep(g, a.contact, false), "ok"); assert.deepEqual([await hand(g), await stops()], [[[a.contact, "asked"]], [{ asked: true }]]); assert.equal(await keep(g, a.contact, false), "ok", "nothing left to remove"); assert.deepEqual(await stops(), [{ asked: true }]); const link = await connect(a.contact, a.user, "owner"); await heard(g, link.line); assert.deepEqual(await ids(g), [], "LINE shows them only now");
  assert.deepEqual((await own(a)).map(row => [row.id, row.stopped, row.paused]), [[g.id, false, true]]); await as({ user: USERS.admin }, "SELECT app.owner_group_end($1,$2) v", [ORG_ID, g.id]); const again = await group(g.hash); await heard(again, link.line); assert.deepEqual(await ids(again), []);
  // The company enters the same person anew and connects them to that contact.
  const twin = await one("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic twin',true) RETURNING id::text", [ORG_ID]), other = await home(); await owns(twin, other); await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [a.contact]); await q("UPDATE contacts SET user_id=NULL WHERE id=$1", [a.contact]); await q("UPDATE contacts SET user_id=$2 WHERE id=$1", [twin, a.user]); await q("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,identity_verified_at,persona,is_friend) VALUES($1,$2,$3,'linked',now(),$4,now(),'owner',true)", [ORG_ID, twin, channel, link.identity]);
  assert.deepEqual(await ids(again), [], "it is the person's"); assert.equal(await save(a, again, false), true); assert.deepEqual([await ids(again), await stops()], [[other], []]);
});
test("PLT-60 by hand: an owner's own end is never lifted by the manager's word about a request", async () => {
  const a = await plain(), g = await group(), stranger = hex(); await add(g, a.contact); await told(g); await said(g, stranger); assert.equal(await save(a, g, true), true); assert.deepEqual(await hand(g), [[a.contact, "stopped"]]); assert.equal(await said(g, stranger), "paused");
  assert.equal(await keep(g, a.contact, true), "ok"); assert.deepEqual([await ids(g), await hand(g)], [[], [[a.contact, "stopped"]]]); assert.equal(await keep(g, a.contact, false), "ok"); assert.equal(await add(g, a.contact), "stopped"); assert.equal(await save(a, g, false), true, "it stays on their page"); assert.equal(await add(g, a.contact), "ok");
});
test("PLT-60 by hand: an owner in the group with another LINE account than the one they connected can end it", async () => {
  const a = await owner(), g = await group(); await add(g, a.contact); await told(g); assert.deepEqual(await ids(g), [a.home], "connected, but LINE hasn't shown them there"); assert.equal((await heard(g, hex()))!.stop, true); assert.equal(await said(g, hex()), "paused"); assert.deepEqual([await ids(g), await hand(g)], [[], [[a.contact, "asked"]]]);
});
test("PLT-60 by hand: a request without an entry silences a home shared with others, so the manager sees it and can ask", async () => {
  const wrong = await plain(), b = await owner(), g = await group(); await owns(wrong.contact, b.home); await heard(g, b.line); await add(g, wrong.contact); await told(g); await said(g, hex()); assert.equal(await keep(g, wrong.contact, false), "ok"); assert.deepEqual(await ids(g), []);
  await q("UPDATE contacts SET archived_at=now() WHERE id=$1", [wrong.contact]); assert.equal(await add(g, wrong.contact), "missing"); assert.deepEqual(await hand(g), [[wrong.contact, "asked"]], "also when the contact isn't in use any more"); const old = await seen(g, wrong.contact);
  assert.equal(await keep(g, wrong.contact, true, "request 1"), "changed"); assert.equal(await keep(g, wrong.contact, true, old), "ok"); assert.deepEqual([await ids(g), await hand(g)], [[b.home], []]); assert.equal((await log(g)).at(-1)!.what, "owner_group_owner_confirmed"); assert.equal(await keep(g, wrong.contact, true, old), "missing");
});
test("PLT-60 by hand: said again after the entry is gone, it counts again: an older page lifts nothing, and the person is kept with it", async () => {
  const a = await plain(), g = await group(); await q("UPDATE contacts SET user_id=NULL WHERE id=$1", [a.contact]); await add(g, a.contact); await told(g); await said(g, hex()); assert.equal(await keep(g, a.contact, false), "ok"); const old = await seen(g, a.contact);
  await q("UPDATE contacts SET user_id=$2 WHERE id=$1", [a.contact, a.user]);
  assert.equal((await heard(g, hex()))!.stop, true); assert.equal(await said(g, hex()), "paused"); assert.equal(await one("SELECT user_id::text FROM app.owner_group_stops WHERE contact_id=$1", [a.contact]), a.user); assert.equal(await keep(g, a.contact, true, old), "changed", "the later request isn't lifted unseen"); assert.deepEqual(await hand(g), [[a.contact, "asked"]]);
  await q("UPDATE properties SET archived_at=now() WHERE id=$1", [a.home]); assert.deepEqual(await hand(g), [], "without a home there is nothing to hold back"); await q("UPDATE properties SET archived_at=NULL WHERE id=$1", [a.home]);
  assert.equal(await keep(g, a.contact, true), "ok"); assert.equal(await said(g, hex()), "unclear", "nobody is left who could have said it");
});
test("PLT-60 by hand: a press on an older page lifts nothing that came after it", async () => {
  const a = await plain(), g = await group(), stranger = hex(), later = (s: number) => new Date(Date.now() + s * 1000); await add(g, a.contact); await told(g); await moved(g, [stranger], true, later(15)); const first = await seen(g, a.contact);
  await moved(g, [hex()], true, later(20)); assert.equal(await keep(g, a.contact, true, first), "changed", "somebody else has left"); const second = await seen(g, a.contact); await said(g, stranger); assert.equal(await keep(g, a.contact, true, second), "changed", "somebody has asked for the end"); assert.deepEqual([await ids(g), await hand(g)], [[], [[a.contact, "asked"]]]);
  const third = await seen(g, a.contact); await said(g, hex()); for (const still of [true, false]) assert.equal(await keep(g, a.contact, still, third), "changed", "somebody has asked again"); assert.deepEqual(await hand(g), [[a.contact, "asked"]]);
  const now = await seen(g, a.contact); assert.equal(await keep(g, a.contact, true, now), "ok"); assert.equal(await keep(g, a.contact, true, now), "ok", "pressed twice"); assert.deepEqual(await ids(g), [a.home]);
});
test("PLT-60 by hand: the report of an owner without an account is said to be there, and never with a sum", async () => {
  const a = await plain(), g = await group(); await q("UPDATE contacts SET user_id=NULL WHERE id=$1", [a.contact]); await add(g, a.contact); await told(g); assert.deepEqual(await ids(g), [a.home]);
  const make = async (back: number, homes: string[]) => { const first = await one("SELECT (date_trunc('month',$1::date)-$2*interval '1 month')::date::text", [today, back]);
    const id = await one("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) VALUES($1,$2,'TWD',$3,($3::date+interval '1 month')::date-1,'issued',now()) RETURNING id::text", [ORG_ID, a.contact, first]);
    for (const property of homes) await q("INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor) VALUES($1,$2,$3,'adjustment','Synthetic',0)", [ORG_ID, id, property]);
    return { id, ask: () => one<Record<string, unknown>>("SELECT app.owner_group_report($1,$2,$3,$4,ARRAY(SELECT h.property_id FROM app.owner_group_homes($5) h),true)", [ORG_ID, a.contact, first, today, g.id]) }; };
  assert.deepEqual(await (await make(2, [a.home, await home()])).ask(), { state: "button" }, "it is also about a home that isn't theirs"); const { id, ask } = await make(1, [a.home]); assert.deepEqual(await ask(), { state: "ready", day: today });
  // With the details a closed month has, its page leads with a sum. Their own check is off for this one row.
  await q("ALTER TABLE app.owner_statement_details DISABLE TRIGGER USER"); await q(`INSERT INTO app.owner_statement_details(org_id,statement_id,version_id,detail) SELECT $1,s.id,NULL,jsonb_build_object('owner_contact_id',s.owner_contact_id,'properties',jsonb_build_array($3::text),'lines','[]'::jsonb,'receipts','[]'::jsonb,'transfers','[]'::jsonb,'deposits','[]'::jsonb,'deposit','0',
    'snapshot',jsonb_build_object('statement_id',s.id,'currency',s.currency,'period_start',s.period_start,'period_end',s.period_end,'closing_minor','3245000','calculation_policy','calc-s3-v1')) FROM owner_statements s WHERE s.id=$2`, [ORG_ID, id, a.home]); await q("ALTER TABLE app.owner_statement_details ENABLE TRIGGER USER");
  assert.deepEqual(await ask(), { state: "ready", day: today }); await q("UPDATE contacts SET user_id=$2 WHERE id=$1", [a.contact, a.user]); assert.deepEqual(await ask(), { state: "ready", day: today, sum: "3245000", currency: "TWD" }, "with an account their page shows it");
});
test("PLT-60 by hand: LINE no longer shows an owner whom it had shown, and the entry by hand doesn't go on without them", async () => {
  const a = await plain(), g = await group(); await add(g, a.contact); await told(g); const link = await connect(a.contact, a.user, "owner"), asked = (inside: string[], outside: string[], at: Date) => as("service_role", "SELECT app.owner_group_asked($1,$2::uuid[],$3::uuid[],$4) v", [g.id, inside, outside, at]);
  await asked([], [link.identity], new Date(Date.now() + 5_000)); assert.deepEqual(await ids(g), [a.home], "a no about somebody it has never shown says nothing"); await asked([link.identity], [], new Date(Date.now() + 10_000)); assert.deepEqual(await ids(g), [a.home]);
  await asked([], [link.identity], new Date(Date.now() + 20_000)); assert.deepEqual([await ids(g), await hand(g)], [[], [[a.contact, "paused"]]]);
  await q("UPDATE app.owner_group_hand SET confirmed_at=now()-interval '4 days' WHERE group_id=$1", [g.id]); await q("UPDATE app.owner_group_people SET seen_at=now()-interval '3 days',left_at=now()-interval '2 days',asked_at=now()-interval '2 days' WHERE group_id=$1", [g.id]); await as("service_role", "SELECT app.owner_group_forget() v"); assert.deepEqual([await ids(g), await hand(g)], [[], [[a.contact, "paused"]]], "the clean-up doesn't bring them back"); await q("UPDATE app.owner_group_people SET left_at=now()-interval '1 minute',seen_at=now()-interval '2 minutes' WHERE group_id=$1", [g.id]); assert.equal(await keep(g, a.contact, true), "ok"); assert.deepEqual(await ids(g), [a.home]);
  // They left before the manager's press, and LINE's event comes after it. A repeated one after they came back changes nothing.
  await moved(g, [link.line], true, new Date(Date.now() - 30_000)); assert.deepEqual([await ids(g), await hand(g)], [[], []], "LINE names the very person"); await moved(g, [link.line], false); await told(g); await q("DELETE FROM app.owner_group_people WHERE group_id=$1", [g.id]); await add(g, a.contact); await told(g); await heard(g, link.line); await moved(g, [link.line], true, new Date(Date.now() - 30_000)); assert.deepEqual(await hand(g), [[a.contact, null]]);
});
test("PLT-60 by hand: somebody unknown leaves and everybody added pauses until the manager says they are still there", async () => {
  const a = await plain(), b = await owner(), g = await group(), stranger = hex(), later = () => new Date(Date.now() + 15_000); await add(g, a.contact); await told(g); await heard(g, b.line); assert.deepEqual(await ids(g), sorted(a.home, b.home));
  await moved(g, [stranger], true, ago(10)); assert.deepEqual(await ids(g), sorted(a.home, b.home), "from before the manager's word"); await moved(g, [stranger], false); await told(g); assert.deepEqual(await ids(g), sorted(a.home, b.home), "joining pauses nobody");
  for (const who of [stranger, ""]) { await moved(g, [who], true, later()); assert.deepEqual([await ids(g), await hand(g)], [[b.home], [[a.contact, "paused"]]]); assert.equal(await keep(g, a.contact, null), "missing"); assert.equal(await keep(g, a.contact, true), "ok"); assert.deepEqual(await ids(g), sorted(a.home, b.home)); await q("UPDATE app.owner_group_hand SET confirmed_at=confirmed_at-interval '1 minute'"); }
  await moved(g, [b.line], true, later()); assert.deepEqual([await ids(g), await hand(g)], [[a.home], [[a.contact, null]]], "a connected owner is surely somebody else");
  // The same person may stand in the company's books twice, as a tenant or as staff and as an owner.
  const tenant = await tenantOf(await home()); await moved(g, [tenant.line], true, later()); assert.deepEqual(await hand(g), [[a.contact, "paused"]]); assert.equal(await keep(g, a.contact, true), "ok"); const staff = hex(); await q("INSERT INTO app.staff_line_accounts(org_id,user_id,identity_hash) VALUES($1,$2,$3)", [ORG_ID, USERS.manager, staff]); await moved(g, [staff], true, later()); assert.deepEqual(await hand(g), [[a.contact, "paused"]]); assert.equal(await keep(g, a.contact, true), "ok");
  assert.equal(await keep(g, a.contact, false), "ok"); assert.equal(await keep(g, a.contact, false), "ok", "removed already"); assert.equal(await keep(g, a.contact, true), "missing"); assert.deepEqual([await ids(g), await hand(g)], [[], []]);
  assert.deepEqual((await log(g)).map(row => row.what), ["owner_group_owner_added", ...Array(4).fill("owner_group_owner_confirmed"), "owner_group_owner_removed"]);
});
test("PLT-60 by hand: an owner who connects LINE later is one owner, and leaves with LINE's event", async () => {
  const a = await plain(), g = await group(), other = await group(); await add(g, a.contact); await add(other, a.contact); await told(g); const link = await connect(a.contact, a.user, "owner"); await heard(g, link.line); const now = await listed(g); assert.deepEqual([now.owners.length, now.hand.length, (await ids(g)).length], [0, 1, 1], "once");
  await moved(g, [hex()], true, new Date(Date.now() + 15_000)); const shown = await listed(g); assert.deepEqual([shown.owners.length, shown.hand.length], [1, 0], "paused by hand, and LINE shows them"); assert.deepEqual(await ids(g), [a.home]);
  await moved(g, [link.line], true, new Date(Date.now() + 9_000)); assert.deepEqual([await ids(g), await hand(g)], [[], []]); assert.deepEqual(await ids(other), [a.home], "another group is another group"); assert.equal((await log(g)).at(-1)!.what, "owner_group_owner_left");
  await as({ user: USERS.admin }, "SELECT app.owner_group_end($1,$2) v", [ORG_ID, other.id]); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_hand WHERE group_id=$1", [other.id]), 0, "it goes with the group"); assert.equal(await add(other, a.contact), "missing");
});
test("PLT-60 by hand: the list to choose from is this company's, and only admin and manager have these doors", async () => {
  const a = await plain(), abroad = await owner(ORG2_ID), g = await group(), second = await home(); await owns(a.contact, second); const all = await as<{ id: string; name: string; homes: string[] }[]>({ user: USERS.admin }, "SELECT app.owner_group_addable($1) v", [ORG_ID]);
  assert.equal(all.find(row => row.id === a.contact)!.homes.length, 2); assert.ok(!all.some(row => row.id === abroad.contact)); assert.ok(all.every(row => row.homes.length > 0)); await assert.rejects(as({ user: USERS.admin }, "SELECT app.owner_group_addable($1) v", [ORG2_ID]), { code: "42501" });
  for (const call of [`owner_group_addable('${ORG_ID}')`, `owner_group_hand_add('${ORG_ID}','${g.id}','${a.contact}',true)`, `owner_group_hand_keep('${ORG_ID}','${g.id}','${a.contact}',true,'')`]) for (const who of ["anon", "service_role", { user: a.user }] as const) await assert.rejects(as(who, `SELECT app.${call} v`), { code: "42501" }, call);
  assert.deepEqual(await q("SELECT proname::text FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname IN ('owner_group_hand_off','owner_group_hand_seen','owner_group_hand_log','owner_group_hand_maybe','owner_group_own_end') AND (has_function_privilege('anon',oid,'EXECUTE') OR has_function_privilege('authenticated',oid,'EXECUTE') OR has_function_privilege('service_role',oid,'EXECUTE'))"), []);
  assert.equal(await one<boolean>("SELECT relrowsecurity FROM pg_class WHERE oid='app.owner_group_hand'::regclass"), true); for (const role of ["anon", "authenticated", "service_role"]) assert.equal(await one<boolean>("SELECT has_table_privilege($1,'app.owner_group_hand','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')", [role]), false, role);
});
test("PLT-60 by hand: the undo takes it away, the owners LINE shows stay, and the migration can come back", async () => {
  const a = await plain(), b = await owner(), g = await group(), bodies = () => q("SELECT proname::text,md5(prosrc) FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'owner\\_group\\_%' ORDER BY 1,2"), now = await bodies(); await add(g, a.contact); await told(g); await heard(g, b.line);
  await db.query(readFileSync(`scripts/rollback/${CHOICE}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${NAME}.sql`, "utf8")); assert.equal((await bodies()).length, now.length - 7 - 11, "the choice (20270101000060) stands on it, so it goes first"); assert.equal(await one("SELECT to_regclass('app.owner_group_hand')::text"), null); assert.deepEqual(await ids(g), [b.home]); assert.deepEqual(await moved(g, [hex()], true), { do: "silent" });
  const earlier = readFileSync("supabase/migrations/20270101000030_owner_group_members.sql", "utf8"); for (const name of ["linked", "own", "own_save", "moved", "can_stop", "stop_said", "finish", "list"]) assert.ok(earlier.includes(await one("SELECT prosrc FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=$1", [`owner_group_${name}`])), name);
  await db.query(readFileSync(`supabase/migrations/${NAME}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${CHOICE}.sql`, "utf8")); assert.deepEqual(await bodies(), now); assert.deepEqual(await ids(g), [b.home], "who was added has to be added again");
});
test("PLT-60 by hand: a request to stop that can't be any owner's ends nothing, is answered once in ten minutes, and stands on the manager's page until it is dealt with", async () => {
  const b = await owner(), g = await group(), other = await group(), stranger = hex(), taken = () => as("service_role", "SELECT app.owner_group_unclear_told($1,$2) v", [channel, g.hash]), page = async (of = g) => (await listed(of)).unclear; await heard(g, b.line); await heard(other, b.line);
  const done = (at: string, who: Who = { user: USERS.admin }, of = g) => as<string>(who, "SELECT app.owner_group_unclear_done($1,$2,$3) v", [who.org ?? ORG_ID, of.id, at]);
  assert.equal(await page(), null); assert.equal(await done("1"), "ok", "nothing is left to do"); assert.deepEqual([await said(g, stranger), await said(g, stranger)], ["unclear", "unclear"], "LINE hasn't taken the reply yet"); await taken(); await taken(); assert.deepEqual([await said(g, stranger), await said(g, null)], ["noted", "noted"]);
  assert.deepEqual(await ids(g), [b.home], "nobody is silenced"); assert.equal((await heard(g, stranger))!.do, "read"); assert.deepEqual(await one("SELECT count(*)::int FROM app.owner_group_stops WHERE group_hash=$1", [g.hash]), 0); assert.equal(await page(other), null, "only this group");
  // A time and nothing else: no words, no name and no number of theirs, on the page, in the table or in the log.
  const first = (await page())!; assert.deepEqual(Object.keys(first).sort(), ["at", "seen"]); assert.ok(Math.abs(Date.parse(first.at) - Date.now()) < 60_000); assert.deepEqual(await log(g), [{ what: "owner_group_stop_unclear", who: null, row: { contact: null } }], "once, however often it is said");
  assert.ok(!JSON.stringify(await q("SELECT to_jsonb(x) row FROM app.owner_groups x WHERE id=$1", [g.id])).includes(stranger));
  await said(g, stranger); assert.equal(await done(first.seen), "changed", "a later request isn't settled unseen"); const second = (await page())!; assert.notEqual(second.seen, first.seen);
  for (const who of [{ user: b.user }, { user: USERS.admin, env: "sandbox" }]) await assert.rejects(done(second.seen, who), { code: "42501" }); assert.equal(await done(second.seen, { user: USERS.coastAdmin, org: ORG2_ID }), "missing", "another company"); await assert.rejects(as("service_role", "SELECT app.owner_group_unclear_done($1,$2,$3) v", [ORG_ID, g.id, second.seen]), { code: "42501" });
  assert.equal(await done(second.seen, undefined, { ...g, id: randomUUID() }), "missing"); assert.deepEqual(await page(), second);
  await q("UPDATE app.owner_groups SET unclear_told_at=now()-interval '10 minutes' WHERE id=$1", [g.id]); assert.equal(await said(g, stranger), "unclear", "after ten minutes they are told again"); await taken(); await heard(g, b.line); assert.equal(await said(g, stranger), "noted"); const third = (await page())!;
  // Started anew it still stands there.
  await q("SELECT app.owner_group_finish($1,'staff')", [g.id]); const again = await group(g.hash); assert.deepEqual(await page(again), third); assert.equal(await done(third.seen, undefined, g), "missing", "the old one is gone from the page"); assert.equal(await done(third.seen, undefined, again), "ok");
  assert.equal(await page(again), null); assert.equal((await log(again)).at(-1)!.what, "owner_group_stop_settled"); assert.equal((await log(again)).at(-1)!.who, USERS.admin); assert.equal(await done(third.seen, undefined, again), "ok", "pressed twice");
  // An owner we know ends their own as before, and that is no such request.
  await heard(again, b.line); await said(again, stranger); await taken(); assert.equal(await said(again, stranger), "noted"); await done((await page(again))!.seen, undefined, again); assert.equal(await said(again, b.line), "stopped"); assert.equal(await one("SELECT unclear_told_at FROM app.owner_groups WHERE id=$1", [again.id]), null, "whoever says it after 「已停止」 is told at once that theirs hasn't ended"); assert.deepEqual([await ids(again), await page(again)], [[], null]); await q("DELETE FROM app.owner_group_stops WHERE group_hash=$1", [g.hash]);
});
test("PLT-84-AC1 by hand: while an owner is only paused, it isn't certain that no home is left", async () => {
  const a = await plain(), g = await group(), stranger = hex(), none = async () => (await as<{ none: boolean }>("service_role", "SELECT app.owner_group_choosing($1,$2) v", [g.id, NOTICE])).none;
  // LINE has said about everybody of the other tests that they aren't here.
  await as("service_role", "SELECT app.owner_group_asked($1,$2::uuid[],$3::uuid[],now()) v", [g.id, [], (await q<{ id: string }>("SELECT DISTINCT login_identity_id::text id FROM line_account_links WHERE org_id=$1 AND login_identity_id IS NOT NULL", [ORG_ID])).map(row => row.id)]);
  assert.equal(await none(), true); await add(g, a.contact); await told(g); assert.deepEqual([await ids(g), await none()], [[a.home], false]);
  await moved(g, [stranger], true, new Date(Date.now() + 1000)); assert.deepEqual([await ids(g), await hand(g), await none()], [[], [[a.contact, "paused"]], false], "somebody has left, and nobody knows who");
  assert.equal(await keep(g, a.contact, true), "ok"); assert.deepEqual([await ids(g), await none()], [[a.home], false]); assert.equal(await said(g, null), "paused"); assert.deepEqual([await ids(g), await hand(g), await none()], [[], [[a.contact, "asked"]], false], "somebody has asked for the end");
  // Taken off the list, their request still waits for the manager. Once they have ended it themselves, it is certain.
  await q("DELETE FROM app.owner_group_hand WHERE group_id=$1", [g.id]); assert.equal(await none(), false);
  // The company has entered them anew: the request is still theirs.
  const anew = await syntheticOwner(db); await q("UPDATE property_owners SET owner_contact_id=$2 WHERE owner_contact_id=$1", [a.contact, anew.contact]); assert.equal(await none(), true, "somebody else owns it"); await q("UPDATE app.owner_group_stops SET user_id=$2 WHERE group_hash=$1", [g.hash, anew.session.userId]); assert.equal(await none(), false, "the same person"); await q("UPDATE app.owner_group_stops SET asked=false WHERE group_hash=$1", [g.hash]); assert.equal(await none(), true);
});
