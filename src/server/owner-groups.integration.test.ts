// PLT-60: a LINE group of owners. The real functions through the real signed webhook; LINE is a stand-in, all names and ids are made up.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { startTokenHash } from "./line/group-link";
import { groupHash, phraseHash } from "./line/helper/hashes";
import { createHelperResponder } from "./line/helper/respond";
import { createOwnerGroup } from "./line/owner-group/respond";
import { OWNER_GROUP_NOTICE_VERSION } from "./line/owner-group/store";
import { createCapturedLineTransport } from "./line/transport";
import { createWebhookPost, providerUserHash } from "./line/webhook";
import { ownerGroupMenu, ownerGroupPage } from "./owner-group-setup";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, NAME = "20261231235985_owner_groups", LATER = "20261231235990_owner_group_answers", STAFF = "20270101000020_staff_line", MEMBERS = "20270101000030_owner_group_members", STATES = "20270101000040_owner_group_states", HAND = "20270101000050_owner_group_by_hand", CHOICE = "20270101000060_owner_group_choice";
const secret = "local-test-secret", pepper = "local-test-pepper", destination = "U" + "f".repeat(32), provider = "provider-demo", day = 86_400_000;
const newStartToken = () => randomBytes(32).toString("base64url");
const lineId = () => "U" + randomBytes(16).toString("hex"), newGroup = () => "C" + randomBytes(16).toString("hex"), hash = (id: string) => groupHash(provider, id, pepper);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, channel: string, today: string, serial = 0;
const q = async <T extends object = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const one = async <T = string>(sql: string, values: unknown[] = []) => Object.values((await q(sql, values))[0])[0] as T;

/** As a signed-in person of a company, or as the server. */
async function as<T>(who: { user: string; org?: string; env?: string } | "service_role" | "anon", sql: string, values: unknown[] = []): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try {
    await c.query("BEGIN");
    if (typeof who === "object") await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)", [who.user, who.org ?? ORG_ID, who.env ?? "live"]);
    await asApiRole(c, typeof who === "object" ? "authenticated" : who);
    const value = (await c.query(sql, values)).rows[0]?.v as T; await c.query("COMMIT"); return value;
  } catch (error) { await c.query("ROLLBACK").catch(() => {}); throw error; } finally { await c.end(); }
}
type Who = { user: string; org?: string };
const admin: Who = { user: USERS.admin }, coast: Who = { user: USERS.coastAdmin, org: ORG2_ID };
type Shown = { id: string; name: string; startedAt: string; silent: string | null };
const list = (who = admin) => as<Shown[]>(who, "SELECT app.owner_group_list($1) v", [who.org ?? ORG_ID]);
const waiting = (token: string, who = admin) => as<{ name: string | null; started: boolean } | null>(who, "SELECT app.owner_group_waiting($1,$2) v", [who.org ?? ORG_ID, startTokenHash(token)]);
const start = (token: string, who = admin) => as<string>(who, "SELECT app.owner_group_start($1,$2) v", [who.org ?? ORG_ID, startTokenHash(token)]);
const end = (group: string, who = admin) => as<string>(who, "SELECT app.owner_group_end($1,$2) v", [who.org ?? ORG_ID, group]);

type Raw = Record<string, unknown>;
const event = (type: string, where: string, over: Raw = {}): Raw => ({ webhookEventId: `e-${++serial}`, type, timestamp: Date.now(), replyToken: `t-${serial}`, source: { type: "group", groupId: where }, ...over });
const says = (who: string, text: string, where: string, over: Raw = {}): Raw => event("message", where, { source: { type: "group", groupId: where, userId: who }, message: { id: `m-${serial}`, type: "text", text }, ...over });
const joins = (where: string) => event("memberJoined", where, { joined: { members: [{ type: "user", userId: lineId() }] } });
let logs: string[] = [], tokens: string[] = [], name: string | null = "範例屋主群組";
async function send(...events: Raw[]) {
  const env = { LINE_PLATFORM_ENABLED: "true", CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: new Date(Date.now() + 7 * day).toISOString() };
  const transport = createCapturedLineTransport({ mode: "accepted" }), log = (code: string) => { logs.push(code); };
  const owners = createOwnerGroup({ log, members: async () => {}, read: async () => null, look: async () => name, startLink: token => { tokens.push(token); return `https://staging.condola.app/line-group/${token}`; }, keep: async (run, code) => { try { return await run(); } catch (error) { log(`${code}: ${(error as Error).message}`); return null; } } });
  const post = createWebhookPost({ env, transport, helper: createHelperResponder({ env, log, owners, forgetWaitsMs: [0] }), resolveSecret: async () => ({ secret, identityPepper: pepper, destination }) });
  const raw = JSON.stringify({ destination, events });
  const response = await post(new Request(`http://localhost/api/line/webhook?org=${ORG_ID}&channel=${channel}`, { method: "POST", headers: { "x-line-signature": createHmac("sha256", secret).update(raw).digest("base64") }, body: raw }));
  assert.equal(response.status, 200); return transport.calls.length;
}

