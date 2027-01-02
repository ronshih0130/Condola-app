// PLT-60: which groups the shared LINE account may leave. The real functions and the real signed webhook; LINE is a stand-in, all ids are made up.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { createGroupLeave } from "./line/group-leave";
import { groupHash, phraseHash } from "./line/helper/hashes";
import { createHelperResponder } from "./line/helper/respond";
import { createCapturedLineTransport } from "./line/transport";
import { createWebhookPost, providerUserHash } from "./line/webhook";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const secret = "local-test-secret", pepper = "local-test-pepper", destination = "U" + "f".repeat(32), provider = "provider-demo";
// Not one of the two LINE accounts the sample data already connects.
const person = "U" + "d".repeat(32), group = "C" + "1".repeat(32), other = "C" + "2".repeat(32), room = "R" + "3".repeat(32);
const day = 86_400_000, hash = (id: string) => groupHash(provider, id, pepper), code = () => randomBytes(12).toString("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, channel: string, lease: string, identity: string, serial = 0;

async function as<T>(role: "service_role" | "authenticated" | "anon", run: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try { await c.query("BEGIN"); await asApiRole(c, role); const value = await run(c); await c.query("COMMIT"); return value; }
  catch (error) { await c.query("ROLLBACK").catch(() => {}); throw error; } finally { await c.end(); }
}
const toLeave = (id: string, on = channel) => as("service_role", async c => (await c.query("SELECT app.line_group_to_leave($1,$2) v", [on, hash(id)])).rows[0].v as boolean);
const prepare = (phrase: string) => as("service_role", async c => (await c.query("SELECT app.helper_group_prepare($1,$2,$3,$4,$5,$6) id",
  [ORG_ID, lease, channel, identity, phraseHash(phrase), new Date(Date.now() + 7 * day)])).rows[0].id as string);
const setting = (value: unknown) => db.query("INSERT INTO platform_settings(key,value) VALUES('line_group_leave',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify(value)]);
const live = async () => (await db.query("SELECT group_hash FROM app.helper_group_setups WHERE used_at IS NOT NULL AND ended_at IS NULL")).rows.map(row => row.group_hash as string);

type Raw = Record<string, unknown>;
const event = (type: string, where = group, over: Raw = {}): Raw => ({ webhookEventId: `e-${++serial}`, type, timestamp: Date.now(), replyToken: `t-${serial}`,
  source: where[0] === "R" ? { type: "room", roomId: where } : { type: "group", groupId: where }, ...over });
const say = (text: string, where = group): Raw => event("message", where, { source: { type: "group", groupId: where, userId: person }, message: { id: `m-${serial}`, type: "text", text } });
/** worker: as on Cloudflare, where answering and leaving go on after the response. inPause: what happens between the two questions. answering: the answer waits for it. */
function harness(helperOpen = true, { worker = false, inPause = async () => {}, answering = async () => {} }: { worker?: boolean; inPause?: () => Promise<unknown>; answering?: () => Promise<unknown> } = {}) {
  const env = { LINE_PLATFORM_ENABLED: "true", CONDOLA_ENV: "staging", ...(helperOpen ? { HELPER_GROUP_TEST_UNTIL: new Date(Date.now() + 7 * day).toISOString() } : {}) };
  const transport = createCapturedLineTransport({ mode: "accepted" }), left: string[] = [];
  const helper = createHelperResponder({ env, log: () => {} });
  const post = createWebhookPost({ env, transport, helper: { answer: async (...given: Parameters<typeof helper.answer>) => { await answering(); return helper.answer(...given); } }, resolveSecret: async () => ({ secret, identityPepper: pepper, destination }),
    leave: createGroupLeave({ env, log: () => {}, pause: async () => { await inPause(); }, resolveAccessToken: async () => "local-token",
      fetchImpl: (async (url: unknown) => { left.push(String(url).replace("https://api.line.me/v2/bot/", "")); return new Response("{}"); }) as typeof fetch }) });
  const send = async (...events: Raw[]) => {
    const raw = JSON.stringify({ destination, events }), replies = transport.calls.length, gone = left.length;
    const work: Promise<unknown>[] = [], place = Symbol.for("__cloudflare-context__"), holder = globalThis as Record<symbol, unknown>, before = holder[place];
    if (worker) holder[place] = { ctx: { waitUntil: (one: Promise<unknown>) => { work.push(one); } } };
    const response = await post(new Request(`http://localhost/api/line/webhook?org=${ORG_ID}&channel=${channel}`, { method: "POST",
      headers: { "x-line-signature": createHmac("sha256", secret).update(raw).digest("base64") }, body: raw })).finally(() => { if (worker) holder[place] = before; });
    await Promise.all(work); assert.equal(work.length > 0, worker);
    assert.equal(response.status, 200);
    return { replies: transport.calls.length - replies, left: left.slice(gone).sort() }; // several groups are left side by side, in no order
  };
  return send;
}
const nothing = { replies: 0, left: [] };

test.before(async () => { clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
test.after(async () => { await db?.end(); await clone?.cleanup(); });
test.beforeEach(async () => {
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  await db.query("DELETE FROM app.helper_group_setups"); await db.query("DELETE FROM app.owner_groups"); await db.query("DELETE FROM app.owner_group_invites"); await db.query("DELETE FROM platform_settings WHERE key=ANY('{line_group_leave,owner_group}')");
  await db.query("INSERT INTO platform_settings(key,value) VALUES('line_platform',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"helper_group_test":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  await db.query("UPDATE line_channels SET liff_id_tenant='local-tenant' WHERE id=$1", [channel]); await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  const found = (await db.query(`SELECT l.id::text lease,c.id::text contact FROM leases l JOIN lease_parties p ON p.lease_id=l.id JOIN contacts c ON c.id=p.contact_id
    WHERE l.org_id=$1 AND l.status='active' AND c.user_id=$2 LIMIT 1`, [ORG_ID, USERS.tenant])).rows[0];
  lease = found.lease; await db.query("UPDATE leases SET esign_status='fully_signed' WHERE id=$1", [lease]);
  identity = (await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id",
    [channel, providerUserHash(provider, person, pepper), USERS.tenant])).rows[0].id;
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [found.contact]);
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,line_user_id,login_identity_id,identity_verified_at,
    notification_opt_in,consented_at,consent_text_key,persona) VALUES($1,$2,$3,'linked',now(),true,$4,$5,now(),true,now(),'local-test','tenant')`, [ORG_ID, found.contact, channel, person, identity]);
});

test("PLT-60 off unless the setting says exactly true, and only the server may ask", async () => {
  assert.equal(await toLeave(group), false, "no row");
  for (const value of [{}, { enabled: false }, { enabled: "true" }, { enabled: 1 }, null, [true]]) { await setting(value); assert.equal(await toLeave(group), false, JSON.stringify(value)); }
  assert.deepEqual(await harness()(event("join")), nothing);
  await setting({ enabled: true }); assert.equal(await toLeave(group), true);
  for (const role of ["anon", "authenticated"] as const) for (const call of ["line_group_to_leave($1,$2)", "line_group_set_up($1,$2)", "helper_group_left($1,$2,now())", "helper_group_redeem($1,$2,$2,$2,now())", "line_group_leave_on()"])
    await assert.rejects(as(role, c => c.query(`SELECT app.${call}`, call.includes("$1") ? [channel, hash(group)] : [])), { code: "42501" }, `${role} ${call}`);
  // Asked of the catalog too: without a right to the schema every call is refused, whatever the function itself allows.
  const may = async (role: string, name: string) => (await db.query("SELECT has_function_privilege($1,$2::regprocedure,'EXECUTE') v", [role, `app.${name}`])).rows[0].v as boolean;
  for (const name of ["line_group_to_leave(uuid,text)", "helper_group_left(uuid,text,timestamptz)", "helper_group_redeem(uuid,text,text,text,timestamptz)", "line_group_leave_on()", "line_group_set_up(uuid,text)"])
    for (const role of ["anon", "authenticated", "service_role"]) assert.equal(await may(role, name), role === "service_role" && !/^line_group_(leave_on|set_up)/.test(name), `${role} ${name}`);
  await assert.rejects(as("service_role", c => c.query("SELECT app.line_group_set_up($1,$2)", [channel, hash(group)])), { code: "42501" });
  for (const odd of [null, "", "short", groupHash("p", group, "x").toUpperCase()])
    assert.equal(await as("service_role", async c => (await c.query("SELECT app.line_group_to_leave($1,$2) v", [channel, odd])).rows[0].v), false, String(odd));
});
test("PLT-60 a group nobody set up is left when the account is added, without a word and without a trace of the group", async () => {
  await setting({ enabled: true });
  for (const send of [harness(), harness(false)]) {
    assert.deepEqual(await send(event("join")), { replies: 0, left: [`group/${group}/leave`] });
    assert.deepEqual(await send(event("join", room)), { replies: 0, left: [`room/${room}/leave`] });
    assert.deepEqual(await send(say("大家好"), event("memberJoined"), event("leave")), nothing, "it is already out");
    assert.deepEqual(await send(say("大家好"), say("有人在嗎"), event("memberJoined"), event("message", room)), { replies: 0, left: [`group/${group}/leave`, `room/${room}/leave`] }, "being added was missed: at the next event, once for each group");
  }
  assert.equal((await db.query("SELECT count(*)::int n FROM app.helper_group_setups")).rows[0].n, 0);
});
test("PLT-60 while a code waits it stays silent in every group; the group that posted it is never left, whatever is switched off", async () => {
  await setting({ enabled: true });
  const send = harness(), first = code(); await prepare(first);
  assert.deepEqual(await send(event("join")), nothing, "no joining message: the code may be meant for another group"); assert.deepEqual(await send(event("join", other)), nothing);
  assert.equal((await send(say(first))).replies, 1); assert.deepEqual(await live(), [hash(group)]);
  assert.deepEqual(await send(event("join", other)), { replies: 0, left: [`group/${other}/leave`] }, "no code waits any more");
  for (const change of [`UPDATE organizations SET feature_flags=feature_flags-'helper_group_test' WHERE id='${ORG_ID}'`, "UPDATE platform_settings SET value='{\"enabled\":false}' WHERE key='line_platform'",
    `UPDATE leases SET status='terminated' WHERE id='${lease}'`, "UPDATE app.helper_group_setups SET created_at=now()-interval '3 days',expires_at=now()-interval '1 day'"]) {
    await db.query(change); assert.equal(await toLeave(group), false, change);
  }
  await db.query("UPDATE app.helper_group_setups SET ended_at=now()"); assert.equal(await toLeave(group), true, "ended for good");
});
test("PLT-60 a code that ran out holds it nowhere; a company's own account never leaves", async () => {
  await setting({ enabled: true }); await prepare(code()); assert.equal(await toLeave(group), false);
  await db.query("UPDATE app.helper_group_setups SET created_at=now()-interval '3 days',expires_at=now()-interval '1 second'"); assert.equal(await toLeave(group), true);
  await prepare(code()); assert.deepEqual(await harness()(say("大家好")), nothing, "a new code waits"); await db.query("UPDATE app.helper_group_setups SET ended_at=now() WHERE ended_at IS NULL");
  assert.deepEqual(await harness()(say("大家好")), { replies: 0, left: [`group/${group}/leave`] });
  await db.query("UPDATE line_channels SET is_active=false WHERE id=$1", [channel]); assert.equal(await toLeave(group), false, "not the active account");
  await db.query("UPDATE line_channels SET is_active=true WHERE id=$1", [channel]);
  assert.equal(await toLeave(group, randomUUID()), false, "an account the database doesn't know");
  const own = (await db.query(`INSERT INTO line_channels(org_id,mode,display_name,line_provider_id,messaging_channel_id,messaging_channel_secret_ref,messaging_access_token_ref,is_active)
    VALUES($1,'org_owned','local','local-provider',$2,'local-secret-ref','local-token-ref',true) RETURNING id`, [ORG_ID, randomUUID()])).rows[0].id;
  assert.equal(await toLeave(group, own), false);
});
test("PLT-60 a repeated or late \"removed\" event doesn't end a newer tie", async () => {
  const send = harness(), first = code(), second = code();
  await prepare(first); await send(say(first)); assert.deepEqual(await live(), [hash(group)]); const removed = event("leave");
  await send(removed); assert.deepEqual(await live(), []);
  await prepare(second); await send(say(second)); assert.deepEqual(await live(), [hash(group)]);
  await db.query("UPDATE app.helper_group_setups SET used_at=now()+interval '1 minute' WHERE ended_at IS NULL");
  await send(removed); await send({ ...removed, webhookEventId: "e-late" }); assert.deepEqual(await live(), [hash(group)], "the old event again, and one with another number");
  await send(event("leave", group, { timestamp: Date.now() + 2 * 60_000 })); assert.deepEqual(await live(), [], "a removal after the tie ends it");
});
test("PLT-60 LINE delivers the code and the removal late: the removal still ends the tie", async () => {
  const send = harness(), first = code(), at = Date.now() - 100_000; await prepare(first);
  await send({ ...say(first), timestamp: at }); assert.deepEqual(await live(), [hash(group)]);
  await send(event("leave", group, { timestamp: at + 20_000 })); assert.deepEqual(await live(), []);
});
test("PLT-60 a group greeted before the setting went on gets no second message while the code waits", async () => {
  const send = harness(), joined = () => event("memberJoined", group, { joined: { members: [{ type: "user", userId: "U" + "b".repeat(32) }] } });
  await prepare(code()); assert.equal((await send(event("join"))).replies, 1); assert.equal((await send(joined())).replies, 1);
  await setting({ enabled: true }); assert.deepEqual(await send(joined()), nothing);
});
test("PLT-60 without the setting the joining message goes out as before", async () => {
  const send = harness(); await prepare(code());
  assert.deepEqual(await send(event("join")), { replies: 1, left: [] });
});

// Leaving can't be taken back by us. What follows are the ways in which a group somebody set up could look like one nobody knows.
const talk = (joined = Date.now()): Raw[] => [say("大家好"), event("memberJoined", group, { joined: { members: [{ type: "user", userId: "U" + "b".repeat(32) }] } }), event("memberLeft", group, { left: { members: [{ type: "user", userId: "U" + "b".repeat(32) }] } }), event("postback"), event("join", group, { timestamp: joined })];
/** Each kind of event by itself, with the tenants' helper open and closed. `joined` = LINE's time of a joining: a newer one than the group's own would start it anew. */
async function stays(why: string, joined = Date.now()) { for (const open of [true, false]) for (const one of talk(joined)) assert.deepEqual((await harness(open)(one)).left, [], `${why}: ${one.type}, helper ${open ? "open" : "closed"}`); }
/** A button that waits in the group, or a group a company started. */
async function ownerGroup(started = true, org = ORG_ID) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES('owner_group',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"owner_group":true}'::jsonb WHERE id=$1`, [org]); const token = randomBytes(32).toString("hex");
  if (!started) { await db.query("INSERT INTO app.owner_group_invites(line_channel_id,group_hash,token_hash,joined_at) VALUES($1,$2,$3,now())", [channel, hash(group), token]); return ""; }
  return (await db.query("INSERT INTO app.owner_groups(org_id,line_channel_id,group_hash,token_hash,joined_at,shown_name) VALUES($1,$2,$3,$4,now(),'Synthetic') RETURNING id::text", [org, channel, hash(group), token])).rows[0].id as string;
}
const silent = async (id: string) => (await db.query("SELECT app.owner_group_silent($1) v", [id])).rows[0].v as string | null;

test("PLT-60 a tenants' group stays while its tie lives, whatever is off or over; past its date for a week more", async () => {
  await setting({ enabled: true }); const first = code(); await prepare(first); await harness()(say(first)); assert.deepEqual(await live(), [hash(group)]);
  await stays("in use");
  for (const [why, change] of [["the company's switch is off", `UPDATE organizations SET feature_flags=feature_flags-'helper_group_test' WHERE id='${ORG_ID}'`], ["the lease has ended", `UPDATE leases SET status='terminated' WHERE id='${lease}'`],
    ["the date is over", "UPDATE app.helper_group_setups SET created_at=now()-interval '3 days',expires_at=now()-interval '1 day'"]]) { await db.query(change); await stays(why); }
  const clean = () => as("service_role", c => c.query("SELECT app.helper_purge()"));
  await clean(); await stays("cleaned up within the week");
  await db.query("UPDATE app.helper_group_setups SET created_at=now()-interval '20 days',expires_at=now()-interval '8 days'"); await stays("a week later, before the clean-up");
  await clean(); assert.deepEqual((await harness()(say("大家好"))).left, [`group/${group}/leave`], "the clean-up deletes it");
});
test("PLT-60 a tenants' group past its date is over at once when the next code is used in another group", async () => {
  await setting({ enabled: true }); const first = code(), next = code(); await prepare(first); await harness()(say(first));
  await db.query("UPDATE app.helper_group_setups SET created_at=now()-interval '3 days',expires_at=now()-interval '1 hour'"); await stays("just over");
  await prepare(next); await stays("the next code waits"); await harness()(say(next, other)); assert.deepEqual(await live(), [hash(other)]);
  assert.deepEqual((await harness()(say("大家好"))).left, [`group/${group}/leave`]);
});
test("PLT-60 a group of owners stays while a company uses it, also when that is switched off", async () => {
  await setting({ enabled: true }); const id = await ownerGroup(), before = Date.now() - 60_000, used = async (why: string) => { await stays(why, before); assert.equal((await db.query("SELECT count(*)::int n FROM app.owner_groups WHERE id=$1 AND ended_at IS NULL", [id])).rows[0].n, 1, `${why}: still the same group`); assert.equal((await db.query("SELECT count(*)::int n FROM app.owner_group_invites")).rows[0].n, 0, `${why}: no new button`); };
  assert.equal(await silent(id), null); await used("in use");
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":false}'::jsonb WHERE id=$1`, [ORG_ID]); assert.equal(await silent(id), "off"); await used("off for the company");
  await db.query("DELETE FROM platform_settings WHERE key='owner_group'"); await used("off for everybody");
  await db.query("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff',shown_name=NULL"); assert.deepEqual((await harness()(say("大家好"))).left, [`group/${group}/leave`], "stopped by staff");
});
test("PLT-60 a code that waits anywhere on this account keeps it in every group, a start button only in its own and for 24 hours", async () => {
  await setting({ enabled: true }); await prepare(code()); await stays("a code for tenants");
  await db.query("UPDATE app.helper_group_setups SET ended_at=now()"); await ownerGroup(false); await stays("the button waits", Date.now() - 60_000); assert.deepEqual((await harness()(say("大家好", other))).left, [`group/${other}/leave`], "another group");
  await db.query("UPDATE app.owner_group_invites SET expires_at=now()-interval '1 second'"); assert.deepEqual((await harness()(say("大家好"))).left, [`group/${group}/leave`], "nobody started it");
});
test("PLT-60 a database that doesn't answer, or answers with an error, keeps the account in the group", async () => {
  await setting({ enabled: true });
  await db.query("ALTER FUNCTION app.line_group_to_leave(uuid,text) RENAME TO line_group_to_leave_away"); try { await stays("the question fails"); } finally { await db.query("ALTER FUNCTION app.line_group_to_leave_away(uuid,text) RENAME TO line_group_to_leave"); }
  const calls: string[] = [], logs: string[] = [], known = { channelId: channel, providerId: provider, identityPepper: pepper, destination };
  const leave = createGroupLeave({ env: { LINE_PLATFORM_ENABLED: "true", CONDOLA_ENV: "staging" }, log: line => logs.push(line), pause: async () => {}, resolveAccessToken: async () => "local-token", fetchImpl: (async (url: unknown) => { calls.push(String(url)); return new Response("{}"); }) as typeof fetch });
  await db.query("BEGIN"); try { await db.query("LOCK TABLE app.owner_groups IN ACCESS EXCLUSIVE MODE"); await leave(say("大家好") as never, known, true); } finally { await db.query("ROLLBACK"); }
  assert.deepEqual([calls, logs], [[], ["leave_failed"]], "somebody holds the table");
  await leave(say("大家好") as never, known, true); assert.equal(calls.length, 1, "asked again at the next event");
});
test("PLT-60 every kind of event leads to leaving by itself, and an unsend or an edit doesn't", async () => {
  await setting({ enabled: true });
  for (const one of talk()) assert.deepEqual((await harness()(one)).left, [`group/${group}/leave`], String(one.type));
  for (const one of [event("unsend", group, { unsend: { messageId: "m-1" } }), event("messageEdited"), event("leave")]) assert.deepEqual((await harness()(one)).left, [], String(one.type));
});
test("PLT-60 as on the server: the question waits for the answers, and a tie made in the last moment counts", async () => {
  await setting({ enabled: true }); const first = code(); await prepare(first);
  assert.deepEqual(await harness(true, { worker: true })(event("join"), say("大家好"), say(first)), { replies: 1, left: [] }); assert.deepEqual(await live(), [hash(group)]);
  assert.deepEqual(await harness(true, { worker: true })(say("大家好", other)), { replies: 0, left: [`group/${other}/leave`] });
  let release = () => {}, reached = () => {}, asked = false; const held = new Promise<void>(done => { release = done; }), begun = new Promise<void>(done => { reached = done; });
  const slow = harness(true, { worker: true, answering: () => { reached(); return held; }, inPause: async () => { asked = true; } })(say("大家好", other));
  await begun; await new Promise(done => setTimeout(done, 500)); assert.equal(asked, false, "still answering"); release(); assert.deepEqual((await slow).left, [`group/${other}/leave`]); assert.equal(asked, true);
  await db.query("DELETE FROM app.helper_group_setups"); let paused = 0;
  assert.deepEqual((await harness(true, { inPause: async () => { paused++; await ownerGroup(); } })(say("大家好"))).left, [], "tied by another delivery between the two questions"); assert.equal(paused, 1);
});
