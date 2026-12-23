// PLT-60-AC5…AC8, PLT-62-AC1, PLT-69 (staging test 2026-12-22): the AI notice, drafts and the one repair, through the real
// gateways and the real signed webhook. A made-up reader stands in for AI; the transport is a local capture. All ids are made up.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { tx } from "./db";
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
const ron = "U" + "a".repeat(32), other = "U" + "b".repeat(32), group = "C" + "1".repeat(32), group2 = "C" + "2".repeat(32);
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
const handleIn = (reply: string) => reply.match(/helper:[A-Za-z0-9_-]{43}/)?.[0] ?? assert.fail(`no draft: ${reply}`);
const person = <T,>(user: string, run: (c: Client) => Promise<T>, org = ORG_ID) => tx(user, run, { orgId: org, environment: "live" } as never);
/** The choice of the version before 2026-12-23. The app no longer offers it; its rows stay. */
const OLD_CONSENT = "plt69-2026-12-19";
const choose = (choice: "ai" | "manual", user: string = USERS.tenant, org = ORG_ID) =>
  person(user, async c => (await c.query("SELECT app.helper_consent_set($1,$2,$3) v", [org, choice, OLD_CONSENT])).rows[0].v as boolean, org);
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
  assert.match(await harness()(say(phrase)), /此群組已完成設定/);
});

test("tables: RLS on, no direct access; only the tenant's own four gateways are open to a signed-in person", async () => {
  for (const table of ["helper_consents", "helper_drafts", "helper_draft_sources", "helper_draft_handles", "helper_quiet", "helper_gone_messages"]) {
    assert.equal((await db.query("SELECT relrowsecurity r FROM pg_class WHERE oid=$1::regclass", [`app.${table}`])).rows[0].r, true);
    for (const role of ["anon", "authenticated", "service_role"]) for (const right of ["SELECT", "INSERT", "UPDATE", "DELETE"])
      assert.equal((await db.query("SELECT has_table_privilege($1,$2,$3) p", [role, `app.${table}`, right])).rows[0].p, false, `${role} ${right} ${table}`);
  }
  const open = (await db.query(`SELECT p.proname name FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'helper\\_%'
    AND has_function_privilege('authenticated',p.oid,'EXECUTE') ORDER BY 1`)).rows.map(row => row.name);
  assert.deepEqual(open, ["helper_consent_read", "helper_consent_set", "helper_form_read", "helper_form_sent", "helper_urgent_list", "helper_urgent_take"]);
  assert.equal(await count("pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace", "n.nspname='app' AND p.proname LIKE 'helper\\_%' AND (has_function_privilege('anon',p.oid,'EXECUTE') OR NOT p.prosecdef)"), 0);
});

const told = async () => (await db.query(`SELECT ai_told_version version,ai_told_at at FROM app.helper_group_setups
  WHERE ended_at IS NULL`)).rows[0] as { version: string | null; at: Date | null };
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
  const at = (await told()).at, reply = await harness()(say(words));
  assert.match(reply, /要為你建立此筆報修嗎？/); assert.doesNotMatch(reply, /外部 AI/);
  assert.deepEqual((await told()).at, at, "the first time counts");
});

