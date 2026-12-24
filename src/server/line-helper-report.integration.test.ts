// PLT-60-AC5…AC8, PLT-62-AC1, PLT-69 (staging test 2026-12-22): the AI notice, drafts and the one repair, through the real
// gateways and the real signed webhook. A made-up reader stands in for AI; the transport is a local capture. All ids are made up.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { tx } from "./db";
import { sendHelperSheet } from "./helper-sheet";
import { createTicket } from "./domain";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, USERS } from "./ids";
import { HELPER_NOTICE_VERSION } from "./line/helper/config";
import { NO_FIELDS, type ExtractRepair } from "./line/helper/extract";
import { groupHash, newHandle, phraseHash } from "./line/helper/hashes";
import { createHelperResponder } from "./line/helper/respond";
import { createCapturedLineTransport } from "./line/transport";
import { createWebhookPost, providerUserHash } from "./line/webhook";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const secret = "local-test-secret", pepper = "local-test-pepper", destination = "U" + "f".repeat(32), provider = "provider-demo";
const ron = "U" + "a".repeat(32), other = "U" + "b".repeat(32), mate = "U" + "c".repeat(32), stranger = "U" + "d".repeat(32), group = "C" + "1".repeat(32), group2 = "C" + "2".repeat(32);
const phrase = "0123456789abcdef01234567", words = "房間冷氣從昨天就不冷了，週末在家";
const until = () => new Date(Date.now() + 7 * 86_400_000);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, channel: string, lease: string, otherLease: string, theirs: string, serial = 0;

async function service<T>(run: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query("BEGIN"); await asApiRole(c, "service_role");
    const value = await run(c); await c.query("COMMIT"); return value;
  } catch (error) { await c.query("ROLLBACK").catch(() => {}); throw error; } finally { await c.end(); }
}
type Raw = Record<string, unknown>;
const reader: ExtractRepair = async (_text, { question }) => ({ status: "ok", fields: question === "none"
  ? { item: "冷氣", symptom: "不冷", started: "昨天開始", slots: ["weekend"] } : NO_FIELDS });
function harness(extract: ExtractRepair = reader, mode: "accepted" | "failed" | "timeout" = "accepted") {
  const env = { LINE_PLATFORM_ENABLED: "true", CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: until().toISOString() };
  const transport = createCapturedLineTransport({ mode });
  const post = createWebhookPost({ env, transport, helper: createHelperResponder({ env, extract, log: () => {} }),
    resolveSecret: async () => ({ secret, identityPepper: pepper, destination }) });
  return async (...events: Raw[]) => {
    const raw = JSON.stringify({ destination, events }), before = transport.calls.length;
    const response = await post(new Request(`http://localhost/api/line/webhook?org=${ORG_ID}&channel=${channel}`, { method: "POST",
      headers: { "x-line-signature": createHmac("sha256", secret).update(raw).digest("base64") }, body: raw }));
    assert.equal(response.status, 200);
    return transport.calls.slice(before).map(call => call.method === "reply" ? JSON.stringify(call.messages) : assert.fail("push")).join("");
  };
}
const event = (type: string, body: Raw, who: string | null = ron, where = group): Raw => ({ webhookEventId: `r-${++serial}`, type, timestamp: Date.now(),
  replyToken: `token-${serial}`, source: { type: "group", groupId: where, ...(who ? { userId: who } : {}) }, ...body });
const say = (text: string, who: string | null = ron, where = group, id = `m-${serial + 1}`) => event("message", { message: { id, type: "text", text } }, who, where);
const tap = (data: string, who: string | null = ron, where = group) => event("postback", { postback: { data } }, who, where);
type Shown = { contents?: { footer?: { contents: { action: { label: string; text?: string } }[] } } }[];
/** What a tap on this button posts. */
const button = (reply: string, label: string) => (reply ? JSON.parse(reply) as Shown : []).flatMap(one => one.contents?.footer?.contents ?? [])
  .find(one => one.action.label === label)?.action.text ?? assert.fail(`no button ${label}: ${reply}`);
const sendIn = (reply: string) => button(reply, "送出報修");
/** The 「確認」 button of a card made by the app version before this one, for the draft that is open now. */
async function oldCard() {
  const { data, hash } = newHandle();
  assert.equal((await db.query("INSERT INTO app.helper_draft_handles(handle_hash,draft_id,version) SELECT $1,id,version FROM app.helper_drafts WHERE closed_at IS NULL", [hash])).rowCount, 1);
  return data;
}
const person = <T,>(user: string, run: (c: Client) => Promise<T>, org = ORG_ID) => tx(user, run, { orgId: org, environment: "live" } as never);
/** The choice of the version before 2026-12-23. The app no longer offers it and signed-in people may not call it, so the tests' own role does; its rows stay. */
const OLD_CONSENT = "plt69-2026-12-19";
const choose = (choice: "ai" | "manual", user: string = USERS.tenant, org = ORG_ID) =>
  person(user, async c => (await c.query("RESET ROLE"), await c.query("SELECT app.helper_consent_set($1,$2,$3) v", [org, choice, OLD_CONSENT])).rows[0].v as boolean, org);
const count = async (table: string, where = "true") => (await db.query(`SELECT count(*)::int n FROM ${table} WHERE ${where}`)).rows[0].n as number;
const made = () => count("maintenance_tickets", "description LIKE '%小幫手整理%'");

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
/** A second tenant of the lease, with their own LINE account. */
async function roommate(line = mate, of = lease) {
  const contact = (await db.query(`INSERT INTO contacts(org_id,user_id,display_name,is_tenant) VALUES($1,$2,'室友',true) RETURNING id`, [ORG_ID, USERS.coastAdmin])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, of, contact]);
  await join(USERS.coastAdmin, line, of);
}
const prepare = (leaseId: string, identity: string, value: string) =>
  service(c => c.query("SELECT app.helper_group_prepare($1,$2,$3,$4,$5,$6)", [ORG_ID, leaseId, channel, identity, phraseHash(value), until()]));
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
  for (const table of ["helper_consents", "helper_urgent_items", "helper_group_setups"]) await db.query(`DELETE FROM app.${table}`);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('line_platform',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"helper_group_test":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  await db.query("UPDATE line_channels SET liff_id_tenant='1234567890-local' WHERE id=$1", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  const leases = (await db.query(`SELECT l.id::text id,c.user_id::text "user" FROM leases l JOIN lease_parties p ON p.lease_id=l.id AND p.role='primary'
    JOIN contacts c ON c.id=p.contact_id WHERE l.org_id=$1 AND l.status='active' AND c.user_id=ANY($2::uuid[])`, [ORG_ID, [USERS.tenant, USERS.tenant2]])).rows;
  lease = leases.find(row => row.user === USERS.tenant)!.id; otherLease = leases.find(row => row.user === USERS.tenant2)!.id;
  await db.query("UPDATE leases SET esign_status='fully_signed' WHERE id=ANY($1::uuid[])", [[lease, otherLease]]);
  const mine = await join(USERS.tenant, ron, lease); theirs = await join(USERS.tenant2, other, otherLease);
  await prepare(lease, mine, phrase);
  assert.match(await harness()(say(phrase)), /此群組已完成設定/); await settle();
});

test("tables: RLS on, no direct access; only the tenant's own four gateways are open to a signed-in person", async () => {
  for (const table of ["helper_consents", "helper_drafts", "helper_draft_sources", "helper_draft_handles", "helper_draft_cards", "helper_quiet", "helper_gone_messages"]) {
    assert.equal((await db.query("SELECT relrowsecurity r FROM pg_class WHERE oid=$1::regclass", [`app.${table}`])).rows[0].r, true);
    for (const role of ["anon", "authenticated", "service_role"]) for (const right of ["SELECT", "INSERT", "UPDATE", "DELETE"])
      assert.equal((await db.query("SELECT has_table_privilege($1,$2,$3) p", [role, `app.${table}`, right])).rows[0].p, false, `${role} ${right} ${table}`);
  }
  const open = (await db.query(`SELECT p.proname name FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'helper\\_%'
    AND has_function_privilege('authenticated',p.oid,'EXECUTE') ORDER BY 1`)).rows.map(row => row.name);
  assert.deepEqual(open, ["helper_consent_read", "helper_form_read", "helper_form_sent", "helper_sheet_read", "helper_sheet_ticket", "helper_urgent_list", "helper_urgent_take"]);
  assert.equal(await count("pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace", "n.nspname='app' AND p.proname LIKE 'helper\\_%' AND (has_function_privilege('anon',p.oid,'EXECUTE') OR NOT p.prosecdef)"), 0);
});

