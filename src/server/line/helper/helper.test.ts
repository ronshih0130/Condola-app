import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { WebhookEvent } from "../webhook";
import { runCheck } from "../../assistant/check";
import { helperTenantAudience } from "../../helper-report";
import type { Session } from "../../types";
import { runAiCheck } from "./ai-check";
import { groupCleanUp, HELPER_WINDOW_MAX_MS, helperWindow, ownerGroupsLive } from "./config";
import { readHelperEvent } from "./events";
import { groupHash, normalizePhrase } from "./hashes";
import { aiMonth, purgeHelper } from "./purge";
import { createHelperReplyTransport } from "./reply-transport";
import { createHelperResponder, type HelperDeps } from "./respond";
import { helperSheetLiffId, sheetDonePage } from "./sheet-done";
import type { HelperStore } from "./store";
import { answerEvents } from "../webhook";

const now = new Date("2026-12-22T04:00:00Z");
const env = { CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: "2026-12-29T00:00:00+08:00", LINE_PLATFORM_ENABLED: "true" };
const channel = { channelId: "channel", providerId: "provider", identityPepper: "pepper", destination: "U" + "f".repeat(32) };
const person = "U" + "a".repeat(32), groupId = "C" + "b".repeat(32), phrase = "0123456789abcdef01234567";
let serial = 0;
type Raw = Record<string, unknown>;
const event = (type: string, body: Raw = {}, source: Raw = { type: "group", groupId, userId: person }) =>
  ({ webhookEventId: `event-${++serial}`, type, timestamp: now.getTime(), replyToken: "token", source, ...body }) as unknown as WebhookEvent;
const say = (text: string, extra: Raw = {}, source?: Raw) => event("message", { message: { id: "m1", type: "text", text, ...extra } }, source);

function setup(over: Partial<HelperStore> = {}, deps: Partial<HelperDeps> = {}) {
  const calls: unknown[][] = [], logs: string[] = [];
  const record = <A extends unknown[], R>(name: string, result: (...args: A) => Promise<R>) => (...args: A) => { calls.push([name, ...args]); return result(...args); };
  const store: HelperStore = {
    greet: record("greet", over.greet ?? (async () => true)),
    joined: record("joined", over.joined ?? (async () => null)),
    parted: record("parted", over.parted ?? (async () => {})),
    speaker: record("speaker", over.speaker ?? (async () => "staff" as const)),
    redeem: record("redeem", over.redeem ?? (async () => "linked")),
    context: record("context", over.context ?? (async () => ({ setupId: "22222222-2222-4222-8222-222222222222", orgId: "11111111-1111-4111-8111-111111111111", company: "範例物業", phone: "02-2700-1234", isTenant: false }))),
    left: record("left", over.left ?? (async () => {})),
    noticeRound: async () => 0, told: record("told", over.told ?? (async () => {})),
    turn: record("turn", over.turn ?? (async () => null)),
    begin: record("begin", over.begin ?? (async (_channel, _group, _person, _message, text) => ({ id: "d", version: 1, text, replaced: false }))),
    answer: record("answer", over.answer ?? (async (_draft, version) => version + 1)),
    show: record("show", over.show ?? (async () => true)),
    press: record("press", over.press ?? (async () => null)),
    presented: record("presented", over.presented ?? (async () => true)),
    unclear: record("unclear", over.unclear ?? (async () => true)),
    drop: record("drop", over.drop ?? (async () => true)),
    gone: record("gone", over.gone ?? (async () => {})),
    sayOnce: record("sayOnce", over.sayOnce ?? (async () => true)),
    confirm: record("confirm", over.confirm ?? (async () => null)),
    entry: record("entry", over.entry ?? (async () => ({ mode: "unified" as const, liffId: "1234567890-local" }))),
  };
  const respond = createHelperResponder({ env, now: () => now, store, owners: async () => null, log: code => logs.push(code), ...deps });
  return { calls, logs, respond, run: async (raw: WebhookEvent, fresh = true) => (await respond.answer(raw, channel, fresh)).messages };
}
const NOTICE = "我會讀取此群組的訊息，並把看起來像報修的訊息和後續回覆交給外部 AI 服務整理，資料可能傳到美國。僅保存處理事項所需的內容。";
const VISIBLE = "報修內容和你方便的時段，群組裡的人都看得到。";
const texts = (messages: readonly { type: string }[]) => JSON.stringify(messages);

