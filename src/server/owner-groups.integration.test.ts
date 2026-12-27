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
import { groupHash, phraseHash } from "./line/helper/hashes";
import { createHelperResponder } from "./line/helper/respond";
import { createOwnerGroup } from "./line/owner-group/respond";
import { OWNER_GROUP_NOTICE_VERSION } from "./line/owner-group/store";
import { createCapturedLineTransport } from "./line/transport";
import { createWebhookPost, providerUserHash } from "./line/webhook";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, NAME = "20261231235985_owner_groups", LATER = "20261231235990_owner_group_answers";
const secret = "local-test-secret", pepper = "local-test-pepper", destination = "U" + "f".repeat(32), provider = "provider-demo", day = 86_400_000;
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
const admin: { user: string } = { user: USERS.admin };
type Shown = { id: string; name: string | null; members: number | null; silent: string | null; told: boolean; confirmedAt: string | null; tiedAt: string | null; codeUntil: string | null;
  owners: { contactId: string; listed: boolean; present: boolean; connected: boolean; ownerNow: boolean }[]; others: { contactId: string }[] };
const list = (who = admin) => as<Shown[]>(who, "SELECT app.owner_group_list($1) v", [ORG_ID]);
const makeCode = async (contacts: string[], who = admin) => { const code = randomBytes(12).toString("hex"); return { code, said: await as<string>(who, "SELECT app.owner_group_code($1,$2,$3) v", [ORG_ID, contacts, phraseHash(code)]) }; };
const decide = (group: string, yes: boolean, who = admin) => as<string>(who, "SELECT app.owner_group_decide($1,$2,$3) v", [ORG_ID, group, yes]);
const change = (group: string, contact: string, act: string, who = admin) => as<string>(who, "SELECT app.owner_group_change($1,$2,$3,$4) v", [ORG_ID, group, contact, act]);

type Raw = Record<string, unknown>;
const event = (type: string, where: string, over: Raw = {}): Raw => ({ webhookEventId: `e-${++serial}`, type, timestamp: Date.now(), replyToken: `t-${serial}`, source: { type: "group", groupId: where }, ...over });
const says = (who: string, text: string, where: string, over: Raw = {}): Raw => event("message", where, { source: { type: "group", groupId: where, userId: who }, message: { id: `m-${serial}`, type: "text", text }, ...over });
const moves = (type: "memberJoined" | "memberLeft", who: string, where: string, over: Raw = {}) => event(type, where, { [type === "memberJoined" ? "joined" : "left"]: { members: [{ type: "user", userId: who }] }, ...over });
let logs: string[] = [], name: string | null = "範例屋主群組";
async function send(...events: Raw[]) {
  const env = { LINE_PLATFORM_ENABLED: "true", CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: new Date(Date.now() + 7 * day).toISOString() };
  const transport = createCapturedLineTransport({ mode: "accepted" }), log = (code: string) => { logs.push(code); };
  const owners = createOwnerGroup({ log, read: async () => null, look: async () => name ? { name, members: 4 } : null, keep: async (run, code) => { try { return await run(); } catch (error) { log(`${code}: ${(error as Error).message}`); return null; } } });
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
/** A group that is tied, confirmed and told. */
async function ready(...people: Person[]) {
  const where = newGroup(), { code, said } = await makeCode(people.map(person => person.contact)); assert.equal(said, "ok");
  assert.equal(await send(says(lineId(), code, where)), 0);
  const id = await one("SELECT id::text FROM app.owner_groups WHERE group_hash=$1 AND ended_at IS NULL", [hash(where)]);
  assert.equal(await decide(id, true), "ok"); assert.equal(await send(says(lineId(), "大家好", where)), 1, "the notice, whoever writes");
  await q("UPDATE app.owner_groups SET tied_at=tied_at-interval '1 hour',told_at=told_at-interval '1 hour' WHERE id=$1", [id]);
  return { where, id };
}
const POLICY = "test-policy-names-groups-and-ai";
const heard = (where: string, line: string | null, at = new Date(), policies: string[] = [POLICY]) => as<{ do: string; contactId?: string } | null>("service_role", "SELECT app.owner_group_heard($1,$2,$3,$4,$5,$6) v",
  [channel, hash(where), line && providerUserHash(provider, line, pepper), at, OWNER_GROUP_NOTICE_VERSION, policies]);
const accept = (user: string, policy = POLICY) => q("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source,recorded_at) VALUES($1,clock_timestamp(),'terms',$2,'reconsent',clock_timestamp())", [user, policy]);
const silent = async (id: string) => (await list()).find(group => group.id === id)?.silent;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  for (const key of ["line_platform", "owner_group", "vendor_account"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"helper_group_test":true,"owner_group":true,"vendor_account":true}'::jsonb WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  channel = await one("SELECT id::text FROM line_channels WHERE mode='platform_default' AND is_active");
  await q("UPDATE line_channels SET liff_id_tenant='local-tenant' WHERE id=$1", [channel]); await q("SELECT app.b033_channel_verify($1)", [channel]);
  today = await one("SELECT (now() AT TIME ZONE timezone)::date::text FROM organizations WHERE id=$1", [ORG_ID]);
  await decisionSession(db, USERS.admin, "staff", "admin");
});
test.after(async () => { await db?.end(); try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });
test.beforeEach(() => { logs = []; name = "範例屋主群組"; });