test("PLT-69 words never outlive a day in a silent group: each run ends what could be a day old before the next one, and leaves a fresh draft", async () => {
  const send = harness(), expire = () => service(async c => (await c.query("SELECT app.helper_words_expire() n")).rows[0].n as number);
  const handle = handleIn(await send(say(words)));
  const age = (interval: string) => db.query(`UPDATE app.helper_drafts SET created_at=now()-interval '${interval}',expires_at=now()-interval '${interval}'+interval '24 hours' WHERE closed_at IS NULL`);
  await age("5 hours 20 minutes");
  assert.deepEqual([await expire(), await count("app.helper_draft_sources")], [0, 1]);
  await age("5 hours 31 minutes");
  assert.deepEqual([await expire(), await count("app.helper_draft_sources")], [1, 0]);
  assert.equal(await count("app.helper_drafts", "state='expired' AND item IS NULL AND symptom IS NULL AND started IS NULL AND slots='{}'"), 1);
  assert.doesNotMatch(await send(tap(handle)), /報修已送出/);
  assert.equal(await made(), 0);
  assert.match(await send(say(words)), /要為你建立此筆報修嗎？/, "saying it again starts a new one");
  // The two runs are 6 and 18 hours apart: what a run leaves is younger than a day at the next one.
  const custom = readFileSync("custom-worker.mjs", "utf8"), config = readFileSync("wrangler.jsonc", "utf8");
  assert.match(custom, /REMINDER_CRON\)[\s\S]*\/api\/cron\/reminders/); assert.match(config, /"crons": \["0 1 \* \* \*", "0 19 \* \* \*"\]/);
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
  const turn = (version: string, at = new Date()) => service(async c => (await c.query("SELECT app.helper_turn($1,$2,$3,$4,$5,$6) v",
    [channel, groupHash(provider, group, pepper), providerUserHash(provider, ron, pepper), "a".repeat(64), version, at])).rows[0].v as Record<string, unknown>);
  // The calls of the Worker that is live while this migration goes in: its own consent version, and 'agreed'.
  const begin = (message: string) => service(async c => (await c.query("SELECT app.helper_draft_begin($1,$2,$3,$4,$5,$6,$7,$8) v",
    [channel, groupHash(provider, group, pepper), providerUserHash(provider, ron, pepper), message.repeat(64), words, OLD_CONSENT, new Date(), false])).rows[0].v as { text: string } | null);
  assert.equal((await turn(OLD_CONSENT)).agreed, false);
  assert.equal(await begin("b"), null);
  assert.equal(await choose("ai"), true);
  const old = await turn(OLD_CONSENT);
  assert.equal(old.agreed, true, "by consent, without a notice");
  assert.deepEqual([typeof old.place, old.draft], ["string", null]);
  assert.equal((await begin("c"))?.text, words);
  assert.equal(((await turn(OLD_CONSENT)).draft as { state: string }).state, "reading");
  assert.equal(await service(async c => typeof (await c.query("SELECT app.helper_purge() n")).rows[0].n), "number");
  assert.deepEqual([(await turn(HELPER_NOTICE_VERSION)).reads, (await turn(HELPER_NOTICE_VERSION)).tell], [false, true], "this version needs the notice");
});

test("PLT-60 one repair, whatever happens at once: two taps, a tap with the typed word, the same event again", async () => {
  const send = harness();
  const before = await count("maintenance_tickets");
  const card = await send(say(words)), handle = handleIn(card);
  assert.match(card, /冷氣：不冷，昨天開始（小幫手整理）/);
  assert.equal(await count("maintenance_tickets"), before, "nothing exists before the tap");
  const first = tap(handle);
  const all = await Promise.all([first, tap(handle), say("確認"), first].map(raw => harness()(raw)));
  assert.equal(all.filter(reply => reply.includes("報修已送出")).length, 1);
  assert.match(await send(tap(handle)), /此筆已確認，無法重複操作。/);
  assert.equal(await count("maintenance_tickets"), before + 1);
  const row = (await db.query(`SELECT t.lease_id::text lease,t.reported_by_user::text "user",t.status::text,t.title,t.description,t.org_id::text org,
    (SELECT count(*)::int FROM ticket_comments c WHERE c.ticket_id=t.id AND c.status_to='open') opened FROM maintenance_tickets t WHERE t.description LIKE '%小幫手整理%'`)).rows[0];
  assert.deepEqual(row, { lease, user: USERS.tenant, status: "open", title: "冷氣：不冷", org: ORG_ID, opened: 1,
    description: "冷氣：不冷，昨天開始（小幫手整理）\n方便的時段：週末（小幫手整理）" });
  assert.equal(await count("app.helper_draft_sources"), 0, "our copy of the words is gone");
});

test("PLT-60 only the reporter, in that group, on that draft", async () => {
  const send = harness();
  assert.equal(await choose("ai", USERS.tenant2), false, "no group of theirs");
  const handle = handleIn(await send(say(words)));
  assert.match(await send(tap(handle, other)), /請由報修的租客確認。/);
  assert.equal(await send(tap(handle, other, group2)), "", "a real value from another group");
  assert.equal(await send(tap(newHandle().data)), "", "an invented value");
  assert.equal(await send(say("確認", other)), "");
  assert.match(await send(tap(handle, null)), /請報修的租客輸入「確認」。/);
  assert.equal(await send(tap(handle, null)), "", "once per draft");
  assert.equal(await made(), 0);
  const newer = handleIn(await send(say(words)));
  assert.match(await send(tap(handle)), /狀態已變更，請重新整理。/, "an old button");
  assert.match(await send(tap(newer)), /報修已送出/);
  assert.equal(await made(), 1);
  // The one group is now somebody else's: a value from the earlier group means nothing there.
  const last = handleIn(await send(say(words)));
  await send(event("leave", {}, null));
  await prepare(otherLease, theirs, "f0123456789abcdef0123456");
  assert.match(await send(say("f0123456789abcdef0123456", other, group2)), /此群組已完成設定/);
  assert.equal(await send(tap(last, other, group2), tap(last, ron, group2), tap(last)), "");
  assert.equal(await made(), 1);
});