const told = async () => (await db.query(`SELECT ai_told_version version,ai_told_at at FROM app.helper_group_setups
  WHERE ended_at IS NULL`)).rows[0] as { version: string | null; at: Date | null };
/** The notice was a minute ago: what is said now is clearly later. */
const settle = () => db.query("UPDATE app.helper_group_setups SET ai_told_at=ai_told_at-interval '1 minute'");
const forget = () => db.query("UPDATE app.helper_group_setups SET ai_told_version=NULL,ai_told_at=NULL");

test("PLT-69 told, not asked: linking told the group, so a tenant who never chose anything is answered", async () => {
  assert.deepEqual([(await told()).version, await count("app.helper_consents")], [HELPER_NOTICE_VERSION, 0]);
  assert.equal(await count("audit_log", "event_type='helper_group_ai_told'"), 1);
  assert.match(await harness()(say(words)), /要為你建立此筆報修嗎？/);
});

test("PLT-69 a group from before the notice is told first; nothing is kept or read until LINE took the notice, nor what was sent before it", async () => {
  await forget();
  const never: ExtractRepair = async () => assert.fail("read before the group was told");
  const early = say(words);
  for (const mode of ["failed", "timeout"] as const) {
    await harness(never, mode)(say(words));
    assert.equal((await told()).at, null, `${mode}: LINE did not take the notice`);
  }
  assert.match(await harness(never)(say(words)), /外部 AI 服務整理，資料可能傳到美國.*要建立報修嗎？/);
  assert.equal((await told()).version, HELPER_NOTICE_VERSION);
  assert.doesNotMatch(await harness(never)(early), /外部 AI/, "sent before the notice, delivered after it: not read, and not told twice");
  assert.deepEqual([await count("app.helper_drafts"), await count("app.helper_draft_sources")], [0, 0]);
  await settle(); const at = (await told()).at, reply = await harness()(say(words));
  assert.match(reply, /要為你建立此筆報修嗎？/); assert.doesNotMatch(reply, /外部 AI/);
  assert.deepEqual((await told()).at, at, "the first time counts");
});

/** The notice, a choice and a message at fixed times: what the helper does with the words. */
const hourAgo = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000, minute = (n: number) => new Date(hourAgo + n * 60_000);
const noticeAt = (at: Date) => db.query("UPDATE app.helper_group_setups SET ai_told_at=$1", [at]);
const chose = (choice: "ai" | "manual", at: Date, version = OLD_CONSENT) =>
  db.query("INSERT INTO app.helper_consents(org_id,user_id,choice,version,created_at) VALUES($1,$2,$3,$4,$5)", [ORG_ID, USERS.tenant, choice, version, at]);
async function wasRead(at: Date, text = words) {
  let read = false;
  const reply = await harness(async (value, asked) => { read = true; return reader(value, asked); })({ ...say(text), timestamp: at.getTime() });
  const kept = await count("app.helper_draft_sources");
  await db.query("DELETE FROM app.helper_drafts"); await db.query("DELETE FROM app.helper_quiet");
  assert.equal(kept > 0, read, "words are kept only when they are read"); return { read, reply };
}
const after = (at: Date, ms: number) => new Date(at.getTime() + ms);

test("PLT-69 a message is read when it is at least 2 seconds later than the notice, and than the person's newest yes", async () => {
  const notice = minute(0), yes = minute(10), times: [number, boolean][] = [[-60_000, false], [-1, false], [0, false], [1_900, false], [1_999, false], [2_000, true], [2_100, true]];
  await noticeAt(notice);
  for (const [ms, read] of times) assert.equal((await wasRead(after(notice, ms))).read, read, `${ms} ms after the notice`);
  await chose("ai", yes);
  for (const [ms, read] of times) assert.equal((await wasRead(after(yes, ms))).read, read, `${ms} ms after the yes`);
  await noticeAt(minute(20));
  for (const [ms, read] of times) assert.equal((await wasRead(after(minute(20), ms))).read, read, `${ms} ms after a notice that came after the yes`);
});

test("PLT-69 a yes at a whole millisecond, and a message in that same millisecond: not read", async () => {
  await noticeAt(minute(0)); await chose("ai", after(minute(10), 345));
  assert.equal(await count("app.helper_consents", "created_at=date_trunc('milliseconds',created_at)"), 1);
  assert.equal((await wasRead(after(minute(10), 345))).read, false);
});

test("PLT-69 told, no, a message, yes: what was written during the no is never read, also when LINE delivers it late or again", async () => {
  await noticeAt(minute(0)); await chose("manual", minute(4));
  const during = { ...say(words), timestamp: minute(5).getTime() }, never = harness(async () => assert.fail("read"));
  assert.match(await never(during), /要建立報修嗎？/, "during the no: the form");
  await chose("ai", minute(10));
  assert.doesNotMatch(await never({ ...during, deliveryContext: { isRedelivery: true } }), /要為你建立此筆報修嗎？/, "the same event again");
  assert.equal((await wasRead(minute(5))).read, false, "delivered for the first time after the yes");
  assert.equal(await count("app.helper_draft_sources"), 0);
  assert.equal((await wasRead(minute(11))).read, true, "written after the yes");
  await chose("manual", minute(12)); await noticeAt(minute(15));
  assert.equal((await wasRead(minute(20))).read, false, "the newest choice is no, whatever the notice says");
  await chose("ai", minute(25), HELPER_NOTICE_VERSION);
  assert.deepEqual([(await wasRead(minute(11))).read, (await wasRead(minute(20))).read, (await wasRead(minute(26))).read], [false, false, true], "yes, no, yes: the newest yes counts");
});

test("PLT-69 inside the 2 seconds: a repair sentence gets the form, never silence; danger, a button and its typed words are not held back", async () => {
  const at = Date.now(), soon = after(new Date(at), 1_000); await noticeAt(new Date(at));
  const { read, reply } = await wasRead(soon); assert.equal(read, false); assert.match(reply, /要建立報修嗎？/);
  // A word that only the AI can judge gets what it gets from somebody who has not agreed: nothing, because nobody can tell yet that it is a repair.
  assert.deepEqual(await wasRead(soon, "門把鬆了"), { read: false, reply: "" });
  assert.match((await wasRead(soon, "廚房有瓦斯味")).reply, /急件已建立/);
  for (const press of ["button", "typed"]) {
    await noticeAt(minute(0)); const send = harness(), card = await send(say(words)), text = press === "button" ? sendIn(card) : "送出報修";
    await noticeAt(new Date()); assert.match(await send({ ...say(text), timestamp: Date.now() + 1_000 }), /報修已送出/, press);
  }
});

test("PLT-69 a time typed with the button's words is read without AI, so a new notice does not hold it back; other words wait", async () => {
  const send = harness(noTime); await send(say("冷氣不冷")); await noticeAt(new Date());
  const never = harness(async () => assert.fail("read inside the 2 seconds")), soon = Date.now() + 1_000;
  assert.equal(await never({ ...say("下班後都可以"), timestamp: soon }), "", "read, it would end in the form"); assert.equal(await count("app.helper_drafts", "closed_at IS NULL AND state='ask_time'"), 1);
  assert.match(await never({ ...say("週末"), timestamp: soon }), /要為你建立此筆報修嗎？/);
});

test("PLT-69 only the tests' own role may still record a choice", async () => {
  let code = ""; // The error itself, before the app turns it into a sentence.
  await person(USERS.tenant, c => c.query("SELECT app.helper_consent_set($1,'ai',$2)", [ORG_ID, OLD_CONSENT]).catch(error => { code = error.code; })).catch(() => {});
  assert.equal(code, "42501");
  assert.equal(await count("app.helper_consents"), 0);
});