test("PLT-60 owners: code, tie, name, confirm, notice; nothing is answered before staff said yes", async () => {
  const a = await owner(), where = newGroup(), { code, said } = await makeCode([a.contact]); assert.equal(said, "ok");
  const waiting = (await list()).find(group => group.codeUntil)!; assert.deepEqual([waiting.tiedAt, waiting.silent, waiting.owners[0].connected], [null, null, true]);
  assert.equal(await send(says(a.line, "還沒有貼代碼", where)), 0); assert.equal(await send(says(lineId(), code, where)), 0);
  const tied = (await list()).find(group => group.id === waiting.id)!; assert.deepEqual([tied.name, tied.members, tied.silent], ["範例屋主群組", 4, "unconfirmed"]);
  assert.equal(await send(says(a.line, "大家好", where)), 0); await accept(a.user); assert.deepEqual(await heard(where, a.line), { do: "silent" }, "not read either, though the person has agreed"); assert.equal(await decide(waiting.id, true), "ok"); assert.equal(await decide(waiting.id, true), "already");
  assert.deepEqual(await q("SELECT shown_name,shown_members FROM app.owner_groups WHERE id=$1", [waiting.id]), [{ shown_name: null, shown_members: null }], "the name goes with the decision");
  assert.equal(await send(says(a.line, "大家好", where)), 1); assert.equal((await list()).find(group => group.id === waiting.id)!.told, true); assert.equal(await send(says(a.line, "月報好了嗎？", where)), 0, "told once, and this part answers nothing");
  assert.deepEqual(await heard(where, a.line, new Date(Date.now() + 5000)), { do: "read", groupId: waiting.id, contactId: a.contact }, "now it could be");
  assert.deepEqual(logs, []);
  const kept = JSON.stringify(await q("SELECT to_jsonb(g) FROM app.owner_groups g UNION ALL SELECT to_jsonb(p) FROM app.owner_group_people p UNION ALL SELECT to_jsonb(l) FROM audit_log l WHERE l.table_name='owner_groups'"));
  for (const word of [where, a.line, code, "大家好", "月報", "範例屋主群組"]) assert.ok(!kept.includes(word), word);
  assert.deepEqual((await q("SELECT event_type,actor_user_id::text a FROM audit_log WHERE table_name='owner_groups' AND row_id=$1 ORDER BY id", [waiting.id])).map(row => [row.event_type, row.a]),
    [["owner_group_code", USERS.admin], ["owner_group_tied", null], ["owner_group_confirmed", USERS.admin]]);
});
test("PLT-60 owners: a refused, unanswered or nameless group", async () => {
  const a = await owner(), make = async () => { const where = newGroup(), { code } = await makeCode([a.contact]); await send(says(lineId(), code, where)); return { where, id: await one("SELECT id::text FROM app.owner_groups WHERE group_hash=$1", [hash(where)]) }; };
  const wrong = await make(); assert.equal(await decide(wrong.id, false), "ok"); assert.equal(await heard(wrong.where, a.line), null); assert.equal(await decide(wrong.id, true), "missing");
  const late = await make(); await q("UPDATE app.owner_groups SET tied_at=now()-interval '25 hours' WHERE id=$1", [late.id]); assert.equal(await decide(late.id, true), "missing"); assert.deepEqual(await heard(late.where, a.line), { do: "silent" });
  assert.equal(await one("SELECT ended_why FROM app.owner_groups WHERE id=$1", [late.id]), "unanswered");
  name = null; const nameless = await make(); assert.equal(await decide(nameless.id, true), "no_name"); name = "範例"; await send(says(lineId(), "再試", nameless.where)); assert.equal(await decide(nameless.id, true), "ok");
});
test("PLT-60 owners: one code, one group; a group of tenants and a group of owners are never the same one", async () => {
  const a = await owner(), first = newGroup(), second = newGroup(), { code } = await makeCode([a.contact]);
  await send(says(lineId(), code, first)); await send(says(lineId(), code, second)); assert.equal(await heard(second, a.line), null); assert.deepEqual(logs, ["owner_group_code_used"]);
  const more = await makeCode([a.contact]); logs = []; await send(says(lineId(), more.code, first)); assert.deepEqual(logs, ["owner_group_code_already"]);
  const newest = await makeCode([a.contact]); logs = []; await send(says(lineId(), more.code, second)); assert.deepEqual(logs, ["owner_group_code_ended"], "a new code replaces the unused one");
  await q("UPDATE app.owner_groups SET code_expires_at=now()-interval '1 second' WHERE code_hash=$1", [phraseHash(newest.code)]); logs = []; await send(says(lineId(), newest.code, second)); assert.deepEqual(logs, ["owner_group_code_expired"]);
  const lease = await one("SELECT l.id::text FROM leases l WHERE l.org_id=$1 AND l.status='active' LIMIT 1", [ORG_ID]), identity = await one("SELECT id::text FROM app.b033_line_identities LIMIT 1");
  const setup = (group: string | null) => q("INSERT INTO app.helper_group_setups(org_id,lease_id,line_channel_id,line_identity_id,phrase_hash,expires_at,used_at,group_hash) VALUES($1,$2,$3,$4,$5,now()+interval '7 days',CASE WHEN $6::text IS NOT NULL THEN now() END,$6)", [ORG_ID, lease, channel, identity, phraseHash(randomUUID()), group]);
  await assert.rejects(setup(hash(first)), { code: "23505" }); await setup(hash(second));
  const third = await makeCode([a.contact]); logs = []; await send(says(lineId(), third.code, second)); assert.deepEqual(logs, ["owner_group_code_already"]);
  await q("DELETE FROM app.helper_group_setups");
});
test("PLT-60 owners: an owners' code and a tenants' phrase posted in one group at the same moment tie it once, whichever comes first", async () => {
  const a = await owner(), [tenant] = await q<{ lease: string; contact: string }>(`SELECT l.id::text lease,c.id::text contact FROM leases l JOIN lease_parties p ON p.lease_id=l.id JOIN contacts c ON c.id=p.contact_id
    WHERE l.org_id=$1 AND l.status='active' AND c.user_id=$2 AND p.role::text IN ('primary','co_tenant') LIMIT 1`, [ORG_ID, USERS.tenant]);
  await q("UPDATE leases SET esign_status='fully_signed' WHERE id=$1", [tenant.lease]); await q("DELETE FROM line_account_links WHERE contact_id=$1", [tenant.contact]);
  const line = providerUserHash(provider, await connect({ contact: tenant.contact, user: USERS.tenant }, "tenant"), pepper), identity = await one("SELECT id::text FROM app.b033_line_identities WHERE provider_user_hash=$1", [line]);
  for (const first of ["owners", "tenants"] as const) {
    await q("DELETE FROM app.helper_group_setups"); const where = hash(newGroup()), phrase = phraseHash(randomUUID()), { code } = await makeCode([a.contact]);
    await as("service_role", "SELECT app.helper_group_prepare($1,$2,$3,$4,$5,now()+interval '7 days') v", [ORG_ID, tenant.lease, channel, identity, phrase]);
    const [x, y] = [0, 1].map(() => new Client({ connectionString: process.env.DATABASE_URL }));
    const post = (c: Client, kind: "owners" | "tenants") => c.query(`SELECT app.${kind === "owners" ? "owner_group_tie" : "helper_group_redeem"}($1,$2,$3,$4,now()) v`, [channel, where, line, kind === "owners" ? phraseHash(code) : phrase]).then(done => done.rows[0].v as string);
    try {
      for (const c of [x, y]) { await c.connect(); await c.query("BEGIN"); await asApiRole(c, "service_role"); }
      const pid = (await y.query("SELECT pg_backend_pid() v")).rows[0].v;
      assert.equal(await post(x, first), first === "owners" ? "tied" : "linked"); const second = post(y, first === "owners" ? "tenants" : "owners").catch((error: Error) => error.message);
      let waits = false; for (let n = 0; n < 100 && !waits; n++) { waits = await one<boolean>("SELECT cardinality(pg_blocking_pids($1))>0", [pid]); if (!waits) await new Promise(next => setTimeout(next, 20)); }
      assert.equal(waits, true, "the second one waits for the first"); await x.query("COMMIT"); assert.equal(await second, first === "owners" ? "already_linked" : "already"); await y.query("COMMIT");
    } finally { await x.end(); await y.end(); }
    assert.deepEqual((await q("SELECT (SELECT count(*) FROM app.owner_groups WHERE group_hash=$1 AND ended_at IS NULL)::int owners,(SELECT count(*) FROM app.helper_group_setups WHERE group_hash=$1 AND ended_at IS NULL)::int tenants", [where]))[0],
      { owners: first === "owners" ? 1 : 0, tenants: first === "owners" ? 0 : 1 }, first);
  }
  await q("DELETE FROM app.helper_group_setups");
});
test("PLT-60 owners: the account stays in a tied group and while a code waits, whatever is switched off", async () => {
  const a = await owner(), where = newGroup(), other = newGroup(), leave = (group: string) => as<boolean>("service_role", "SELECT app.line_group_to_leave($1,$2) v", [channel, hash(group)]);
  await q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff',shown_name=NULL,shown_members=NULL WHERE ended_at IS NULL"); await q("INSERT INTO platform_settings(key,value) VALUES('line_group_leave','{\"enabled\":true}')");
  try {
    assert.equal(await leave(where), true); const { code } = await makeCode([a.contact]); assert.equal(await leave(where), false); assert.equal(await leave(other), false);
    await send(says(lineId(), code, where)); assert.equal(await leave(where), false); assert.equal(await leave(other), true);
    await q("UPDATE organizations SET feature_flags=feature_flags-'owner_group' WHERE id=$1", [ORG_ID]); assert.equal(await leave(where), false);
    await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    await send(event("leave", where, { timestamp: Date.now() + 5000 })); assert.equal(await leave(where), true, "ended for good");
  } finally { await q("DELETE FROM platform_settings WHERE key='line_group_leave'"); }
});
test("PLT-60 owners: only a listed owner with a home, a connection and the right policy is read; everybody else is silence", async () => {
  const a = await owner(), b = await owner(false), g = await ready(a, b);
  assert.deepEqual(await heard(g.where, a.line), { do: "silent" }, "hasn't accepted a policy that says so"); await accept(a.user);
  assert.deepEqual(await heard(g.where, a.line), { do: "read", groupId: g.id, contactId: a.contact });
  assert.deepEqual(await heard(g.where, a.line, new Date(), []), { do: "silent" }, "no policy says so yet"); assert.deepEqual(await heard(g.where, a.line, new Date(Date.now() - 2 * 3_600_000)), { do: "silent" }, "from before the notice");
  for (const line of [null, lineId(), b.line]) assert.deepEqual(await heard(g.where, line), { do: "silent" }); assert.equal(await silent(g.id), null, "a stranger to us changes nothing");
  await accept(a.user, "another-policy"); assert.deepEqual(await heard(g.where, a.line), { do: "silent" }, "the newest one counts"); await accept(a.user);
  // Another company's owner: connected there, unknown here.
  const abroad = await syntheticOwner(db, ORG2_ID), away = await connect({ contact: abroad.contact, user: abroad.session.userId }, "owner", ORG2_ID); await accept(abroad.session.userId);
  assert.deepEqual(await heard(g.where, away), { do: "silent" }); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_people p JOIN app.b033_line_identities i ON i.id=p.identity_id WHERE i.user_id=$1", [abroad.session.userId]), 0);
  await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE contact_id=$1", [a.contact]); assert.deepEqual(await heard(g.where, a.line), { do: "silent" }, "disconnected"); assert.equal(await silent(g.id), null, "still counted as an owner in the group");
});
test("PLT-60 owners: a tenant, a vendor or an owner who isn't listed silences the group until they have left", async () => {
  const a = await owner(); await accept(a.user);
  for (const kind of ["tenant", "vendor", "owner"]) {
    const g = await ready(a), other = kind === "owner" ? await owner(false) : await person(kind);
    const line = await connect(other, kind); await accept(other.user);
    assert.deepEqual(await heard(g.where, line), { do: "silent" }); assert.equal(await silent(g.id), "other_person", kind); assert.deepEqual(await heard(g.where, a.line), { do: "silent" });
    assert.deepEqual((await list()).find(group => group.id === g.id)!.others.map(person => person.contactId), [other.contact]);
    await send(moves("memberLeft", line, g.where, { timestamp: Date.now() - 60_000 })); assert.equal(await silent(g.id), "other_person", "an old event");
    await send(moves("memberLeft", line, g.where, { timestamp: Date.now() + 1000 })); assert.equal(await silent(g.id), null); assert.equal((await heard(g.where, a.line))!.do, "read");
    await as(admin, "SELECT app.owner_group_end($1,$2) v", [ORG_ID, g.id]);
    assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_people WHERE group_id=$1", [g.id]), 0, "what was seen goes with the end");
  }
});
test("PLT-60 owners: somebody seen here still silences the group after their connection was cancelled or their contact deleted", async () => {
  const a = await owner(); await accept(a.user);
  const g = await ready(a), tenant = await person("tenant"), line = await connect(tenant, "tenant"); await heard(g.where, line); assert.equal(await silent(g.id), "other_person");
  await q("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE contact_id=$1", [tenant.contact]); await q("UPDATE app.b033_line_identities SET status='unlinked',unlinked_at=now() WHERE user_id=$1", [tenant.user]); await q("UPDATE contacts SET user_id=NULL WHERE id=$1", [tenant.contact]);
  assert.equal(await silent(g.id), "other_person", "cancelled"); assert.deepEqual((await list()).find(group => group.id === g.id)!.others.map(one => one.contactId), [tenant.contact]);
  assert.equal(await change(g.id, tenant.contact, "left"), "ok"); assert.equal(await silent(g.id), null); await heard(g.where, line, new Date(Date.now() + 1000)); assert.equal(await silent(g.id), "other_person", "and writes again");
  await q("DELETE FROM line_account_links WHERE contact_id=$1", [tenant.contact]); await q("DELETE FROM contacts WHERE id=$1", [tenant.contact]); assert.equal(await silent(g.id), "other_person", "deleted");
  await send(moves("memberLeft", line, g.where, { timestamp: Date.now() + 5000 })); assert.equal(await silent(g.id), null, "until LINE says that they left");
});
test("PLT-60 owners: an owner who is also a vendor, or whose LINE was first connected in another role, counts as the owner", async () => {
  const a = await owner(), g = await ready(a); await accept(a.user);
  await q("UPDATE app.b033_line_identities SET persona='tenant' WHERE user_id=$1", [a.user]); assert.equal((await heard(g.where, a.line))!.do, "read"); assert.equal((await list()).find(group => group.id === g.id)!.owners[0].connected, true);
  const second = await one("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade,locale) VALUES($1,true,'Synthetic vendor','+886900000096','plumbing','zh-TW') RETURNING id::text", [ORG_ID]);
  const invite = await one("INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id::text", [ORG_ID, second, a.user, phraseHash(randomUUID()), USERS.admin]);
  await q("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, second, a.user, invite]);
  // One LINE account, two roles: exactly this account writes in the group.
  await q(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,identity_verified_at,persona)
    SELECT $1,$2,$3,'linked',now(),i.id,now(),'vendor' FROM app.b033_line_identities i WHERE i.user_id=$4`, [ORG_ID, second, channel, a.user]);
  assert.equal((await heard(g.where, a.line))!.do, "read"); assert.equal(await silent(g.id), null);
  assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_people WHERE group_id=$1", [g.id]), 2, "both roles are noted");
});
test("PLT-60 owners: with two LINE accounts a person has left only when both have, and staff who were on the list don't silence it", async () => {
  const a = await owner(), g = await ready(a), tenant = await person("tenant"), first = await connect(tenant, "tenant"); await accept(a.user); await heard(g.where, first);
  await q("DELETE FROM line_account_links WHERE contact_id=$1", [tenant.contact]); await q("UPDATE app.b033_line_identities SET status='unlinked',unlinked_at=now() WHERE user_id=$1", [tenant.user]);
  const second = await connect(tenant, "tenant"); await heard(g.where, second); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_people WHERE group_id=$1 AND contact_id=$2", [g.id, tenant.contact]), 2);
  await send(moves("memberLeft", first, g.where, { timestamp: Date.now() + 5000 })); assert.equal(await silent(g.id), "other_person", "the other account is still there");
  await send(moves("memberLeft", second, g.where, { timestamp: Date.now() + 5000 })); assert.equal(await silent(g.id), null);
  const b = await owner(), h = await ready(a, b); await change(h.id, b.contact, "remove"); assert.equal(await silent(h.id), "former_owner");
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, b.user]); assert.equal(await silent(h.id), null, "staff of this company");
});
test("PLT-60 owners: who posts the code is noted, and a tie nobody confirmed keeps no new code out", async () => {
  const a = await owner(), where = newGroup(), tenant = await person("tenant"), line = await connect(tenant, "tenant"), first = await makeCode([a.contact]); await send(says(line, first.code, where));
  const old = await one("SELECT id::text FROM app.owner_groups WHERE group_hash=$1", [hash(where)]); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_people WHERE group_id=$1 AND contact_id=$2", [old, tenant.contact]), 1);
  await q("UPDATE app.owner_groups SET tied_at=now()-interval '25 hours' WHERE id=$1", [old]); assert.ok(!(await list()).some(group => group.id === old));
  const second = await makeCode([a.contact]); await send(says(lineId(), second.code, where)); assert.deepEqual(logs, []); assert.equal(await one("SELECT ended_why FROM app.owner_groups WHERE id=$1", [old]), "unanswered");
  assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_groups WHERE group_hash=$1 AND ended_at IS NULL", [hash(where)]), 1);
});
test("PLT-60 owners: taken off, archived, sold or deleted silences the group; staff can say that the person has left", async () => {
  const a = await owner(), b = await owner(), c = await owner(false), g = await ready(a, b, c); await accept(a.user); await accept(b.user);
  assert.equal((await heard(g.where, b.line))!.do, "read"); assert.equal(await change(g.id, b.contact, "remove"), "ok"); assert.equal(await change(g.id, b.contact, "remove"), "already");
  for (const line of [a.line, b.line]) assert.deepEqual(await heard(g.where, line), { do: "silent" }); assert.equal(await silent(g.id), "former_owner");
  assert.equal(await change(g.id, b.contact, "left"), "ok"); assert.equal(await silent(g.id), null); assert.equal((await heard(g.where, a.line))!.do, "read");
  await send(moves("memberJoined", b.line, g.where, { timestamp: Date.now() - 600_000 })); assert.equal(await silent(g.id), null, "a late event from before doesn't undo it");
  await send(says(b.line, "我又加入了", g.where, { timestamp: Date.now() + 1000 })); assert.equal(await silent(g.id), "former_owner", "writing again does");
  assert.equal(await change(g.id, b.contact, "add"), "ok"); assert.equal(await silent(g.id), null);
  assert.deepEqual((await q("SELECT event_type,actor_user_id::text a,new_row->>'contact' c FROM audit_log WHERE table_name='owner_groups' AND row_id=$1 AND event_type='owner_group_left'", [g.id])), [{ event_type: "owner_group_left", a: USERS.admin, c: b.contact }]);
  for (const [sql, back] of [["UPDATE contacts SET archived_at=now() WHERE id=$1", "UPDATE contacts SET archived_at=NULL WHERE id=$1"], ["UPDATE property_owners SET effective_to=now()::date-1 WHERE owner_contact_id=$1", "UPDATE property_owners SET effective_to=NULL WHERE owner_contact_id=$1"]]) {
    await q(sql, [c.contact]); assert.equal(await silent(g.id), "former_owner", sql); await q(back, [c.contact]); assert.equal(await silent(g.id), null);
  }
  await q("DELETE FROM property_owners WHERE owner_contact_id=$1", [c.contact]); await q("DELETE FROM contacts WHERE id=$1", [c.contact]); assert.equal(await silent(g.id), "deleted_person");
});
test("PLT-60 owners: staff of the company never silence it, also when they rent or own there", async () => {
  const a = await owner();
  for (const kind of ["tenant", "owner"]) {
    const g = await ready(a), made = kind === "owner" ? await owner(false) : await person(kind), line = await connect(made, kind); await accept(made.user); await heard(g.where, line); assert.equal(await silent(g.id), "other_person");
    await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','active')", [ORG_ID, made.user]); assert.equal(await silent(g.id), null, kind); assert.deepEqual(await heard(g.where, line), { do: "silent" }, "but isn't read");
  }
});
test("PLT-60 owners: a newcomer is told; a notice from before they came doesn't count", async () => {
  const a = await owner(), g = await ready(a), round = () => one<number>("SELECT told_round FROM app.owner_groups WHERE id=$1", [g.id]), told = (n: number) => as<boolean>("service_role", "SELECT app.owner_group_told($1,$2,$3,$4) v", [channel, hash(g.where), OWNER_GROUP_NOTICE_VERSION, n]);
  await accept(a.user); const before = await round(); assert.equal(await send(moves("memberJoined", lineId(), g.where)), 1); assert.equal(await round(), before + 1);
  const notice = Number(await one("SELECT floor(extract(epoch FROM told_at)*1000)::text FROM app.owner_groups WHERE id=$1", [g.id]));
  assert.deepEqual(await heard(g.where, a.line, new Date(notice + 1900)), { do: "silent" }, "two seconds after the notice at the earliest"); assert.equal((await heard(g.where, a.line, new Date(notice + 2100)))!.do, "read");
  await as("service_role", "SELECT app.owner_group_moved($1,$2,$3,false,now()) v", [channel, hash(g.where), []]); assert.equal(await told(before + 1), false); assert.deepEqual(await heard(g.where, a.line), { do: "tell", round: before + 2 }); assert.equal(await told(before + 2), true);
});
test("PLT-60 owners: a switch that goes off, a removed account, and the daily clean-up", async () => {
  const a = await owner(), g = await ready(a), off = async (sql: string, back: string, why: string) => { await q(sql); assert.equal(await silent(g.id), why); assert.deepEqual(await heard(g.where, a.line), { do: "silent" }); await q(back); assert.equal(await silent(g.id), null); assert.equal((await heard(g.where, a.line))!.do, "read"); };
  await accept(a.user); assert.equal((await heard(g.where, a.line))!.do, "read");
  await off("UPDATE platform_settings SET value=value||'{\"enabled\":false}' WHERE key='owner_group'", "UPDATE platform_settings SET value=value||'{\"enabled\":true}' WHERE key='owner_group'", "off");
  await off("UPDATE platform_settings SET value=value||'{\"allowed_org_ids\":[]}' WHERE key='owner_group'", `UPDATE platform_settings SET value=value||'{"allowed_org_ids":["${ORG_ID}","${ORG2_ID}"]}' WHERE key='owner_group'`, "off");
  await off(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":"true"}' WHERE id='${ORG_ID}'`, `UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}' WHERE id='${ORG_ID}'`, "off");
  await send(event("leave", g.where, { timestamp: Date.now() - 2 * 3_600_000 })); assert.equal(await silent(g.id), null, "an old event"); await send(event("leave", g.where)); assert.equal(await heard(g.where, a.line), null);
  const { code } = await makeCode([a.contact]); await q("UPDATE app.owner_groups SET code_expires_at=now()-interval '1 second' WHERE code_hash=$1", [phraseHash(code)]); await q("UPDATE app.owner_groups SET ended_at=now()-interval '91 days' WHERE id=$1", [g.id]);
  await as("service_role", "SELECT app.owner_group_purge() v"); assert.equal(await one("SELECT ended_why FROM app.owner_groups WHERE code_hash=$1", [phraseHash(code)]), "unanswered"); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_groups WHERE id=$1", [g.id]), 0);
});
test("PLT-60 owners: only admin and manager of this live company may set up or see a group", async () => {
  const a = await owner(), g = await ready(a), calls: [string, unknown[]][] = [["owner_group_list($1)", [ORG_ID]], ["owner_group_code($1,$2,$3)", [ORG_ID, [a.contact], phraseHash(randomUUID())]], ["owner_group_decide($1,$2,true)", [ORG_ID, g.id]],
    ["owner_group_change($1,$2,$3,'remove')", [ORG_ID, g.id, a.contact]], ["owner_group_end($1,$2)", [ORG_ID, g.id]]];
  const accountant = await syntheticOwner(db); await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'accountant','active')", [ORG_ID, accountant.session.userId]);
  for (const [sql, values] of calls) {
    for (const who of [{ user: a.user }, { user: USERS.tenant }, { user: accountant.session.userId }, { user: USERS.admin, org: ORG2_ID }, { user: USERS.admin, env: "sandbox" }]) await assert.rejects(as(who, `SELECT app.${sql} v`, values), { code: "42501" }, `${sql} ${JSON.stringify(who)}`);
    for (const role of ["anon", "service_role"] as const) await assert.rejects(as(role, `SELECT app.${sql} v`, values), { code: "42501" });
  }
  const far = (await syntheticOwner(db, ORG2_ID)).contact, tenant = await one("SELECT id::text FROM contacts WHERE org_id=$1 AND is_tenant AND NOT is_owner LIMIT 1", [ORG_ID]), homeless = (await syntheticOwner(db)).contact;
  for (const contacts of [[], [far], [tenant], [homeless], [a.contact, far]]) assert.equal((await makeCode(contacts)).said, "owners"); for (const contact of [far, tenant, homeless]) assert.equal(await change(g.id, contact, "add"), "owners");
  assert.equal(await change(randomUUID(), a.contact, "remove"), "missing"); assert.equal(await change(g.id, far, "left"), "missing"); assert.equal(await change(g.id, a.contact, "drop"), "missing");
  for (const server of ["owner_group_heard($1,$2,$2,now(),'v','{}')", "owner_group_tie($1,$2,$2,$2,now())", "owner_group_shown($1,$2,'n',1)", "owner_group_moved($1,$2,'{}',false,now())", "owner_group_told($1,$2,'v',0)", "owner_group_removed($1,$2,now())"])
    for (const who of [admin, "anon"] as const) await assert.rejects(as(who, `SELECT app.${server} v`, [channel, hash(g.where)]), { code: "42501" }, server);
  for (const table of ["owner_groups", "owner_group_owners", "owner_group_people", "owner_group_departures"]) for (const role of ["anon", "authenticated", "service_role"])
    assert.equal(await one<boolean>("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')", [role, `app.${table}`]), false, `${role} ${table}`);
  // Asked of the catalog: a refused call alone could have another reason. The functions of the answers are held in their own test.
  const rights = await q<{ name: string; anon: boolean; staff: boolean; server: boolean }>(`SELECT proname::text name,has_function_privilege('anon',oid,'EXECUTE') anon,has_function_privilege('authenticated',oid,'EXECUTE') staff,has_function_privilege('service_role',oid,'EXECUTE') server
    FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'owner\\_group\\_%' AND proname !~ '^owner_group_(homes|alone|report_state|say|read|answer|answer_holds|answered)$' ORDER BY 1`);
  const named = (key: "anon" | "staff" | "server") => rights.filter(row => row[key]).map(row => row.name); assert.ok(rights.length > 15);
  assert.deepEqual([named("anon"), named("staff"), named("server")], [[], ["owner_group_change", "owner_group_code", "owner_group_decide", "owner_group_end", "owner_group_list"],
    ["owner_group_heard", "owner_group_moved", "owner_group_purge", "owner_group_removed", "owner_group_shown", "owner_group_tie", "owner_group_told"]]);
  const abroad = await one("INSERT INTO app.owner_groups(org_id,line_channel_id,code_hash,code_expires_at) VALUES($1,$2,$3,now()+interval '15 minutes') RETURNING id::text", [ORG2_ID, channel, phraseHash(randomUUID())]);
  assert.deepEqual([await decide(abroad, true), await change(abroad, a.contact, "add"), await as(admin, "SELECT app.owner_group_end($1,$2) v", [ORG_ID, abroad])], ["missing", "missing", "missing"], "another company's group");
  const manager = { user: USERS.manager }; await decisionSession(db, USERS.manager, "staff", "manager"); assert.ok((await list(manager)).some(group => group.id === g.id)); assert.ok(!(await list(manager)).some(group => group.id === abroad));
  assert.equal((await makeCode([a.contact], manager)).said, "ok"); assert.equal(await as(manager, "SELECT app.owner_group_end($1,$2) v", [ORG_ID, g.id]), "ok");
});
test("PLT-60 owners: the undo takes everything away and the migration can come back", async () => {
  // The answers (20261231235990) stand on these tables, so they go first and come back last.
  await db.query(readFileSync(`scripts/rollback/${LATER}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${NAME}.sql`, "utf8"));
  assert.equal(await one<number>("SELECT count(*)::int FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'owner_group\\_%'"), 0); assert.equal(await one("SELECT to_regclass('app.owner_groups')::text"), null);
  assert.equal(await one("SELECT app.line_group_set_up($1,$2)", [channel, hash(newGroup())]), false);
  await db.query(readFileSync(`supabase/migrations/${NAME}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${LATER}.sql`, "utf8")); assert.deepEqual(await list(), []);
});