test("PLT-60 a draft LINE did not take cannot be confirmed, by tap or by word", async () => {
 
  for (const mode of ["failed", "timeout"] as const) {
    const handle = handleIn(await harness(reader, mode)(say(words)));
    assert.equal(await count("app.helper_drafts", "closed_at IS NULL AND presented_at IS NOT NULL"), 0, mode);
    const send = harness();
    assert.equal(await send(say("確認")), "", mode);
    assert.equal(await send(tap(handle, null)), "", mode);
    assert.match(await send(tap(handle)), /狀態已變更，請重新整理。/, mode);
  }
  assert.equal(await made(), 0);
  const send = harness(); handleIn(await send(say(words)));
  assert.equal(await send(say("@室友 確認")), "");
  assert.match(await send(say("確認")), /報修已送出/);
});

test("PLT-60 「確認」 is refused when the person, the lease, the switch or the place changed meanwhile", async () => {
  const send = harness();
  const changes: [string, string][] = [
    [`UPDATE leases SET status='terminated' WHERE id='${lease}'`, `UPDATE leases SET status='active' WHERE id='${lease}'`],
    [`UPDATE contacts SET archived_at=now() WHERE org_id='${ORG_ID}' AND user_id='${USERS.tenant}'`, `UPDATE contacts SET archived_at=NULL WHERE org_id='${ORG_ID}' AND user_id='${USERS.tenant}'`],
    [`UPDATE organizations SET feature_flags=feature_flags-'helper_group_test' WHERE id='${ORG_ID}'`, `UPDATE organizations SET feature_flags=feature_flags||'{"helper_group_test":true}'::jsonb WHERE id='${ORG_ID}'`],
    [`UPDATE properties SET archived_at=now() WHERE id=(SELECT property_id FROM leases WHERE id='${lease}')`, `UPDATE properties SET archived_at=NULL WHERE id=(SELECT property_id FROM leases WHERE id='${lease}')`],
  ];
  const handle = handleIn(await send(say(words)));
  for (const [off, on] of changes) {
    await db.query(off);
    assert.doesNotMatch(await send(tap(handle)), /報修已送出/, off);
    await db.query(on);
  }
  assert.equal(await made(), 0);
  assert.match(await send(tap(handle)), /報修已送出/, "unchanged again: the draft still works");
});

test("PLT-69-AC3 unsend and edit: the old button stops, our copy goes, and a finished repair stays", async () => {
  const send = harness();
  const gone = handleIn(await send(say(words, ron, group, "m-first")));
  assert.equal(await send(event("unsend", { unsend: { messageId: "m-first" } })), "");
  assert.equal(await count("app.helper_draft_sources"), 0);
  assert.match(await send(tap(gone)), /訊息已收回，這筆報修沒有建立。/);
  const old = handleIn(await send(say(words, ron, group, "m-second")));
  const edited = handleIn(await send(event("messageEdited", { message: { id: "m-second", type: "text", text: "冷氣不冷" } })));
  assert.match(await send(tap(old)), /狀態已變更/);
  assert.match(await send(tap(edited)), /報修已送出/);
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
  const handle = handleIn(await slow(say("週末", ron, group, "m-answer")));
  await slow(event("unsend", { unsend: { messageId: "m-answer" } }));
  assert.match(await slow(tap(handle)), /訊息已收回，這筆報修沒有建立。/); assert.equal(await slow(say("確認")), "");
  assert.equal(await made(), 0);
  await db.query("UPDATE app.helper_gone_messages SET created_at=now()-interval '3 days'"); await service(c => c.query("SELECT app.helper_purge()"));
  assert.equal(await count("app.helper_gone_messages"), 0);
});