test("PLT-69 words never outlive a day in a silent group: each run ends what could be a day old before the next one, and leaves a fresh draft", async () => {
  const send = harness(), expire = () => service(async c => (await c.query("SELECT app.helper_words_expire() n")).rows[0].n as number);
  const old = sendIn(await send(say(words)));
  const age = (interval: string) => db.query(`UPDATE app.helper_drafts SET created_at=now()-interval '${interval}',expires_at=now()-interval '${interval}'+interval '24 hours' WHERE closed_at IS NULL`);
  await age("5 hours 20 minutes");
  assert.deepEqual([await expire(), await count("app.helper_draft_sources")], [0, 1]);
  await age("5 hours 31 minutes");
  assert.deepEqual([await expire(), await count("app.helper_draft_sources")], [1, 0]);
  assert.equal(await count("app.helper_drafts", "state='expired' AND item IS NULL AND symptom IS NULL AND started IS NULL AND slots='{}'"), 1);
  assert.match(await send(say(old)), /這張卡片已失效，請再說一次哪裡壞了。/);
  assert.equal(await made(), 0);
  assert.match(await send(say(words)), /要為你建立此筆報修嗎？/, "saying it again starts a new one");
  // The two runs are 6 and 18 hours apart: what a run leaves is younger than a day at the next one.
  const custom = readFileSync("custom-worker.mjs", "utf8"), config = readFileSync("wrangler.jsonc", "utf8");
  assert.match(custom, /REMINDER_CRON\)[\s\S]*\/api\/cron\/reminders/); assert.match(config, /"crons": \["0 1 \* \* \*", "0 19 \* \* \*"[,\]]/);
});

test("PLT-69 an edit keeps the day of the words before it", async () => {
  const send = harness(), first = say(words);
  await send(first);
  await db.query("UPDATE app.helper_drafts SET created_at=now()-interval '5 hours',expires_at=now()+interval '19 hours' WHERE closed_at IS NULL");
  const { id } = first.message as { id: string };
  assert.match(await send(event("messageEdited", { message: { id, type: "text", text: "冷氣很吵也不冷" } })), /要為你建立此筆報修嗎？/);
  assert.equal(await count("app.helper_drafts", "closed_at IS NULL AND created_at<now()-interval '4 hours 59 minutes' AND expires_at=created_at+interval '24 hours'"), 1);
});

test("PLT-69 the joining message and an older notice do not count as told; the reply to the phrase does", async () => {
  await db.query("UPDATE app.helper_group_setups SET ai_told_version='older'");
  assert.match(await harness(async () => assert.fail("read before the group was told"))(say(words)), /外部 AI/);
  const send = harness();
  await send(event("leave", {}, null));
  await prepare(otherLease, theirs, "f0123456789abcdef0123456");
  assert.match(await send(event("join", {}, null, group2)), /外部 AI/);
  assert.equal((await told()).at, null, "the tenant may join the group after the helper");
  assert.match(await send(say("f0123456789abcdef0123456", other, group2)), /此群組已完成設定.*外部 AI/);
  assert.equal((await told()).version, HELPER_NOTICE_VERSION);
});

test("PLT-69 an edit that may not be read ends the draft made from the words before it", async () => {
  const send = harness(), first = say(words);
  await send(first); await forget();
  const id = (first.message as { id: string }).id;
  assert.equal(await harness(async () => assert.fail("read before the group was told"))(event("messageEdited", { message: { id, type: "text", text: "冷氣很吵" } })), "");
  assert.deepEqual([await count("app.helper_drafts", "closed_at IS NULL"), await count("app.helper_draft_sources")], [0, 0]);
});

test("PLT-69 an earlier 「改用自行填寫」 is still respected: the form, never the words; and the app version before this one keeps working by consent", async () => {
  assert.equal(await choose("manual"), true);
  const reply = await harness(async () => assert.fail("read after 「改用自行填寫」"))(say(words));
  assert.match(reply, /要建立報修嗎？/); assert.doesNotMatch(reply, /外部 AI/);
  await forget();
  const later = () => new Date(Date.now() + 60_000); // Clearly after the choice, without waiting.
  const turn = (version: string, at = later()) => service(async c => (await c.query("SELECT app.helper_turn($1,$2,$3,$4,$5,$6) v",
    [channel, groupHash(provider, group, pepper), providerUserHash(provider, ron, pepper), "a".repeat(64), version, at])).rows[0].v as Record<string, unknown>);
  // The calls of the Worker that is live while this migration goes in: its own consent version, and 'agreed'.
  const begin = (message: string) => service(async c => (await c.query("SELECT app.helper_draft_begin($1,$2,$3,$4,$5,$6,$7,$8) v",
    [channel, groupHash(provider, group, pepper), providerUserHash(provider, ron, pepper), message.repeat(64), words, OLD_CONSENT, later(), false])).rows[0].v as { text: string } | null);
  assert.equal((await turn(OLD_CONSENT)).agreed, false);
  assert.equal(await begin("b"), null);
  assert.equal(await choose("ai"), true);
  const said = (await db.query("SELECT max(created_at) at FROM app.helper_consents")).rows[0].at as Date;
  for (const [ms, agreed] of [[0, false], [1_900, false], [2_100, true]] as const) assert.equal((await turn(OLD_CONSENT, after(said, ms))).agreed, agreed, `${ms} ms after the yes`);
  const old = await turn(OLD_CONSENT);
  assert.equal(old.agreed, true, "by consent, without a notice");
  assert.deepEqual([typeof old.place, old.draft], ["string", null]);
  assert.equal((await begin("c"))?.text, words);
  assert.equal(((await turn(OLD_CONSENT)).draft as { state: string }).state, "reading");
  assert.equal(await service(async c => typeof (await c.query("SELECT app.helper_purge() n")).rows[0].n), "number");
  assert.deepEqual([(await turn(HELPER_NOTICE_VERSION)).reads, (await turn(HELPER_NOTICE_VERSION)).tell], [false, true], "this version needs the notice");
});

test("PLT-78-AC3 two quick taps, the same event again and an old button at once make one repair, with exactly the card's content", async () => {
  const send = harness();
  const before = await count("maintenance_tickets");
  const card = await send(say(words)), text = sendIn(card), handle = await oldCard();
  assert.match(card, /冷氣：不冷，昨天開始（小幫手整理）/); assert.equal(text, "週末，送出報修：冷氣不冷，昨天開始");
  assert.equal(await count("maintenance_tickets"), before, "nothing exists before the tap");
  const first = say(text);
  const all = await Promise.all([first, say(text), tap(handle), first].map(raw => harness()(raw)));
  assert.equal(all.filter(reply => reply.includes("報修已送出")).length, 1);
  assert.match(await send(say(text)), /此筆已送出，無法重複操作。/);
  assert.match(await send(tap(handle)), /此筆已送出，無法重複操作。/);
  assert.equal(await count("maintenance_tickets"), before + 1);
  const row = (await db.query(`SELECT t.lease_id::text lease,t.reported_by_user::text "user",t.status::text,t.title,t.description,t.org_id::text org,
    (SELECT count(*)::int FROM ticket_comments c WHERE c.ticket_id=t.id AND c.status_to='open') opened FROM maintenance_tickets t WHERE t.description LIKE '%小幫手整理%'`)).rows[0];
  assert.deepEqual(row, { lease, user: USERS.tenant, status: "open", title: "冷氣：不冷", org: ORG_ID, opened: 1,
    description: "冷氣：不冷，昨天開始（小幫手整理）\n方便的時段：週末（小幫手整理）" });
  assert.equal(await count("app.helper_draft_sources"), 0, "our copy of the words is gone");
  await send(event("unsend", { unsend: { messageId: (first.message as { id: string }).id } }));
  assert.equal(await made(), 1, "taking the sentence back does not cancel the repair");
});

