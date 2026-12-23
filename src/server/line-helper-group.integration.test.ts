// PLT-60-AC5, PLT-65-AC1 (staging test 2026-12-22): group link, one-time phrase, urgent items. Real gateways and the
// real signed webhook; the transport is a local capture. All ids are made up.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { tx } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { asApiRole } from "./esign/line-source-guard.test";
import { helperGroupTestEnabledForOrg } from "./helper-urgent";
import { DANGER_WORDS } from "./line/helper/danger";
import { groupHash, phraseHash } from "./line/helper/hashes";
import { createHelperResponder } from "./line/helper/respond";
import { createCapturedLineTransport } from "./line/transport";
import { createWebhookPost, providerUserHash } from "./line/webhook";
import { expireLineRecords } from "./line/retention";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const secret = "local-test-secret", pepper = "local-test-pepper", destination = "U" + "f".repeat(32), provider = "provider-demo";
const ron = "U" + "a".repeat(32), other = "U" + "b".repeat(32), group = "C" + "1".repeat(32), group2 = "C" + "2".repeat(32);
const phrase = "0123456789abcdef01234567", until = () => new Date(Date.now() + 7 * 86_400_000);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, channel: string, lease: string, otherLease: string, identity: string, otherIdentity: string;
let serial = 0;

async function service<T>(run: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query("BEGIN"); await asApiRole(c, "service_role");
    const value = await run(c); await c.query("COMMIT"); return value;
  } catch (error) { await c.query("ROLLBACK").catch(() => {}); throw error; } finally { await c.end(); }
}
const prepare = (over: { org?: string; lease?: string; identity?: string; phrase?: string; until?: Date } = {}) => service(async c =>
  (await c.query("SELECT app.helper_group_prepare($1,$2,$3,$4,$5,$6) AS id", [over.org ?? ORG_ID, over.lease ?? lease, channel,
    over.identity ?? identity, phraseHash(over.phrase ?? phrase), over.until ?? until()])).rows[0].id as string);

type Raw = Record<string, unknown>;
function harness() {
  const env = { LINE_PLATFORM_ENABLED: "true", CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: until().toISOString() };
  const transport = createCapturedLineTransport({ mode: "accepted" }), logs: string[] = [];
  const post = createWebhookPost({ env, transport, helper: createHelperResponder({ env, log: code => logs.push(code), urgentWaitMs: 10_000 }),
    resolveSecret: async () => ({ secret, identityPepper: pepper, destination }) });
  const send = async (events: Raw[], signature?: string) => {
    const raw = JSON.stringify({ destination, events }), before = transport.calls.length;
    const response = await post(new Request(`http://localhost/api/line/webhook?org=${ORG_ID}&channel=${channel}`, { method: "POST",
      headers: { "x-line-signature": signature ?? createHmac("sha256", secret).update(raw).digest("base64") }, body: raw }));
    return { status: response.status, replies: transport.calls.slice(before).flatMap(call => call.method === "reply" ? [JSON.stringify(call.messages)] : ["PUSH"]) };
  };
  return { send, logs };
}
const event = (type: string, body: Raw = {}, who: string | null = ron, where = group): Raw => ({ webhookEventId: `e-${++serial}`, type, timestamp: Date.now(),
  replyToken: `token-${serial}`, source: { type: "group", groupId: where, ...(who ? { userId: who } : {}) }, ...body });
const say = (text: string, who: string | null = ron, where = group) => event("message", { message: { id: `m-${serial + 1}`, type: "text", text } }, who, where);
const manager = <T,>(user: string, org: string, run: (c: Client) => Promise<T>) => tx(user, run, { orgId: org, environment: "live" } as never);
const items = async () => (await db.query("SELECT word,lease_id,taken_at IS NOT NULL taken FROM app.helper_urgent_items ORDER BY created_at")).rows;

