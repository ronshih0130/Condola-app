// PLT-84 (20270101000060): the cards with buttons in a LINE group of owners, what a button stands for, and what a press may still answer. The real functions; every name and id is made up.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ownerGroupCopy as copy } from "@/i18n/lanes/line-owner-group";
import { decisionSession, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import type { HelperEvent } from "./line/helper/events";
import type { OwnerPick } from "./line/owner-group/choice";
import type { OwnerHeard } from "./line/owner-group/read";
import { createOwnerGroup } from "./line/owner-group/respond";
import { OWNER_GROUP_NOTICE_VERSION as NOTICE, ownerGroupStore, type OwnerAsked } from "./line/owner-group/store";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, NAME = "20270101000060_owner_group_choice", POLICY = "test-policy-names-groups-and-ai";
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
const lease = (property: string, of: string, into: string | null = null, { status = "active", start = "2001-01-01" } = {}) => one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
  VALUES($1,$2,$3,$4,$5,$6,'imported',$7::date,'2099-12-31','TWD',1200000) RETURNING id::text`, [ORG_ID, property, of, into ? null : of, into, status, start]);
/** A sent bill of one month, `due` days from today. */
async function bill(of: string, from = month(0), { total = 1200000, due = -3, to = "", status = "open" } = {}) {
  const id = await one(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status)
    SELECT $1,property_id,id,$3,'TWD',$4::date+$5::int,$6::date,coalesce(nullif($7,'')::date,($6::date+interval '1 month')::date-1),$8 FROM leases WHERE id=$2 RETURNING id::text`, [ORG_ID, of, randomUUID(), today, due, from, to, status]);
  await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3::bigint,$3::bigint)", [ORG_ID, id, total]); return id;
}
const groupOf = async (...people: Person[]) => { const g = await group(); for (const person of people) await heard(g, person.line); return g; };
const card = (g: Group, picks: OwnerPick[], text = "Synthetic card", { line = null as string | null, policies = [POLICY], at = new Date() } = {}) => as<string | null>("service_role", "SELECT app.owner_group_card($1,$2,$3,$4,$5,$6,$7,$8::jsonb) v", [channel, g.hash, line, at, NOTICE, policies, text, JSON.stringify(picks)]);
const cardHolds = (g: Group, id: string) => as<boolean>("service_role", "SELECT app.owner_group_card_holds($1,$2,$3,NULL,now(),$4,$5) v", [id, channel, g.hash, NOTICE, [POLICY]]);
const pressed = (g: Group, id: string, button = 0) => as<OwnerPick | null>("service_role", "SELECT app.owner_group_pressed($1,$2,$3) v", [g.id, id, button]);
const choice = (g: Group) => as<{ owners: number; open: boolean; none: boolean } | null>("service_role", "SELECT app.owner_group_choosing($1,$2) v", [g.id, NOTICE]);
const choosing = async (g: Group) => { const said = await choice(g); return said && { owners: said.owners, open: said.open }; };
const toAsk = async (g: Group) => (await q<{ id: string }>("SELECT identity_id::text id FROM app.owner_group_to_ask($1,$2,$3)", [channel, g.hash, NOTICE])).map(row => row.id);
/** LINE says about everybody it is asked about that they aren't in this group. */
const nobody = async (g: Group) => { for (let ids = await toAsk(g); ids.length; ids = await toAsk(g)) await asked(g, [], ids); };
const args = (asked: OwnerAsked) => [asked.question, asked.month && `${asked.month}-01`, asked.until ? `${asked.until}-01` : null, false, asked.about.units, asked.about.rooms, false, asked.broken, true];
const reply = (g: Group, asked: OwnerAsked, press: boolean, line: string | null = null) => as<{ id: string; orgId: string; facts: { kind: string } } | null>("service_role", "SELECT app.owner_group_reply($1,$2,$3,now(),$4,$5,$6,$7,$8,$9,$10::uuid[],$11::uuid[],$12,$13,$14,$15) v", [channel, g.hash, line, NOTICE, [POLICY], ...args(asked), press]);
const holds = (g: Group, id: string, asked: OwnerAsked, line: string | null = null) => as<boolean>("service_role", "SELECT app.owner_group_reply_holds($1,$2,$3,$4,now(),$5,$6,$7,$8,$9,$10,$11::uuid[],$12::uuid[],$13,$14,$15) v", [id, channel, g.hash, line, NOTICE, [POLICY], ...args(asked)]);
const count = async (g: Group) => (await q<{ n: number }>("SELECT answer_count n FROM app.owner_group_days WHERE group_id=$1", [g.id]))[0]?.n ?? 0;
const paid = (home: string, of: string): OwnerPick => ({ question: "paid", homes: [home], spaces: [{ home, unit: of, room: null }], month: month(0).slice(0, 7) });