test("PLT-60 the helper runs only on staging, before its end time, at most 31 days ahead", async () => {
  assert.ok(helperWindow(env, now));
  const at = (ms: number) => new Date(now.getTime() + ms).toISOString();
  const closed = [{ CONDOLA_ENV: "production" }, { CONDOLA_ENV: undefined }, { CONDOLA_ENV: "Staging" }, { CONDOLA_ENV: "development" },
    { HELPER_GROUP_TEST_UNTIL: undefined }, { HELPER_GROUP_TEST_UNTIL: "" }, { HELPER_GROUP_TEST_UNTIL: "2026-12-29" },
    { HELPER_GROUP_TEST_UNTIL: "2026-12-29T00:00:00" }, { HELPER_GROUP_TEST_UNTIL: "true" }, { HELPER_GROUP_TEST_UNTIL: at(0) },
    { HELPER_GROUP_TEST_UNTIL: at(-1000) }, { HELPER_GROUP_TEST_UNTIL: at(HELPER_WINDOW_MAX_MS + 1000) }];
  for (const change of closed) {
    assert.equal(helperWindow({ ...env, ...change }, now), null, JSON.stringify(change));
    const s = setup({}, { env: { ...env, ...change } });
    for (const raw of [event("join"), say("瓦斯味"), say(phrase)]) assert.deepEqual(await s.run(raw), []);
    assert.deepEqual(s.calls, [], "nothing is even looked up");
    // Deleting goes on after the test, on staging only.
    for (const raw of [event("leave"), event("unsend", { unsend: { messageId: "m" } })]) assert.deepEqual(await s.run(raw), []);
    assert.deepEqual(s.calls.map(c => c[0]), { ...env, ...change }.CONDOLA_ENV === "staging" ? ["left", "gone"] : []);
  }
  assert.ok(helperWindow({ ...env, HELPER_GROUP_TEST_UNTIL: at(HELPER_WINDOW_MAX_MS) }, now));
});

