import assert from "node:assert/strict";
import test from "node:test";
import { ownerGroupCopy } from "@/i18n/lanes/line-owner-group";
import type { WebhookEvent } from "../webhook";
import { startLink, startPage, startTokenHash, startTokenOf } from "../group-link";
import { groupHash } from "../helper/hashes";
import { createHelperResponder } from "../helper/respond";
import type { HelperStore } from "../helper/store";
import { HELPER_AI_KEY, type AiDeps } from "../helper/ai-call";
import { answerEvents } from "../webhook";
import { judgeOwner, OWNER_CHECK_LIST, ownerVerdict } from "./check-list";
import { createGroupLook } from "./look";
import { createGroupMembers } from "./members";
import { runOwnerCheck } from "../../assistant/check";
import { createOwnerReader, ownerChecked, ownerRequest, type OwnerReader } from "./read";
import { createOwnerGroup, OWNER_STOP, ownerAnswer } from "./respond";
import type { OwnerGroupAsk, OwnerGroupStep, OwnerGroupStore } from "./store";
import { providerUserHash } from "../identity-hash";
import { encryptRecipient } from "../recipient-crypto";

const now = new Date("2026-12-27T04:00:00Z"), env = { CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: "2027-01-05T00:00:00+08:00", LINE_PLATFORM_ENABLED: "true" };
const channel = { channelId: "channel", providerId: "provider", identityPepper: "pepper", destination: "U" + "f".repeat(32) };
const person = "U" + "a".repeat(32), groupId = "C" + "b".repeat(32), code = "0123456789abcdef01234567";
let serial = 0;
type Raw = Record<string, unknown>;
const event = (type: string, body: Raw = {}) => ({ webhookEventId: `event-${++serial}`, type, timestamp: now.getTime(), replyToken: "token", source: { type: "group", groupId, userId: person }, ...body }) as unknown as WebhookEvent;
const say = (text: string) => event("message", { message: { id: "m1", type: "text", text } });

function setup(over: Partial<OwnerGroupStore> = {}, name: string | null = "範例群組", read: OwnerReader = async () => null, where: Record<string, string> = env) {
  const calls: unknown[][] = [], tenants: string[] = [], logs: string[] = [], asks: unknown[] = [];
  const record = <A extends unknown[], R>(what: string, run: (...args: A) => Promise<R>) => (...args: A) => { calls.push([what, ...args]); return run(...args); };
  const store: OwnerGroupStore = {
    invite: record("invite", over.invite ?? (async () => false)), tappable: record("tappable", over.tappable ?? (async () => false)), tap: record("tap", over.tap ?? (async () => null)), named: record("named", over.named ?? (async () => {})), heard: record("heard", over.heard ?? (async () => null)),
    moved: record("moved", over.moved ?? (async () => null)), stop: record("stop", over.stop ?? (async () => true)), toAsk: record("toAsk", over.toAsk ?? (async () => [])), asked: record("asked", over.asked ?? (async () => {})), told: record("told", over.told ?? (async () => {})), removed: record("removed", over.removed ?? (async () => {})),
    mayRead: record("mayRead", over.mayRead ?? (async () => true)), answer: record("answer", over.answer ?? (async () => null)), holds: record("holds", over.holds ?? (async () => true)),
    called: record("called", over.called ?? (async () => null)),
    answered: record("answered", over.answered ?? (async () => {})), entry: record("entry", over.entry ?? (async () => ({ mode: "unified" as const, liffId: "1234567890-abcdefgh" }))),
  };
  // The tenants' helper behind it: only that it was reached matters.
  const helper = new Proxy({}, { get: (_, key: string) => async () => { tenants.push(key); return null; } }) as unknown as HelperStore;
  const log = (one: string) => logs.push(one);
  const keep = async <T>(run: () => Promise<T>, what: string) => { try { return await run(); } catch { log(what); return null; } };
  const respond = createHelperResponder({ env: where, now: () => now, store: helper, log, owners: createOwnerGroup({ store, look: async (...at) => { calls.push(["look", ...at]); return name; }, log, keep, read, members: async at => { asks.push(at); }, today: () => "2026-12-27", startLink: token => startLink(token, where) }) });
  return { calls, tenants, logs, asks, respond, answer: (raw: WebhookEvent, fresh = true) => respond.answer(raw, channel, fresh) };
}
const step = (one: OwnerGroupStep) => async () => one;
/** LINE's own mark on a message, or somebody else's. */
const mention = (text: string, who: Raw = { type: "user", userId: channel.destination, isSelf: true }) => event("message", { message: { id: "m5", type: "text", text, mention: { mentionees: [{ index: 0, length: 7, ...who }] } } });
const ask = (text: string) => mention(`@租多啦小幫手 ${text}`);