test("PLT-60 時效: at its limit a draft cannot be read or confirmed, before any purge has run", async () => {
  const send = harness();
  const handle = handleIn(await send(say(words, ron, group, "m-old")));
  await db.query("UPDATE app.helper_drafts SET created_at=now()-interval '24 hours',expires_at=now()-interval '1 millisecond' WHERE closed_at IS NULL");
  const { id, version } = (await db.query("SELECT id,version FROM app.helper_drafts WHERE closed_at IS NULL")).rows[0];
  // Another call holds the row, so nothing can close it now: the date alone must be enough.
  const holder = new Client({ connectionString: process.env.DATABASE_URL }); await holder.connect();
  try {
    await holder.query("BEGIN"); await holder.query("SELECT 1 FROM app.helper_drafts WHERE id=$1 FOR SHARE", [id]);
    assert.equal(await send(say("確認")), "", "turn");
    const form = await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v);
    assert.deepEqual([form.leaseId, form.draftId, form.item, form.slots], [lease, null, null, []]);
  } finally { await holder.query("ROLLBACK").catch(() => {}); await holder.end(); }
  assert.equal(await count("app.helper_drafts", "state='review' AND closed_at IS NULL"), 1, "not closed yet");
  assert.equal(await service(async c => (await c.query("SELECT app.helper_draft_presented($1,$2) v", [id, version])).rows[0].v), false);
  assert.equal(await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_sent($1,$2) v", [lease, id])).rows[0].v), false);
  assert.match(await send(tap(handle)), /狀態已變更/); assert.equal(await made(), 0);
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
  assert.equal(await send(say("大家好", other)), "");
  assert.equal(await count("app.helper_draft_sources"), 0);
});

test("PLT-60 one repair per draft: the form opened from a draft is refused once that draft was confirmed, closed or sent", async () => {
  const sessionId = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS.tenant, randomUUID()]);
  const session = { orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", email: "", name: "Synthetic",
    userId: USERS.tenant, sessionId, kind: "tenant", role: null, leaseId: lease } as unknown as Session;
  const send = harness();
  const opened = async () => { const handle = handleIn(await send(say(words)));
    return { handle, helperDraft: (await person(USERS.tenant, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v)).draftId as string }; };
  const submit = (helperDraft?: string) => createTicket(session, { leaseId: lease, category: "other", title: "表單", description: "", ...(helperDraft === undefined ? {} : { helperDraft }) });
  const total = () => count("maintenance_tickets"), start = await total();

  const confirmed = await opened();
  assert.match(await send(tap(confirmed.handle)), /報修已送出/);
  await assert.rejects(submit(confirmed.helperDraft), /errors\.helperDraftChanged/);
  assert.equal(await total(), start + 1, "confirmed in the group: the form makes no second one");

  const sent = await opened();
  assert.ok(await submit(sent.helperDraft));
  await assert.rejects(submit(sent.helperDraft), /errors\.helperDraftChanged/);
  assert.match(await send(tap(sent.handle)), /狀態已變更/);
  assert.equal(await total(), start + 2, "sent as a form: neither the group nor the form makes a second one");

  const both = await opened();
  const results = await Promise.allSettled([submit(both.helperDraft), harness()(tap(both.handle)), submit(both.helperDraft)]);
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
  assert.equal(await count("app.helper_draft_sources"), 0);
  await send(say("冷氣不冷"));
  const handle = handleIn(await send(say("週末")));
  await db.query("UPDATE app.helper_drafts SET created_at=now()-interval '25 hours',expires_at=now()-interval '1 hour' WHERE closed_at IS NULL");
  assert.equal(await send(say("確認")), "");
  assert.match(await send(tap(handle)), /狀態已變更/);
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
  const handle = handleIn(await send(say(words)));
  const form = (user: string) => person(user, async c => (await c.query("SELECT app.helper_form_read($1) v", [ORG_ID])).rows[0].v);
  const draftId = (await db.query("SELECT id FROM app.helper_drafts WHERE closed_at IS NULL")).rows[0].id;
  assert.deepEqual(await form(USERS.tenant), { leaseId: lease, draftId, item: "冷氣", symptom: "不冷", started: "昨天開始", slots: ["weekend"] });
  assert.equal(await form(USERS.tenant2), null, "another lease's tenant sees nothing of it");
  assert.equal(await form(USERS.admin), null);
  const sent = (user: string, id: string | null) => person(user, async c => (await c.query("SELECT app.helper_form_sent($1,$2) v", [lease, id])).rows[0].v);
  assert.equal(await sent(USERS.tenant2, null), true); assert.equal(await sent(USERS.tenant2, draftId), false);
  assert.equal(await count("app.helper_drafts", "closed_at IS NULL"), 1, "nobody else can end it");
  assert.equal(await sent(USERS.tenant, null), true);
  assert.match(await send(tap(handle)), /狀態已變更/);
  assert.equal(await made(), 0);
});
