// PLT-60 (20270101000030): whose homes a LINE group of owners is about, who is in it, and an owner's own end. The real functions; every name and id is made up.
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
const originalUrl = process.env.DATABASE_URL!, NAME = "20270101000030_owner_group_members", STATES = "20270101000040_owner_group_states", HAND = "20270101000050_owner_group_by_hand", CHOICE = "20270101000060_owner_group_choice", POLICY = "test-policy-names-groups-and-ai";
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
/** A group that is started and told an hour ago. */
async function group(hash = hex()): Promise<Group> {
  return { hash, id: await one(`INSERT INTO app.owner_groups(org_id,line_channel_id,group_hash,token_hash,joined_at,shown_name,started_at,told_version,told_at)
    VALUES($1,$2,$3,$4,now()-interval '30 hours','Synthetic group',now()-interval '29 hours',$5,now()-interval '29 hours') RETURNING id::text`, [ORG_ID, channel, hash, hex(), NOTICE]) };
}
const heard = (g: Group, line: string | null, at = new Date(), policies = [POLICY]) => as<{ do: string; stop?: boolean } | null>("service_role", "SELECT app.owner_group_heard($1,$2,$3,$4,$5,$6) v", [channel, g.hash, line, at, NOTICE, policies]);
const moved = (g: { hash: string }, people: string[], left: boolean, at = new Date()) => as<{ do: string; round?: number } | null>("service_role", "SELECT app.owner_group_moved($1,$2,$3,$4,$5) v", [channel, g.hash, people, left, at]);
const asked = (g: Group, inside: string[], outside: string[], at = new Date()) => as("service_role", "SELECT app.owner_group_asked($1,$2::uuid[],$3::uuid[],$4) v", [g.id, inside, outside, at]);
const said = (g: Group, line: string) => as<string | null>("service_role", "SELECT app.owner_group_stop_said($1,$2,$3) v", [channel, g.hash, line]);
/** The notice stands in the group again. Whoever joins brings it back, and the message that brings it isn't noted. */
const told = (g: Group) => q("UPDATE app.owner_groups SET told_version=$2,told_at=now()-interval '1 minute' WHERE id=$1", [g.id, NOTICE]);
const homes = async (g: Group) => (await q<{ id: string; fresh: boolean }>("SELECT property_id::text id,fresh FROM app.owner_group_homes($1)", [g.id])).sort((a, b) => a.id.localeCompare(b.id));
const ids = async (g: Group) => (await homes(g)).map(row => row.id), sorted = (...all: string[]) => all.sort((a, b) => a.localeCompare(b));
const others = (g: Group) => one<boolean>("SELECT app.owner_group_others($1)", [g.id]);
async function toAsk(g: Group, version = NOTICE) {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try { await c.query("BEGIN"); await asApiRole(c, "service_role"); const rows = (await c.query("SELECT identity_id::text id,needed FROM app.owner_group_to_ask($1,$2,$3)", [channel, g.hash, version])).rows as { id: string; needed: boolean }[]; await c.query("COMMIT"); return rows; } finally { await c.end(); }
}
/** Only the people of this test: other tests leave owners behind, and LINE would be asked about them too. */
const about = async (g: Group, ...people: Link[]) => Object.fromEntries((await toAsk(g)).filter(row => people.some(p => p.identity === row.id)).map(row => [people.findIndex(p => p.identity === row.id), row.needed]));
type Own = { id: string; name: string | null; stopped: boolean; homes: string[] };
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