test("PLT-60 owners: another group goes to the tenants' helper as before", async () => {
  for (const [raw, reached] of [[say("冷氣不冷"), "speaker"], [event("memberJoined", { joined: { members: [{ userId: person }] } }), "joined"], [event("memberLeft", { left: { members: [{ userId: person }] } }), "parted"],
    [event("leave"), "left"], [event("join"), "greet"], [event("unsend", { unsend: { messageId: "m" } }), "gone"], [say(code), "redeem"]] as const) {
    const s = setup(); await s.answer(raw); assert.ok(s.tenants.includes(reached), reached);
  }
});
test("PLT-60 owners: added to a group, the account shows the button; the token goes to the group and its hash to the database", async () => {
  const s = setup({ invite: async () => true }), { messages } = await s.answer(event("join")), said = JSON.stringify(messages);
  assert.equal(messages.length, 1); for (const words of [ownerGroupCopy.start, ownerGroupCopy.startButton]) assert.ok(said.includes(words), words); assert.match(said, /屋主群組/);
  const [, address, token] = said.match(/"uri":"(https:\/\/staging\.condola\.app\/line-group\/([\w-]{43})\?openExternalBrowser=1)"/)!; assert.equal(said.match(/https?:/g)!.length, 1); assert.ok(address);
  assert.deepEqual(s.calls.map(call => call[0]), ["invite", "look", "named", "tappable"]); assert.deepEqual(s.calls[3].slice(1), [startTokenHash(token)]); assert.deepEqual(s.calls[0].slice(3), [startTokenHash(token), now]); assert.equal(s.calls[2][3], "範例群組");
  assert.doesNotMatch(JSON.stringify([s.calls.filter(call => call[0] !== "look"), s.logs]), new RegExp(`${token}|${person}|${groupId}`)); assert.deepEqual(s.tenants, []);
  const again = JSON.stringify((await s.answer(event("join", { timestamp: now.getTime() + 1 }))).messages); assert.ok(!again.includes(token), "every time another one"); assert.equal(token, startTokenOf(channel.identityPepper, "channel", groupHash("provider", groupId, "pepper"), now));
});
test("PLT-60 owners: no button when the database says no or can't tell, or when this server doesn't know its address", async () => {
  for (const [over, where, log] of [[{ invite: async () => false }, env, []], [{ invite: async () => { throw new Error("no database"); } }, env, ["owner_group_invite_not_saved"]], [{ invite: async () => true }, { ...env, CONDOLA_SITE_URL: "http://staging.condola.app" }, ["owner_group_no_link"]]] as const) {
    const s = setup(over, undefined, undefined, where); await s.answer(event("join")); assert.deepEqual(s.logs, log); assert.ok(s.tenants.includes("greet"), "the tenants' helper goes on"); assert.ok(!s.calls.some(call => call[0] === "look"));
  }
  const s = setup({ invite: async () => true }); assert.deepEqual(await s.answer(event("join"), false), { messages: [] }); assert.deepEqual(s.calls, [], "a repeated delivery");
});
test("PLT-60 owners: without a name the button is shown all the same, and the next message asks LINE again; it isn't read", async () => {
  const s = setup({ invite: async () => true, heard: step({ do: "look" }) }, null); assert.equal((await s.answer(event("join"))).messages.length, 1);
  await s.answer(say("大家好")); assert.deepEqual(s.calls.map(call => call[0]), ["invite", "look", "tappable", "heard", "look"]); assert.deepEqual(s.logs, ["owner_group_no_name", "owner_group_no_name"]);
  const phrase = setup({ heard: step({ do: "look" }) }); await phrase.answer(say(code)); assert.deepEqual(phrase.calls.map(call => call[0]), ["heard", "look", "named"]); assert.ok(phrase.tenants.includes("redeem"), "a tenants' code still counts here");
});
test("PLT-60 owners: while the button waits nobody's words are looked at; only a tenants' code that waits as well lets them through", async () => {
  for (const raw of [say(code), say("冷氣不冷"), say(ownerGroupCopy.startButton), event("messageEdited", { message: { id: "m6", type: "text", text: code } }), event("message", { message: { id: "m7", type: "image" } })]) {
    const s = setup({ heard: step({ do: "look", name: false, tap: false, text: false }) }); assert.deepEqual(await s.answer(raw), { messages: [] }); assert.deepEqual([s.calls.map(call => call[0]), s.tenants, s.logs], [["heard"], [], ["group_not_set_up"]]);
  }
  const unknown = setup({ heard: step({ do: "silent", unknown: true }) }); assert.deepEqual(await unknown.answer(say(code)), { messages: [] }); assert.deepEqual(unknown.tenants, [], "nor in a group nobody has set up");
  const both = setup({ heard: step({ do: "look", name: false, tap: true, text: true }) }); await both.answer(say(code)); assert.ok(both.tenants.includes("redeem")); assert.ok(!both.calls.some(call => call[0] === "tap"));
});
test("PLT-60 one tap: the button posts its own sentence, and only that whole sentence counts", async () => {
  const s = setup({ invite: async () => true, tappable: async () => true }), shown = JSON.stringify((await s.answer(event("join"))).messages);
  assert.ok(shown.includes(JSON.stringify({ type: "message", label: "啟用屋主群組", text: "啟用屋主群組" }))); assert.doesNotMatch(shown, /uri|http/); assert.ok(shown.includes(ownerGroupCopy.startTap) && !shown.includes(ownerGroupCopy.start), "never without the sentence that says so");
  for (const [tappable, words] of [[async () => false, ownerGroupCopy.start], [async () => null, ownerGroupCopy.startTap], [async () => { throw new Error("no database"); }, ownerGroupCopy.startTap]] as const) { const other = JSON.stringify((await setup({ invite: async () => true, tappable }).answer(event("join"))).messages); assert.match(other, /"uri":"https/); assert.ok(other.includes(words)); }
  const waits = { heard: step({ do: "look", name: false, tap: true, text: false }) };
  for (const text of ["啟用屋主群組。", " 啟用屋主群組", "請問要怎麼啟用屋主群組？", "啟用"]) { const other = setup(waits); assert.deepEqual(await other.answer(say(text)), { messages: [] }); assert.ok(!other.calls.some(call => call[0] === "tap"), text); }
  for (const raw of [event("messageEdited", { message: { id: "m8", type: "text", text: "啟用屋主群組" } })]) { const other = setup(waits); await other.answer(raw); assert.ok(!other.calls.some(call => call[0] === "tap"), "an edit"); }
  const nobody = setup({ ...waits, tap: async () => ({ do: "card", joined: now.getTime() }) }); assert.ok(JSON.stringify((await nobody.answer(event("message", { source: { type: "group", groupId }, message: { id: "m9", type: "text", text: "啟用屋主群組" } }))).messages).includes(ownerGroupCopy.signIn), "LINE didn't say who: the card"); assert.equal(nobody.calls.find(call => call[0] === "tap")![3], null);
  const later = setup({ heard: step({ do: "unread" }) }); assert.deepEqual(await later.answer(say("啟用屋主群組")), { messages: [] }); assert.ok(!later.calls.some(call => call[0] === "tap"), "a group in use");
  const owner = setup({ heard: step({ do: "read", groupId: "g" }) }, undefined, async () => assert.fail("not for the AI")); assert.deepEqual(await owner.answer(say("啟用屋主群組")), { messages: [] });
});
test("PLT-82-AC18 a message in a group that nobody has set up leaves one line in the log, without words or numbers", async () => {
  for (const [one, logs] of [[{ do: "silent", unknown: true }, ["group_not_set_up"]], [{ do: "look", name: false, tap: true, text: false }, ["group_not_set_up"]], [{ do: "look", name: false, tap: false, text: true }, []], [{ do: "silent" }, []]] as [OwnerGroupStep, string[]][]) {
    const s = setup({ heard: step(one) }); assert.deepEqual((await s.answer(say("我的電話是 0912345678"))).messages, []); assert.deepEqual(s.logs, logs, JSON.stringify(one)); }
});
test("PLT-60 one tap: whoever is recognised starts the group, everybody else gets the way to our page in the same words", async () => {
  const waits = { heard: step({ do: "look", name: false, tap: true, text: false }) }, tap = ownerGroupCopy.startButton;
  const known = setup({ ...waits, tap: async () => ({ do: "tell", round: 0 }) }), started = await known.answer(say(tap)); assert.ok(JSON.stringify(started.messages).includes(JSON.stringify(ownerGroupCopy.notice).slice(1, -1))); assert.equal(started.messages.length, 2); assert.ok(JSON.stringify(started.messages[0]).includes(ownerGroupCopy.started), "S3 first");
  await started.accepted!(); assert.deepEqual(known.calls.map(call => call[0]), ["heard", "tap", "told"]); assert.deepEqual(known.calls[1].slice(4), [now]);
  const other = setup({ ...waits, tap: async () => ({ do: "card", joined: now.getTime() - 5000 }) }), said = JSON.stringify((await other.answer(say(tap))).messages);
  const token = startTokenOf(channel.identityPepper, "channel", groupHash("provider", groupId, "pepper"), new Date(now.getTime() - 5000)); assert.ok(said.includes(startLink(token, env)!)); assert.ok(said.includes(ownerGroupCopy.signIn)); assert.equal(said.match(/https?:/g)!.length, 1);
  assert.doesNotMatch(JSON.stringify([known.calls, known.logs, other.calls, other.logs]), new RegExp(`${tap}|${person}|${groupId}|${token}`), "neither the sentence nor LINE's numbers go anywhere");
  for (const [over, logs] of [[async () => ({ do: "silent" as const }), []], [async () => null, []], [async () => { throw new Error("no database"); }, ["owner_group_tap_not_saved"]]] as const) { const s = setup({ ...waits, tap: over }); assert.deepEqual(await s.answer(say(tap)), { messages: [] }); assert.deepEqual([s.logs, s.tenants], [logs, []]); }
  const nameless = setup({ ...waits, heard: step({ do: "look", name: true, tap: true, text: false }), tap: async () => null }); await nameless.answer(say(tap)); assert.deepEqual(nameless.calls.map(call => call[0]), ["heard", "look", "named", "tap"], "LINE's name for the group comes first");
});
test("PLT-60 owners: the address of the button", () => {
  const token = startTokenOf("pepper", "channel", "group", now), at = (over: Record<string, string>) => startLink(token, over); assert.match(token, /^[\w-]{43}$/); assert.equal(startPage(token), `/m/owner-groups?start=${token}`); assert.match(startTokenHash(token), /^[0-9a-f]{64}$/);
  assert.equal(at({ CONDOLA_ENV: "staging" }), `https://staging.condola.app/line-group/${token}?openExternalBrowser=1`); assert.equal(at({ CONDOLA_SITE_URL: "https://app.condola.app" }), `https://app.condola.app/line-group/${token}?openExternalBrowser=1`);
  for (const env of [{}, { CONDOLA_ENV: "production" }, { CONDOLA_SITE_URL: "http://app.condola.app" }, { CONDOLA_SITE_URL: "https://a:b@app.condola.app" }, { CONDOLA_SITE_URL: "x" }]) assert.equal(at(env as Record<string, string>), null, JSON.stringify(env)); assert.equal(startLink("../m", { CONDOLA_ENV: "staging" }), null);
});
test("PLT-60 owners: the notice is said when it is due and counts only once LINE took it; everything else is silence", async () => {
  const joined = event("memberJoined", { joined: { members: [{ userId: person }] } });
  for (const [raw, over] of [[say("大家好"), { heard: step({ do: "tell", round: 3 }) }], [event("message", { message: { id: "m2", type: "image" } }), { heard: step({ do: "tell", round: 3 }) }], [joined, { moved: step({ do: "tell", round: 3 }) }]] as const) {
    const s = setup(over), answer = await s.answer(raw);
    assert.equal(answer.messages.length, 1); assert.ok(JSON.stringify(answer.messages).includes(JSON.stringify(ownerGroupCopy.notice).slice(1, -1)));
    assert.ok(!s.calls.some(call => call[0] === "told")); await answer.accepted!(); assert.deepEqual(s.asks, []); await answer.after!(500); assert.deepEqual(s.calls.at(-1)!.slice(0, 1).concat(s.calls.at(-1)!.slice(3)), ["told", 3]); assert.deepEqual(s.tenants, []);
    assert.deepEqual(s.asks, [{ channelId: "channel", group: s.calls.at(-1)![2], groupId, pepper: "pepper", readBy: 500 }], "only now LINE is asked who is here");
  }
  for (const what of [{ do: "silent" }, { do: "unread" }, { do: "read", groupId: "g" }] as const) {
    const s = setup({ heard: step(what) }); assert.deepEqual(await s.answer(say("月報好了嗎？")), { messages: [] });
    assert.doesNotMatch(JSON.stringify([s.calls, s.logs]), /月報/, "the words go nowhere"); assert.deepEqual(s.tenants, []);
  }
});
test("PLT-60 owners: a repeated event does nothing, but leaving is always noted", async () => {
  const s = setup({ heard: step({ do: "tell", round: 0 }), moved: step({ do: "tell", round: 0 }), invite: async () => true });
  for (const raw of [say("大家好"), event("memberJoined", { joined: { members: [{ userId: person }] } })]) assert.deepEqual(await s.answer(raw, false), { messages: [] });
  assert.deepEqual(s.calls, []);
  const left = setup(); await left.answer(event("leave"), false); assert.deepEqual(left.calls.map(call => call[0]), ["removed"]); assert.ok(left.tenants.includes("left"), "both tables forget");
});
test("PLT-60 the group's name: one read at LINE, and only the name comes back", async () => {
  const seen: string[] = [], look = (answer: unknown = { groupId, groupName: "範例群組", pictureUrl: "https://example.invalid/p" }, token: string | null = "local-token", status = 200) => createGroupLook({ env, resolveAccessToken: async () => token,
    fetchImpl: (async (url: unknown, init?: RequestInit) => { seen.push(`${init?.method} ${url}`); return new Response(JSON.stringify(answer), { status }); }) as typeof fetch });
  assert.equal(await look()("channel", groupId), "範例群組"); assert.deepEqual(seen, [`GET https://api.line.me/v2/bot/group/${groupId}/summary`]);
  for (const odd of [look({}), look(null), look({ groupName: " " }), look({ groupName: 4 }), look(undefined, null), look(undefined, "bad token\n"), look(undefined, "local-token", 404)]) assert.equal(await odd("channel", groupId), null);
  const before = seen.length; assert.equal(await look()("channel", "../../other"), null); assert.equal(seen.length, before);
});

const org = "00000000-0000-4000-8000-000000000001", asked: OwnerGroupStep = { do: "read", groupId: "g" };
const may = (month: string | null = "2026-11"): Partial<OwnerGroupStore> => ({ heard: step(asked), answer: async () => ({ id: "a", orgId: org, month }) });
const reads = (question: "report" | "paid" | "repair", month: string | null = null): OwnerReader => async input => await input.mayRead() ? { question, month } : null;
test("PLT-60 owners: a question gets one sentence and a button that names the company, a fixed page and at most a month", async () => {
  const s = setup(may(), undefined, reads("report", "2026-11")), answer = await s.answer(ask("11月的報表好了嗎？"));
  assert.deepEqual(s.calls.map(call => call[0]), ["heard", "mayRead", "answer", "entry"]); assert.deepEqual(s.calls[2].slice(4), [now, "report", "2026-11"]); assert.deepEqual(s.calls[3].slice(1), ["channel", org]);
  assert.match(JSON.stringify(answer.messages), /請登入查看 11 月月報的進度。/); const uri = JSON.stringify(answer.messages).match(/"uri":"(https[^"]+)"/)![1];
  assert.deepEqual([...new URL(uri).searchParams], [["portal", "owner"], ["org", org], ["next", "/o/statements?month=2026-11"]]);
  assert.equal(await answer.still!(), true); await answer.accepted!(); assert.deepEqual(s.calls.slice(4).map(call => call.slice(0, 2)), [["holds", "a"], ["answered", "a"]]);
  assert.doesNotMatch(JSON.stringify([s.calls, s.logs]), new RegExp(`報表|${person}|${groupId}`), "neither words nor LINE's numbers reach the database or the log");
});
test("PLT-60 owners: LINE's mark on a call gets the fixed reply when there is no answer; the words decide nothing", async () => {
  const called = async () => "c", unread = step({ do: "unread" });
  for (const text of ["@租多啦小幫手 月報好了嗎？", "@租多啦小幫手"]) {
    const s = setup({ heard: unread, called }, undefined, async () => assert.fail("nobody's words are read")), answer = await s.answer(mention(text)); assert.ok(JSON.stringify(answer.messages).includes(ownerGroupCopy.called)); assert.doesNotMatch(JSON.stringify(answer.messages), /uri/);
    assert.deepEqual(s.calls.map(call => call[0]), ["heard", "called"]); assert.equal(await answer.still!(), true); await answer.accepted!(); assert.deepEqual(s.calls.slice(2).map(call => call.slice(0, 2)), [["holds", "c"], ["answered", "c"]]);
    assert.doesNotMatch(JSON.stringify([s.calls, s.logs]), new RegExp(`月報|${person}|${groupId}`)); assert.deepEqual(s.tenants, []);
  }
  for (const [why, raw, over] of [["typed by hand", say("@租多啦小幫手 月報好了嗎？"), { heard: unread, called }], ["somebody else was called", mention("@範例屋主甲乙", { type: "user", userId: person, isSelf: false }), { heard: unread, called }], ["everybody was called", mention("@All 大家好", { type: "all" }), { heard: unread, called }],
    ["within the hour, or the day is full", mention("@租多啦小幫手"), { heard: unread }], ["too early after the notice, or switched off", mention("@租多啦小幫手"), { heard: step({ do: "silent" }), called }]] as const) assert.deepEqual((await setup(over).answer(raw)).messages, [], why);
  const due = setup({ heard: step({ do: "tell", round: 0 }), called }); assert.ok(JSON.stringify((await due.answer(mention("@租多啦小幫手"))).messages).includes(JSON.stringify(ownerGroupCopy.notice).slice(1, -1)), "the notice comes first"); assert.deepEqual(due.calls.map(call => call[0]), ["heard"]);
  const owner = setup({ ...may(null), called }, undefined, reads("report")); assert.match(JSON.stringify((await owner.answer(mention("@租多啦小幫手 月報好了嗎？"))).messages), /請登入查看月報。/); assert.ok(!owner.calls.some(call => call[0] === "called"), "a question is answered, whoever asks");
  const none = setup({ ...may(), called }); assert.ok(JSON.stringify((await none.answer(mention("@租多啦小幫手 你好"))).messages).includes(ownerGroupCopy.called), "and without an answer they read the same"); assert.deepEqual((await none.answer(say("你好"))).messages, []);
  const other = setup({ called }); await other.answer(mention("@租多啦小幫手 冷氣不冷")); assert.ok(other.tenants.includes("speaker"), "a tenants' group as before"); assert.ok(!other.calls.some(call => call[0] === "called"));
});
test("PLT-60 owners: every sentence leads to a page, and none holds a state or an amount", () => {
  const at = (question: "report" | "paid" | "repair", month: string | null = null) => JSON.stringify(ownerAnswer(question, month, next => `https://example.invalid${next}`, "2027-01-04"));
  for (const [got, words, page] of [[at("report", "2027-01"), "請登入查看 1 月月報的進度。", "/o/statements?month=2027-01"], [at("report", "2026-12"), "請登入查看 2026 年 12 月月報的進度。", "/o/statements?month=2026-12"], [at("report"), "請登入查看月報。", "/o/statements"],
    [at("paid"), "請登入查看各房的繳款狀況。", "/o"], [at("repair"), "請登入查看報修進度和待核准的項目。", "/o"]] as const) { assert.ok(got.includes(words), words); assert.ok(got.includes(`"https://example.invalid${page}"`), page); assert.doesNotMatch(got, /元|\$|TWD|已完成|尚未|\{[a-z]+\}/i); }
});
test("PLT-60 owners: silence when the day is full, nothing may be said, no page can be opened, or the message isn't text", async () => {
  for (const [over, log] of [[{ ...may(), mayRead: async () => false }, ["owner_group_not_read"]], [{ ...may(), answer: async () => null }, []], [{ ...may(), entry: async () => null }, ["owner_group_no_link"]]] as const) {
    const s = setup(over, undefined, reads("report")); assert.deepEqual(await s.answer(ask("月報好了嗎")), { messages: [] }); assert.deepEqual(s.logs, log);
  }
  let read = 0; const s = setup(may(), undefined, async () => { read++; return null; });
  for (const raw of [event("message", { message: { id: "m3", type: "image" } }), event("messageEdited", { message: { id: "m4", type: "text", text: "月報好了嗎" } }), event("postback", { postback: { data: "x" } })]) assert.deepEqual(await s.answer(raw), { messages: [] });
  await s.answer(say("月報好了嗎")); await s.answer(say("@租多啦小幫手 月報好了嗎")); assert.equal(read, 0, "only LINE's own mark counts"); await s.answer(ask("月報好了嗎"), false); assert.equal(read, 0, "a repeated delivery"); await s.answer(ask("月報好了嗎")); assert.equal(read, 1);
});
test("PLT-60 owners: what changed until right before LINE is called stops the reply", async () => {
  const sent: unknown[] = [], transport = { reply: async (...args: unknown[]) => { sent.push(args); return { status: "accepted" as const }; } };
  for (const [holds, count] of [[async () => true, 1], [async () => false, 0], [async () => { throw new Error("no database"); }, 0]] as const) {
    sent.length = 0; const s = setup({ ...may(), holds }, undefined, reads("report"));
    await answerEvents([{ e: ask("月報好了嗎"), fresh: true }], channel, { helper: s.respond, transport });
    assert.equal(sent.length, count); assert.equal(s.calls.some(call => call[0] === "answered"), count === 1);
  }
});

function model(answer: unknown, wait = 0) {
  const sent: string[] = [], booked: string[] = [];
  const deps: AiDeps = { env: { ...env, [HELPER_AI_KEY]: "local-made-up-key" }, log: () => {}, spend: { reserve: async purpose => { booked.push(purpose); return "id"; }, settle: async () => {} },
    fetch: (async (_url: unknown, init: RequestInit) => { sent.push(String(init.body)); if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      return Response.json({ id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_sequence: null, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 900, output_tokens: 20 } }); }) as typeof fetch };
  return { sent, booked, deps };
}
test("PLT-60 owners: who left is noted before the slow answers, and LINE is asked who is here only after everything else", async () => {
  const s = setup({ heard: async () => ({ do: "tell", round: 1 }), moved: step({ do: "silent" }) }), left = event("memberLeft", { left: { members: [{ userId: person }] } }), start = performance.now();
  const reply = (status: "accepted" | "unknown") => ({ reply: async () => { s.calls.push(["reply"]); return { status } as never; } });
  await answerEvents([{ e: say("大家好"), fresh: true }, { e: say("早安"), fresh: true }, { e: left, fresh: true }], channel, { helper: s.respond, transport: reply("accepted") });
  assert.deepEqual(s.calls.map(call => call[0]), ["moved", "heard", "reply", "told", "heard", "reply", "told"]); assert.equal(s.asks.length, 2); const { readBy } = s.asks[0] as { readBy: number }; assert.ok(readBy > start + 20_000 && readBy < start + 28_000, "within the time a worker has");
  s.asks.length = 0; await answerEvents([{ e: say("大家好"), fresh: true }], channel, { helper: s.respond, transport: reply("unknown") }); assert.deepEqual(s.asks, [], "not when LINE didn't take the notice");
});
test("PLT-60 the owners' reader: cleaned words and the day go out, and only a known question comes back", async () => {
  let places = 0; const input = (text: string, readBy?: number) => ({ text, today: "2026-12-26", readBy, mayRead: async () => { places++; return true; } });
  const m = model({ wish: "report", month: "2026-11" }), read = createOwnerReader(m.deps);
  assert.deepEqual(await read(input("我的電話是 0912345678，11月的報表好了嗎？")), { question: "report", month: "2026-11" }); assert.deepEqual([m.sent.length, places, m.booked], [1, 1, ["owner_group"]]);
  assert.ok(!m.sent[0].includes("0912345678")); assert.ok(m.sent[0].includes("報表好了嗎")); assert.ok(m.sent[0].includes("2026-12-26"));
  assert.equal(await read(input("月報好了嗎", performance.now() + 100)), null, "no time left"); assert.equal(await read(input("👍")), null); assert.deepEqual([m.sent.length, places], [1, 1], "nothing to read takes no place");
  for (const wish of ["rents", "costs", "none"]) assert.equal(await createOwnerReader(model({ wish, month: null }).deps)(input("各房明細好了嗎")), null, wish);
  assert.equal(await createOwnerReader({ ...m.deps, env })(input("月報好了嗎")), null, "without a key");
  assert.equal(await createOwnerReader({ ...m.deps, spend: { reserve: async () => null, settle: async () => {} } })(input("月報好了嗎")), null, "over the limit");
  assert.equal(await createOwnerReader(model({ wish: "report", month: null }, 600).deps)(input("月報好了嗎", performance.now() + 300)), null, "too slow");
  assert.equal(await read({ ...input("月報好了嗎"), mayRead: async () => { throw new Error("no database"); } }), null);
});
test("PLT-60 the owners' reader: another form is no answer", () => {
  assert.deepEqual(ownerChecked({ wish: "paid", month: null }), { wish: "paid", month: null });
  for (const odd of [null, [], "report", {}, { wish: "report" }, { wish: "refund", month: null }, { wish: "report", month: "2026-13" }, { wish: "report", month: "11" }, { wish: "report", month: "" }, { wish: "report", month: null, amount: 1 }]) assert.equal(ownerChecked(odd), null, JSON.stringify(odd));
  const body = JSON.stringify(ownerRequest("月報好了嗎", "2026-12-26")); assert.ok(body.length < 6_000, `${body.length}`);
});
test("PLT-60 the owners' list: 150 messages, and one wrong word is enough to fail", () => {
  assert.equal(OWNER_CHECK_LIST.length, 150); assert.equal(new Set(OWNER_CHECK_LIST.map(one => one.text)).size, 150);
  const right = OWNER_CHECK_LIST.map(one => { const got = judgeOwner(one, { wish: one.wish, month: one.month }); assert.ok(got.right, one.text); return { id: one.id, readings: [got, got, got] }; });
  assert.equal(ownerVerdict(right).passed, true); assert.equal(ownerVerdict(right.slice(1)).passed, false);
  const quiet = OWNER_CHECK_LIST.find(one => one.wish === "none")!, question = OWNER_CHECK_LIST.find(one => one.wish === "report" && one.month)!, open = OWNER_CHECK_LIST.find(one => one.wish === "report" && !one.month)!;
  const but = (id: number, reading: ReturnType<typeof judgeOwner>) => ownerVerdict(right.map(one => one.id === id ? { id, readings: [one.readings[0], one.readings[0], reading] } : one));
  const spoke = but(quiet.id, judgeOwner(quiet, { wish: "report", month: null })); assert.deepEqual([spoke.passed, spoke.spoke], [false, [quiet.id]]);
  for (const [one, month] of [[question, "2026-01"], [question, null], [open, "2026-11"]] as const) assert.deepEqual(but(one.id, judgeOwner(one, { wish: "report", month })).month, [one.id]);
  const silent = but(question.id, judgeOwner(question, null)); assert.deepEqual([silent.passed, silent.right], [true, silent.of - 1], "silence instead of an answer is allowed one time in ten");
});
test("PLT-60 owners: a failure here is tried once more, and then nobody looks at the words, but the tenants' helper still hears everything that has none", async () => {
  const broken = async () => { throw new Error("no database"); }, s = setup({ heard: broken });
  await s.answer(say("冷氣不冷")); assert.deepEqual([s.calls.map(call => call[0]), s.logs, s.tenants], [["heard", "heard"], ["owner_group_heard_not_saved"], ["speaker"]], "only that somebody wrote, so that an outsider still pauses the group");
  s.tenants.length = 0; await s.answer(event("messageEdited", { message: { id: "m6", type: "text", text: code } })); assert.deepEqual(s.tenants, ["gone"], "the draft from the old words goes");
  s.calls.length = s.logs.length = s.tenants.length = 0; await s.answer(say(code)); assert.deepEqual([s.calls.map(call => call[0]), s.tenants], [["heard", "heard"], ["speaker"]], "not redeemed");
  s.tenants.length = 0; await s.answer(event("message", { message: { type: "sticker", id: "s" } })); assert.ok(s.tenants.includes("speaker"), "a sticker has no words");
  const back = setup({ heard: async () => null }); await back.answer(say(code)); assert.ok(back.tenants.includes("redeem"), "an answer that says it is none of ours lets it go on");
});
test("PLT-60 owners: after the test window it is still noted that somebody joined or left, and nothing is said", async () => {
  const closed = { ...env, HELPER_GROUP_TEST_UNTIL: "2026-12-26T00:00:00+08:00" }, s = setup({ moved: step({ do: "tell", round: 1 }), heard: step({ do: "tell", round: 1 }), invite: async () => true }, undefined, undefined, closed);
  for (const raw of [event("memberJoined", { joined: { members: [{ userId: person }] } }), event("memberLeft", { left: { members: [{ userId: person }] } }), event("join"), say("大家好")]) assert.deepEqual(await s.answer(raw), { messages: [] });
  assert.deepEqual(s.calls.map(call => [call[0], call[4]]), [["moved", false], ["moved", true]]); const other = setup({}, undefined, undefined, closed); await other.answer(event("memberJoined", { joined: { members: [{ userId: person }] } })); assert.deepEqual(other.tenants, [], "a tenants' group as before");
});
test("PLT-60 the owners' list runs only with the cron secret, three times each, within the limit for checks", async () => {
  const m = model({ wish: "none", month: null }), post = (part: string, secret = "local-cron") => new Request(`https://local.invalid/api/cron/helper-ai-check?list=owners&part=${part}`, { method: "POST", headers: { "x-cron-secret": secret } });
  const deps = { ...m.deps, env: { ...m.deps.env, CRON_SECRET: "local-cron" }, now };
  assert.equal((await runOwnerCheck(post("1", "wrong"), deps)).status, 404); assert.equal((await runOwnerCheck(post("20"), deps)).status, 400); assert.equal(m.sent.length, 0);
  const { parts, results } = await (await runOwnerCheck(post("19"), deps)).json() as { parts: number; results: { id: number; readings: object[] }[] };
  assert.deepEqual([parts, results.length, results.every(one => one.readings.length === 3), new Set(m.booked)], [19, 6, true, new Set(["check"])]);
});