test("PLT-84-AC4c a card keeps what its buttons stand for and nothing about who asked or what was written, and a button works for a day, in its own group", async () => {
  const a = await owner(), of = await unit(a.home, "302"), g = await groupOf(a), other = await groupOf(a), picks = [paid(a.home, of), {}], id = (await card(g, picks, "你要問的是範例嗎？", { line: a.line }))!; assert.ok(id);
  const kept = (await q("SELECT * FROM app.owner_group_answers WHERE id=$1", [id]))[0]; assert.deepEqual(kept.options, picks); assert.equal(kept.question, "card"); assert.doesNotMatch(JSON.stringify(kept), new RegExp(`範例|${a.line}|${a.user}|${a.contact}`));
  assert.deepEqual([await pressed(g, id), await pressed(g, id, 1)], picks); for (const [group, card, button] of [[g, id, 2], [g, id, -1], [other, id, 0], [g, randomUUID(), 0]] as const) assert.equal(await pressed(group, card, button), null);
  assert.equal(await cardHolds(g, id), true); assert.equal(await cardHolds(other, id), false); await as("service_role", "SELECT app.owner_group_answered($1) v", [id]); assert.equal(await cardHolds(g, id), false, "sent once"); assert.ok(await pressed(g, id), "and pressed as often as people like");
  await q("UPDATE app.owner_group_answers SET created_at=now()-interval '23 hours 59 minutes' WHERE id=$1", [id]); assert.ok(await pressed(g, id)); await as("service_role", "SELECT app.owner_group_purge() v"); assert.ok(await pressed(g, id));
  await q("UPDATE app.owner_group_answers SET created_at=now()-interval '24 hours 1 minute' WHERE id=$1", [id]); assert.equal(await pressed(g, id), null, "a day"); await as("service_role", "SELECT app.owner_group_purge() v"); assert.deepEqual(await q("SELECT options FROM app.owner_group_answers WHERE id=$1", [id]), [{ options: null }], "and the clean-up takes away what it stood for");
  const last = (await card(g, picks))!; await q("SELECT app.owner_group_finish($1,'staff')", [g.id]); assert.equal(await pressed(g, last), null, "the group has ended"); assert.equal(await choosing(g), null);
  const plain = (await card(other, [], "Synthetic sentence"))!; assert.deepEqual(await q("SELECT options FROM app.owner_group_answers WHERE id=$1", [plain]), [{ options: null }]); assert.equal(await cardHolds(other, plain), true); assert.equal(await pressed(other, plain), null);
});
test("PLT-84 cards and answers count together, sixty a day; the same card isn't said twice in ten seconds, and nothing without a policy", async () => {
  const a = await owner(), of = await unit(a.home, "302"), g = await groupOf(a), asked: OwnerAsked = { question: "paid", month: month(0).slice(0, 7), about: { units: [of], rooms: [null] }, broken: null };
  assert.equal(await card(g, [{}], "x", { policies: [] }), null); assert.equal(await count(g), 0); assert.ok(await card(g, [{}])); assert.equal(await card(g, [{}]), null, "the same one"); assert.ok(await card(g, [{}], "Another")); assert.ok(await reply(g, asked, false)); assert.equal(await count(g), 3);
  await q("UPDATE app.owner_group_days SET answer_count=58 WHERE group_id=$1", [g.id]); assert.ok(await card(g, [{}], "59")); assert.ok(await card(g, [{}], "60")); assert.equal(await card(g, [{}], "61"), null); assert.equal(await reply(g, { ...asked, question: "repair", month: null }, true), null); assert.equal(await count(g), 60);
  // A question waits ten minutes for the same answer, a press ten seconds.
  const h = await groupOf(a), first = (await reply(h, asked, true))!; await as("service_role", "SELECT app.owner_group_answered($1) v", [first.id]); assert.equal(await reply(h, asked, true), null, "tapped twice"); await q("UPDATE app.owner_group_answers SET created_at=created_at-interval '11 seconds',accepted_at=accepted_at-interval '11 seconds' WHERE group_id=$1", [h.id]); assert.equal(await reply(h, asked, false), null); assert.ok(await reply(h, asked, true));
  await assert.rejects(q("UPDATE app.owner_group_days SET answer_count=61 WHERE group_id=$1", [g.id])); await assert.rejects(q("INSERT INTO app.owner_group_answers(group_id,question,options) VALUES($1,'paid','[{}]')", [g.id]), { code: "23514" });
});
test("PLT-84-AC4c no card names a home while a tenant may read it, nor one that isn't this group's; the choice itself names none", async () => {
  const a = await owner(), b = await owner(), of = await unit(a.home, "302"), theirs = await unit(b.home, "302"), g = await groupOf(a), first: OwnerPick[] = [{ question: "report" }, { question: "paid" }, { question: "repair" }];
  assert.deepEqual(await choosing(g), { owners: 1, open: true }); assert.equal(await card(g, [paid(b.home, theirs), {}]), null, "a home of somebody who isn't here"); assert.equal(await card(g, [paid(a.home, of), paid(b.home, theirs)]), null, "one is enough"); const id = (await card(g, [paid(a.home, of), {}]))!; assert.equal(await cardHolds(g, id), true);
  const tenant = await tenantOf(a.home); assert.deepEqual(await choosing(g), { owners: 1, open: false }); assert.equal(await cardHolds(g, id), false, "nobody has asked LINE about this tenant"); assert.equal(await card(g, [paid(a.home, of)]), null); assert.ok(await card(g, first, "Synthetic choice"));
  await asked(g, [], [tenant.identity]); assert.deepEqual(await choosing(g), { owners: 1, open: true }); assert.equal(await cardHolds(g, id), true); await asked(g, [tenant.identity], [], new Date(Date.now() + 1000)); assert.equal((await choosing(g))!.open, false, "in the group"); await asked(g, [], [tenant.identity], new Date(Date.now() + 2000));
  await q("UPDATE app.owner_group_people SET seen_at=seen_at-interval '25 hours' WHERE group_id=$1 AND identity_id=$2", [g.id, a.identity]); assert.equal((await choosing(g))!.open, false, "an owner we haven't seen for a day"); await heard(g, a.line); assert.equal((await choosing(await groupOf(a, b)))!.owners, 2);
});
test("PLT-84-AC1 that no home is left is certain only when LINE has told us about every owner and vendor, and nobody else's home is behind it", async () => {
  const a = await owner(), g = await group(), none = async () => (await choice(g))!.none; assert.equal(await none(), false, "nobody has asked LINE yet"); await nobody(g); assert.deepEqual(await choice(g), { owners: 0, open: true, none: true });
  // An owner whom LINE can't be asked about may be here.
  await q("UPDATE app.owner_group_people SET asked_at=asked_at-interval '25 hours',left_at=left_at-interval '25 hours' WHERE group_id=$1 AND identity_id=$2", [g.id, a.identity]); assert.equal(await none(), false, "asked yesterday"); await q("DELETE FROM app.b137_line_recipients WHERE identity_id=$1", [a.identity]); assert.ok(!(await toAsk(g)).includes(a.identity)); assert.equal(await none(), false, "and can't be asked again");
  await heard(g, a.line); assert.deepEqual(await choice(g), { owners: 1, open: true, none: false }, "they are here"); await as("service_role", "SELECT app.owner_group_stop_said($1,$2,$3) v", [channel, g.hash, a.line]); assert.deepEqual(await choice(g), { owners: 0, open: true, none: true }, "the last one has stopped");
  // The owner is gone from the answers and their tenant is in the group: a home exists.
  const tenant = await tenantOf(a.home); await heard(g, tenant.line); assert.equal(await none(), false, "a tenant"); await moved(g, [tenant.line], true, new Date(Date.now() + 1000)); assert.equal(await none(), true, "who has left");
  await q("DELETE FROM app.owner_group_stops WHERE group_hash=$1", [g.hash]); assert.equal(await none(), false);
  // It is a sentence like the others: sixty a day, and nothing in a group that has ended.
  const h = await group(); await nobody(h); assert.equal((await choice(h))!.none, false, "one connected owner nobody can ask LINE about"); await asked(h, [], [a.identity]); assert.equal((await choice(h))!.none, true); await q("INSERT INTO app.owner_group_days(group_id,day,answer_count) VALUES($1,$2,59)", [h.id, today]); assert.ok(await card(h, [], "Synthetic none")); assert.equal(await count(h), 60); assert.equal(await card(h, [], "Synthetic none again"), null); await q("SELECT app.owner_group_finish($1,'staff')", [h.id]); assert.equal(await choice(h), null);
});
test("PLT-84-AC4c a press never answers about other homes than its button named: after a stop, a sale or a new owner nothing is said", async () => {
  const a = await owner(), b = await owner(), of = await unit(a.home, "302"), theirs = await unit(b.home, "302"), g = await groupOf(a, b), both: OwnerAsked = { question: "paid", month: month(0).slice(0, 7), about: { units: [of, theirs], rooms: [null, null] }, broken: null }, only = { ...both, about: { units: [of], rooms: [null] } };
  const first = (await reply(g, both, true))!; assert.equal(first.facts.kind, "rooms"); assert.equal(await holds(g, first.id, both), true); assert.equal((await choosing(g))!.owners, 2);
  await as("service_role", "SELECT app.owner_group_stop_said($1,$2,$3) v", [channel, g.hash, b.line]); assert.deepEqual(await choosing(g), { owners: 1, open: true }); assert.equal(await reply(g, both, true), null, "one of its homes is gone, and the other one alone would be another answer"); assert.ok(await reply(g, only, true)); await q("DELETE FROM app.owner_group_stops WHERE group_hash=$1", [g.hash]);
  const h = await groupOf(a), id = (await card(h, [paid(a.home, of)]))!; await q("UPDATE property_owners SET effective_to=$2::date-1 WHERE property_id=$1", [a.home, today]); await owns(b.contact, a.home); assert.equal(await reply(h, only, true), null, "sold"); assert.equal(await cardHolds(h, id), false);
});
test("PLT-84-AC4c through to the answer: shown, pressed by anybody, answered with the data of that moment, and dead after a stop", async () => {
  const a = await owner(), of = await unit(a.home, "302"), more = await unit(a.home, "305"), g = await groupOf(a), home = await one("SELECT name FROM properties WHERE id=$1", [a.home]); await bill(await lease(a.home, of), month(0), { due: 3 }); await lease(a.home, more);
  let heardAs: OwnerHeard | null = null, reads = 0;
  const owners = createOwnerGroup({ log: () => {}, members: async () => {}, look: async () => null, keep: async run => run(), read: async () => { reads++; return heardAs; }, store: { ...ownerGroupStore, heard: (_c, _g, line, at) => heard(g, line, at) as never, reply: (_c, _g, line, _at, asked, press) => reply(g, asked, press, line) as never, replyHolds: (id, _c, _g, line, _at, asked) => holds(g, id, asked, line), card: (_c, _g, line, at, text, picks) => card(g, [...picks], text, { line, at }), cardHolds: id => cardHolds(g, id) } });
  const run = async (event: object, person: string | null) => { const got = (await owners({ at: new Date(), groupId: `C${"0".repeat(32)}`, userId: null, ...event } as HelperEvent, { channelId: channel, group: g.hash, person, pepper: "local", people: [] }, true))!; if (!got.messages.length || got.still && !await got.still()) return null; await got.accepted?.(); return JSON.stringify(got.messages); };
  const say = () => run({ kind: "message", messageId: "1", text: "x", raw: "x", mentioned: true, others: false, called: true }, a.line), tap = (said: string, label: string) => run({ kind: "postback", data: [...said.matchAll(/"label":"([^"]+)","data":"([^"]+)"/g)].find(one => one[1] === label)![2] }, hex());
  let said = (await say())!; assert.ok(said.includes(copy.called)); said = (await tap(said, "繳款"))!; assert.ok(said.includes(`${home}，請選擇房號。`)); said = (await tap(said, "302"))!; assert.ok(said.includes(`${home} 302，請選擇月份。`)); const months = said; said = (await tap(said, `${Number(today.slice(5, 7))} 月`))!; assert.match(said, new RegExp(`${home} 302：.*尚未確認繳款`));
  heardAs = { pick: paid(a.home, of) as never, sure: false }; const shown = (await say())!; assert.ok(shown.includes(`你要問的是${home} 302 的 ${Number(today.slice(5, 7))} 月繳款嗎？`)); assert.doesNotMatch(shown, /已確認|尚未|帳單/); assert.equal(await tap(shown, "是"), null, "the same answer a moment ago"); await q("UPDATE app.owner_group_answers SET created_at=created_at-interval '1 minute',accepted_at=accepted_at-interval '1 minute'"); assert.match((await tap(shown, "是"))!, /尚未確認繳款/); assert.ok((await tap(shown, "選其他"))!.includes("請選擇要查詢的項目。")); assert.equal(reads, 2, "a press isn't read by anybody");
  await as("service_role", "SELECT app.owner_group_stop_said($1,$2,$3) v", [channel, g.hash, a.line]); for (const label of ["是"]) { const after = await tap(shown, label); assert.ok(after === null || after.includes(copy.expired), String(after)); } const later = await tap(months, `${Number(today.slice(5, 7))} 月`); assert.ok(later === null || later.includes(copy.expired)); await q("DELETE FROM app.owner_group_stops WHERE group_hash=$1", [g.hash]);
});
test("PLT-84-AC4d several owners: the choice lists the homes of all who are linked here and of nobody else, and an owner who leaves takes their buttons along", async () => {
  const a = await owner(), b = await owner(), other = await owner(), g = await groupOf(a, b), name = (who: Person) => one("UPDATE properties SET name='Synthetic '||left(id::text,8) WHERE id=$1 RETURNING name", [who.home]), [first, second, stranger] = [await name(a), await name(b), await name(other)];
  for (const who of [a, b, other]) for (const label of ["302", "305"]) await lease(who.home, await unit(who.home, label));
  // Another owner of the same company, whom LINE saw in another group; and one who has stopped here.
  await groupOf(other); const ended = await owner(), before = await name(ended); await unit(ended.home, "302"); await heard(g, ended.line); const all = async () => ((await ownerGroupStore.places(g.id)) ?? []).map(one => one.name); assert.ok((await all()).includes(before)); await as("service_role", "SELECT app.owner_group_stop_said($1,$2,$3) v", [channel, g.hash, ended.line]);
  let heardAs: OwnerHeard | null = null;
  const owners = createOwnerGroup({ log: () => {}, members: async () => {}, look: async () => null, keep: async run => run(), read: async () => heardAs, store: { ...ownerGroupStore, heard: (_c, _g, line, at) => heard(g, line, at) as never, reply: (_c, _g, line, _at, asked, press) => reply(g, asked, press, line) as never, replyHolds: (id, _c, _g, line, _at, asked) => holds(g, id, asked, line), card: (_c, _g, line, at, text, picks) => card(g, [...picks], text, { line, at }), cardHolds: id => cardHolds(g, id) } });
  const run = async (event: object) => { const got = (await owners({ at: new Date(), groupId: `C${"0".repeat(32)}`, userId: null, ...event } as HelperEvent, { channelId: channel, group: g.hash, person: a.line, pepper: "local", people: [] }, true))!; if (!got.messages.length || got.still && !await got.still()) return ""; await got.accepted?.(); return JSON.stringify(got.messages); };
  const say = () => run({ kind: "message", messageId: "1", text: "x", raw: "x", mentioned: true, others: false, called: true }), buttons = (said: string) => new Map([...said.matchAll(/"label":"([^"]+)","data":"([^"]+)"/g)].map(one => [one[1], one[2]])), tap = (said: string, label: string) => { const data = buttons(said).get(label); assert.ok(data, `${label}: ${said}`); return run({ kind: "postback", data }); };
  /** The same card isn't said twice within ten seconds. */
  const later = () => q("UPDATE app.owner_group_answers SET created_at=created_at-interval '1 minute',accepted_at=accepted_at-interval '1 minute' WHERE group_id=$1", [g.id]);
  const menu = await say(), homes = await tap(menu, "繳款"); assert.ok(homes.includes("請選擇要查詢繳款的物件。")); assert.deepEqual([...buttons(homes).keys()].sort(), [first, second].sort()); const reports = await tap(menu, "月報"); assert.deepEqual([...buttons(reports).keys()].sort(), [first, second].sort());
  const rooms = await tap(homes, second); assert.ok(rooms.includes(`${second}，請選擇房號。`)); const months = await tap(rooms, "302"); assert.ok(months.includes(`${second} 302，請選擇月份。`)); assert.match(await tap(months, `${Number(today.slice(5, 7))} 月`), new RegExp(`${second} 302`));
  heardAs = { question: "repair", pick: { question: "repair", homes: null, spaces: null, month: null, broken: "hvac" }, sure: false } as never; const sure = await say(); assert.ok(sure.includes("你要問的是全部物件的冷氣報修嗎？"), sure); const nothing = await tap(sure, "是"); assert.ok(nothing.includes("找不到符合的報修，請選擇物件。"), nothing); assert.deepEqual([...buttons(nothing).keys()].sort(), [first, second].sort());
  for (const said of [menu, homes, reports, rooms, months, nothing]) assert.ok(!said.includes(stranger) && !said.includes(before), "neither another owner's home nor that of one who has stopped");
  // The second owner leaves the group. Their buttons, are old ones; the first owner's go on.
  await moved(g, [b.line], true, new Date(Date.now() + 1000)); await q("UPDATE app.owner_groups SET told_version=$2,told_at=now()-interval '1 hour' WHERE id=$1", [g.id, NOTICE]); await later();
  for (const [said, label] of [[homes, second], [rooms, "302"], [months, `${Number(today.slice(5, 7))} 月`], [reports, second], [nothing, second]] as const) { const after = await tap(said, label); assert.ok(after.includes(copy.expired), `${label}: ${after}`); assert.ok(!after.includes(second)); await later(); }
  assert.ok((await tap(homes, first)).includes(`${first}，請選擇房號。`)); await later(); heardAs = null; const now = await tap(await say(), "繳款"); assert.ok(now.includes(`${first}，請選擇房號。`), "one home is left, and none is listed"); assert.ok(!now.includes(second));
});
test("PLT-84 only the server has these doors, and the undo puts the version before back", async () => {
  const SERVER = ["owner_group_card", "owner_group_card_holds", "owner_group_choosing", "owner_group_pressed", "owner_group_reply"], INSIDE = ["owner_group_card_open", "owner_group_open", "owner_group_say"], a = await owner(), of = await unit(a.home, "302"), g = await groupOf(a);
  const doors = () => q("SELECT proname::text name,md5(prosrc) body,pronargs::int n,prosecdef sd,has_function_privilege('anon',oid,'EXECUTE') a,has_function_privilege('authenticated',oid,'EXECUTE') u,has_function_privilege('service_role',oid,'EXECUTE') s FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=ANY($1) ORDER BY 1", [[...SERVER, ...INSIDE]]), now = await doors();
  assert.deepEqual(now.map(row => [row.name, row.sd, row.a, row.u, row.s]), [...SERVER, ...INSIDE].sort().map(name => [name, true, false, false, SERVER.includes(name)])); for (const who of [{ user: a.user }, { user: USERS.admin }, "anon"] as const) await assert.rejects(as(who, `SELECT app.owner_group_pressed('${g.id}','${randomUUID()}',0) v`), { code: "42501" });
  const checks = () => q("SELECT conname::text,pg_get_constraintdef(oid) def FROM pg_constraint WHERE conrelid IN ('app.owner_group_answers'::regclass,'app.owner_group_days'::regclass) ORDER BY 1"), later = await checks(); await card(g, [paid(a.home, of)]); await q("UPDATE app.owner_group_days SET answer_count=60 WHERE group_id=$1", [g.id]);
  await db.query(readFileSync(`scripts/rollback/${NAME}.sql`, "utf8")); assert.deepEqual((await doors()).map(row => [row.name, row.n]), [["owner_group_reply", 15]]); assert.equal(await count(g), 30); assert.equal(await one<number>("SELECT count(*)::int FROM information_schema.columns WHERE table_schema='app' AND table_name='owner_group_answers' AND column_name='options'"), 0); assert.notDeepEqual(await checks(), later);
  for (const [name, file] of [["owner_group_reply", "20270101000040_owner_group_states"], ["owner_group_purge", "20261231235990_owner_group_answers"]] as const) assert.ok(readFileSync(`supabase/migrations/${file}.sql`, "utf8").includes(await one("SELECT prosrc FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=$1", [name])), name);
  await db.query(readFileSync(`supabase/migrations/${NAME}.sql`, "utf8")); assert.deepEqual(await doors(), now); assert.deepEqual(await checks(), later); assert.deepEqual(await q("SELECT id FROM app.owner_group_answers WHERE question='card'"), []);
});