test("PLT-60 members: a group is about the homes its owners have today, and about nobody else's", async () => {
  const a = await owner(), b = await owner(), away = await owner(), abroad = await owner(ORG2_ID), g = await group(), second = await home(), sold = await home(), old = await home();
  assert.deepEqual(await homes(g), [], "nobody is known yet"); for (const person of [a, abroad]) await heard(g, person.line); await moved(g, [b.line], false); void away;
  await owns(a.contact, second); await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from,effective_to) VALUES($1,$2,$3,false,$4::date-400,$4::date)", [ORG_ID, sold, a.contact, today]); await owns(a.contact, old); await q("UPDATE properties SET archived_at=now() WHERE id=$1", [old]);
  assert.deepEqual(await homes(g), sorted(a.home, b.home, second).map(id => ({ id, fresh: true })), "not the sold one, the archived one, another company's or an owner's who isn't here");
  await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [a.contact]); assert.deepEqual(await ids(g), [b.home], "disconnected");
  await q("UPDATE property_owners SET effective_to=$2::date WHERE owner_contact_id=$1", [b.contact, today]); assert.deepEqual(await ids(g), [], "sold today");
});
test("PLT-60 members: who writes, joins or leaves is noted by LINE's clock, only if connected, and only after the notice", async () => {
  const a = await owner(), g = await group(), noted = () => q<{ id: string }>("SELECT identity_id::text id FROM app.owner_group_people WHERE group_id=$1", [g.id]), quiet = await group();
  await heard(g, hex()); await heard(g, null); await moved(g, [hex()], false); assert.deepEqual(await noted(), [], "nobody knows them"); await as("service_role", "SELECT app.owner_group_told($1,$2,$3,1) v", [channel, g.hash, NOTICE]); await q("UPDATE app.owner_groups SET told_at=now()-interval '29 hours' WHERE id=$1", [g.id]);
  await q("UPDATE app.owner_groups SET told_version=NULL,told_at=NULL WHERE id=$1", [quiet.id]); assert.deepEqual(await heard(quiet, a.line), { do: "tell", round: 0, stop: true }); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_people WHERE group_id=$1", [quiet.id]), 0, "nothing is kept before the notice");
  await heard(g, a.line, ago(10)); assert.deepEqual(await ids(g), [a.home]); assert.deepEqual(await moved(g, [a.line], true, ago(5)), { do: "silent" }); assert.deepEqual(await ids(g), [], "left");
  await heard(g, a.line, ago(7)); assert.deepEqual(await ids(g), [], "a late event from before"); await moved(g, [a.line], false, ago(3)); assert.deepEqual(await ids(g), [a.home], "came back"); await moved(g, [a.line], true, ago(5)); assert.deepEqual(await ids(g), [a.home], "LINE says it twice");
  assert.equal(await moved({ hash: hex() }, [a.line], false), null, "not a group of owners"); const before = await one<number>("SELECT told_round FROM app.owner_groups WHERE id=$1", [g.id]); assert.deepEqual(await moved(g, [hex()], false), { do: "tell", round: before + 1 }); assert.equal((await noted()).length, 1);
});
test("PLT-60 members: LINE's answers count from when it was asked, an event of the same moment counts more, and after a day it is asked again", async () => {
  const a = await owner(), b = await owner(), abroad = await owner(ORG2_ID), g = await group(); assert.deepEqual(await about(g, a, b, abroad), { 0: false, 1: false }, "the company's own owners");
  await asked(g, [a.identity, abroad.identity], [b.identity], ago(1)); assert.deepEqual(await homes(g), [{ id: a.home, fresh: true }]); assert.deepEqual(await about(g, a, b), {}, "once a day");
  const now = Date.now(); await moved(g, [a.line], true, new Date(now)); await asked(g, [a.identity], [], new Date(now + 1000)); assert.deepEqual(await ids(g), [], "left while LINE was asked"); await asked(g, [a.identity], [a.identity], new Date(now + 5000)); assert.deepEqual(await ids(g), [a.home]);
  await q("UPDATE app.owner_group_people SET seen_at=now()-interval '25 hours',left_at='-infinity',asked_at=now()-interval '25 hours' WHERE identity_id=$1", [a.identity]); assert.deepEqual(await homes(g), [{ id: a.home, fresh: false }], "known, but not today"); assert.deepEqual(await about(g, a), { 0: true }, "so LINE has to be asked first");
  assert.deepEqual(await toAsk(g, "another-notice"), [], "not before the notice stands"); await q("DELETE FROM app.b137_line_recipients WHERE identity_id=$1", [a.identity]); assert.deepEqual(await about(g, a), {}, "a number that isn't kept can't be asked about");
});
test("PLT-60 members: a tenant or a vendor in the group holds the homes back; staff and owners don't", async () => {
  const a = await owner(), b = await owner(), g = await group(); await heard(g, a.line); assert.equal(await others(g), false);
  const tenant = await tenantOf(a.home), elsewhere = await tenantOf(await home()); assert.deepEqual(await about(g, tenant, elsewhere), { 0: true }, "LINE is asked about the tenants of the homes that are shown"); await asked(g, [], [tenant.identity]); assert.equal(await others(g), false, "not in it");
  await moved(g, [tenant.line], false, new Date(Date.now() + 1000)); assert.equal(await others(g), true); await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [tenant.contact]); assert.equal(await others(g), true, "disconnecting doesn't take them out of the group"); await moved(g, [tenant.line], true, new Date(Date.now() + 2000)); assert.equal(await others(g), false, "left");
  await told(g); await heard(g, elsewhere.line); assert.equal(await others(g), true, "the company's tenant of another home too"); await moved(g, [elsewhere.line], true, new Date(Date.now() + 1000));
  await q("UPDATE leases SET status='ended' WHERE id=$1", [tenant.lease]); await moved(g, [tenant.line], false, new Date(Date.now() + 3000)); assert.equal(await others(g), false, "who disconnected and whose lease is over is nobody's tenant");
  await told(g); await heard(g, b.line); assert.equal(await others(g), false, "another owner"); await tenantOf(b.home, b.contact); assert.equal(await others(g), false, "who lives in their own home"); await tenantOf(a.home, b.contact); assert.equal(await others(g), true, "and who rents the other one's");
});
test("PLT-60 members: a no from LINE takes a tenant out only when LINE has said yes before, and vendors are asked about", async () => {
  const a = await owner(), g = await group(), tenant = await tenantOf(a.home); await heard(g, a.line); await heard(g, tenant.line, ago(3)); await asked(g, [], [tenant.identity], ago(1)); assert.equal(await others(g), true, "seen writing, so LINE may only not tell");
  await asked(g, [tenant.identity], [], ago(0.5)); await asked(g, [], [tenant.identity]); assert.equal(await others(g), false, "LINE knew them, and now it doesn't");
  const made = await syntheticOwner(db); await q("UPDATE contacts SET is_owner=false,is_vendor=true WHERE id=$1", [made.contact]); await vendorAccount(made.contact, made.session.userId); const vendor = await connect(made.contact, made.session.userId, "vendor"); assert.deepEqual(await about(g, vendor), { 0: true }); await asked(g, [vendor.identity], []); assert.equal(await others(g), true);
  // A vendor LINE can't be asked about may be in a group that has no home.
  const empty = await group(), none = async () => (await as<{ none: boolean }>("service_role", "SELECT app.owner_group_choosing($1,$2) v", [empty.id, NOTICE])).none, everybody = (await q<{ id: string }>("SELECT DISTINCT login_identity_id::text id FROM line_account_links WHERE org_id=$1 AND login_identity_id IS NOT NULL", [ORG_ID])).map(row => row.id);
  await q("DELETE FROM app.b137_line_recipients WHERE identity_id=$1", [vendor.identity]); await asked(empty, [], everybody.filter(id => id !== vendor.identity)); assert.ok(!(await toAsk(empty)).some(row => row.id === vendor.identity)); assert.equal(await none(), false); await asked(empty, [], [vendor.identity]); assert.equal(await none(), true);
  await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [made.contact]); assert.equal(await others(g), true, "until the company cancels it");
  const b = await owner(), c = await owner(); await tenantOf(a.home, b.contact); assert.deepEqual(await about(g, b, c), { 0: true, 1: false }, "an owner who rents a home that is shown");
  await moved(g, [c.line], false, ago(60 * 31)); assert.ok(!(await ids(g)).includes(c.home), "an event from before the account came belongs to an earlier start");
});
test("PLT-60 stop: it is the person's, also when the company enters them anew, and every owner of a shown home can press it, also while the helper is silent", async () => {
  const a = await owner(), g = await group(); await heard(g, a.line); assert.equal(await said(g, a.line), "stopped"); await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [a.contact]); await q("UPDATE contacts SET user_id=NULL WHERE id=$1", [a.contact]);
  const later = await one("INSERT INTO contacts(org_id,display_name,is_owner,user_id) VALUES($1,'Synthetic second',true,$2) RETURNING id::text", [ORG_ID, a.user]), second = await home(); await owns(later, second); await q("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,identity_verified_at,persona,is_friend) VALUES($1,$2,$3,'linked',now(),$4,now(),'owner',true)", [ORG_ID, later, channel, a.identity]); assert.deepEqual(await ids(g), [], "entered a second time by the company");
  assert.deepEqual((await own(a)).map(row => row.id), [g.id]); assert.equal(await save(a, g, false), true); assert.deepEqual(await ids(g), [second]);
  const b = await owner(); await q("DELETE FROM app.b137_line_recipients WHERE identity_id=$1", [b.identity]); await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [b.contact]); await owns(b.contact, second);
  assert.deepEqual((await own(b)).map(row => [row.id, row.name, row.homes.length]), [[g.id, null, 1]], "not connected: their home, and not the group's name");
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  try { assert.equal(await save(b, g, true), true, "before it speaks again"); } finally { await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
  assert.deepEqual(await ids(g), []);
});
test("PLT-60 stop: one sentence or one press, in every state, kept over a new start, and a shared home is out for all", async () => {
  const a = await owner(), b = await owner(), stranger = await owner(), shared = await home(), g = await group(); for (const person of [a, b]) { await owns(person.contact, shared); await heard(g, person.line); }
  assert.deepEqual(await ids(g), sorted(a.home, b.home, shared)); assert.equal(await said(g, hex()), "unclear", "nobody known, and nothing is logged before LINE has taken the reply"); assert.equal(await said(g, a.line), "stopped"); assert.deepEqual(await ids(g), [b.home], "with the home they share"); assert.equal(await said(g, a.line), "stopped", "said twice"); await heard(g, a.line); assert.deepEqual(await ids(g), [b.home], "writing doesn't bring them back");
  assert.deepEqual(await about(g, a), {}, "and LINE isn't asked about them"); assert.deepEqual(await q("SELECT event_type,actor_user_id::text who,new_row FROM audit_log WHERE table_name='owner_groups' AND row_id=$1", [g.id]), [{ event_type: "owner_group_owner_stopped", who: a.user, new_row: { contact: a.contact, by: "line" } }]);
  assert.deepEqual((await own(a)).map(row => [row.id, row.name, row.stopped, row.homes.length]), [[g.id, "Synthetic group", true, 0]]); assert.deepEqual(await own(stranger), [], "an owner who isn't here learns nothing"); assert.equal(await save(stranger, g, true), false); assert.equal(await save(b, g, false), true, "somebody else's press"); assert.deepEqual(await ids(g), [b.home], "changes only their own");
  await as({ user: USERS.admin }, "SELECT app.owner_group_end($1,$2) v", [ORG_ID, g.id]); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_people WHERE group_id=$1", [g.id]), 0); assert.deepEqual(await own(a), []); const again = await group(g.hash);
  for (const person of [a, b]) await heard(again, person.line); assert.deepEqual(await ids(again), [b.home], "started again"); assert.equal(await save(a, again, false), true); assert.deepEqual(await ids(again), sorted(a.home, b.home, shared)); assert.equal(await save(a, again, true), true); assert.deepEqual(await ids(again), [b.home]);
  for (const who of [{ ...a, org: ORG2_ID }, { ...a, env: "sandbox" }, { user: USERS.admin }]) { assert.deepEqual(await own(who), []); assert.equal(await save(who, again, false), false); } assert.equal(await save(a, again, null), false); assert.deepEqual(await ids(again), [b.home]);
});
test("PLT-60 stop: the owner's sentence is looked at in every state of a started group, and nobody else's", async () => {
  const a = await owner(), tenant = await tenantOf(a.home), g = await group(), at = () => heard(g, a.line);
  assert.equal((await at())!.stop, true); assert.equal((await heard(g, a.line, ago(60 * 40)))!.stop, true, "from before the notice"); for (const line of [tenant.line, hex(), null]) assert.equal((await heard(g, line))!.stop, undefined); assert.equal(await heard({ id: "", hash: hex() }, a.line).then(step => step!.stop), undefined, "not a group of owners");
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  try { assert.deepEqual(await at(), { do: "silent", stop: true }); assert.equal(await said(g, a.line), "stopped", "switched off, and it is kept"); assert.equal((await own(a))[0].stopped, true, "and can be seen"); } finally { await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
  assert.equal((await at())!.stop, true, "stopped already, so the same sentence gets the same answer");
});
test("PLT-60 members: the company's page says whom the helper knows, and only the server and the owner have their doors", async () => {
  const a = await owner(), g = await group(), tenant = await tenantOf(a.home), shown = async () => (await as<Record<string, unknown>[]>({ user: USERS.admin }, "SELECT app.owner_group_list($1) v", [ORG_ID])).find(row => row.id === g.id)!;
  assert.deepEqual([(await shown()).owners, (await shown()).others, (await shown()).joinedAt], [[], false, null]); await moved(g, [a.line], false); const name = await one("SELECT display_name FROM contacts WHERE id=$1", [a.contact]);
  assert.deepEqual((await shown()).owners, [{ id: a.contact, name, homes: 1 }]); assert.ok((await shown()).joinedAt); await moved(g, [tenant.line], false); assert.equal((await shown()).others, true); await said(g, a.line); assert.deepEqual((await shown()).owners, []);
  const calls = [`owner_group_to_ask('${channel}','${g.hash}','v')`, `owner_group_asked('${g.id}','{}','{}',now())`, `owner_group_moved('${channel}','${g.hash}','{}',true,now())`, `owner_group_stop_said('${channel}','${g.hash}','${a.line}')`];
  for (const call of calls) for (const who of [{ user: a.user }, "anon"] as const) await assert.rejects(as(who, `SELECT app.${call} v`), { code: "42501" }, call);
  for (const call of ["owner_group_own()", `owner_group_own_save('${g.id}',true)`]) for (const who of ["anon", "service_role"] as const) await assert.rejects(as(who, `SELECT app.${call} v`), { code: "42501" }, call);
  for (const table of ["owner_group_people", "owner_group_stops"]) { assert.equal(await one<boolean>("SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass", [`app.${table}`]), true); for (const role of ["anon", "authenticated", "service_role"]) assert.equal(await one<boolean>("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')", [role, `app.${table}`]), false, `${role} ${table}`); }
  // Asked of the catalog too: a refused call alone could have another reason.
  assert.deepEqual(await q(`SELECT proname::text FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname ~ '^owner_group_(owner_of|linked|homes|ended_by|outsider|is_staff|others|note|stop|can_stop)$'
    AND (has_function_privilege('anon',oid,'EXECUTE') OR has_function_privilege('authenticated',oid,'EXECUTE') OR has_function_privilege('service_role',oid,'EXECUTE'))`), []);
});
test("PLT-60 members: whom LINE has never shown in the group is forgotten a day after it was asked, and nobody else", async () => {
  const a = await owner(), b = await owner(), c = await owner(), d = await owner(), e = await owner(), f = await owner(), g = await group(), all = [a, b, c, d, e, f], old = ago(60 * 25);
  const forget = () => as<number>("service_role", "SELECT app.owner_group_forget() v"), kept = async () => (await q<{ id: string }>("SELECT identity_id::text id FROM app.owner_group_people WHERE group_id=$1", [g.id])).map(row => all.findIndex(one => one.identity === row.id)).sort();
  // 0 = never there, 1 = there, 2 = was there by LINE's answer and left, 3 = only wrote once, 4 = asked an hour ago, 5 = was noted only when they left.
  await asked(g, [b.identity, c.identity], [a.identity], old); await asked(g, [], [c.identity], ago(60 * 24.5)); await heard(g, d.line, old); await asked(g, [], [e.identity], ago(60)); await moved(g, [f.line], true, old); assert.deepEqual(await kept(), [0, 1, 2, 3, 4, 5]);
  const before = await ids(g); assert.ok((await forget()) >= 2); assert.deepEqual(await kept(), [1, 2, 3, 4]); assert.deepEqual(await ids(g), before, "the answers are about the same homes"); assert.deepEqual(await about(g, a, e), { 0: false }, "LINE is asked again, as it would have been");
  await asked(g, [a.identity], [], ago(1)); assert.ok((await ids(g)).includes(a.home), "came later"); await q("UPDATE app.owner_group_people SET asked_at=now()-interval '23 hours 59 minutes',left_at=now()-interval '23 hours 59 minutes' WHERE identity_id=$1", [e.identity]); await forget(); assert.deepEqual(await kept(), [0, 1, 2, 3, 4]);
  // Asked again, still not there: that answer has a day of its own. A tenant goes like an owner.
  const tenant = await tenantOf(a.home), known = () => q("SELECT 1 FROM app.owner_group_people WHERE group_id=$1 AND identity_id=$2", [g.id, tenant.identity]); await asked(g, [], [tenant.identity], old); await asked(g, [], [tenant.identity], ago(60)); await forget(); assert.equal((await known()).length, 1); assert.equal(await others(g), false);
  await q("UPDATE app.owner_group_people SET asked_at=now()-interval '25 hours',left_at=now()-interval '25 hours' WHERE identity_id=$1", [tenant.identity]); await forget(); assert.equal((await known()).length, 0); assert.equal(await others(g), false);
  for (const who of [{ user: USERS.admin }, "anon"] as const) await assert.rejects(as(who, "SELECT app.owner_group_forget() v"), { code: "42501" });
  const FORGET = "20270101000070_owner_group_forget", there = () => one("SELECT to_regprocedure('app.owner_group_forget()')::text"); await db.query(readFileSync(`scripts/rollback/${FORGET}.sql`, "utf8")); assert.equal(await there(), null); await db.query(readFileSync(`supabase/migrations/${FORGET}.sql`, "utf8")); assert.equal(await forget(), 0);
});
test("PLT-60 members: a company taken off the list is silent from the next message, and who joins, leaves or ends it is still written down", async () => {
  const list = (ids: string[]) => q("INSERT INTO platform_settings(key,value) VALUES('owner_group',jsonb_build_object('enabled',true,'allowed_org_ids',$1::jsonb)) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify(ids)]);
  const may = (g: Group) => as<boolean>("service_role", "SELECT app.owner_group_read($1) v", [g.id]), places = (g: Group) => as<unknown[] | null>("service_role", "SELECT app.owner_group_places($1) v", [g.id]);
  const a = await owner(), g = await group(); await heard(g, a.line); assert.equal((await heard(g, null))?.do, "read"); assert.equal(await may(g), true); assert.ok(await places(g));
  try {
    // The other company stays on it, so the switch itself is on.
    await list([ORG2_ID]); assert.equal((await heard(g, null))?.do, "silent"); assert.equal(await may(g), false); assert.equal(await places(g), null);
    // Nor without any entry.
    await q("DELETE FROM platform_settings WHERE key='owner_group'"); assert.equal((await heard(g, null))?.do, "silent"); assert.equal(await may(g), false);
    const at = new Date(Date.now() + 1000), left = () => one<boolean>("SELECT left_at>seen_at FROM app.owner_group_people WHERE group_id=$1 AND identity_id=$2", [g.id, a.identity]);
    await moved(g, [a.line], true, at); assert.equal(await left(), true); assert.notEqual((await moved(g, [a.line], false, new Date(Date.now() + 2000)))?.do, "tell"); assert.equal(await left(), false);
    await as("service_role", "SELECT app.owner_group_removed($1,$2,$3) v", [channel, g.hash, new Date(Date.now() + 3000)]); assert.deepEqual(await q("SELECT ended_why,(SELECT count(*)::int FROM app.owner_group_people WHERE group_id=$1) people FROM app.owner_groups WHERE id=$1", [g.id]), [{ ended_why: "removed", people: 0 }]);
  } finally { await list([ORG_ID, ORG2_ID]); }
});
test("PLT-60 members: the clean-up that also runs in production writes to the helper's own tables only", async () => {
  // Every function it calls, found from the ones it starts with, and every table that goes with a deleted row.
  const source = new Map((await q<{ name: string; body: string }>("SELECT proname::text name,string_agg(prosrc,' ') body FROM pg_proc WHERE pronamespace='app'::regnamespace GROUP BY 1")).map(row => [row.name, row.body.replace(/--.*$/gm, "")]));
  const file = readFileSync("src/server/line/helper/purge.ts", "utf8"), steps = [...file.matchAll(/sql\("SELECT app\.(\w+)\(\)"\)/g)].map(found => found[1]), reached = new Set(steps); assert.equal(steps.length, 5); assert.equal(file.split(/\bsql\(/).length - 1, steps.length);
  // With what a trigger on one of its own tables does.
  for (const row of await q<{ name: string }>("SELECT p.pronamespace::regnamespace||'.'||p.proname name FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND c.relnamespace='app'::regnamespace AND c.relname ~ '^(helper_|owner_group|staff_line_)'")) { assert.match(row.name, /^app\./); reached.add(row.name.slice(4)); }
  for (const name of reached) for (const [, next] of source.get(name)!.matchAll(/app\.(\w+)\(/g)) if (source.has(next)) reached.add(next);
  // Nothing the reading below couldn't see: SQL put together at run time, other ways to delete, functions of another schema.
  for (const name of reached) assert.doesNotMatch(source.get(name)!, /\bEXECUTE\b|\bTRUNCATE\b|\bMERGE\b|\b(?:public|auth|storage)\.\w+\(|(?:FROM|INTO|UPDATE)\s+"/i, name);
  const own = /^app\.(helper_|owner_group|staff_line_)\w*$/, written = new Set([...reached].flatMap(name => [...source.get(name)!.matchAll(/(?:DELETE\s+FROM|INSERT\s+INTO|(?<!FOR\s)(?<!DO\s)UPDATE)\s+(?:ONLY\s+)?([a-z_.]+)/gi)].map(found => found[1])));
  assert.ok(written.size >= 10);
  for (const table of written) for (const row of await q<{ v: string }>("SELECT DISTINCT n.nspname||'.'||c.relname v FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE k.contype='f' AND k.confdeltype IN ('c','n','d') AND k.confrelid=$1::regclass", [table])) written.add(row.v);
  assert.deepEqual([...written].filter(table => !own.test(table)), []);
  // And once for real: every other table holds the same rows afterwards, while something of its own does go.
  const a = await owner(), g = await group(); await heard(g, a.line); await q("INSERT INTO app.owner_group_people(group_id,identity_id,asked_at) SELECT $1,id,now()-interval '2 days' FROM app.b033_line_identities WHERE id<>$2 ORDER BY id LIMIT 1", [g.id, a.identity]);
  const tables = (await q<{ v: string }>("SELECT format('%I.%I',n.nspname,c.relname) v FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public','auth','storage') ORDER BY 1")).map(row => row.v).filter(table => !own.test(table)); assert.ok(tables.length > 100);
  const prints = async () => { const all: string[] = []; for (const table of tables) all.push(`${table} ${await one(`SELECT count(*)||' '||coalesce(sum(hashtextextended(t::text,0)::numeric),0) FROM ${table} t`)}`); return all; };
  const people = () => one<number>("SELECT count(*)::int FROM app.owner_group_people WHERE group_id=$1", [g.id]), before = await prints(); assert.equal(await people(), 2);
  for (const step of steps) await as("service_role", `SELECT app.${step}() v`); assert.deepEqual(await prints(), before); assert.equal(await people(), 1);
});
test("PLT-60 members: the undo takes everything away, a group in use goes on, and the migration can come back", async () => {
  const a = await owner(), g = await group(), bodies = () => q("SELECT proname::text,md5(prosrc) FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'owner\\_group\\_%' ORDER BY 1,2"), now = await bodies();
  const from = (file: string, name: string) => { const sql = readFileSync(`supabase/migrations/${file}.sql`, "utf8"), at = sql.indexOf("AS $$", sql.search(new RegExp(`FUNCTION app\\.${name}\\(`))) + 5; return sql.slice(at, sql.indexOf("$$;", at)); };
  // What came later goes first and comes back last.
  await heard(g, a.line); await said(g, a.line); await db.query(readFileSync(`scripts/rollback/${CHOICE}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${HAND}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${STATES}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${NAME}.sql`, "utf8"));
  for (const [file, name] of [["20270101000020_staff_line", "owner_group_heard"], ["20261231235985_owner_groups", "owner_group_may_read"], ["20261231235985_owner_groups", "owner_group_finish"], ["20261231235985_owner_groups", "owner_group_list"]] as const) assert.equal(await one("SELECT prosrc FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=$1", [name]), from(file, name), name);
  assert.deepEqual([await one("SELECT to_regclass('app.owner_group_people')::text"), await one("SELECT to_regclass('app.owner_group_stops')::text"), (await bodies()).length], [null, null, now.length - 16 - 8 - 11 - 7]); assert.deepEqual(await heard(g, a.line), { do: "unread" }, "the group goes on as before");
  await db.query(readFileSync(`supabase/migrations/${NAME}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${STATES}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${HAND}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${CHOICE}.sql`, "utf8")); assert.deepEqual(await bodies(), now);
});