/** Production with both of its settings and the key for LINE addresses. */
const live = { CONDOLA_ENV: "production", LINE_PLATFORM_ENABLED: "true", LINE_GROUP_CLEAN_UP: "true", OWNER_GROUP_LIVE: "true", LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
test("PLT-60 production is closed to groups by default, never opens without the clean-up, and never opens to tenants' groups", async () => {
  assert.equal(ownerGroupsLive(live), true); assert.equal(helperWindow({ ...live, HELPER_GROUP_TEST_UNTIL: env.HELPER_GROUP_TEST_UNTIL }, now), null, "the tenants' helper stays closed");
  for (const over of [{ CONDOLA_ENV: "staging" }, { CONDOLA_ENV: "Production" }, { CONDOLA_ENV: undefined }, { LINE_GROUP_CLEAN_UP: undefined }, { LINE_GROUP_CLEAN_UP: "TRUE" }, { OWNER_GROUP_LIVE: undefined }, { OWNER_GROUP_LIVE: "1" }, { LINE_RECIPIENT_ENCRYPTION_KEY: undefined }, { LINE_RECIPIENT_ENCRYPTION_KEY: " " }, { LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(16).toString("base64") }]) assert.equal(ownerGroupsLive({ ...live, ...over }), false, JSON.stringify(over));
  assert.deepEqual([{ CONDOLA_ENV: "staging" }, { CONDOLA_ENV: "production" }, { CONDOLA_ENV: "production", LINE_GROUP_CLEAN_UP: "true" }, { CONDOLA_ENV: "local", LINE_GROUP_CLEAN_UP: "true" }].map(groupCleanUp), [true, false, true, false]);
  // The tenant's form, the sheet in LINE and the two made-up lists, each with what would open it on staging.
  const open = { ...live, HELPER_GROUP_TEST_UNTIL: env.HELPER_GROUP_TEST_UNTIL, HELPER_SHEET_LIFF_ID: "1234567890-abcdefgh", CRON_SECRET: "local-cron" }, there = { ...open, CONDOLA_ENV: "staging" }, tenant = { kind: "tenant" } as Session;
  assert.deepEqual([there, open].map(one => [helperTenantAudience(tenant, one, now), helperSheetLiffId(one, now)]), [[true, "1234567890-abcdefgh"], [false, null]]); assert.equal(sheetDonePage(open, now).status, 404);
  const list = () => new Request("https://local.invalid/api/cron/helper-ai-check?part=99", { method: "POST", headers: { "x-cron-secret": "local-cron" } }), noOne = async () => { throw new Error("nobody is asked"); };
  for (const [one, status] of [[there, 400], [open, 404]] as const) { assert.equal((await runAiCheck(list(), { env: one, now })).status, status); assert.equal((await runCheck(list(), { env: one, now }, [{ id: 1, text: "範例" }], () => ({}), noOne)).status, status); }
  // Nobody's group of owners: whatever comes, the tenants' helper isn't even asked.
  const s = setup({}, { env: live }), other = setup({}, { env: live, owners: async () => ({ messages: [], unread: true }) });
  for (const raw of [event("join"), say("瓦斯味"), say(phrase), event("leave"), event("unsend", { unsend: { messageId: "m" } }), event("memberJoined", { joined: { members: [{ userId: "Uperson" }] } })]) { assert.deepEqual(await s.run(raw), []); assert.deepEqual(await other.run(raw), []); }
  // The two cases in which the tenants' helper acts on what the owners' part left unread.
  assert.deepEqual(await other.run(event("messageEdited", { message: { id: "m", type: "text", text: "瓦斯味" } })), []); assert.deepEqual([s.calls, other.calls], [[], []]);
});

test("PLT-60-AC5 join: the approved sentences and the AI notice, no button, only while a phrase is waiting", async () => {
  assert.deepEqual(await setup().run(event("join")), [{ type: "text",
    text: `我是租多啦小幫手。此群組完成設定後，在這裡說哪裡壞了，我會幫你整理成報修單。\n${NOTICE}` }]);
  assert.deepEqual(await setup({ greet: async () => false }).run(event("join")), []);
});

test("PLT-69 told, not asked: the reply to the phrase always says it, and counts only once LINE took it", async () => {
  const told = (s: ReturnType<typeof setup>) => s.calls.filter(call => call[0] === "told");
  const joining = setup(), join = await joining.respond.answer(event("join"), channel, true);
  assert.ok(texts(join.messages).includes(NOTICE));
  assert.equal(join.accepted, undefined, "the tenant may join the group later, so the joining message does not count");
  const s = setup(), answer = await s.respond.answer(say(phrase), channel, true);
  assert.ok(texts(answer.messages).includes(NOTICE)); assert.equal(answer.messages.length, 1);
  assert.deepEqual(told(s), []); await answer.accepted!();
  assert.equal(told(s).length, 1); assert.match(String(told(s)[0][2]), /^[0-9a-f]{64}$/);
  // Not noted, even at the second try: a code, no error. The group is then told again before anything is read.
  let tries = 0;
  const down = setup({ told: async () => { tries++; throw new Error("private"); } });
  await (await down.respond.answer(say(phrase), channel, true)).accepted!();
  assert.deepEqual([tries, down.logs], [2, ["notice_not_saved"]]);
});
test("PLT-60 phrase: only the right result is answered; every other result is silence and a code without any id", async () => {
  const ok = setup();
  const reply = await ok.run(say(` ${phrase.toUpperCase()} `));
  assert.equal(reply.length, 1);
  assert.ok(texts(reply).includes(`此群組已完成設定。需要協助時，請 @租多啦小幫手。\\n東西壞了，直接在這裡說就可以。例如：「冷氣不冷，平日晚上在家」。\\n${NOTICE}\\n${VISIBLE}`), texts(reply));
  assert.match(texts(reply), /"label":"小幫手可以幫你做什麼","uri":"https:\/\/liff\.line\.me\/1234567890-local\?portal=tenant&org=[0-9a-f-]+&next=%2Ft%2Fhelper"/);
  assert.doesNotMatch(JSON.stringify(ok.calls), new RegExp(`${phrase}|${person}|${groupId}`), "only hashes reach the store");
  for (const code of ["wrong", "used", "expired", "locked", "other_identity", "already_linked", "lease_not_ready", "tenant_not_joined"]) {
    const s = setup({ redeem: async () => code });
    assert.deepEqual(await s.run(say(phrase)), []);
    assert.deepEqual(s.logs, [`phrase_${code}`]);
  }
  const nobody = setup();
  assert.deepEqual(await nobody.run(say(phrase, {}, { type: "group", groupId })), []);
  assert.deepEqual([nobody.calls, nobody.logs], [[], ["phrase_no_user_id"]]);
  const again = setup();
  assert.deepEqual(await again.run(say(phrase), false), []);
  assert.deepEqual(again.calls, [], "a repeated event does not try the phrase again");
});
test("PLT-60 phrase: ordinary talk is never an attempt", async () => {
  for (const text of ["你好", "0912345678", "abc123", "f".repeat(23), "f".repeat(65), "g".repeat(32), `我的代碼 ${phrase}`]) {
    assert.equal(normalizePhrase(text), null, text);
    const s = setup();
    assert.deepEqual(await s.run(say(text)), []);
    assert.ok(!s.calls.some(c => c[0] === "redeem")); // Spec-Change: PLT-60-AC8 (piece 2): ordinary talk looks for an open draft.
  }
});

type Sent = { token: string; text: string };
function delivery(over: Partial<HelperStore> = {}, deps: Partial<HelperDeps> = {}, status: "accepted" | "failed" | "timeout" = "accepted") {
  const s = setup(over, deps), sent: Sent[] = [];
  const reply = async (token: string, messages: readonly { type: string }[]) => { sent.push({ token, text: texts(messages) }); return { status }; };
  return { ...s, sent, deliver: (raws: WebhookEvent[], fresh = true) =>
    answerEvents(raws.map(e => ({ e, fresh })), channel, { helper: s.respond, transport: { reply } }) };
}
test("PLT-69-AC3 an unsend does not wait behind slow answers in the same delivery, and is handled once", async () => {
  let release: () => void = () => {};
  const d = delivery({ greet: () => new Promise<boolean>(resolve => { release = () => resolve(false); }) });
  const work = d.deliver([event("join"), event("unsend", { unsend: { messageId: "m" } })]);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(d.calls.some(c => c[0] === "gone"), "the join is still waiting");
  release(); await work;
  assert.equal(d.calls.filter(c => c[0] === "gone").length, 1); assert.deepEqual(d.sent, []);
});
test("PLT-60 the phrase and a report in one delivery: one after the other, so the report is answered once the group is linked", async () => {
  let linked = false;
  const d = delivery({ redeem: async () => { await new Promise(resolve => setTimeout(resolve, 10)); linked = true; return "linked"; }, speaker: async () => linked ? "unknown" : null });
  await d.deliver([{ ...say(phrase), replyToken: "phrase" }, { ...say("冷氣不冷"), replyToken: "report" }] as WebhookEvent[]);
  assert.deepEqual(d.sent.map(one => one.token), ["phrase", "report"]); assert.match(d.sent[1].text, /要建立報修嗎？/);
});
test("PLT-60 a refused or lost reply is never sent again", async () => {
  for (const status of ["failed", "timeout"] as const) {
    const refused = delivery({}, {}, status); await refused.deliver([say(phrase)]); assert.equal(refused.sent.length, 1, status);
  }
});

test("PLT-60-AC6 silence: ordinary talk, stickers, taps, unsend, rooms, one-to-one chats and malformed events", async () => {
  const quiet = [say("大家好"), event("message", { message: { id: "m", type: "sticker" } }), event("message", { message: { id: "m", type: "image" } }),
    event("postback", { postback: { data: "x" } }), event("unsend", { unsend: { messageId: "m" } }), event("memberJoined"), event("message", { message: null }),
    event("message", { message: { type: "text", text: 5 } }), event("join", {}, { type: "room", roomId: "R" }), say("瓦斯", {}, { type: "user", userId: person }),
    say("瓦斯", {}, { type: "group", groupId: "not-a-group" })];
  // Spec-Change: PLT-60-AC8 / PLT-69-AC3 (piece 2): talk by a known person now looks for that person's open draft, and an
  // unsend deletes our copy. Both still say nothing; everything else still reaches no store call at all.
  // Spec-Change: PLT-78-AC2: whoever is not a tenant of the lease is looked up, so that another party pauses the group; people joining are handled.
  // A photo or a sticker tells who is in the group just as well; its content is never read.
  const looks: Record<string, string[]> = { 0: ["turn", "speaker"], 1: ["speaker"], 2: ["speaker"], 4: ["gone"], 5: ["joined"] };
  for (const [index, raw] of quiet.entries()) { const s = setup(); assert.deepEqual(await s.run(raw), []); assert.deepEqual(s.calls.map(c => c[0]), looks[index] ?? []); }
  const gone = setup(); assert.deepEqual(await gone.run(event("leave")), []); assert.deepEqual(gone.calls.map(c => c[0]), ["left"]);
});
test("PLT-60 mentions: the helper by LINE's own mark or typed name; other people's names are not the helper", () => {
  const read = (raw: WebhookEvent) => { const e = readHelperEvent(raw, channel.destination); assert.ok(e && (e.kind === "message" || e.kind === "edit")); return [e.mentioned, e.others, e.text]; };
  assert.deepEqual(read(say("@小幫手 冷氣壞了", { mention: { mentionees: [{ index: 0, length: 4, isSelf: true }] } })), [true, false, "冷氣壞了"]);
  assert.deepEqual(read(say("@小幫手 好", { mention: { mentionees: [{ index: 0, length: 4, userId: channel.destination }] } })), [true, false, "好"]);
  assert.deepEqual(read(say("@租多啦小幫手 好")), [true, false, "好"]);
  assert.deepEqual(read(say("@小幫手 @室友 好", { mention: { mentionees: [{ index: 0, length: 4, isSelf: true }, { index: 5, length: 3, userId: person }] } })), [true, true, "好"]);
  assert.deepEqual(read(say("@室友 好", { mention: { mentionees: [{ index: 0, length: 3, userId: person }] } })), [false, true, "好"]);
  assert.deepEqual(read(say("好", { mention: { mentionees: [null, { index: -1, length: 900 }] } })), [false, true, "好"]);
  assert.notEqual(groupHash("p", groupId, "k"), groupHash("p", groupId, "other"));
  const asked = readHelperEvent(say("@租多啦小幫手 好"), channel.destination)!; for (const key of ["text", "mentioned"]) assert.ok(Object.getOwnPropertyDescriptor(asked, key)?.get, `${key} is only made when somebody asks for it`);
});

test("PLT-60 the helper can only reply: one endpoint, one method, gated at the moment of sending", async () => {
  const sent: { url: string; body: string }[] = [];
  const fetchImpl = (async (url: unknown, init: RequestInit) => { sent.push({ url: String(url), body: String(init.body) }); return new Response(null, { status: 200 }); }) as typeof fetch;
  const make = (over: Raw = {}) => createHelperReplyTransport({ env: { ...env, ...over } as never, now: () => now, fetchImpl, resolveAccessToken: async () => "local-token" });
  assert.deepEqual(Object.keys(make()), ["reply"]);
  const message = [{ type: "text" as const, text: "local" }];
  assert.deepEqual(await make().reply("t", message, "channel"), { status: "accepted" });
  assert.equal(sent.length, 1); assert.ok(sent[0].url.startsWith("https://api.line.me/") && sent[0].url.endsWith("/message/reply"));
  assert.deepEqual(JSON.parse(sent[0].body), { replyToken: "t", messages: message });
  for (const over of [{ CONDOLA_ENV: "production" }, { HELPER_GROUP_TEST_UNTIL: undefined }, { LINE_PLATFORM_ENABLED: "false" }])
    assert.deepEqual(await make(over).reply("t", message, "channel"), { status: "failed" });
  for (const over of [{ OWNER_GROUP_LIVE: undefined }, { LINE_GROUP_CLEAN_UP: undefined }, { LINE_RECIPIENT_ENCRYPTION_KEY: undefined }, { LINE_PLATFORM_ENABLED: "false" }]) assert.deepEqual(await make({ ...live, ...over }).reply("t", message, "channel"), { status: "failed" });
  assert.equal(sent.length, 1); assert.deepEqual(await make(live).reply("t", message, "channel"), { status: "accepted" }, "groups of owners in production"); sent.length = 1;
  assert.deepEqual(await make().reply("t", message), { status: "failed" }, "no guessed channel");
  assert.deepEqual(await make().reply("t", Array(6).fill(message[0]), "channel"), { status: "failed" });
  assert.equal(sent.length, 1);
  assert.equal((await createHelperReplyTransport({ env, now: () => now, fetchImpl: (async () => { throw new Error("down"); }) as never,
    resolveAccessToken: async () => "local-token" }).reply("t", message, "channel")).status, "timeout");
  // One dropped connection while looking up the channel token must not cost the reply; two give up without a request.
  for (const [misses, status] of [[1, "accepted"], [2, "failed"]] as const) for (const miss of [async () => null, async () => { throw new Error("dropped"); }]) {
    let looks = 0; const before: number = sent.length;
    const transport = createHelperReplyTransport({ env: env as never, now: () => now, fetchImpl, resolveAccessToken: async () => looks++ < misses ? miss() : "local-token" });
    assert.deepEqual(await transport.reply("t", message, "channel"), { status });
    assert.deepEqual([looks, sent.length - before], [2, status === "accepted" ? 1 : 0]);
  }
});
test("PLT-60 no path from the helper to push, multicast, a direct message, Email or another sender", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url)), owners = path.join(dir, "../owner-group");
  const filesOf = (folder: string) => readdirSync(folder).filter(file => file.endsWith(".ts") && !file.includes(".test."));
  assert.ok(filesOf(dir).length >= 8); assert.ok(filesOf(owners).length >= 3);
  const helper = ["node:crypto", "@/i18n/lanes/line-helper", "../../db", "../../errors", "../../b088-visit-rules", "../../cron-auth", "../group-link", "../liff-url", "../config", "../identity-hash", "../secrets"];
  // The owners' part is reached from one file, and is held to the same rules as the helper itself.
  const allowed = (folder: string, file: string) => new Set(folder === owners
    ? [...(file === "members.ts" ? ["../identity-hash", "../recipient-crypto"] : file === "store.ts" ? ["../../legal-versions"] : file === "places.ts" ? ["../helper/ai-text"] : file === "words.ts" ? ["../../format"] : []), "@/i18n/lanes/line-owner-group", "../../db", "../../money", "../../assistant/clean", "../group-link", "../liff-url", "../secrets", "../helper/ai-call", "../helper/messages"]
    : file === "respond.ts" ? [...helper, "../owner-group/read", "../owner-group/respond"] : helper);
  for (const folder of [dir, owners]) for (const file of filesOf(folder)) {
    const source = readFileSync(path.join(folder, file), "utf8");
    assert.doesNotMatch(source.replace(/\b(?:cuts|items|kept|calls|results|invented|missed|wrong|extra)\.push\(/g, ""), /\bpush\b|multicast|narrowcast|broadcast|preparePush|dispatchLinePush|sendMail|resend/i, file);
    for (const [, type, from] of source.matchAll(/^import (type )?.*? from "([^"]+)";$/gm))
      assert.ok(type || from.startsWith("./") || allowed(folder, file).has(from), `${file} imports ${from}`);
    // Two ways out, each with one fixed address: LINE's reply endpoint, and the model (tested in ai.test.ts).
    if (folder === dir && file === "ai-call.ts") {
      assert.deepEqual(source.match(/https?:\/\/[^"]*/g), ["https://api.anthropic.com"]); assert.doesNotMatch(source, /transport|line\.me/);
    // One more address that is only read: what LINE calls a group.
    } else if (folder === owners && file === "look.ts") {
      assert.deepEqual(source.match(/https?:\/\/[^`]*/g), ["https://api.line.me/v2/bot/group/${groupId}/summary"]);
      assert.deepEqual(source.match(/method: "[A-Z]+"/g), ['method: "GET"']); assert.doesNotMatch(source, /\bbody\b|transport/);
    // And one that says whether somebody we know is in the group: only the status is looked at.
    } else if (folder === owners && file === "members.ts") {
      assert.deepEqual(source.match(/https?:\/\/[^`]*/g), ["https://api.line.me/v2/bot/group/${groupId}/member/${userId}"]);
      assert.deepEqual(source.match(/method: "[A-Z]+"/g), ['method: "GET"']); assert.doesNotMatch(source, /transport|\.(?:json|text|arrayBuffer|blob)\(/);
    // The made-up messages for the check hold one link as an example.
    } else if (folder === owners && file === "check-list.ts") {
      assert.deepEqual(source.match(/https?:\/\/[^"]*/g), ["https://example.com/news"]); assert.doesNotMatch(source, /\bfetch\b|transport/);
    } else if (file !== "reply-transport.ts") assert.doesNotMatch(source, /\bfetch\b|transport\.reply|["'`]https?:\/\//, file);
  }
  const route = readFileSync(path.join(dir, "../../../app/api/line/webhook/route.ts"), "utf8");
  assert.match(route, /transport: createHelperReplyTransport\(\)/);
  assert.doesNotMatch(route, /selectLineTransport|createLiveLineTransport/);
});

test("PLT-60 the purge runs on staging, in production only with its setting, twice a day, words first, each step tried twice, and never breaks the cron request", async () => {
  const ran: string[] = [], step = (name: string, fail = false) => async () => { ran.push(name); if (fail) throw new Error("down"); };
  await purgeHelper({ CONDOLA_ENV: "production" }, [step("words"), step("rows")]);
  assert.deepEqual(ran, []);
  await purgeHelper({ CONDOLA_ENV: "production", LINE_GROUP_CLEAN_UP: "true" }, [step("words"), step("rows")]);
  assert.deepEqual(ran.splice(0), ["words", "rows"]);
  await purgeHelper({ CONDOLA_ENV: "staging" }, [step("words"), step("rows")]);
  assert.deepEqual(ran.splice(0), ["words", "rows"]);
  const { error } = console; console.error = () => {};
  try { await purgeHelper({ CONDOLA_ENV: "staging" }, [step("words", true), step("rows")]); } finally { console.error = error; }
  assert.deepEqual(ran, ["words", "words", "rows"], "the rest still runs");
  assert.match(readFileSync("src/server/line/helper/purge.ts", "utf8"), /helper_words_expire\(\)"\), sql\("SELECT app\.helper_purge\(\)/);
  // The last step, so nothing waits for it. Below half it says nothing.
  assert.match(readFileSync("src/server/line/helper/purge.ts", "utf8"), /, \(\) => aiMonth\(\)\]\)/);
  for (const [share, full, said] of [[0, false, []], [49, false, []], [50, false, ["owner_group_month_half 2027-01 50%"]], [79, false, ["owner_group_month_half 2027-01 79%"]], [80, false, ["owner_group_month_four_fifths 2027-01 80%"]], [99, false, ["owner_group_month_four_fifths 2027-01 99%"]], [99, true, ["owner_group_limit_reached 2027-01 99% buttons_only"]]] as const) { const lines: string[] = []; await aiMonth(async () => ({ month: "2027-01", share, full }), line => lines.push(line)); assert.deepEqual(lines, [...said]); }
  const route = readFileSync("src/app/api/cron/purge-id-documents/route.ts", "utf8");
  // On its own and first: a failing lease expiry or ID purge cannot skip it, because both only start after it.
  const at = route.indexOf('  if (!dryRun && params.get("maintenance") === "1") await purgeHelper();\n  try {');
  assert.ok(at > route.indexOf("if (!cronAuthorized(") && at < route.indexOf("await expireLeases()") && at < route.indexOf("await runDueIdDocuments("));
  assert.equal(route.split("await purgeHelper()").length, 2);
  const morning = readFileSync("src/app/api/cron/reminders/route.ts", "utf8"), second = morning.indexOf("  await purgeHelper();\n  try {");
  assert.ok(second > morning.indexOf("if (!cronAuthorized(") && second < morning.indexOf("await runLocalRentReminders()"));
});