const noTime: ExtractRepair = async (_text, { question }) => ({ status: "ok", fields: question === "none" ? { ...NO_FIELDS, item: "冷氣", symptom: "不冷" } : NO_FIELDS });
test("PLT-78-AC3 a time, then send: choosing sends nothing, the new time replaces the old one, the earlier card is no longer valid", async () => {
  const send = harness(noTime), ask = await send(say("冷氣不冷"));
  const evening = await send(say(button(ask, "平日晚上")));
  assert.match(evening, /方便的時段：平日晚上\\n/, "chosen by the person: not marked as arranged by the helper"); assert.equal(await made(), 0);
  assert.equal(await send(say(button(ask, "平日晚上"))), "", "the same time again: no new card");
  const weekend = await send(say(button(ask, "週末")));
  assert.match(weekend, /方便的時段：週末\\n/);
  assert.match(await send(say(sendIn(evening))), /這張卡片已失效，請使用最新的卡片。/); assert.equal(await made(), 0);
  assert.equal(await count("app.helper_draft_sources", "chosen"), 1);
  assert.match(await send(say(button(ask, "平日晚上"))), /方便的時段：平日晚上/);
  assert.match(await send(say(sendIn(evening))), /報修已送出/, "chosen again: the same sentence is the newest card's now");
  assert.match(await send(say(button(ask, "週末"))), /此筆已送出/, "too late to change the time");
  assert.equal((await db.query("SELECT description FROM maintenance_tickets WHERE description LIKE '%小幫手整理%'")).rows[0].description.includes("方便的時段：平日晚上"), true);
  // LINE did not take the card: the same time again shows it.
  const again = await send(say("冷氣不冷"));
  await harness(noTime, "failed")(say(button(again, "週末")));
  assert.match(await send(say(button(again, "週末"))), /要為你建立此筆報修嗎？/);
  // Two times at once: one card, for one of them.
  const both = await Promise.all(["平日白天", "平日晚上"].map(label => harness(noTime)(say(button(again, label)))));
  const { version } = (await db.query("SELECT version FROM app.helper_drafts WHERE closed_at IS NULL")).rows[0];
  assert.equal(await count("app.helper_draft_cards", `act='send' AND version=${version}`), 1, JSON.stringify(both.map(one => one.length)));
  assert.equal(await count("app.helper_draft_sources", "chosen"), 1);
});

test("PLT-78-AC3 the buttons of the question work for a day; typed times count for an hour", async () => {
  const send = harness(noTime), ask = await send(say("冷氣不冷"));
  await db.query("UPDATE app.helper_drafts SET created_at=now()-interval '3 hours',expires_at=now()+interval '21 hours',question_expires_at=now()-interval '2 hours'");
  assert.equal(await send(say("週末")), "");
  assert.match(await send(say(button(ask, "週末"))), /要為你建立此筆報修嗎？/);
  await db.query("UPDATE app.helper_drafts SET created_at=now()-interval '25 hours',expires_at=now()-interval '1 hour'");
  assert.match(await send(say(button(ask, "平日晚上"))), /這張卡片已失效，請再說一次哪裡壞了。/);
  assert.equal(await send(say(button(ask, "先不用報修"))), "");
});

test("PLT-78-AC2/AC3 a roommate is served as well, and a tap of theirs never changes or sends somebody else's repair", async () => {
  await roommate();
  const send = harness(noTime), ask = await send(say("冷氣不冷"));
  const open = async () => (await db.query("SELECT user_id::text,version,state,slots FROM app.helper_drafts WHERE closed_at IS NULL ORDER BY created_at")).rows;
  const before = await open();
  assert.match(await send(say(button(ask, "週末"), mate)), /請由報修的租客選擇時段。/);
  assert.equal(await send(say(button(ask, "先不用報修"), mate)), "");
  assert.deepEqual(await open(), before);
  const card = await send(say(button(ask, "週末")));
  assert.match(await send(say(sendIn(card), mate)), /請由報修的租客送出。/);
  assert.match(await send(tap(await oldCard(), mate)), /請由報修的租客送出。/);
  assert.equal(await made(), 0);
  // The same words by both: each sentence means the repair of the person who taps it.
  const theirs = await send(say("冷氣不冷", mate)), theirCard = await send(say(button(theirs, "週末"), mate));
  assert.equal(sendIn(theirCard), sendIn(card)); assert.equal((await open()).length, 2);
  assert.match(await send(say(sendIn(theirCard), mate)), /報修已送出/);
  assert.deepEqual((await db.query("SELECT reported_by_user::text u,lease_id::text l FROM maintenance_tickets WHERE description LIKE '%小幫手整理%'")).rows, [{ u: USERS.coastAdmin, l: lease }]);
  assert.match(await send(say(sendIn(card))), /報修已送出/); assert.equal(await made(), 2);
  for (const who of [ron, mate]) assert.match(await send(say(sendIn(card), who)), /此筆已送出/);
});

test("PLT-78-AC3 LINE does not name the person: nothing is done in anybody's name, the form is offered", async () => {
  const send = harness(noTime), ask = await send(say("冷氣不冷"));
  assert.match(await send(say(button(ask, "週末"), null)), /建立報修/);
  assert.equal(await send(say(button(ask, "先不用報修"), null)), "");
  const card = await send(say(button(ask, "週末")));
  assert.match(await send(say(sendIn(card), null)), /建立報修/);
  assert.match(await send(tap(await oldCard(), null)), /建立報修/);
  assert.equal(await made(), 0);
  assert.match(await send(say(sendIn(card))), /報修已送出/, "the repair is still theirs to send");
  assert.match(await send(say(sendIn(card), null)), /此筆已送出/, "already sent, whoever taps");
});

test("PLT-78-AC3 a second report replaces the open one and says so; the first card asks to say it again", async () => {
  const send = harness(async (text, { question }) => ({ status: "ok", fields: question === "none" ? { ...NO_FIELDS, item: text.includes("馬桶") ? "馬桶" : "冷氣", symptom: "不通", slots: ["weekend"] } : NO_FIELDS }));
  const first = await send(say("冷氣管路不通")), second = await send(say("馬桶不通"));
  assert.doesNotMatch(first, /上一筆/); assert.match(second, /上一筆報修尚未送出，已由這一筆取代。/);
  assert.match(await send(say(sendIn(first))), /這張卡片已失效，請再說一次哪裡壞了。/);
  assert.match(await send(say(sendIn(second))), /報修已送出/); assert.equal(await made(), 1);
});

test("PLT-78 a tenant with two leases: a repair from the group is always for the group's lease", async () => {
  const contact = (await db.query("SELECT p.contact_id id FROM lease_parties p JOIN contacts c ON c.id=p.contact_id WHERE p.lease_id=$1 AND c.user_id=$2", [lease, USERS.tenant])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, otherLease, contact]);
  const send = harness();
  assert.match(await send(say(sendIn(await send(say(words))))), /報修已送出/);
  assert.deepEqual((await db.query("SELECT DISTINCT lease_id::text l FROM maintenance_tickets WHERE description LIKE '%小幫手整理%'")).rows, [{ l: lease }]);
  const form = await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v);
  assert.equal(form.leaseId, lease, "the form as well, whichever lease the app has selected");
  // Moved out of the group's lease: neither the group nor the form falls back to the other one.
  const card = await send(say(words));
  await db.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2 AND role='primary'", [lease, contact]);
  assert.equal(await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v), null);
  assert.doesNotMatch(await send(say(sendIn(card))), /報修已送出/); assert.equal(await made(), 1);
});

test("PLT-78-AC3/AC8 「送出報修」 typed sends only the own card; an added word about something else leaves nothing behind", async () => {
  const send = harness(), card = await send(say(words)), rows = () => count("app.helper_draft_sources");
  await roommate(); assert.match(await send(say("送出報修", mate)), /要建立報修嗎？/); assert.equal(await made(), 0);
  const kept = await rows(), talk = harness(async () => ({ status: "ok", fields: { item: "車子", symptom: "卡住", started: null, slots: [] } }));
  assert.equal(await talk(say("車子卡住了")), ""); assert.equal(await rows(), kept); assert.equal(await count("app.helper_drafts", "closed_at IS NULL"), 1);
  assert.match(await send(say("送出報修")), /報修已送出/); assert.equal(await made(), 1);
  assert.match(await send(say(sendIn(card))), /此筆已送出/); assert.match(await send(say("送出報修")), /要建立報修嗎？/); assert.equal(await made(), 1);
});

test("PLT-60 a value from another group, or an invented one, is silence or nothing", async () => {
  const send = harness();
  assert.equal(await choose("ai", USERS.tenant2), false, "no group of theirs");
  const text = sendIn(await send(say(words))), handle = await oldCard();
  assert.equal(await send(say(text, other, group2), tap(handle, other, group2)), "", "a real value from another group");
  assert.equal(await send(tap(newHandle().data)), "", "an invented value");
  assert.equal(await send(say("確認")), "", "typing never sends");
  assert.match(await send(say(words)), /要為你建立此筆報修嗎？/, "said again: a new card"); assert.equal(await made(), 0);
  assert.match(await send(tap(handle)), /這張卡片已失效/, "an old button");
  // The one group is now somebody else's: a value from the earlier group means nothing there.
  const last = sendIn(await send(say(words))), lastHandle = await oldCard();
  await send(event("leave", {}, null));
  await prepare(otherLease, theirs, "f0123456789abcdef0123456");
  assert.match(await send(say("f0123456789abcdef0123456", other, group2)), /此群組已完成設定/);
  assert.equal(await send(tap(lastHandle, other, group2)), "");
  assert.match(await send(say(last, other, group2)), /這張卡片已失效/);
  assert.equal(await made(), 0);
});