async function join(user: string, line: string, leaseId: string) {
  const contact = (await db.query(`SELECT c.id FROM contacts c JOIN lease_parties p ON p.contact_id=c.id WHERE p.lease_id=$1 AND c.user_id=$2`, [leaseId, user])).rows[0].id;
  const id = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id`,
    [channel, providerUserHash(provider, line, pepper), user])).rows[0].id;
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1 OR line_user_id=$2", [contact, line]); // The seed has links without a login.
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,line_user_id,login_identity_id,
    identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona) VALUES($1,$2,$3,'linked',now(),true,$4,$5,now(),true,now(),'local-test','tenant')`,
  [ORG_ID, contact, channel, line, id]);
  return id as string;
}
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });
test.beforeEach(async () => {
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  for (const table of ["helper_urgent_items", "helper_group_setups"]) await db.query(`DELETE FROM app.${table}`);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('line_platform',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"helper_group_test":true}'::jsonb,contact_phone='02-2700-1234' WHERE id=$1`, [ORG_ID]);
  channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  await db.query("UPDATE line_channels SET liff_id_tenant='local-tenant' WHERE id=$1", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  const leases = (await db.query(`SELECT l.id::text id,c.user_id::text "user" FROM leases l JOIN lease_parties p ON p.lease_id=l.id AND p.role='primary'
    JOIN contacts c ON c.id=p.contact_id WHERE l.org_id=$1 AND l.status='active' AND c.user_id=ANY($2::uuid[])`, [ORG_ID, [USERS.tenant, USERS.tenant2]])).rows;
  lease = leases.find(row => row.user === USERS.tenant)!.id; otherLease = leases.find(row => row.user === USERS.tenant2)!.id;
  await db.query("UPDATE leases SET esign_status='fully_signed' WHERE id=ANY($1::uuid[])", [[lease, otherLease]]);
  identity = await join(USERS.tenant, ron, lease); otherIdentity = await join(USERS.tenant2, other, otherLease);
});

test("tables: RLS on, no direct access; gateways: service_role, and only the list and take for signed-in people", async () => {
  const tables = ["helper_group_setups", "helper_urgent_items", "helper_urgent_events"];
  for (const table of tables) {
    assert.equal((await db.query("SELECT relrowsecurity r FROM pg_class WHERE oid=$1::regclass", [`app.${table}`])).rows[0].r, true);
    for (const role of ["anon", "authenticated", "service_role"]) for (const right of ["SELECT", "INSERT", "UPDATE", "DELETE"])
      assert.equal((await db.query("SELECT has_table_privilege($1,$2,$3) p", [role, `app.${table}`, right])).rows[0].p, false, `${role} ${right} ${table}`);
  }
  const rows = (await db.query(`SELECT p.proname name,p.prosecdef definer,array_to_string(p.proconfig,',') config,has_function_privilege('anon',p.oid,'EXECUTE') anon,
    has_function_privilege('authenticated',p.oid,'EXECUTE') person,has_function_privilege('service_role',p.oid,'EXECUTE') service
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname ~ '^helper_(group|urgent|purge)'`)).rows;
  assert.ok(rows.length >= 12);
  for (const row of rows) {
    assert.equal(row.definer, true, row.name); assert.match(row.config, /search_path=pg_catalog, pg_temp/, row.name); assert.equal(row.anon, false, row.name);
    assert.equal(row.person, ["helper_urgent_list", "helper_urgent_take"].includes(row.name), row.name);
    if (["helper_group_enabled", "helper_group_lease_ok", "helper_group_tenant"].includes(row.name)) assert.equal(row.service, false, row.name);
  }
});

test("prepare refuses a wrong lease, company, person, flag or date", async () => {
  await assert.rejects(prepare({ lease: otherLease }), /helper_tenant/, "a lease whose tenant is somebody else");
  await assert.rejects(prepare({ identity: otherIdentity }), /helper_tenant/);
  await assert.rejects(prepare({ org: ORG2_ID }), /helper_lease/, "a lease of another company");
  await assert.rejects(prepare({ until: new Date(Date.now() - 1000) }), /helper_expiry/);
  await assert.rejects(prepare({ until: new Date(Date.now() + 32 * 86_400_000) }), /helper_expiry/);
  await db.query("UPDATE leases SET esign_status='sent' WHERE id=$1", [lease]);
  if (!(await db.query("SELECT app.b001s3b_lease_signed($1,$2) s", [ORG_ID, lease])).rows[0].s) await assert.rejects(prepare(), /helper_lease/, "unsigned");
  await db.query("UPDATE leases SET esign_status='fully_signed' WHERE id=$1", [lease]);
  for (const value of ["false", '"true"', "1"]) {
    await db.query(`UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('helper_group_test',$2::jsonb) WHERE id=$1`, [ORG_ID, value]);
    assert.equal(await helperGroupTestEnabledForOrg(ORG_ID), false);
    await assert.rejects(prepare(), /helper_lease/, value);
  }
});

test("join and phrase: silent until prepared; only the named LINE account, once, in one group", async () => {
  const h = harness();
  assert.deepEqual((await h.send([event("join", {}, null)])).replies, [], "nothing prepared");
  await prepare();
  assert.match((await h.send([event("join", {}, null)])).replies[0], /我是租多啦小幫手/);
  assert.deepEqual((await h.send([event("join", {}, null, group2)])).replies, [], "one greeting for one phrase, so a second group gets none");
  assert.deepEqual((await h.send([say("瓦斯味")])).replies, [], "danger before the group is linked");
  assert.deepEqual((await h.send([say(phrase, other)])).replies, [], "the right phrase from another person");
  assert.deepEqual((await h.send([say(phrase, null)])).replies, [], "no user id");
  assert.deepEqual((await h.send([say("f".repeat(24))])).replies, [], "a wrong phrase");
  const linked = say(phrase);
  assert.match((await h.send([linked])).replies[0], /此群組已完成設定/);
  assert.deepEqual((await h.send([linked])).replies, [], "the same event again");
  assert.deepEqual((await h.send([say(phrase), say(phrase, ron, group2)])).replies, [], "used, here and in another group");
  assert.deepEqual(h.logs, ["phrase_other_identity", "phrase_no_user_id", "phrase_wrong", "phrase_used", "phrase_used"]);
  const row = (await db.query("SELECT group_hash,failed_attempts FROM app.helper_group_setups WHERE used_at IS NOT NULL")).rows;
  assert.deepEqual(row, [{ group_hash: groupHash(provider, group, pepper), failed_attempts: 1 }]);
  assert.deepEqual((await h.send([event("join", {}, null, group2)])).replies, [], "no phrase waits any more");
  const forged = await h.send([say("瓦斯味")], Buffer.alloc(32).toString("base64"));
  assert.deepEqual(forged, { status: 401, replies: [] });
});

test("phrase guessing stops after five tries, and other people cannot use the tries up", async () => {
  await prepare();
  const h = harness();
  for (let i = 0; i < 8; i++) await h.send([say(randomBytes(12).toString("hex"), other)]);
  for (let i = 0; i < 5; i++) await h.send([say(randomBytes(12).toString("hex"))]);
  assert.deepEqual((await h.send([say(phrase)])).replies, []);
  assert.equal(h.logs.at(-1), "phrase_locked");
  await prepare({ phrase: "f0123456789abcdef0123456" });
  assert.match((await h.send([say("f0123456789abcdef0123456")])).replies[0], /此群組已完成設定/, "a new phrase replaces the locked one");
});

test("one group in total: no second link, no second phrase, no greeting, whatever the company, lease or person", async () => {
  const h = harness(), linked = async () => (await db.query("SELECT count(*)::int n FROM app.helper_group_setups WHERE used_at IS NOT NULL AND ended_at IS NULL")).rows[0].n;
  const theirPhrase = "f0123456789abcdef0123456", mine = "c0123456789abcdef0123456", late = "b0123456789abcdef0123456", theirs = { lease: otherLease, identity: otherIdentity, phrase: theirPhrase };
  await prepare(); await prepare(theirs); await prepare({ phrase: mine });
  assert.equal((await db.query("SELECT count(*)::int n FROM app.helper_group_setups WHERE used_at IS NULL AND ended_at IS NULL")).rows[0].n, 1, "a newer phrase replaces the waiting one, whoever it was for");
  // While the phrase waits: LINE does not say who added the helper, so the first group it joins gets the two sentences, but is not linked.
  assert.match((await h.send([event("join", {}, null, group2)])).replies[0], /我是租多啦小幫手/);
  assert.deepEqual((await h.send([say("大家好", ron, group2), say("瓦斯味", ron, group2), say(theirPhrase, other, group2), say(mine, other, group2)])).replies, []);
  assert.equal(await linked(), 0, "joining and talking link nothing");
  assert.match((await h.send([say(mine)])).replies[0], /此群組已完成設定/);
  await assert.rejects(prepare(theirs), /helper_live/); await assert.rejects(prepare(), /helper_live/);
  assert.deepEqual((await h.send([event("join", {}, null, group2)])).replies, []);
  // The table itself refuses, not only the gateways.
  const second = `INSERT INTO app.helper_group_setups(org_id,lease_id,line_channel_id,line_identity_id,phrase_hash,expires_at,used_at,group_hash)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day',$6,$7)`;
  await assert.rejects(db.query(second, [ORG_ID, otherLease, channel, otherIdentity, phraseHash(theirPhrase + "00"), new Date(), groupHash(provider, group2, pepper)]), /helper_group_setups_live/);
  // Even a phrase that waited next to a linked group (never through the gateway) cannot be used.
  await db.query(second, [ORG_ID, otherLease, channel, otherIdentity, phraseHash(late), null, null]);
  assert.deepEqual((await h.send([event("join", {}, null, group2), say(late, other, group2)])).replies, []);
  assert.equal(h.logs.at(-1), "phrase_already_linked"); assert.equal(await linked(), 1);
  // Only after the helper left the group, or the link ran out, can another be prepared.
  await h.send([event("leave", {}, null)]); assert.equal(await linked(), 0);
  await prepare({ phrase: "e0123456789abcdef0123456" }); await h.send([say("e0123456789abcdef0123456")]); assert.equal(await linked(), 1);
  await db.query("UPDATE app.helper_group_setups SET created_at=now()-interval '3 days',expires_at=now()-interval '1 second' WHERE used_at IS NOT NULL AND ended_at IS NULL");
  await prepare({ ...theirs, phrase: "d0123456789abcdef0123456" });
  assert.match((await h.send([say("d0123456789abcdef0123456", other, group2)])).replies[0], /此群組已完成設定/);
  assert.equal(await linked(), 1);
});

test("two phrases prepared at once: one waits, no error a person cannot read", async () => {
  await Promise.all([prepare(), prepare({ lease: otherLease, identity: otherIdentity, phrase: "f0123456789abcdef0123456" })]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.helper_group_setups WHERE used_at IS NULL AND ended_at IS NULL")).rows[0].n, 1);
});

test("two groups at once: one wins", async () => {
  await prepare();
  const h = harness();
  const both = await Promise.all([h.send([say(phrase)]), h.send([say(phrase, ron, group2)])]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.helper_group_setups WHERE used_at IS NOT NULL")).rows[0].n, 1);
  assert.deepEqual(both.map(b => b.status), [200, 200]);
});

test("danger: one item however often it arrives, for everyone, and silence once anything is off", async () => {
  await prepare();
  const h = harness(); await h.send([say(phrase)]);
  const gas = say("廚房有瓦斯味", other);
  const first = await h.send([gas]);
  assert.match(first.replies[0], /急件已建立，等待管理方接手。/); assert.doesNotMatch(first.replies[0], /119|02-2700-1234/); // Spec-Change: PLT-65-AC1, amended 2026-12-23
  assert.deepEqual((await h.send([gas])).replies, []);
  await Promise.all([h.send([say("還是有瓦斯味", null)]), h.send([say("瓦斯")])]);
  assert.deepEqual(await items(), [{ word: "瓦斯", lease_id: lease, taken: false }]);
  await h.send([say("有人受傷")]);
  assert.equal((await items()).length, 2);
  assert.equal((await db.query("SELECT count(*)::int n FROM notifications WHERE created_at>now()-interval '1 minute' AND payload::text LIKE '%helper%'")).rows[0].n, 0, "nobody is written to");
  for (const [off, on] of [
    [`UPDATE organizations SET feature_flags=feature_flags-'helper_group_test' WHERE id='${ORG_ID}'`, `UPDATE organizations SET feature_flags=feature_flags||'{"helper_group_test":true}'::jsonb WHERE id='${ORG_ID}'`],
    [`UPDATE app.helper_group_setups SET created_at=now()-interval '3 days',expires_at=now()-interval '1 second'`, `UPDATE app.helper_group_setups SET expires_at=now()+interval '1 day'`],
  ]) {
    await db.query(off); assert.deepEqual((await h.send([say("瓦斯味")])).replies, []); await db.query(on);
  }
  assert.match((await h.send([say("瓦斯味")])).replies[0], /急件已建立/);
  await h.send([event("leave", {}, null)]);
  assert.deepEqual((await h.send([say("瓦斯味")])).replies, [], "removed from the group");
});

test("one delivery with the phrase, talk and danger: every message is answered once, danger as soon as the group is linked", async () => {
  await prepare();
  const h = harness(), first = (await h.send([say(phrase), say("瓦斯味")])).replies;
  assert.equal(first.length, 2); assert.match(first[0], /此群組已完成設定/); assert.match(first[1], /急件已建立/);
  const next = (await h.send([say("大家好"), say("@租多啦小幫手"), say("有人受傷", other)])).replies;
  assert.match(next[0], /急件已建立/, "before the message that came first");
  assert.equal(next.filter(reply => reply.includes("急件")).length, 1);
});

test("managers of this company see and take an item once; nobody else can", async () => {
  await prepare();
  const h = harness(); await h.send([say(phrase)]); await h.send([say("淹水了")]);
  const list = async (user: string, org = ORG_ID) => manager(user, org, async c => (await c.query("SELECT app.helper_urgent_list($1) v", [ORG_ID])).rows[0].v);
  const [item] = await list(USERS.admin);
  assert.deepEqual([item.leaseId, item.word, item.taken], [lease, "淹水", false]);
  assert.deepEqual(Object.keys(item).sort(), ["id", "leaseId", "place", "since", "taken", "word"], "no name, no message");
  for (const [user, org] of [[USERS.tenant, ORG_ID], [USERS.admin, ORG2_ID]] as const) await assert.rejects(list(user, org));
  const take = (user: string, id = item.id) => manager(user, ORG_ID, async c => (await c.query("SELECT app.helper_urgent_take($1,$2) v", [ORG_ID, id])).rows[0].v);
  await assert.rejects(take(USERS.tenant));
  assert.equal(await take(USERS.admin, randomUUID()), "missing");
  assert.deepEqual((await Promise.all([take(USERS.admin), take(USERS.admin)])).sort(), ["already", "taken"]);
  assert.equal((await list(USERS.admin))[0].taken, true);
  await h.send([say("又淹水了")]);
  assert.deepEqual((await items()).map(row => row.taken), [true, false], "after a take-over a new report is a new item");
  assert.equal((await db.query("SELECT count(*)::int n FROM audit_log WHERE event_type='helper_urgent_taken'")).rows[0].n, 1);
});

test("purge removes old links and replay keys, never an urgent item", async () => {
  await prepare();
  const h = harness(); await h.send([say(phrase)]); await h.send([say("淹水了")]);
  await db.query("UPDATE app.helper_group_setups SET created_at=now()-interval '20 days',expires_at=now()-interval '8 days'");
  await db.query("UPDATE app.helper_urgent_events SET created_at=now()-interval '32 days'");
  assert.equal(await service(async c => (await c.query("SELECT app.helper_purge() n")).rows[0].n), 2);
  assert.equal((await items()).length, 1);
});

test("PLT-65-AC1 the database takes every word the helper can save and no other, and its migration refuses an unexpected list", async () => {
  await prepare();
  const h = harness(); await h.send([say(phrase)]);
  for (const word of DANGER_WORDS) assert.equal(await service(async c => (await c.query("SELECT app.helper_urgent_save($1,$2,$3,$4) v",
    [channel, (await db.query("SELECT group_hash h FROM app.helper_group_setups")).rows[0].h, randomBytes(32).toString("hex"), word])).rows[0].v), true, word);
  assert.deepEqual((await items()).map(row => row.word).sort(), [...DANGER_WORDS].sort());
  for (const [text, word] of [["家裡淹水了", "淹水"], ["有人困在電梯裡", "受困"], ["好像食物中毒", "中毒"], ["天花板掉下來", "掉落危險"]]) {
    await db.query("DELETE FROM app.helper_urgent_items"); assert.match((await h.send([say(text)])).replies[0], /急件已建立/, text);
    assert.deepEqual((await items()).map(row => row.word), [word]);
  }
  await assert.rejects(db.query("UPDATE app.helper_urgent_items SET word='掉落'"), /helper_urgent_items_word_check/);
  const read = async () => (await db.query("SELECT pg_get_constraintdef(oid) d FROM pg_constraint WHERE conname='helper_urgent_items_word_check'")).rows, before = await read();
  await assert.rejects(db.query(readFileSync("supabase/migrations/20261231235710_helper_urgent_words.sql", "utf8")), /the list is not the one of/);
  await db.query("ROLLBACK"); assert.deepEqual(await read(), before);
});

test("LINE's event log and danger records go after 90 days: what is counted is what is deleted, at 89, 90 and 91 days", async () => {
  await prepare();
  const h = harness(); await h.send([say(phrase)]); await h.send([say("淹水了")]);
  const expire = (limit: number, role = "service_role") => role === "service_role"
    ? service(async c => (await c.query("SELECT app.line_records_expire($1) v", [limit])).rows[0].v) : manager(USERS.admin, ORG_ID, c => c.query("SELECT app.line_records_expire($1)", [limit]));
  await assert.rejects(expire(0, "manager"), /forbidden/); await assert.rejects(expire(1001)); await assert.rejects(expire(-1));
  const none = { events: 0, dangers: 0, reports: 0 }, one = { events: 1, dangers: 1, reports: 1 }, two = { events: 2, dangers: 2, reports: 2 };
  assert.deepEqual(await expire(500), { due: none, gone: none }, "nothing of today");
  await db.query("DELETE FROM app.b033_webhook_events"); await db.query("DELETE FROM app.helper_urgent_items");
  const [setup] = (await db.query("SELECT id FROM app.helper_group_setups")).rows, tickets = (await db.query("SELECT count(*)::int n FROM maintenance_tickets")).rows[0].n;
  // Each danger is a year old and was last reported 89, 90 or 91 days ago. One was taken over, the others were not.
  for (const [age, word] of [[89, "漏水"], [90, "瓦斯"], [91, "觸電"]] as const) {
    await db.query("INSERT INTO app.b033_webhook_events(line_channel_id,webhook_event_id,event_type,event_ts,received_at) VALUES($1,$2,'message',now(),now()-$3*interval '1 day')", [channel, `old-${age}`, age]);
    const item = (await db.query(`INSERT INTO app.helper_urgent_items(org_id,lease_id,setup_id,word,created_at,last_reported_at,taken_at,taken_by)
      VALUES($1,$2,$3,$4,now()-interval '1 year',now()-$5*interval '1 day',CASE WHEN $5=91 THEN now() END,CASE WHEN $5=91 THEN $6::uuid END) RETURNING id`, [ORG_ID, lease, setup.id, word, age, USERS.admin])).rows[0].id;
    await db.query("INSERT INTO app.helper_urgent_events(line_channel_id,event_hash,item_id,created_at) VALUES($1,$2,$3,now()-$4*interval '1 day')", [channel, String(age).repeat(32), item, age]);
  }
  const audit = async () => (await db.query("SELECT count(*)::int n FROM audit_log")).rows[0].n, before = await audit();
  const left = async () => ({
    events: (await db.query("SELECT webhook_event_id v FROM app.b033_webhook_events ORDER BY received_at DESC")).rows.map(row => row.v),
    dangers: (await db.query("SELECT word v FROM app.helper_urgent_items ORDER BY last_reported_at DESC")).rows.map(row => row.v),
    reports: (await db.query("SELECT left(event_hash,2) v FROM app.helper_urgent_events ORDER BY created_at DESC")).rows.map(row => row.v) });
  assert.deepEqual(await expire(0), { due: two, gone: none });
  assert.deepEqual(await left(), { events: ["old-89", "old-90", "old-91"], dangers: ["漏水", "瓦斯", "觸電"], reports: ["89", "90", "91"] }, "counting deletes nothing");
  assert.deepEqual(await expire(1), { due: two, gone: one }, "a small batch, the oldest first");
  assert.deepEqual((await left()).dangers, ["漏水", "瓦斯"]);
  assert.deepEqual(await expire(500), { due: one, gone: one });
  assert.deepEqual(await left(), { events: ["old-89"], dangers: ["漏水"], reports: ["89"] });
  assert.deepEqual(await expire(500), { due: none, gone: none });
  // The old report of a danger that is still being reported goes; the danger stays.
  await db.query("UPDATE app.helper_urgent_events SET created_at=now()-interval '90 days'");
  assert.deepEqual((await expire(500)).gone, { events: 0, dangers: 0, reports: 1 });
  assert.deepEqual((await left()).dangers, ["漏水"]);
  assert.equal(await audit(), before, "the audit log is not touched");
  assert.deepEqual([(await db.query("SELECT count(*)::int n FROM maintenance_tickets")).rows[0].n, (await db.query("SELECT count(*)::int n FROM app.helper_group_setups")).rows[0].n], [tickets, 1]);
});

test("the nightly job deletes nothing at 91 days without its setting, and counts right; with it, the rows go", async () => {
  await prepare();
  const h = harness(); await h.send([say(phrase)]); await h.send([say("淹水了")]);
  await db.query("DELETE FROM app.b033_webhook_events");
  await db.query("INSERT INTO app.b033_webhook_events(line_channel_id,webhook_event_id,event_type,event_ts,received_at) VALUES($1,'old','message',now(),now()-interval '91 days')", [channel]);
  await db.query("UPDATE app.helper_urgent_items SET last_reported_at=now()-interval '91 days'");
  await db.query("UPDATE app.helper_urgent_events SET created_at=now()-interval '91 days'");
  const night = async (env: Record<string, string>) => {
    const logs: string[] = [], { info } = console; console.info = (...parts: unknown[]) => { logs.push(parts.join(" ")); };
    try { await expireLineRecords(env); } finally { console.info = info; }
    return { logs, left: (await db.query("SELECT (SELECT count(*) FROM app.b033_webhook_events)::int e,(SELECT count(*) FROM app.helper_urgent_items)::int d,(SELECT count(*) FROM app.helper_urgent_events)::int r")).rows[0] };
  };
  const one = '{"events":1,"dangers":1,"reports":1}';
  assert.deepEqual(await night({ CONDOLA_ENV: "production" }), { logs: [`line_records_90_days {"due":${one},"deleting":false}`], left: { e: 1, d: 1, r: 1 } });
  assert.deepEqual(await night({ CONDOLA_ENV: "production", LINE_RECORDS_DELETE: "true" }), { logs: [`line_records_90_days {"due":${one},"gone":${one}}`], left: { e: 0, d: 0, r: 0 } });
});

test("a danger reported again while the 90-day clean-up runs stays", async () => {
  await prepare();
  const h = harness(); await h.send([say(phrase)]); await h.send([say("淹水了")]);
  const old = () => db.query("UPDATE app.helper_urgent_items SET last_reported_at=now()-interval '91 days'");
  const gone = () => service(async c => (await c.query("SELECT app.line_records_expire(500) v")).rows[0].v.gone.dangers);
  await old();
  // The new report has written its row but not committed yet: the clean-up passes it by, without waiting.
  await db.query("BEGIN"); await db.query("UPDATE app.helper_urgent_items SET last_reported_at=now()");
  try { assert.equal(await gone(), 0); } finally { await db.query("COMMIT"); }
  assert.equal(await gone(), 0); assert.equal((await items()).length, 1);
  await old(); assert.equal(await gone(), 1);
  await h.send([say("又淹水了")]); assert.deepEqual((await items()).map(row => row.taken), [false], "a later report is a new danger");
});