test("PLT-60 owners: one sentence from an owner ends the answers about their homes, with or without @, before the notice, the AI and every limit", async () => {
  const never = async () => assert.fail("not for the AI"), said = async (s: ReturnType<typeof setup>, raw: WebhookEvent) => JSON.stringify((await s.answer(raw)).messages);
  for (const what of [{ do: "unread" }, { do: "tell", round: 1 }, { do: "read", groupId: "g" }] as const) for (const raw of [say(OWNER_STOP), say(` ${OWNER_STOP}\n`), ask(OWNER_STOP), say(`@租多啦小幫手 ${OWNER_STOP}`)]) {
    const s = setup({ heard: step({ ...what, stop: true }), called: never }, undefined, never); assert.ok((await said(s, raw)).includes(ownerGroupCopy.stopped)); assert.deepEqual(s.calls.map(call => call[0]), ["heard", "stop"]);
    assert.doesNotMatch(JSON.stringify([s.calls, s.logs]), new RegExp(`${OWNER_STOP}|${person}|${groupId}`));
  }
  const off = setup({ heard: step({ do: "silent", stop: true }) }); assert.deepEqual(await off.answer(say(OWNER_STOP)), { messages: [] }); assert.deepEqual(off.calls.map(call => call[0]), ["heard", "stop"], "switched off, so it is kept without a word");
  for (const stop of [async () => false, async () => { throw new Error("no database"); }]) assert.ok((await said(setup({ heard: step({ do: "unread", stop: true }), stop }), say(OWNER_STOP))).includes(JSON.stringify(ownerGroupCopy.stopFailed).slice(1, -1)), "never a stop that isn't one");
  const wish: string[] = [], reader: OwnerReader = async input => { wish.push(input.text); return null; };
  for (const [raw, over] of [[say(OWNER_STOP), {}], [say(`${OWNER_STOP}？`), { stop: true }], [say(`請${OWNER_STOP}`), { stop: true }], [mention(`@範例屋主甲 ${OWNER_STOP}`, { type: "user", userId: person, isSelf: false }), { stop: true }]] as const) { const s = setup({ heard: step({ do: "read", groupId: "g", ...over }) }, undefined, reader); assert.deepEqual((await s.answer(raw)).messages, []); assert.ok(!s.calls.some(call => call[0] === "stop")); }
  assert.deepEqual(wish, [], "somebody else's sentence, or another one, does nothing and is read by nobody"); assert.ok(ownerGroupCopy.notice.includes(`「${OWNER_STOP}」`) && ownerGroupCopy.stopFailed.includes(`「${OWNER_STOP}」`), "the notice names it");
});
test("PLT-60 owners: who joined and who left goes to the database as hashes", async () => {
  const other = "U" + "c".repeat(32), hash = (id: string) => providerUserHash("provider", id, "pepper"), s = setup({ moved: step({ do: "silent" }) });
  for (const [type, key, left] of [["memberJoined", "joined", false], ["memberLeft", "left", true]] as const) { assert.deepEqual(await s.answer(event(type, { [key]: { members: [{ userId: person }, { userId: other }] } })), { messages: [] }); assert.deepEqual(s.calls.at(-1)!.slice(3), [[hash(person), hash(other)], left, now]); }
  assert.deepEqual(s.tenants, []); assert.doesNotMatch(JSON.stringify(s.calls), new RegExp(`${person}|${other}`));
  const again = setup({ moved: step({ do: "silent" }) }); await again.answer(event("memberLeft", { left: { members: [{ userId: person }] } }), false); assert.equal(again.calls.length, 1, "said twice changes nothing, so it isn't left out");
});