type Person = { contact: string; user: string; line: string; home?: string };
const home = () => one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `Synthetic ${randomUUID()}`]);
async function connect(person: { contact: string; user: string }, persona: string, org = ORG_ID) {
  const line = lineId();
  const identity = await one("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,$4) RETURNING id::text", [channel, providerUserHash(provider, line, pepper), person.user, persona]);
  await q(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,line_user_id,login_identity_id,identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona)
    VALUES($1,$2,$3,'linked',now(),true,$4,$5,now(),true,now(),'local-test',$6)`, [org, person.contact, channel, line, identity, persona]);
  return line;
}
/** A vendor as the app makes one: the sign-in stands in the vendor accounts, not in the contact. */
async function vendor() {
  const user = randomUUID(); await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  const contact = await one("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade,locale) VALUES($1,true,'Synthetic vendor','+886900000095','plumbing','zh-TW') RETURNING id::text", [ORG_ID]);
  const invite = await one("INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id::text", [ORG_ID, contact, user, phraseHash(randomUUID()), USERS.admin]);
  await q("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, contact, user, invite]);
  return { contact, user };
}
async function person(kind: string) {
  if (kind === "vendor") return vendor();
  const made = await syntheticOwner(db), who = { contact: made.contact, user: made.session.userId };
  await q("UPDATE contacts SET is_owner=$2,is_tenant=$3 WHERE id=$1", [who.contact, kind === "owner", kind === "tenant"]); return who;
}
async function owner(connected = true): Promise<Person> {
  const made = await syntheticOwner(db), person = { contact: made.contact, user: made.session.userId }, property = await home();
  await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,$4::date-30)", [ORG_ID, property, person.contact, today]);
  return { ...person, home: property, line: connected ? await connect(person, "owner") : lineId() };
}
/** The account is added to a new group. The token stands in the button and nowhere else. */
async function added(where = newGroup(), over: Raw = {}) { tokens = []; assert.equal(await send(event("join", where, over)), 1, "the button"); return { where, token: tokens[0] }; }
/** A group that is started and told. */
async function ready() {
  const { where, token } = await added(); assert.equal(await start(token), "ok"); assert.equal(await send(says(lineId(), "大家好", where)), 1, "the notice, whoever writes");
  const id = await one("UPDATE app.owner_groups SET started_at=started_at-interval '1 hour',told_at=told_at-interval '1 hour' WHERE group_hash=$1 AND ended_at IS NULL RETURNING id::text", [hash(where)]); return { where, token, id };
}
const POLICY = "test-policy-names-groups-and-ai";
const heard = (where: string, line: string | null, at = new Date(), policies: string[] = [POLICY]) => as<{ do: string; groupId?: string; round?: number } | null>("service_role", "SELECT app.owner_group_heard($1,$2,$3,$4,$5,$6) v",
  [channel, hash(where), line && providerUserHash(provider, line, pepper), at, OWNER_GROUP_NOTICE_VERSION, policies]);
const accept = (user: string, policy = POLICY) => q("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source,recorded_at) VALUES($1,clock_timestamp(),'terms',$2,'reconsent',clock_timestamp())", [user, policy]);
const silent = async (id: string) => (await list()).find(group => group.id === id)?.silent;
const toLeave = (where: string) => as<boolean>("service_role", "SELECT app.line_group_to_leave($1,$2) v", [channel, hash(where)]);
const leaving = (enabled: boolean) => q("INSERT INTO platform_settings(key,value) VALUES('line_group_leave',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify({ enabled })]);
const rows = () => one<number>("SELECT (SELECT count(*) FROM app.owner_group_invites)::int+(SELECT count(*) FROM app.owner_groups)::int");
/** Two connections; the second one is sent while the first still holds its transaction open. */
async function race(first: [Who | "service_role", string, unknown[]], second: [Who | "service_role", string, unknown[]]) {
  const [x, y] = [0, 1].map(() => new Client({ connectionString: process.env.DATABASE_URL }));
  try {
    for (const [c, who] of [[x, first[0]], [y, second[0]]] as const) { await c.connect(); await c.query("BEGIN");
      if (typeof who === "object") await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [who.user, who.org ?? ORG_ID]);
      await asApiRole(c, typeof who === "object" ? "authenticated" : who); }
    const pid = (await y.query("SELECT pg_backend_pid() v")).rows[0].v, one_ = (await x.query(first[1], first[2])).rows[0].v, later = y.query(second[1], second[2]).then(done => done.rows[0].v, (error: Error) => error.message);
    let waits = false; for (let n = 0; n < 100 && !waits; n++) { waits = await one<boolean>("SELECT cardinality(pg_blocking_pids($1))>0", [pid]); if (!waits) await new Promise(next => setTimeout(next, 20)); }
    assert.equal(waits, true, "the second one waits"); await x.query("COMMIT"); const two = await later; await y.query("COMMIT"); return [one_, two];
  } finally { await x.end(); await y.end(); }
}

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  for (const key of ["line_platform", "owner_group", "owner_group_amounts", "vendor_account"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"helper_group_test":true,"owner_group":true,"owner_group_amounts":true,"vendor_account":true,"brand_v2":true,"brand_v3":true,"brand_v4":true}'::jsonb WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  channel = await one("SELECT id::text FROM line_channels WHERE mode='platform_default' AND is_active");
  await q("UPDATE line_channels SET liff_id_tenant='local-tenant' WHERE id=$1", [channel]); await q("SELECT app.b033_channel_verify($1)", [channel]);
  today = await one("SELECT (now() AT TIME ZONE timezone)::date::text FROM organizations WHERE id=$1", [ORG_ID]);
  await decisionSession(db, USERS.admin, "staff", "admin"); await decisionSession(db, USERS.coastAdmin, "staff", "admin", ORG2_ID); await leaving(true);
});
test.after(async () => { await db?.end(); try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });
test.beforeEach(() => { logs = []; tokens = []; name = "範例屋主群組"; });

test("PLT-60 owners: added, started, told; nothing is read or kept before the notice, not even the message that brings it", async () => {
  const a = await owner(), { where, token } = await added(); await accept(a.user);
  assert.equal(await send(says(a.line, "啟用之前", where)), 0); assert.deepEqual(await heard(where, a.line), { do: "look", name: false, tap: false, text: false }, "not a group of owners yet, and no text is looked at"); assert.deepEqual(await waiting(token), { name: "範例屋主群組", started: false });
  assert.equal(await start(token), "ok"); assert.deepEqual((await list()).map(one => [one.name, one.silent]), [["範例屋主群組", null]]); assert.deepEqual(await heard(where, a.line), { do: "tell", round: 0, stop: true }, "not read, though the person has agreed");
  assert.equal(await send(says(a.line, "月報好了嗎？", where)), 1); assert.equal(await send(says(a.line, "月報好了嗎？", where)), 0, "told once, and this part answers nothing");
  const id = (await list())[0].id; assert.deepEqual(await heard(where, a.line, new Date(Date.now() + 5000)), { do: "read", groupId: id, stop: true }, "now it could be"); assert.deepEqual(logs, ["group_not_set_up"]);
  const kept = JSON.stringify(await q("SELECT to_jsonb(g) FROM app.owner_groups g UNION ALL SELECT to_jsonb(l) FROM audit_log l WHERE l.table_name='owner_groups'"));
  for (const secret_ of [token, where, a.line, "月報"]) assert.ok(!kept.includes(secret_)); assert.deepEqual((await q("SELECT event_type,actor_user_id FROM audit_log WHERE table_name='owner_groups' ORDER BY id")), [{ event_type: "owner_group_started", actor_user_id: USERS.admin }]); assert.ok(!kept.includes(a.contact));
  assert.equal(await end(id), "ok"); assert.deepEqual(await q("SELECT ended_why,shown_name FROM app.owner_groups WHERE id=$1", [id]), [{ ended_why: "staff", shown_name: null }], "the name goes with the end"); assert.equal(await toLeave(where), true);
});
test("PLT-60 owners: the token starts one group once; whoever comes later learns nothing", async () => {
  const { token } = await added(); assert.equal(await waiting(newStartToken()), null); assert.equal(await start(newStartToken()), "gone");
  assert.equal(await start(token), "ok"); assert.equal(await start(token), "ok", "the first answer was lost"); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_groups WHERE token_hash=$1", [startTokenHash(token)]), 1); assert.deepEqual(await waiting(token), { name: "範例屋主群組", started: true });
  assert.equal(await waiting(token, coast), null, "another company's"); assert.equal(await start(token, coast), "gone"); const id = await one("SELECT id::text FROM app.owner_groups WHERE token_hash=$1", [startTokenHash(token)]); assert.ok(!(await list(coast)).some(group => group.id === id)); assert.equal(await end(id, coast), "missing");
  assert.equal(await end(id), "ok"); assert.equal(await waiting(token), null); assert.equal(await start(token), "gone", "stopped for good"); assert.equal(await end(id), "missing");
  const late = await added(); await q("UPDATE app.owner_group_invites SET expires_at=clock_timestamp() WHERE group_hash=$1", [hash(late.where)]); assert.equal(await waiting(late.token), null); assert.equal(await start(late.token), "gone"); assert.equal(await toLeave(late.where), true, "after 24 hours it leaves");
});
test("PLT-60 owners: two companies press at the same moment, and one of them has the group", async () => {
  const { token } = await added(), sql = "SELECT app.owner_group_start($1,$2) v";
  assert.deepEqual(await race([coast, sql, [ORG2_ID, startTokenHash(token)]], [admin, sql, [ORG_ID, startTokenHash(token)]]), ["ok", "gone"]); assert.deepEqual(await q("SELECT org_id::text FROM app.owner_groups WHERE token_hash=$1", [startTokenHash(token)]), [{ org_id: ORG2_ID }]);
  const twice = await added(); assert.deepEqual(await race([admin, sql, [ORG_ID, startTokenHash(twice.token)]], [admin, sql, [ORG_ID, startTokenHash(twice.token)]]), ["ok", "ok"], "pressed twice"); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_groups WHERE group_hash=$1", [hash(twice.where)]), 1);
});
test("PLT-60 owners: without LINE's name for the group there is no start; the next message brings it", async () => {
  name = null; const { where, token } = await added(); assert.deepEqual(await waiting(token), { name: null, started: false }); assert.equal(await start(token), "no_name");
  await send(says(lineId(), "大家好", where)); assert.equal(await start(token), "no_name"); name = "  範例群組二  "; assert.equal(await send(says(lineId(), "大家好", where)), 0); name = "另一個名稱"; await send(says(lineId(), "大家好", where));
  assert.deepEqual(await waiting(token), { name: "範例群組二", started: false }, "asked once"); assert.equal(await start(token), "ok");
});
test("PLT-60 owners: added again, the older button ends and a group in use starts anew; a late or repeated event changes nothing", async () => {
  const first = await added(), again = await added(first.where, { timestamp: Date.now() + 1000 }); assert.equal(await start(first.token), "gone"); assert.equal(await start(again.token), "ok");
  assert.equal(await send(event("join", first.where, { timestamp: Date.now() - 60_000 })), 0, "older than the one in use"); assert.equal((await waiting(again.token))!.started, true);
  await send(event("leave", first.where, { timestamp: Date.now() - 60_000 })); assert.equal((await waiting(again.token))!.started, true, "an old removal");
  // LINE's word about the removal was lost: what was agreed before doesn't go on by itself.
  const third = await added(first.where, { timestamp: Date.now() + 5000 }); assert.equal(await waiting(again.token), null); assert.equal(await one("SELECT ended_why FROM app.owner_groups WHERE token_hash=$1", [startTokenHash(again.token)]), "removed"); assert.equal(await start(third.token), "ok");
  const gone = await added(); await send(event("leave", gone.where, { timestamp: Date.now() + 1000 })); assert.equal(await start(gone.token), "gone", "removed before anybody pressed"); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_invites WHERE group_hash=$1", [hash(gone.where)]), 0);
  // The database kept the row and its answer was lost: the same question again.
  const token = startTokenHash(newStartToken()), at = new Date(), invite = () => as<boolean>("service_role", "SELECT app.owner_group_invite($1,$2,$3,$4) v", [channel, hash(newer), token, at]), newer = newGroup(); assert.deepEqual([await invite(), await invite()], [true, true]);
});
test("PLT-60 owners: no button and no start while one of the switches is off, on another account, or for a company that hasn't the feature", async () => {
  const held = await added(), on = JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] }), group = (value: string) => q("UPDATE platform_settings SET value=$1 WHERE key='owner_group'", [value]);
  const offs: [string, () => Promise<unknown>, () => Promise<unknown>][] = [["the leaving switch", () => leaving(false), () => leaving(true)], ["off for everybody", () => group(JSON.stringify({ enabled: false, allowed_org_ids: [ORG_ID] })), () => group(on)], ["no company", () => group(JSON.stringify({ enabled: true, allowed_org_ids: [] })), () => group(on)],
    ["malformed", () => group(JSON.stringify({ enabled: "true", allowed_org_ids: [ORG_ID] })), () => group(on)], ["the account", () => q("UPDATE line_channels SET is_active=false WHERE id=$1", [channel]), async () => { await q("UPDATE line_channels SET is_active=true WHERE id=$1", [channel]); await q("SELECT app.b033_channel_verify($1)", [channel]); }]];
  for (const [why, off, back] of offs) { const before = await rows(); await off(); try {
    assert.equal(await as("service_role", "SELECT app.owner_group_invite($1,$2,$3,now()) v", [channel, hash(newGroup()), startTokenHash(newStartToken())]), false, why); assert.equal(await waiting(held.token), null, why); assert.equal(await start(held.token), "gone", why); assert.equal(await rows(), before, why); } finally { await back(); } }
  await q("UPDATE organizations SET feature_flags=feature_flags-'owner_group' WHERE id=$1", [ORG_ID]); try { assert.equal(await start(held.token), "gone"); } finally { await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
  for (const [off, back] of [["UPDATE platform_settings SET value=value||'{\"enabled\":false}' WHERE key='owner_group_amounts'", "UPDATE platform_settings SET value=value||'{\"enabled\":true}' WHERE key='owner_group_amounts'"], ["UPDATE organizations SET feature_flags=feature_flags-'owner_group_amounts'", `UPDATE organizations SET feature_flags=feature_flags||'{"owner_group_amounts":true}'::jsonb WHERE id IN ('${ORG_ID}','${ORG2_ID}')`]]) {
    await q(off); try { assert.equal(await waiting(held.token), null, "the notice names amounts"); assert.equal(await start(held.token), "gone"); } finally { await q(back); } }
  assert.equal(await start(held.token), "ok", "everything on again");
});
test("PLT-60 owners: a group of tenants and a group of owners are never the same one, also at the same moment", async () => {
  const [tenant] = await q<{ lease: string; contact: string }>(`SELECT l.id::text lease,c.id::text contact FROM leases l JOIN lease_parties p ON p.lease_id=l.id JOIN contacts c ON c.id=p.contact_id
    WHERE l.org_id=$1 AND l.status='active' AND c.user_id=$2 AND p.role::text IN ('primary','co_tenant') LIMIT 1`, [ORG_ID, USERS.tenant]);
  await q("UPDATE leases SET esign_status='fully_signed' WHERE id=$1", [tenant.lease]); await q("DELETE FROM line_account_links WHERE contact_id=$1", [tenant.contact]);
  const line = providerUserHash(provider, await connect({ contact: tenant.contact, user: USERS.tenant }, "tenant"), pepper), identity = await one("SELECT id::text FROM app.b033_line_identities WHERE provider_user_hash=$1", [line]);
  /** A tenants' code that waits, and how it is posted in a group. */
  const code = async () => { await q("DELETE FROM app.helper_group_setups"); const phrase = phraseHash(randomUUID()); await as("service_role", "SELECT app.helper_group_prepare($1,$2,$3,$4,$5,now()+interval '7 days') v", [ORG_ID, tenant.lease, channel, identity, phrase]);
    return (where: string): ["service_role", string, unknown[]] => ["service_role", "SELECT app.helper_group_redeem($1,$2,$3,$4,now()) v", [channel, hash(where), line, phrase]]; };
  try {
    const used = await added(); assert.equal(await start(used.token), "ok"); const post = await code(), before = await rows();
    assert.equal(await as("service_role", "SELECT app.owner_group_invite($1,$2,$3,now()) v", [channel, hash(newGroup()), startTokenHash(newStartToken())]), false, "the code may be meant for that group"); assert.equal(await rows(), before);
    assert.equal(await as<string>(...post(used.where)), "already_linked", "a group of owners"); assert.equal(await one<number>("SELECT count(*)::int FROM app.helper_group_setups WHERE group_hash=$1", [hash(used.where)]), 0);
    for (const tenantsFirst of [true, false]) {
      await q("DELETE FROM app.helper_group_setups"); const both = await added(), tenants = (await code())(both.where), owners: [Who, string, unknown[]] = [admin, "SELECT app.owner_group_start($1,$2) v", [ORG_ID, startTokenHash(both.token)]];
      assert.deepEqual(tenantsFirst ? await race(tenants, owners) : await race(owners, tenants), tenantsFirst ? ["linked", "gone"] : ["ok", "already_linked"]);
      assert.deepEqual((await q(`SELECT (SELECT count(*) FROM app.helper_group_setups WHERE group_hash=$1 AND ended_at IS NULL)::int tenants,(SELECT count(*) FROM app.owner_groups WHERE group_hash=$1 AND ended_at IS NULL)::int owners,
        (SELECT count(*) FROM app.owner_group_invites WHERE group_hash=$1)::int waits`, [hash(both.where)]))[0], { tenants: tenantsFirst ? 1 : 0, owners: tenantsFirst ? 0 : 1, waits: 0 });
      if (tenantsFirst) assert.equal(await as("service_role", "SELECT app.owner_group_invite($1,$2,$3,now()+interval '1 minute') v", [channel, hash(both.where), startTokenHash(newStartToken())]), false, "and gets no button");
    }
  } finally { await q("DELETE FROM app.helper_group_setups"); }
});
test("PLT-60 owners: whoever calls may be read once the policy in force says so, connected or not; before that nobody is", async () => {
  const a = await owner(), g = await ready(), read = { do: "read", groupId: g.id }, unread = { do: "unread" };
  for (const [policies, step] of [[[], unread], [[POLICY], read]] as const) {
    assert.deepEqual(await heard(g.where, a.line, new Date(), [...policies]), { ...step, stop: true }, "an owner here"); for (const line of [lineId(), null]) assert.deepEqual(await heard(g.where, line, new Date(), [...policies]), step, "nobody knows them");
    for (const kind of ["tenant", "vendor", "owner"]) assert.deepEqual(await heard(g.where, await connect(await person(kind), kind), new Date(), [...policies]), step, kind === "owner" ? "an owner without a home" : kind);
    const far = await syntheticOwner(db, ORG2_ID); assert.deepEqual(await heard(g.where, await connect({ contact: far.contact, user: far.session.userId }, "owner", ORG2_ID), new Date(), [...policies]), step, "another company's owner has nothing to stop here");
  }
  await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE contact_id=$1", [a.contact]); assert.deepEqual(await heard(g.where, a.line), read, "disconnected");
});
test("PLT-60 owners: a newcomer is told; a notice from before they came doesn't count", async () => {
  const a = await owner(), g = await ready(), round = () => one<number>("SELECT told_round FROM app.owner_groups WHERE id=$1", [g.id]), told = (n: number) => as<boolean>("service_role", "SELECT app.owner_group_told($1,$2,$3,$4) v", [channel, hash(g.where), OWNER_GROUP_NOTICE_VERSION, n]);
  const before = await round(); assert.equal(await send(joins(g.where)), 1); assert.equal(await round(), before + 1);
  const notice = Number(await one("SELECT floor(extract(epoch FROM told_at)*1000)::text FROM app.owner_groups WHERE id=$1", [g.id]));
  assert.deepEqual(await heard(g.where, a.line, new Date(notice + 1900)), { do: "silent", stop: true }, "two seconds after the notice at the earliest"); assert.equal((await heard(g.where, a.line, new Date(notice + 2100)))!.do, "read");
  await as("service_role", "SELECT app.owner_group_joined($1,$2) v", [channel, hash(g.where)]); assert.equal(await told(before + 1), false); assert.deepEqual(await heard(g.where, a.line), { do: "tell", round: before + 2, stop: true }); assert.equal(await told(before + 2), true);
});
test("PLT-60 owners: a switch that goes off, a removed account, and the daily clean-up", async () => {
  const a = await owner(), g = await ready(), off = async (sql: string, back: string, why: string) => { await q(sql); assert.equal(await silent(g.id), why); assert.deepEqual(await heard(g.where, a.line), { do: "silent", stop: true }); assert.equal(await toLeave(g.where), false, "and stays"); await q(back); assert.equal(await silent(g.id), null); assert.equal((await heard(g.where, a.line))!.do, "read"); };
  assert.equal((await heard(g.where, a.line))!.do, "read");
  await off("UPDATE platform_settings SET value=value||'{\"enabled\":false}' WHERE key='owner_group'", "UPDATE platform_settings SET value=value||'{\"enabled\":true}' WHERE key='owner_group'", "off");
  await off("UPDATE platform_settings SET value=value||'{\"allowed_org_ids\":[]}' WHERE key='owner_group'", `UPDATE platform_settings SET value=value||'{"allowed_org_ids":["${ORG_ID}","${ORG2_ID}"]}' WHERE key='owner_group'`, "off");
  await off(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":"true"}' WHERE id='${ORG_ID}'`, `UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}' WHERE id='${ORG_ID}'`, "off");
  await send(event("leave", g.where)); assert.deepEqual(await heard(g.where, a.line), { do: "silent", unknown: true }, "nobody's group any more"); assert.equal(await toLeave(g.where), true);
  const [old, kept] = [await added(), await added()]; await q("UPDATE app.owner_group_invites SET expires_at=now()-interval '1 second' WHERE group_hash=$1", [hash(old.where)]); await q("UPDATE app.owner_groups SET ended_at=now()-interval '91 days' WHERE id=$1", [g.id]);
  await as("service_role", "SELECT app.owner_group_purge() v"); assert.deepEqual(await q("SELECT group_hash FROM app.owner_group_invites WHERE group_hash=ANY($1)", [[hash(old.where), hash(kept.where)]]), [{ group_hash: hash(kept.where) }]); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_groups WHERE id=$1", [g.id]), 0);
});
test("PLT-60 owners: only admin and manager of this live company may start, see or stop a group", async () => {
  const a = await owner(), g = await ready(), held = await added(), calls: [string, unknown[]][] = [["owner_group_list($1)", [ORG_ID]], ["owner_group_waiting($1,$2)", [ORG_ID, startTokenHash(held.token)]], ["owner_group_start($1,$2)", [ORG_ID, startTokenHash(held.token)]], ["owner_group_end($1,$2)", [ORG_ID, g.id]]];
  const accountant = await syntheticOwner(db); await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'accountant','active')", [ORG_ID, accountant.session.userId]);
  for (const [sql, values] of calls) {
    for (const who of [{ user: a.user }, { user: USERS.tenant }, { user: accountant.session.userId }, { user: USERS.admin, org: ORG2_ID }, { user: USERS.admin, env: "sandbox" }]) await assert.rejects(as(who, `SELECT app.${sql} v`, values), { code: "42501" }, `${sql} ${JSON.stringify(who)}`);
    for (const role of ["anon", "service_role"] as const) await assert.rejects(as(role, `SELECT app.${sql} v`, values), { code: "42501" });
  }
  for (const server of ["owner_group_heard($1,$2,$2,now(),'v','{}')", "owner_group_invite($1,$2,$2,now())", "owner_group_named($1,$2,'n')", "owner_group_joined($1,$2)", "owner_group_told($1,$2,'v',0)", "owner_group_removed($1,$2,now())"])
    for (const who of [admin, "anon"] as const) await assert.rejects(as(who, `SELECT app.${server} v`, [channel, hash(g.where)]), { code: "42501" }, server);
  for (const table of ["owner_groups", "owner_group_invites"]) for (const role of ["anon", "authenticated", "service_role"])
    assert.equal(await one<boolean>("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')", [role, `app.${table}`]), false, `${role} ${table}`);
  // Asked of the catalog: a refused call alone could have another reason. The functions of the answers are held in their own test.
  const rights = await q<{ name: string; anon: boolean; staff: boolean; server: boolean }>(`SELECT proname::text name,has_function_privilege('anon',oid,'EXECUTE') anon,has_function_privilege('authenticated',oid,'EXECUTE') staff,has_function_privilege('service_role',oid,'EXECUTE') server
    FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'owner\\_group\\_%' AND proname !~ '^owner_group_(read|answer|answer_holds|answered|called)$' ORDER BY 1`);
  const named = (key: "anon" | "staff" | "server") => rights.filter(row => row[key]).map(row => row.name); assert.equal(rights.length, 66);
  assert.deepEqual([named("anon"), named("staff"), named("server")], [[], ["owner_group_addable", "owner_group_end", "owner_group_hand_add", "owner_group_hand_keep", "owner_group_list", "owner_group_own", "owner_group_own_save", "owner_group_start", "owner_group_unclear_done", "owner_group_waiting"], ["owner_group_asked", "owner_group_card", "owner_group_card_holds", "owner_group_choosing", "owner_group_forget", "owner_group_heard", "owner_group_invite", "owner_group_joined", "owner_group_moved", "owner_group_named", "owner_group_names", "owner_group_places", "owner_group_pressed", "owner_group_purge", "owner_group_removed", "owner_group_reply", "owner_group_reply_holds", "owner_group_stop_said", "owner_group_tap", "owner_group_tappable", "owner_group_to_ask", "owner_group_told", "owner_group_unclear_told"]]);
  const manager: Who = { user: USERS.manager }; await decisionSession(db, USERS.manager, "staff", "manager"); assert.equal(await start(held.token, manager), "ok"); assert.ok((await list(manager)).some(group => group.id === g.id)); assert.equal(await end(g.id, manager), "ok");
});
test("PLT-60 the page: admin and manager open it, a bad link looks the same whatever the reason, and with the switch off it is there only to stop a group", async () => {
  await q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff',shown_name=NULL WHERE ended_at IS NULL"); const held = await added(), boss = await decisionSession(db, USERS.admin, "staff", "admin"), other = await decisionSession(db, USERS.coastAdmin, "staff", "admin", ORG2_ID), page = (token: string | null, who: Session = boss) => ownerGroupPage(who, token);
  const company = await one("SELECT name FROM organizations WHERE id=$1", [ORG_ID]); assert.deepEqual(await page(null), { on: true, company, groups: [], owners: [] }); assert.deepEqual((await page(held.token))!.start, { name: "範例屋主群組", started: false });
  for (const session of [await decisionSession(db, USERS.accountant, "staff", "accountant"), await decisionSession(db, USERS.maintenance, "staff", "maintenance"), (await syntheticOwner(db)).session, { ...boss, environment: "sandbox" as const }]) { assert.equal(await page(held.token, session), null); assert.equal(await ownerGroupMenu(session), false); }
  assert.equal(await start(held.token), "ok"); assert.deepEqual((await page(held.token))!.start, { name: "範例屋主群組", started: true }); assert.equal((await page(null))!.groups.length, 1);
  const bad = [(await page(held.token, other))!, (await page(newStartToken(), other))!, (await page("x", other))!, (await page("", other))!]; for (const one of bad) assert.deepEqual(one, { ...bad[0], start: null });
  for (const off of [() => leaving(false), ...["owner_group", "owner_group_amounts"].map(key => () => q("UPDATE organizations SET feature_flags=feature_flags-$2::text WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID], key]))]) { await off(); try { assert.equal((await page(null))!.on, false); assert.equal(await page(null, other), null); assert.equal(await ownerGroupMenu(boss), false); } finally { await leaving(true); await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true,"owner_group_amounts":true}'::jsonb WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]); } }
  assert.equal(await ownerGroupMenu(boss), true); assert.equal(await end((await list())[0].id), "ok"); assert.equal((await page(held.token))!.start, null);
});
test("PLT-60 owners: the undo takes everything away and switches leaving off, and the migration can come back", async () => {
  // The answers (20261231235990), the tap (20270101000020) the members (20270101000030), the states (20270101000040) , the owners by hand (20270101000050), the choice (20270101000060) and the forgetting (20270101000070) stand on these tables, so they go first and come back last.
  const FORGET = "20270101000070_owner_group_forget"; await db.query(readFileSync(`scripts/rollback/${FORGET}.sql`, "utf8"));
  await leaving(true); await db.query(readFileSync(`scripts/rollback/${CHOICE}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${HAND}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${STATES}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${MEMBERS}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${STAFF}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${LATER}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${NAME}.sql`, "utf8"));
  assert.equal(await one<number>("SELECT count(*)::int FROM platform_settings WHERE key='line_group_leave'"), 0, "otherwise the account would leave every such group"); assert.equal(await toLeave(newGroup()), false);
  assert.equal(await one<number>("SELECT count(*)::int FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'owner_group\\_%'"), 0); for (const table of ["owner_groups", "owner_group_invites"]) assert.equal(await one("SELECT to_regclass($1)::text", [`app.${table}`]), null);
  assert.equal(await one("SELECT app.line_group_set_up($1,$2)", [channel, hash(newGroup())]), false);
  await db.query(readFileSync(`supabase/migrations/${NAME}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${LATER}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${STAFF}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${MEMBERS}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${STATES}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${HAND}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${CHOICE}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${FORGET}.sql`, "utf8")); assert.deepEqual(await list(), []);
});