test("PLT-60 a card LINE refused cannot be sent by an old button; one LINE gave no answer for can, because its button was used", async () => {
  const text = sendIn(await harness(reader, "failed")(say(words)));
  assert.equal(await count("app.helper_drafts", "closed_at IS NULL AND presented_at IS NOT NULL"), 0);
  assert.match(await harness()(tap(await oldCard())), /這張卡片已失效/); assert.equal(await made(), 0);
  assert.match(await harness()(say(text)), /報修已送出/); assert.equal(await made(), 1);
});

test("PLT-78-AC1/AC2 who else is in the group: a stranger gets the form, staff nothing, another party pauses it until they leave; danger is always answered", async () => {
  const never: ExtractRepair = async () => assert.fail("read somebody else's words");
  assert.match(await harness(never)(say("冷氣不冷", stranger)), /建立報修/);
  const send = harness(), card = await send(say(words));
  assert.equal(await send(say("大家好", other)), "", "a tenant of another lease: any word");
  assert.equal(await count("app.helper_group_outsiders", "seen_at>left_at"), 1);
  assert.equal(await count("audit_log", "event_type='helper_group_paused'"), 1);
  assert.equal(await harness(never)(say(words)), ""); assert.equal(await send(say(sendIn(card))), ""); assert.equal(await made(), 0);
  assert.match(await send(say("有瓦斯味", stranger)), /急件已建立/);
  assert.equal(await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v !== null), true, "their own form still opens");
  await send(event("memberLeft", { left: { members: [{ type: "user", userId: stranger }] } }, null));
  assert.equal(await send(say("冷氣不冷")), "", "somebody else left");
  await send(event("memberLeft", { left: { members: [{ type: "user", userId: other }] } }, null));
  assert.match(await send(say(sendIn(card))), /報修已送出/, "goes on where it was");
  // No longer of another party: it goes on by itself.
  await send(say("大家好", other)); assert.equal(await send(say("冷氣不冷")), "");
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE login_identity_id=$1", [theirs]);
  assert.match(await send(say(words)), /要為你建立此筆報修嗎？/);
  // The company's own people are not another party, also when they own a place.
  const owner = "U" + "e".repeat(32), id = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'owner') RETURNING id`,
    [channel, providerUserHash(provider, owner, pepper), USERS.manager])).rows[0].id;
  assert.equal(await service(async c => (await c.query("SELECT app.helper_speaker($1,$2,$3,now()) v", [channel, groupHash(provider, group, pepper), providerUserHash(provider, owner, pepper)])).rows[0].v), "staff", id);
  assert.equal(await harness(never)(say("冷氣不冷", owner)), "");
});

test("PLT-78-AC3 「先不用報修」 is one person's own: a roommate's repair of the same thing goes on, and is answered", async () => {
  await roommate();
  const send = harness(noTime), mine = await send(say("冷氣不冷")), theirsAsk = await send(say("冷氣不冷", mate));
  assert.match(await send(say(button(mine, "先不用報修"))), /需要時再跟我說/);
  assert.match(await send(say("週末", mate)), /要為你建立此筆報修嗎？/, "their open question"); assert.ok(theirsAsk);
  assert.match(await send(say("冷氣不冷", mate)), /冷氣不冷。你什麼時候在家/, "and a new report the same day");
  assert.equal(await send(say("冷氣不冷")), "", "the person who said no is still left alone today");
});

test("PLT-78 sent while the AI reads the next report: one repair, and the new card does not call it unsent", async () => {
  let press: (() => Promise<string>) | null = null;
  const send = harness(async (text, { question }) => {
    if (/廁所燈/.test(text)) { assert.match(await press!(), /報修已送出/); return { status: "ok", broken: true, fields: { item: "廁所燈", symptom: "不亮", started: null, slots: ["weekend"] } }; }
    return reader(text, { question } as never);
  });
  const first = await send(say(words)); press = () => send(say(button(first, "送出報修")));
  // The capture also holds the reply to the tap, so only the new card is looked at.
  const all = await send(say("廁所燈不亮")); assert.match(all, /廁所燈：不亮/); assert.doesNotMatch(all, /尚未送出/); assert.equal(await made(), 1);
});

test("PLT-78 a time question older than an hour: its form, its edit and its replacement all know it, so there is never a second repair", async () => {
  const send = harness(noTime), later = () => db.query("UPDATE app.helper_drafts SET question_expires_at=now()-interval '1 minute' WHERE closed_at IS NULL");
  const first = say("冷氣不冷"), ask = await send(first); await later();
  const form = await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v);
  assert.ok(form.draftId, "the form carries the draft"); assert.match(await send(say(button(ask, "週末"))), /要為你建立此筆報修嗎？/);
  // LINE dates a message to the millisecond, the database a card more exactly: the message gets a time clearly after the card.
  assert.match(await send({ ...say("送出報修"), timestamp: Date.now() + 1_000 }), /報修已送出/); assert.equal(await made(), 1);
  assert.equal(await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_sent($1,$2) v", [lease, form.draftId])).rows[0].v), false, "the form opened before is refused");
  await send(say("冷氣不冷")); await later(); assert.match(await send(say("冷氣不冷")), /上一筆報修尚未送出/); await later();
  assert.equal(await send(say("週末")), "", "typing no longer answers it");
});

test("PLT-78-AC1/AC2 two of another party: the group waits until both left; a notice composed before somebody joined does not count", async () => {
  const second = "U" + "9".repeat(32), hash = groupHash(provider, group, pepper), left = (who: string) => event("memberLeft", { left: { members: [{ type: "user", userId: who }] } }, null);
  await roommate(second, otherLease);
  const send = harness(); await send(event("message", { message: { id: "photo", type: "image" } }, other)); await send(say("大家好", second));
  assert.equal(await count("app.helper_group_outsiders", "seen_at>left_at"), 2);
  await send(left(other)); assert.equal(await send(say(words)), "", "one is still there");
  await send({ ...left(second), timestamp: Date.now() - 60_000 }); assert.equal(await send(say(words)), "", "LINE repeats that they left, but they are back");
  await send(left(second)); assert.match(await send(say(words)), /要為你建立此筆報修嗎？/);
  // 「先退出」 and gone, in one delivery and in either order: LINE's times decide, so the group is not paused for good.
  for (const turned of [false, true]) {
    const at = Date.now(), pair = [{ ...say("好了，先退出", other), timestamp: at }, { ...left(other), timestamp: at + 1 }]; await send(...turned ? pair.reverse() : pair);
    assert.equal(await count("app.helper_group_outsiders", "seen_at>left_at"), 0); assert.match(await send(say(words)), /要為你建立此筆報修嗎？/);
  }
  const round = () => service(async c => (await c.query("SELECT app.helper_notice_round($1,$2) v", [channel, hash])).rows[0].v as number);
  const before = await round(); await db.query("UPDATE organizations SET feature_flags=feature_flags-'helper_group_test' WHERE id=$1", [ORG_ID]);
  await service(c => c.query("SELECT app.helper_group_joined($1,$2,$3,now())", [channel, hash, []])); assert.equal((await told()).version, null, "also while the helper is off");
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"helper_group_test":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  const tell = (n: number) => service(async c => (await c.query("SELECT app.helper_group_told($1,$2,$3,$4) v", [channel, hash, HELPER_NOTICE_VERSION, n])).rows[0].v);
  assert.equal(await tell(before), false); assert.equal((await told()).version, null); assert.equal(await tell(await round()), true);
});

test("PLT-78-AC1 every newcomer is told, and nothing is read until LINE took the welcome", async () => {
  const joined = (...who: string[]) => event("memberJoined", { joined: { members: who.map(userId => ({ type: "user", userId })) } }, null);
  const never: ExtractRepair = async () => assert.fail("read before the newcomer was told");
  assert.match(await harness()(joined(stranger)), /歡迎加入。.*外部 AI 服務整理/); assert.equal((await told()).version, HELPER_NOTICE_VERSION);
  await harness(never, "failed")(joined(stranger)); assert.equal((await told()).version, null);
  assert.match(await harness(never)(say(words)), /外部 AI 服務整理/); await settle(); assert.match(await harness()(say(words)), /要為你建立此筆報修嗎？/);
  assert.equal(await harness(never)(joined(other)), "", "another party joins: paused, no welcome"); assert.equal(await harness(never)(say(words)), "");
  // Not set up yet: only the group that got the joining message gets it again.
  const send = harness();
  await send(event("leave", {}, null)); await prepare(otherLease, theirs, "f0123456789abcdef0123456");
  const there = { ...joined(stranger), source: { type: "group", groupId: group2 } };
  assert.equal(await send(there), "");
  assert.match(await send(event("join", {}, null, group2)), /此群組完成設定後/);
  assert.match(await send({ ...joined(stranger), source: { type: "group", groupId: group2 } }), /此群組完成設定後/);
  assert.equal(await send(joined(stranger)), "", "another group");
});

test("PLT-60 「送出報修」 is refused when the person, the lease, the switch or the place changed meanwhile", async () => {
  const send = harness();
  const changes: [string, string][] = [
    [`UPDATE leases SET status='terminated' WHERE id='${lease}'`, `UPDATE leases SET status='active' WHERE id='${lease}'`],
    [`UPDATE contacts SET archived_at=now() WHERE org_id='${ORG_ID}' AND user_id='${USERS.tenant}'`, `UPDATE contacts SET archived_at=NULL WHERE org_id='${ORG_ID}' AND user_id='${USERS.tenant}'`],
    [`UPDATE organizations SET feature_flags=feature_flags-'helper_group_test' WHERE id='${ORG_ID}'`, `UPDATE organizations SET feature_flags=feature_flags||'{"helper_group_test":true}'::jsonb WHERE id='${ORG_ID}'`],
    [`UPDATE properties SET archived_at=now() WHERE id=(SELECT property_id FROM leases WHERE id='${lease}')`, `UPDATE properties SET archived_at=NULL WHERE id=(SELECT property_id FROM leases WHERE id='${lease}')`],
  ];
  const text = sendIn(await send(say(words)));
  for (const [off, on] of changes) {
    await db.query(off);
    assert.doesNotMatch(await send(say(text)), /報修已送出/, off);
    await db.query(on);
  }
  assert.equal(await made(), 0);
  assert.match(await send(say(text)), /報修已送出/, "unchanged again: the draft still works");
});

test("one visit answer: the group takes a repair only from a tenant who lives there; after the recorded move-out nobody of that lease can report", async () => {
  // The rule stands in the newest body, beside the pause of 20261231235550.
  const body = (await db.query("SELECT prosrc FROM pg_proc WHERE oid='app.helper_group_reporter(uuid,text,text)'::regprocedure")).rows[0].prosrc as string;
  for (const rule of ["app.b088_lives_there(s.org_id,s.lease_id,t.contact)", "NOT app.helper_group_paused(s.id)"]) assert.ok(body.includes(rule), rule);
  await roommate();
  const moveOut = (days: number | null) => db.query(`UPDATE leases l SET moved_out_on=(clock_timestamp() AT TIME ZONE p.timezone)::date+$2::int
    FROM properties p WHERE p.id=l.property_id AND l.id=$1`, [lease, days]);
  const send = harness(), never = harness(async () => assert.fail("read after the move-out")), drafts = () => count("app.helper_drafts");
  const text = sendIn(await send(say(words))), before = await drafts();
  await moveOut(-1);
  assert.doesNotMatch(await never(say(text)), /報修已送出/, "the card from before the move-out");
  assert.doesNotMatch(await never(tap(await oldCard())), /報修已送出/, "a button of the earlier app version");
  for (const who of [ron, mate]) assert.doesNotMatch(await never(say("廚房水龍頭漏水", who)), /要為你建立此筆報修嗎？|報修已送出/);
  assert.deepEqual([await made(), await drafts()], [0, before]);
  // The last day still counts as living there.
  await moveOut(0);
  assert.match(await send(say(text)), /報修已送出/); assert.equal(await made(), 1);
});

test("PLT-69-AC3 unsend and edit: the old button stops, our copy goes, and a finished repair stays", async () => {
  const send = harness(async text => ({ status: "ok", fields: { ...NO_FIELDS, item: "冷氣", symptom: text.includes("怪聲") ? "有怪聲" : "不冷", slots: ["weekend"] } }));
  const gone = sendIn(await send(say(words, ron, group, "m-first")));
  assert.equal(await send(event("unsend", { unsend: { messageId: "m-first" } })), "");
  assert.equal(await count("app.helper_draft_sources"), 0);
  assert.match(await send(say(gone)), /這張卡片已失效，請再說一次哪裡壞了。/);
  const old = sendIn(await send(say(words, ron, group, "m-second")));
  const edited = sendIn(await send(event("messageEdited", { message: { id: "m-second", type: "text", text: "冷氣有怪聲" } })));
  assert.match(await send(say(old)), /這張卡片已失效/);
  assert.match(await send(say(edited)), /報修已送出/);
  await send(event("unsend", { unsend: { messageId: "m-second" } }));
  assert.equal(await made(), 1);
});

test("PLT-69-AC3 an unsent message never becomes a draft again, whichever arrives first; the unsend of an answer ends the draft too", async () => {
  const send = harness();
  await send(event("unsend", { unsend: { messageId: "m-early" } }));
  assert.equal(await send(say(words, ron, group, "m-early")), "", "the message arrived after its own unsend");
  assert.equal(await count("app.helper_drafts"), 0);
  await Promise.all([harness()(say(words, ron, group, "m-race")), harness()(event("unsend", { unsend: { messageId: "m-race" } }))]);
  assert.deepEqual([await count("app.helper_drafts", "closed_at IS NULL"), await count("app.helper_draft_sources")], [0, 0], "both at once");
  const ask: ExtractRepair = async () => ({ status: "ok", fields: { ...NO_FIELDS, item: "冷氣", symptom: "不冷" } });
  const slow = harness(ask); await slow(say("冷氣不冷"));
  const text = sendIn(await slow(say("週末", ron, group, "m-answer")));
  await slow(event("unsend", { unsend: { messageId: "m-answer" } }));
  assert.match(await slow(say(text)), /這張卡片已失效/);
  // A tapped time is a message as well: taking it back ends the draft, and a tap that was unsent before it arrives is nothing.
  const asked = await harness(noTime)(say("冷氣不冷")), chosen = await slow(say(button(asked, "週末"), ron, group, "m-chosen"));
  await slow(event("unsend", { unsend: { messageId: "m-chosen" } })); assert.match(await slow(say(sendIn(chosen))), /這張卡片已失效/);
  const last = await harness(noTime)(say("冷氣不冷")); await slow(event("unsend", { unsend: { messageId: "m-late" } }));
  assert.equal(await slow(say(button(last, "週末"), ron, group, "m-late")), "");
  assert.equal(await made(), 0);
  await db.query("UPDATE app.helper_gone_messages SET created_at=now()-interval '3 days'"); await service(c => c.query("SELECT app.helper_purge()"));
  assert.equal(await count("app.helper_gone_messages"), 0);
});

test("PLT-60 時效: at its limit a draft cannot be read or confirmed, before any purge has run", async () => {
  const send = harness();
  const text = sendIn(await send(say(words, ron, group, "m-old")));
  await db.query("UPDATE app.helper_drafts SET created_at=now()-interval '24 hours',expires_at=now()-interval '1 millisecond' WHERE closed_at IS NULL");
  const { id, version } = (await db.query("SELECT id,version FROM app.helper_drafts WHERE closed_at IS NULL")).rows[0];
  // Another call holds the row, so nothing can close it now: the date alone must be enough.
  const holder = new Client({ connectionString: process.env.DATABASE_URL }); await holder.connect();
  try {
    await holder.query("BEGIN"); await holder.query("SELECT 1 FROM app.helper_drafts WHERE id=$1 FOR SHARE", [id]);
    assert.equal(await send(say("週末")), "", "turn"); assert.match(await send(say(text)), /這張卡片已失效/, "tap");
    const form = await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v);
    assert.deepEqual([form.leaseId, form.draftId, form.item, form.slots], [lease, null, null, []]);
  } finally { await holder.query("ROLLBACK").catch(() => {}); await holder.end(); }
  assert.equal(await count("app.helper_drafts", "state='review' AND closed_at IS NULL"), 1, "not closed yet");
  assert.equal(await service(async c => (await c.query("SELECT app.helper_draft_presented($1,$2) v", [id, version])).rows[0].v), false);
  assert.equal(await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_sent($1,$2) v", [lease, id])).rows[0].v), false);
  assert.match(await send(say(text)), /這張卡片已失效/); assert.equal(await made(), 0);
});

test("PLT-69-AC3 the newest edit wins, in whatever order LINE delivers the edits", async () => {
  const send = harness(async text => ({ status: "ok", fields: { ...NO_FIELDS, item: "冷氣", symptom: text, slots: ["weekend"] } }));
  const at = Date.now(), edited = (text: string, later: number) => ({ ...event("messageEdited", { message: { id: "m-edits", type: "text", text } }), timestamp: at + later });
  await send({ ...say("不冷", ron, group, "m-edits"), timestamp: at });
  assert.match(await send(edited("有怪聲", 2)), /冷氣：有怪聲/);
  assert.equal(await send(edited("不通", 1)), "", "an older edit that arrives late");
  assert.deepEqual((await db.query("SELECT symptom FROM app.helper_drafts WHERE closed_at IS NULL")).rows, [{ symptom: "有怪聲" }]);
  assert.match(await send(edited("打不開", 3)), /冷氣：打不開/);
});

test("PLT-60-AC5 one offer a day for one matter, and another matter is offered at once", async () => {
  // LINE does not say who wrote: the words are not read, only the form is offered.
  const send = harness(async () => assert.fail("read without a person"));
  assert.match(await send(say("房間冷氣壞了", null)), /要建立報修嗎？/);
  assert.equal(await send(say("你好，房間冷氣壞了啦", null)), "", "the same matter");
  assert.match(await send(say("廁所馬桶塞住", null)), /要建立報修嗎？/, "another matter");
  await db.query("UPDATE app.helper_quiet SET until=until-interval '2 hours'");
  const { rows } = await db.query(`SELECT q.about,(q.until+interval '2 hours') AT TIME ZONE o.timezone=date_trunc('day',now() AT TIME ZONE o.timezone)+interval '1 day' midnight
    FROM app.helper_quiet q JOIN app.helper_group_setups s ON s.id=q.setup_id JOIN organizations o ON o.id=s.org_id`);
  assert.equal(rows.length, 2);
  for (const row of rows) { assert.match(row.about, /^offer:[0-9a-f]{64}$/); assert.equal(row.midnight, true); }
  await db.query("UPDATE app.helper_quiet SET until=now()");
  assert.match(await send(say("房間冷氣壞了", null)), /要建立報修嗎？/, "the next day");
});

test("PLT-60 a draft that ran out loses its words when anyone speaks in the group", async () => {
  const send = harness(); await send(say(words));
  await db.query("UPDATE app.helper_drafts SET expires_at=now()-interval '1 second' WHERE closed_at IS NULL");
  assert.equal(await count("app.helper_draft_sources"), 1);
  assert.equal(await send(say("大家好", stranger)), "");
  assert.equal(await count("app.helper_draft_sources"), 0);
});

test("PLT-60 one repair per draft: the form opened from a draft is refused once that draft was confirmed, closed or sent", async () => {
  const sessionId = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS.tenant, randomUUID()]);
  const session = { orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", email: "", name: "Synthetic",
    userId: USERS.tenant, sessionId, kind: "tenant", role: null, leaseId: lease } as unknown as Session;
  const send = harness();
  const opened = async () => { const text = sendIn(await send(say(words)));
    return { text, helperDraft: (await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v)).draftId as string }; };
  const submit = (helperDraft?: string) => createTicket(session, { leaseId: lease, category: "other", title: "表單", description: "", ...(helperDraft === undefined ? {} : { helperDraft }) });
  const total = () => count("maintenance_tickets"), start = await total();

  const confirmed = await opened();
  assert.match(await send(say(confirmed.text)), /報修已送出/);
  await assert.rejects(submit(confirmed.helperDraft), /errors\.helperDraftChanged/);
  assert.equal(await total(), start + 1, "confirmed in the group: the form makes no second one");

  const sent = await opened();
  assert.ok(await submit(sent.helperDraft));
  await assert.rejects(submit(sent.helperDraft), /errors\.helperDraftChanged/);
  assert.match(await send(say(sent.text)), /此筆已送出，無法重複操作。/);
  assert.equal(await total(), start + 2, "sent as a form: neither the group nor the form makes a second one");

  const both = await opened();
  const results = await Promise.allSettled([submit(both.helperDraft), harness()(say(both.text)), submit(both.helperDraft)]);
  assert.equal(await total(), start + 3, JSON.stringify(results.map(r => r.status)));

  const replaced = await opened(); await opened();
  for (const id of [replaced.helperDraft, randomUUID()]) await assert.rejects(submit(id), /errors\.helperDraftChanged/);
  await assert.rejects(submit("x"), /errors\.notFound/);
  assert.ok(await submit()); assert.equal(await total(), start + 4, "a form without a draft is an ordinary one");
});

test("PLT-60 時效: a question lasts an hour, a draft a day; 「先不用報修」 holds for the day; the purge removes the words", async () => {
  const ask: ExtractRepair = async () => ({ status: "ok", fields: { ...NO_FIELDS, item: "冷氣", symptom: "不冷" } });
  const send = harness(ask);
  assert.match(await send(say("冷氣不冷")), /你什麼時候在家/);
  await db.query("UPDATE app.helper_drafts SET question_expires_at=now()-interval '1 second'");
  assert.equal(await send(say("週末")), "", "after an hour it is ordinary talk");
  await send(say("冷氣不冷"));
  const text = sendIn(await send(say("週末")));
  await db.query("UPDATE app.helper_drafts SET created_at=now()-interval '25 hours',expires_at=now()-interval '1 hour' WHERE closed_at IS NULL");
  assert.match(await send(say(text)), /這張卡片已失效/);
  assert.equal(await made(), 0);
  await send(say("冷氣不冷"));
  assert.match(await send(say("先不用報修")), /好，需要時再跟我說。/);
  assert.equal(await send(say("冷氣還是不冷")), "", "not again that day");
  assert.match(await send(say("@租多啦小幫手 冷氣不冷")), /你什麼時候在家/, "unless called by name");
  await db.query("UPDATE app.helper_drafts SET created_at=now()-interval '25 hours',expires_at=now()-interval '1 hour' WHERE closed_at IS NULL");
  await service(c => c.query("SELECT app.helper_purge()"));
  assert.deepEqual([await count("app.helper_draft_sources"), await count("app.helper_drafts", "closed_at IS NULL")], [0, 0]);
});

test("PLT-60 the form: the person's own draft only, and sending it ends the draft", async () => {
  const send = harness();
  const text = sendIn(await send(say(words)));
  const form = (user: string) => person(user, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v);
  const draftId = (await db.query("SELECT id FROM app.helper_drafts WHERE closed_at IS NULL")).rows[0].id;
  assert.deepEqual(await form(USERS.tenant), { leaseId: lease, draftId, item: "冷氣", symptom: "不冷", started: "昨天開始", slots: ["weekend"] });
  assert.equal(await form(USERS.tenant2), null, "another lease's tenant sees nothing of it");
  assert.equal(await form(USERS.admin), null);
  const sent = (user: string, id: string | null) => person(user, async c => (await c.query("SELECT app.helper_form_sent($1,$2) v", [lease, id])).rows[0].v);
  assert.equal(await sent(USERS.tenant2, null), true); assert.equal(await sent(USERS.tenant2, draftId), false);
  assert.equal(await count("app.helper_drafts", "closed_at IS NULL"), 1, "nobody else can end it");
  assert.equal(await sent(USERS.tenant, null), true);
  assert.match(await send(say(text)), /這張卡片已失效/);
  assert.equal(await made(), 0);
});

/** What the sheet of a link shows to a person. */
const sheet = (user: string, setup: string, draft: string | null, org = ORG_ID) =>
  person(user, async c => (await c.query("SELECT app.helper_sheet_read($1,$2,$3) v", [org, setup, draft])).rows[0]?.v ?? null, org);
const setupOf = async (leaseId: string) => (await db.query("SELECT id::text FROM app.helper_group_setups WHERE lease_id=$1 AND ended_at IS NULL", [leaseId])).rows[0].id as string;
const openDraft = async (user: string) => (await db.query("SELECT id::text FROM app.helper_drafts WHERE user_id=$1 AND closed_at IS NULL", [user])).rows[0].id as string;

test("PLT-78-AC4 the sheet shows exactly the named repair, and nothing of a roommate's", async () => {
  await roommate();
  const send = harness(), setup = await setupOf(lease);
  const card = await send(say(words)), id = await openDraft(USERS.tenant);
  const mine = await sheet(USERS.tenant, setup, id);
  assert.deepEqual([mine.state, mine.leaseId, mine.draftId], ["open", lease, id]); assert.ok(mine.item && mine.symptom && mine.slots.length);
  assert.deepEqual(await sheet(USERS.coastAdmin, setup, id), { state: "new", leaseId: lease }, "a roommate: an empty form of their own");
  assert.deepEqual(await sheet(USERS.tenant, setup, null), { state: "new", leaseId: lease }, "「建立報修」");
  assert.equal(await sheet(USERS.tenant2, setup, id), null, "a tenant of another lease: no form");
  for (const [group, draft] of [[randomUUID(), id], [randomUUID(), null]] as const) assert.equal(await sheet(USERS.tenant, group, draft), null);
  assert.equal(await person(USERS.tenant, async c => (await c.query("SELECT app.helper_sheet_read($1,$2,$3) v", [ORG_ID, setup, id])).rows[0]?.v ?? null, randomUUID()), null, "another company is active");
  assert.deepEqual(await sheet(USERS.tenant, setup, randomUUID()), { state: "lost", leaseId: lease });
  assert.match(await send(say(sendIn(card))), /報修已送出/);
  assert.deepEqual(await sheet(USERS.tenant, setup, id), { state: "sent", leaseId: lease });
  await send(say(words)); const older = await openDraft(USERS.tenant);
  await db.query("UPDATE app.helper_drafts SET created_at=created_at-interval '25 hours',expires_at=expires_at-interval '25 hours' WHERE id=$1", [older]);
  assert.deepEqual(await sheet(USERS.tenant, setup, older), { state: "lost", leaseId: lease }, "at its limit, before any purge");
});

test("PLT-78-AC4 two leases, two groups: each link opens the form of its own lease, the older group's as well, and never the other one", async () => {
  const contact = (await db.query("SELECT p.contact_id id FROM lease_parties p JOIN contacts c ON c.id=p.contact_id WHERE p.lease_id=$1 AND c.user_id=$2", [lease, USERS.tenant])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, otherLease, contact]);
  await harness()(say(words)); const id = await openDraft(USERS.tenant), first = await setupOf(lease);
  // The second group, linked later: the newest one of this person. The staging test allows one live group in all, so its index steps aside here.
  await db.query("DROP INDEX app.helper_group_setups_live");
  try {
    const second = (await db.query(`INSERT INTO app.helper_group_setups SELECT (jsonb_populate_record(s,jsonb_build_object('id',gen_random_uuid(),'lease_id',$2::uuid,
      'group_hash',repeat('b',length(s.group_hash)),'phrase_hash',repeat('c',length(s.phrase_hash)),'used_at',now()))).* FROM app.helper_group_setups s WHERE s.id=$1 RETURNING id::text`, [first, otherLease])).rows[0].id;
    assert.equal((await sheet(USERS.tenant, first, null)).leaseId, lease); assert.equal((await sheet(USERS.tenant, second, null)).leaseId, otherLease);
    assert.deepEqual(await sheet(USERS.tenant, second, id), { state: "lost", leaseId: otherLease }, "a card of the other group fills nothing in");
    await db.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2 AND role='primary'", [lease, contact]);
    assert.equal(await sheet(USERS.tenant, first, id), null, "moved out: no form, and not the other lease's");
    await db.query("UPDATE app.helper_group_setups SET ended_at=now() WHERE id=$1", [second]);
    assert.equal(await sheet(USERS.tenant, second, null), null, "an ended group");
  } finally {
    await db.query("UPDATE app.helper_group_setups SET ended_at=now() WHERE lease_id=$1 AND ended_at IS NULL", [otherLease]);
    await db.query("CREATE UNIQUE INDEX helper_group_setups_live ON app.helper_group_setups((true)) WHERE used_at IS NOT NULL AND ended_at IS NULL");
  }
});

test("PLT-78-AC4 sending the sheet: the changed words, for the group's lease, once; the card in the group is closed with it", async () => {
  const before = { env: process.env.CONDOLA_ENV, until: process.env.HELPER_GROUP_TEST_UNTIL };
  process.env.CONDOLA_ENV = "staging"; process.env.HELPER_GROUP_TEST_UNTIL = until().toISOString();
  try {
    await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"tenant_visit":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    await db.query("INSERT INTO platform_settings(key,value) VALUES('tenant_visit',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
    const sessionId = randomUUID();
    await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS.tenant, randomUUID()]);
    const session = { orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", email: "", name: "Synthetic",
      userId: USERS.tenant, sessionId, kind: "tenant", role: null, leaseId: otherLease } as unknown as Session;
    const form = (values: Record<string, string>, slots: string[]) => { const data = new FormData(); for (const [k, v] of Object.entries(values)) data.set(k, v); slots.forEach(slot => data.append("slots", slot)); return data; };
    const send = harness(), group = await setupOf(lease), card = await send(say(words)), id = await openDraft(USERS.tenant), total = () => count("maintenance_tickets"), start = await total();
    const base = { group, card: id, requestId: randomUUID() };
    await assert.rejects(sendHelperSheet(session, form({ ...base, what: "  " }, ["weekend"])), /errors\.required/);
    await assert.rejects(sendHelperSheet(session, form({ ...base, what: "冷氣不冷" }, [])), /errors\.required/);
    await assert.rejects(sendHelperSheet(session, form({ ...base, what: "冷氣不冷", group: randomUUID() }, ["weekend"])), /errors\.notFound/);
    assert.equal(await total(), start);
    const ticket = await sendHelperSheet(session, form({ ...base, what: "冷氣不冷，昨天晚上開始\r\n會滴水" }, ["weekday_evening", "weekend"]));
    const row = (await db.query("SELECT lease_id::text l,title,description FROM maintenance_tickets WHERE id=$1", [ticket])).rows[0];
    assert.deepEqual(row, { l: lease, title: "冷氣不冷，昨天晚上開始", description: "冷氣不冷，昨天晚上開始\n會滴水" }, "the group's lease, whatever the session has selected");
    assert.deepEqual((await db.query("SELECT choice,slots FROM app.b088_visit_events WHERE ticket_id=$1", [ticket])).rows, [{ choice: "home", slots: ["weekday_evening", "weekend"] }]);
    assert.equal(await sendHelperSheet(session, form({ ...base, what: "再一次" }, ["weekend"])), ticket, "the same request after a lost answer: the same repair");
    await assert.rejects(sendHelperSheet(session, form({ ...base, requestId: randomUUID(), what: "再一次" }, ["weekend"])), /errors\.helperDraftChanged/);
    assert.match(await send(say(sendIn(card))), /此筆已送出，無法重複操作。/); assert.equal(await total(), start + 1);
    // An empty form: the same request twice, as after a lost answer, is one repair.
    const empty = { group, requestId: randomUUID(), what: "門鎖卡住" };
    const again = await Promise.all([1, 2, 3].map(() => sendHelperSheet(session, form(empty, ["weekend"])))); assert.equal(new Set(again).size, 1, "three at once");
    assert.equal(await sendHelperSheet(session, form(empty, ["weekend"])), again[0]); assert.equal(await total(), start + 2);
    const ticketOf = (user: string, org = ORG_ID) => person(user, async c => (await c.query("SELECT app.helper_sheet_ticket($1,$2,$3) v", [ORG_ID, group, empty.requestId])).rows[0].v, org);
    assert.equal(await ticketOf(USERS.tenant), again[0]); assert.equal(await ticketOf(USERS.tenant2), null, "nobody else's request"); assert.equal(await ticketOf(USERS.tenant, randomUUID()), null);
  } finally {
    if (before.env === undefined) delete process.env.CONDOLA_ENV; else process.env.CONDOLA_ENV = before.env;
    if (before.until === undefined) delete process.env.HELPER_GROUP_TEST_UNTIL; else process.env.HELPER_GROUP_TEST_UNTIL = before.until;
  }
});