const keys = { ...env, LINE_RECIPIENT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") }, userOf = (n: number) => "U" + n.toString(16).padStart(32, "0");
const known = async (n: number, needed = false, hash = providerUserHash("provider", userOf(n), "pepper")): Promise<OwnerGroupAsk> => ({ groupId: "g", identityId: `i${n}`, needed, hash, providerId: "provider", recipient: (await encryptRecipient(userOf(n), { providerId: "provider", providerUserHash: hash }, keys))! });
test("PLT-60 members: LINE is asked about people we know, one by one, and only yes or no is kept", async () => {
  assert.ok((await known(1)).recipient, "the made-up key works");
  const rounds = [[await known(1), await known(2), await known(3)], [await known(4, true), await known(3)], [await known(3)]], saved: unknown[][] = [], urls: string[] = [], logs: string[] = [];
  let bodies = 0; const status: Record<string, number> = { [userOf(1)]: 200, [userOf(2)]: 404, [userOf(3)]: 500, [userOf(4)]: 200 };
  const answer = (code: number) => new Response(new ReadableStream({ pull(c) { bodies++; c.enqueue(new TextEncoder().encode('{"displayName":"範例"}')); c.close(); } }, { highWaterMark: 0 }), { status: code });
  const members = createGroupMembers({ env: keys, log: code => logs.push(code), resolveAccessToken: async () => "local-token", store: { toAsk: async () => rounds.shift()!, asked: async (...args) => { saved.push(args); } },
    fetchImpl: (async (url: unknown, init: RequestInit) => { urls.push(`${init.method} ${url}`); return answer(status[String(url).split("/").at(-1)!]); }) as typeof fetch });
  await members({ channelId: "channel", group: "h", groupId, pepper: "pepper" }); assert.deepEqual(rounds, []);
  assert.deepEqual(urls.sort(), [1, 2, 3, 4].map(n => `GET https://api.line.me/v2/bot/group/${groupId}/member/${userOf(n)}`), "nobody twice"); assert.equal(bodies, 0, "the name and the picture aren't read");
  assert.deepEqual(saved.map(args => args.slice(0, 3)), [["g", ["i1"], ["i2"]], ["g", ["i4"], []]], "an error says nothing about anybody"); assert.ok(saved.every(args => args[3] instanceof Date)); assert.deepEqual(logs, []);
  assert.doesNotMatch(JSON.stringify(saved), new RegExp(`${groupId}|U0|範例`));
});
test("PLT-60 members: whenever LINE can't be asked, nothing is saved, and it never throws", async () => {
  const run = async (rows: OwnerGroupAsk[], over: Partial<Parameters<typeof createGroupMembers>[0]> = {}, at: object = {}) => { const logs: string[] = [], saved: unknown[] = []; let calls = 0;
    await createGroupMembers({ env: keys, log: code => logs.push(code), resolveAccessToken: async () => "local-token", store: { toAsk: async () => rows, asked: async (...args) => { saved.push(args); } }, fetchImpl: (async () => { calls++; return new Response(null, { status: 429 }); }) as typeof fetch, ...over })({ channelId: "channel", group: "h", groupId, pepper: "pepper", ...at });
    return [calls, saved.length, logs]; };
  const one = [await known(1, true)];
  assert.deepEqual(await run([]), [0, 0, []], "nobody to ask"); assert.deepEqual(await run(one), [1, 0, []], "LINE has no answer now, and nobody is asked about twice");
  assert.deepEqual(await run(one, { fetchImpl: async () => { throw new Error("network"); } }), [0, 0, []]); assert.deepEqual(await run(one, { resolveAccessToken: async () => null }), [0, 0, ["owner_group_not_asked"]]);
  assert.deepEqual(await run([await known(1, true, "a".repeat(64))]), [0, 0, []], "a number that isn't this person's is never sent"); assert.deepEqual(await run(one, {}, { readBy: performance.now() }), [0, 0, []], "no time left");
  assert.deepEqual(await run(one, {}, { groupId: "../x" }), [0, 0, []]); assert.deepEqual(await run(one, { store: { toAsk: async () => { throw new Error("no database"); }, asked: async () => {} } }), [0, 0, ["owner_group_not_asked"]]);
});
