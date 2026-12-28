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
import { judgeOwner, OWNER_CHECK_LIST, OWNER_CHECK_PLACES, ownerExpected, ownerVerdict } from "./check-list";
import { createGroupLook } from "./look";
import { createGroupMembers } from "./members";
import { runOwnerCheck } from "../../assistant/check";
import { monthsMeant, createOwnerReader, OWNER_TEXT_MAX, ownerChecked, ownerRequest, type OwnerReader } from "./read";
import { placeNames, placesMeant, type OwnerAbout, type OwnerPlace } from "./places";
import { createOwnerGroup, OWNER_STOP } from "./respond";
import { OWNER_GROUP_NOTICE_SUMS, type OwnerFacts, type OwnerGroupAsk, type OwnerGroupStep, type OwnerGroupStore, type OwnerRepair, type OwnerRoom } from "./store";
import { ownerAnswer } from "./words";
import { clean } from "../../assistant/clean";
import { REPAIR_CATEGORIES } from "@/lib/repair-category";
import { MAINTENANCE_STATUS_WORD } from "@/lib/b3-ticket-relay";
import { repairTypeV4 } from "@/i18n/lanes/brand-v4-repairs";
import { ticketRelayCopy } from "@/i18n/lanes/brand-v3-ticket-relay";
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
    moved: record("moved", over.moved ?? (async () => null)), stop: record("stop", over.stop ?? (async () => "stopped" as const)), stopTold: record("stopTold", over.stopTold ?? (async () => {})), toAsk: record("toAsk", over.toAsk ?? (async () => [])), asked: record("asked", over.asked ?? (async () => {})), told: record("told", over.told ?? (async () => {})), removed: record("removed", over.removed ?? (async () => {})),
    mayRead: record("mayRead", over.mayRead ?? (async () => true)), places: record("places", over.places ?? (async () => [])), reply: record("reply", over.reply ?? (async () => null)), replyHolds: record("replyHolds", over.replyHolds ?? (async () => true)), holds: record("holds", over.holds ?? (async () => true)),
    called: record("called", over.called ?? (async () => null)),
    answered: record("answered", over.answered ?? (async () => {})), entry: record("entry", over.entry ?? (async () => ({ mode: "unified" as const, liffId: "1234567890-abcdefgh" }))),
  };
  // The tenants' helper behind it: only that it was reached matters.
  const helper = new Proxy({}, { get: (_, key: string) => async () => { tenants.push(key); return null; } }) as unknown as HelperStore;
  const log = (one: string) => logs.push(one);
  const keep = async <T>(run: () => Promise<T>, what: string) => { try { return await run(); } catch { log(what); return null; } };
  const respond = createHelperResponder({ env: where, now: () => now, store: helper, log, owners: createOwnerGroup({ store, look: async (...at) => { calls.push(["look", ...at]); return name; }, log, keep, read, members: async at => { asks.push(at); calls.push(["members"]); }, today: () => "2026-12-27", startLink: token => startLink(token, where) }) });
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
    assert.ok(!s.calls.some(call => call[0] === "told")); await answer.accepted!(); assert.deepEqual(s.asks, []); await answer.after!(500); const told = s.calls.at(-2)!; assert.deepEqual([told[0], told[3], s.calls.at(-1)![0]], ["told", 3, "members"]); assert.deepEqual(s.tenants, []);
    assert.deepEqual(s.asks, [{ channelId: "channel", group: told[2], groupId, pepper: "pepper", readBy: 500 }], "only now LINE is asked who is here");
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
const may = (facts: OwnerFacts = { kind: "button", month: "2026-11" }): Partial<OwnerGroupStore> => ({ heard: step(asked), reply: async () => ({ id: "a", orgId: org, facts }) });
const nothing: OwnerAbout = { units: null, rooms: null, one: false, whole: false };
const reads = (question: "report" | "paid" | "repair", month: string | null = null): OwnerReader => async input => await input.mayRead() ? { question, month, about: nothing, broken: null } : null;
test("PLT-60 owners: a question gets one sentence and a button that names the company, a fixed page and at most a month", async () => {
  const s = setup(may(), undefined, reads("report", "2026-11")), answer = await s.answer(ask("11月的報表好了嗎？"));
  assert.deepEqual(s.calls.map(call => call[0]), ["heard", "places", "mayRead", "members", "reply", "entry"], "LINE is asked who is here before anything is said"); assert.deepEqual(s.calls[4].slice(4), [now, { question: "report", month: "2026-11", about: nothing, broken: null }]); assert.deepEqual(s.calls[5].slice(1), ["channel", org]);
  assert.match(JSON.stringify(answer.messages), /請登入查看 11 月月報的進度。/); const uri = JSON.stringify(answer.messages).match(/"uri":"(https[^"]+)"/)![1];
  assert.deepEqual([...new URL(uri).searchParams], [["portal", "owner"], ["org", org], ["next", "/o/statements?month=2026-11"]]);
  assert.equal(await answer.still!(), true); await answer.accepted!(); assert.deepEqual(s.calls.slice(6).map(call => call.slice(0, 2)), [["replyHolds", "a"], ["answered", "a"]]); assert.deepEqual(s.calls[6].slice(5), [now, { question: "report", month: "2026-11", about: nothing, broken: null }], "the same question is asked again");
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
  const owner = setup({ ...may({ kind: "button" }), called }, undefined, reads("report")); assert.match(JSON.stringify((await owner.answer(mention("@租多啦小幫手 月報好了嗎？"))).messages), /請登入查看月報。/); assert.ok(!owner.calls.some(call => call[0] === "called"), "a question is answered, whoever asks");
  const none = setup({ ...may(), called }); assert.ok(JSON.stringify((await none.answer(mention("@租多啦小幫手 你好"))).messages).includes(ownerGroupCopy.called), "and without an answer they read the same"); assert.deepEqual((await none.answer(say("你好"))).messages, []);
  const other = setup({ called }); await other.answer(mention("@租多啦小幫手 冷氣不冷")); assert.ok(other.tenants.includes("speaker"), "a tenants' group as before"); assert.ok(!other.calls.some(call => call[0] === "called"));
});
const link = (next: string) => `https://example.invalid${next}`;
const told = (question: "report" | "paid" | "repair", facts: OwnerFacts, { month = null, named = false, today = "2026-12-27", page = link }: { month?: string | null; named?: boolean; today?: string; page?: typeof link | null } = {}) => ownerAnswer(question, month, named, facts, page, today);
const words = (message: ReturnType<typeof told>) => { assert.ok(message); return message.type === "text" ? message.text : (JSON.stringify(message).match(/"text":"([^"]+)"/)![1]); };
test("PLT-60 owners: where one sentence can't answer, it leads to a page and says no state", () => {
  const at = (question: "report" | "paid" | "repair", month: string | null = null) => JSON.stringify(told(question, { kind: "button", ...month && { month } }, { month, today: "2027-01-04" }));
  for (const [got, text, page] of [[at("report", "2027-01"), "請登入查看 1 月月報的進度。", "/o/statements?month=2027-01"], [at("report", "2026-12"), "請登入查看 2026 年 12 月月報的進度。", "/o/statements?month=2026-12"], [at("report"), "請登入查看月報。", "/o/statements"],
    [at("paid"), "請登入查看各房的繳款狀況。", "/o"], [at("repair"), "請登入查看報修進度和待核准的項目。", "/o"]] as const) { assert.ok(got.includes(text), text); assert.ok(got.includes(`"https://example.invalid${page}"`), page); assert.doesNotMatch(got, /元|\$|TWD|已完成|尚未|\{[a-z]+\}/i); }
  assert.equal(told("report", { kind: "button" }, { page: null }), null, "without a page nothing is said"); assert.ok(told("report", { kind: "nowhere" }, { page: null }), "but an answer that needs none is");
});
test("PLT-60 owners: a report's own sentences, and what its page leads with only when the database gives the sum", () => {
  const month = "2026-11", ready = { kind: "report", state: "ready", month, day: "2026-12-08" } as const;
  for (const [facts, text] of [[ready, "11 月月報已完成，12/8 提供。"], [{ ...ready, sum: "3245000", currency: "TWD" }, "11 月月報已完成，12/8 提供。應匯 32,450 元。"], [{ kind: "report", state: "not_yet", month }, "11 月月報尚未完成。"],
    [{ kind: "running", month: "2026-12" }, "12 月尚未結束，目前沒有月報。"], [{ kind: "which_report", month }, "有多份月報符合。請再次 @我，並加上物件名稱。"], [{ kind: "which" }, "有多間符合。請再次 @我，並加上物件名稱和房號。"], [{ kind: "nowhere" }, "在此群組查不到這一間，請確認物件名稱和房號。"]] as [OwnerFacts, string][]) { const got = told("report", facts); assert.equal(words(got), text); assert.doesNotMatch(JSON.stringify(got), /uri/, "the sentence is the answer"); }
  for (const [facts, text] of [[{ kind: "none", month: "2026-03" }, "3 月目前沒有資料。"], [{ kind: "none", month: "2024-11", until: "2025-01" }, "2024 年 11 月到 2025 年 1 月目前沒有資料。"], [{ kind: "which_year", month: "2026-01", or: "2027-01" }, "請問是 2026 年 1 月還是 2027 年 1 月？請再次 @我，並加上年份。"],
    [{ kind: "report", state: "ready", month: "2025-12", day: "2026-01-08" }, "2025 年 12 月月報已完成，2026/1/8 提供。"], [{ kind: "report", state: "ready", month: "2025-11", day: "2025-12-08" }, "2025 年 11 月月報已完成，12/8 提供。"]] as [OwnerFacts, string][]) for (const question of ["report", "paid"] as const) { const got = told(question, facts); assert.equal(words(got), text); assert.doesNotMatch(JSON.stringify(got), /uri/); }
  assert.ok(OWNER_GROUP_NOTICE_SUMS && ownerGroupCopy.notice.includes("金額") && ownerGroupCopy.notice.includes("過去的月份") && ownerGroupCopy.notice.includes("之後加入的人"), "the notice says that sums and earlier months are told, and to whom");
});
const room = (name: string, state: OwnerRoom["state"], more: Partial<OwnerRoom> = {}): OwnerRoom => ({ name, state, billed: true, ...["paid", "reported", "partial", "open"].includes(state) && { day: "2026-12-05" }, ...more });
const rooms = (...list: OwnerRoom[]): OwnerFacts => ({ kind: "rooms", month: "2026-12", rooms: list });
test("PLT-60 owners: how one room stands, never as something that is missing", () => {
  for (const [one, text] of [[room("302", "paid", { day: "2026-12-03" }), "302：12 月已確認繳款，12/3。"], [room("302", "reported", { day: "2026-12-26" }), "302：已回報 12/26 繳款，待確認。"], [room("302", "partial"), "302：12 月已確認部分繳款，其餘 12/5 到期。"],
    [room("302", "partial", { rest: "400000", currency: "TWD" }), "302：12 月已確認部分繳款，還差 4,000 元，12/5 到期。"], [room("302", "partial", { today: true }), "302：12 月已確認部分繳款，其餘今日到期。"], [room("302", "open"), "302：12 月尚未確認繳款，12/5 到期。"], [room("302", "open", { today: true }), "302：12 月尚未確認繳款，今日到期。"],
    [room("302", "no_bill"), "302：12 月帳單尚未產生。"], [room("範例小屋 302", "vacant"), "範例小屋 302 目前待出租。"]] as [OwnerRoom, string][]) { const got = told("paid", rooms(one)); assert.equal(words(got), text); assert.doesNotMatch(words(got), /未繳|未收到|逾期|\{/); assert.doesNotMatch(JSON.stringify(got), /uri/); }
  for (const odd of [room("302", "unclear"), room("302", "open", { day: undefined })]) { const got = told("paid", rooms(odd)); assert.equal(words(got), "302 的 12 月繳款狀況請登入查看。"); assert.match(JSON.stringify(got), /uri/); }
  assert.equal(words(told("paid", rooms(room("302", "paid"), room("305", "open")), { named: true })), "302：12 月已確認繳款，12/5。\n305：12 月尚未確認繳款，12/5 到期。");
});
test("PLT-60 owners: a year that was hidden, or that is also a room's name, never becomes another year", async () => {
  const place = (label: string): OwnerPlace => ({ home: "h", name: "範例小屋", unit: label, unitLabel: label, room: null, roomLabel: null }), places = ["302", "305", "112", "114"].map(place), names = placeNames(places);
  const ask = async (text: string) => { const m = model({ wish: "paid", month: null, places: [], elsewhere: false, broken: null }); await createOwnerReader(m.deps)({ text, today: "2026-12-26", places, mayRead: async () => true }); return m.sent[0] ?? null; };
  for (const text of ["2024上半年305都繳了嗎", "二〇二五年八月302繳了嗎", "一一四年八月302繳了嗎", "民國113 8月302繳了嗎", "2025.8 302繳了嗎", "8月 2024 302繳了嗎", "302 113.8繳了嗎", "2019年8月302繳了嗎", "202411月報好了嗎", "202408 305繳了嗎", "11408 305繳了嗎", "1130801 305繳了嗎", "24-08 305繳了嗎", "08-2024 305繳了嗎", "2024Q1 305繳了嗎", "113Q1 305繳了嗎",
    "113的8月305繳了嗎", "113那年8月305繳了嗎", "一百一十三年八月305繳了嗎", "兩千零二十四年八月305繳了嗎", "112 8月302繳了嗎", "112下半年302都繳了嗎", "112第二季302繳了嗎", "112到114年302都繳了嗎", "114 1到3月302繳了嗎", "114 1、2月302繳了嗎", "302 114 10到12月繳了嗎", "113 1到3月302繳了嗎", "113 10、11月302繳了嗎",
    "一百一十三的八月302繳了嗎", "一百一十三 八月302繳了嗎", "兩千零二十四的八月302繳了嗎", "302 24Q1繳了嗎", "302 2408繳了嗎", "302 1Q24繳了嗎", "302 113到現在都繳了嗎", "302 113以前都繳了嗎", "302 113起都繳了嗎", "範例小屋112 8月305繳了嗎", "302 8月20-9月5日有繳嗎",
    "一百一三年8月302繳了嗎", "一百一四年302都繳了嗎", "302 一百一四的8月繳了嗎", "24-8 302繳了嗎", "302 25-3繳了嗎", "302 8/20-9/5有繳嗎", "302 7/1-9/30都繳了嗎", "113每個月302都繳了嗎", "113一整年302都繳了嗎", "114後半年302都繳了嗎", "114 8/5 302繳了嗎", "113跟114的302都繳了嗎", "112跟114的302都繳了嗎", "114 8月302 9月繳了嗎", "114元月302繳了嗎",
    "302 8.20-9.5有繳嗎", "302 8.1-8.31繳了嗎", "一百一十三每個月302都繳了嗎", "兩千零二十四後半年302都繳了嗎", "113一整年都收齊了嗎", "113後半年都收齊了嗎", "113元月都繳了嗎", "302 24.8繳了嗎", "110、112 8月302繳了嗎", "112的302都繳了嗎", "112那時候302都繳了嗎", "112底302繳了嗎", "112冬天302有繳嗎", "24–8 302繳了嗎"]) assert.equal(await ask(text), null, text);
  // Rooms called like a year: without a word about time, or in one row, they are rooms.
  for (const [text, words] of [["112、114、302都繳了嗎", "[P1]、[P2]、[P3]都繳了嗎"], ["302、305、112繳了嗎", "[P1]、[P2]、[P3]繳了嗎"], ["112、302和305 11月都繳了嗎", "[P1]、[P2]和[P3] 11月都繳了嗎"], ["302繳了嗎?112呢", "[P1]繳了嗎?[P2]呢"], ["112或302繳了嗎", "[P1]或[P2]繳了嗎"], ["112 302繳了嗎", "[P1] [P2]繳了嗎"]]) assert.ok((await ask(text))?.includes(words), `${text}: ${await ask(text)}`);
  // Whatever stands beside it: with a hidden number that could be a year, nothing is said about a month, and "not in this group" still is.
  const answer = async (text: string, elsewhere: boolean) => createOwnerReader(model({ wish: "paid", month: null, places: [], elsewhere, broken: null }).deps)({ text, today: "2026-12-26", places, mayRead: async () => true });
  for (const text of ["113整個年頭都收齊了嗎", "民國一百一三那時候都收齊了嗎", "2024那陣子都收齊了嗎", "8-9-10都收齊了嗎"]) { assert.equal(await answer(text, false), null, text); }
  assert.equal((await answer("113繳了嗎", true))?.about.units?.length, 0); const other = await createOwnerReader(model({ wish: "report", month: "12", places: [], elsewhere: true, broken: null }).deps)({ text: "108 12月的月報好了嗎", today: "2026-12-26", places, mayRead: async () => true }); assert.deepEqual([other?.month, other?.until, other?.open], [null, undefined, undefined], "so nothing is said about December");
  // A month that went away with a number, a name or a sentence held back leaves a question about another one. In an ordinary question nothing goes.
  const unsure = (text: string) => { const got = clean(text, names.map(one => one.pattern), names.filter(one => one.home).length); assert.equal(got.status, "ok", text); return got.status === "ok" && !!got.unsure; };
  for (const text of ["302有繳2024 8月的房租嗎", "302有沒有繳113的房租", "302 1148月繳了嗎", "3028月繳了嗎", "302連八月都還沒繳嗎", "302連去年都還沒繳嗎", "請問8月有進來嗎？302繳了嗎", "302匯了2024 8月的房租嗎"]) assert.equal(unsure(text), true, text);
  for (const text of ["302八月繳了嗎", "302 10月繳了嗎", "302上個月繳了嗎", "302今年都繳了嗎", "302的八月和九月都繳了嗎", "範例小屋302 12月繳了嗎", "302 8月水電888元繳了嗎", "302冷氣修好了嗎", "302匯了2000收到了嗎", "302末五碼12345 月報好了嗎", "302這個月陳小姐繳了嗎", "302上一個月陳小姐繳了嗎", "302 8月陳大文先生繳了嗎", "302上個月物業公司繳了嗎"]) assert.equal(unsure(text), false, text);
  // The month stays, and the name doesn't.
  for (const [text, month] of [["302上一個月陳小姐繳了嗎", "上一個月"], ["302最近三個月陳小姐都有繳嗎", "三個月"], ["302 8月陳大文先生繳了嗎", "8月"], ["302這個月大樓管理費繳了嗎", "這個月"], ["302 2025年陳小姐都有繳嗎", "2025年"]]) { const sent = await ask(text); assert.ok(sent?.includes(month), `${text}: ${sent}`); assert.doesNotMatch(sent!, /陳|大文/); }
  assert.ok((await ask("112繳了嗎？302到底繳了沒"))?.includes("[P2]到底")); assert.equal((await answer("都收齊了嗎", false))?.question, "paid"); assert.equal((await answer("888元都收齊了嗎", false))?.question, "paid");
  for (const [text, words] of [["114年11月302繳了嗎", "114年11月[P1]繳了嗎"], ["112年3月的月報好了嗎", "112年3月的月報好了嗎"], ["114上個月繳了嗎", "[P1]上個月繳了嗎"], ["112 8月繳了嗎", "[P1] 8月繳了嗎"], ["302年底會修嗎", "[P1]年底會修嗎"], ["2025年305都有繳嗎", "2025年[P1]都有繳嗎"], ["114年租金302都收齊了嗎", "114年租金[P1]都收齊了嗎"], ["112年底302繳了嗎", "112年底[P1]繳了嗎"], ["302年度都繳了嗎", "[P1]年度都繳了嗎"], ["302 年內會修好嗎", "[P1] 年內會修好嗎"], ["302 11月跟305 12月繳了嗎", "[P1] 11月跟[P2] 12月繳了嗎"],
    ["101 3月繳了嗎", "[#1 3 digits] 3月繳了嗎"], ["2005繳了嗎", "[#1 4 digits]繳了嗎"], ["2408繳了嗎", "[#1 4 digits]繳了嗎"], ["9012繳了嗎", "[#1 4 digits]繳了嗎"], ["21-5繳了嗎", "[#1 code]繳了嗎"], ["302、112和305都繳了嗎", "[P1]、[P2]和[P3]都繳了嗎"], ["302 押金一萬二 年底退", "[P1] 押金[#1 amount] 年底退"],
    ["範例小屋112 8月繳了嗎", "8月繳了嗎"], ["範例小屋的112 8月繳了嗎", "8月繳了嗎"], ["範例小屋112上半年都繳了嗎", "上半年都繳了嗎"], ["112 8月繳了嗎,112 9月呢", "[P1] 8月繳了嗎,[P1] 9月呢"], ["302和112 11月繳了嗎", "[P1]和[P2] 11月繳了嗎"], ["112、114全年都繳了嗎", "[P1]、[P2]全年都繳了嗎"], ["112 11月跟114 12月繳了嗎", "[P1] 11月跟[P2] 12月繳了嗎"], ["305 匯了2000繳了嗎", "[P1] 匯了[#1 4 digits]繳了嗎"], ["305 8月2000元電費繳了嗎", "[P1] 8月[#1 4 digits]元電費繳了嗎"], ["305末四碼2024的有收到嗎", "[P1]末四碼[#1 4 digits]的有收到嗎"], ["888繳了嗎", "[#1 3 digits]繳了嗎"]]) { assert.ok((await ask(text))?.includes(words), `${text}: ${await ask(text)}`); }
  const latin = clean("Marina 2031 5678 paid", names.map(one => one.pattern)); assert.ok(latin.status !== "ok" || !/2031|5678/.test(latin.words)); const march = clean("302 March 2026 paid?", names.map(one => one.pattern)); assert.ok(march.status === "ok" && march.words.includes("March 2026") && !march.undated);
});
test("PLT-60 owners: several months are one short answer: how many are confirmed, and what isn't, each with its month", () => {
  const span = (over: Partial<Extract<OwnerFacts, { kind: "span" }>>): OwnerFacts => ({ kind: "span", month: "2026-01", until: "2026-12", paid: 12, spaces: 1, name: "302", n: 0, rooms: [], ...over }), at = (month: string, state: OwnerRoom["state"], more: Partial<OwnerRoom> = {}) => room("302", state, { month, ...more });
  for (const [over, text] of [[{}, "302：1 月到 12 月，12 個月已確認繳款。"], [{ paid: 10, blank: 2 }, "302：1 月到 12 月，10 個月已確認繳款。\n另有 2 個月目前沒有資料。"], [{ paid: 11, n: 1, rooms: [at("2026-08", "open", { day: "2026-08-05" })] }, "302：1 月到 12 月，11 個月已確認繳款。\n302：8 月尚未確認繳款，8/5 到期。"],
    [{ paid: 10, n: 2, rooms: [at("2026-12", "reported", { day: "2026-12-26" }), at("2026-11", "reported", { day: "2026-12-26" })] }, "302：1 月到 12 月，10 個月已確認繳款。\n302：已回報 12/26 繳款，待確認。"],
    [{ month: "2025-11", until: "2026-02", paid: 0, n: 1, rooms: [at("2025-11", "open", { day: "2026-01-05" })] }, "302：2025 年 11 月尚未確認繳款，2026/1/5 到期。"], [{ paid: 30, spaces: 3, blank: 4, n: 7, rooms: Array.from({ length: 5 }, (_, i) => at(`2026-0${i + 1}`, "open", { day: `2026-0${i + 1}-05` })) }, `1 月到 12 月，3 間合計 30 個月已確認繳款。\n${[1, 2, 3, 4, 5].map(n => `302：${n} 月尚未確認繳款，${n}/5 到期。`).join("\n")}\n另有 4 個月目前沒有資料。\n其餘 2 筆，請再次 @我，並指定月份。`],
    [{ until: "2026-03", paid: 3, empty: ["305", "309"] }, "302：1 月到 3 月，3 個月已確認繳款。\n305、309：1 月到 3 月目前沒有資料。"]] as [Parameters<typeof span>[0], string][]) { const got = told("paid", span(over)); assert.equal(words(got).replaceAll("\\n", "\n"), text); assert.doesNotMatch(JSON.stringify(got), /uri|未繳|逾期/); }
  // The owner's page has six months. What these words can't tell about an older one, it can't show either.
  const old = (month: string) => JSON.stringify(told("paid", { kind: "rooms", month, rooms: [room("302", "unclear")] })); assert.match(old("2026-07"), /302 的 7 月繳款狀況請登入查看。.*uri/); assert.match(old("2026-06"), /302 的 6 月繳款狀況請聯絡管理公司。/); assert.doesNotMatch(old("2026-06"), /uri/);
  assert.equal(words(told("paid", { kind: "rooms", month: "2025-12", rooms: [room("302", "paid", { day: "2026-01-03" })] })), "302：2025 年 12 月已確認繳款，2026/1/3。"); assert.equal(words(told("paid", { kind: "rooms", month: "2026-03", rooms: [room("302", "none"), room("305", "paid", { day: "2026-03-02" })] }, { named: true })).replaceAll("\\n", "\n"), "302：3 月目前沒有資料。\n305：3 月已確認繳款，3/2。");
});
test("PLT-60 owners: 「還有誰沒繳？」 is one sentence with at most five rooms by name, the rest as a number and the button", () => {
  const paid = (n: number) => Array.from({ length: n }, (_, i) => room(`1${i}`, "paid")), say = (...list: OwnerRoom[]) => { const got = told("paid", rooms(...list)); return [words(got), /uri/.test(JSON.stringify(got))]; };
  assert.deepEqual(say(...paid(6), room("302", "reported"), room("305", "open")), ["12 月繳款狀況（有帳單的 8 間）：6 間已確認，1 間尚未確認（305，12/5 到期），1 間已回報待確認（302）。", false]);
  assert.deepEqual(say(...paid(2)), ["12 月繳款狀況（有帳單的 2 間）：2 間已確認。", false]); assert.deepEqual(say(room("A", "vacant"), room("B", "no_bill")), ["12 月帳單尚未產生。", false]);
  assert.deepEqual(say(room("201", "open"), room("202", "open", { day: "2026-12-10" }), room("203", "open"), room("A", "vacant")), ["12 月繳款狀況（有帳單的 3 間）：3 間尚未確認（201、203，12/5 到期；202，12/10 到期）。", false]);
  assert.deepEqual(say(room("201", "partial", { rest: "400000", currency: "TWD" }), room("202", "open"), room("203", "partial")), ["12 月繳款狀況（有帳單的 3 間）：2 間已確認部分（201，還差 4,000 元，12/5 到期；203，12/5 到期），1 間尚未確認（202，12/5 到期）。", false]);
  const many = Array.from({ length: 20 }, (_, i) => room(`${201 + i}`, i < 10 ? "open" : "reported")), [text, button] = say(...many); assert.equal(text, "12 月繳款狀況（有帳單的 20 間）：10 間尚未確認（201、202、203、204、205，12/5 到期），10 間已回報待確認。其餘請登入查看。"); assert.equal(button, true);
  assert.deepEqual(say(room("201", "paid"), room("202", "unclear")), ["12 月繳款狀況（有帳單的 1 間）：1 間已確認。其餘請登入查看。", true]); assert.deepEqual(say(room("201", "unclear"), room("202", "unclear")), ["請登入查看各房的繳款狀況。", true], "nothing to count"); assert.deepEqual(say(room("201", "vacant"), room("202", "vacant")), ["請登入查看各房的繳款狀況。", true]);
  assert.equal(say(room("201", "paid"), room("202", "reported", { billed: undefined }))[0], "12 月繳款狀況：1 間已確認，1 間已回報待確認（202）。", "a report without a bill isn't counted as one");
  assert.equal(told("paid", rooms(...many), { page: null }), null); assert.equal(words(told("paid", rooms(...many.slice(0, 6)), { named: true })).split("\n").length, 1, "six named ones are a list too");
});
test("PLT-60 owners: a repair in the words of the owner's page: its kind, its state and a day, never a title", () => {
  const one = (over: Partial<OwnerRepair> = {}): OwnerRepair => ({ name: "302", what: "冷氣", state: "in_progress", day: "2026-12-20", ...over }), say = (facts: OwnerFacts) => told("repair", facts), all = (repairs: OwnerRepair[], n = repairs.length, loose?: number): OwnerFacts => ({ kind: "repairs", n, repairs, ...loose && { loose } });
  assert.equal(words(say(all([one()]))), "302 冷氣：處理中，12/20 報修。"); assert.equal(words(say(all([one({ state: "resolved" })]))), "302 冷氣：12/20 已解決。"); assert.equal(words(say(all([one({ day: "2025-12-30" })]))), "302 冷氣：處理中，2025/12/30 報修。", "another year is said");
  assert.equal(words(say(all([]))), "目前沒有進行中的報修。"); assert.equal(words(say(all([], 0, 2))), "有 2 件未指定房號的報修，請聯絡管理公司。");
  const many = say(all(Array.from({ length: 5 }, () => one()), 8)); assert.match(JSON.stringify(many), /其餘 3 件請登入查看。/); assert.match(JSON.stringify(many), /"uri":"https:\/\/example\.invalid\/o"/);
  assert.match(JSON.stringify(say({ kind: "no_repair" })), /請再次 @我，並加上房號/); assert.doesNotMatch(JSON.stringify(say({ kind: "no_repair" })), /uri/); assert.match(JSON.stringify(say({ kind: "no_repair", room: true })), /查不到符合的報修，請登入查看。.*uri/);
  assert.equal(words(say({ kind: "which_month" })), "有多件符合的報修。請再次 @我，並加上月份。"); assert.equal(words(say({ kind: "no_repair", month: "2026-03" })), "3 月查不到符合的報修。"); assert.equal(words(say({ kind: "no_repair", month: "2026-01", until: "2026-03", room: true })), "1 月到 3 月查不到符合的報修。");
  for (const odd of [{ what: "roof" }, { state: "cancelled" }]) assert.match(JSON.stringify(say(all([one(odd)]))), /請登入查看報修進度和待核准的項目。/, "what these words don't know leads to the page");
  const page = ticketRelayCopy("zh-TW").mntStatus as Record<string, string>; for (const [state, word] of Object.entries(ownerGroupCopy.repairStates)) assert.equal(word, page[MAINTENANCE_STATUS_WORD[state as keyof typeof MAINTENANCE_STATUS_WORD]], state);
  for (const [kind, word] of Object.entries(ownerGroupCopy.repairKinds)) assert.equal(word, kind === "other" || kind === "其他" ? "其他報修" : /^[a-z]/.test(kind) ? kind === "electrical" ? "電力" : repairTypeV4(kind, "zh-TW") : kind, kind);
  assert.deepEqual(REPAIR_CATEGORIES.filter(kind => !(kind in ownerGroupCopy.repairKinds)), []);
});
const place = (home: string, unitLabel: string, roomLabel: string | null = null): OwnerPlace => ({ home, name: home, unit: `${home}/${unitLabel}`, unitLabel, room: roomLabel, roomLabel });
test("PLT-60 owners: names of homes and rooms become marks on our server, as people write them", () => {
  const names = placeNames([place("範例小屋", "302"), place("範例小屋", "305室"), place("範例路 12 號", "3F", "A"), place("範例路 12 號", "3F", "B房"), place("範例路 12 號", "2樓", "主臥"), place("範例路 12 號", "2樓", "3"), place("安和樓", "302"), place("安和樓", "A2")]);
  const read = (text: string) => { const got = clean(text, names.map(one => one.pattern)); assert.equal(got.status, "ok", text); if (got.status !== "ok") return []; const named = got.named!.map(index => names[index]), about = placesMeant(named, false); return [got.words, about.units?.map((unit, n) => unit + (about.rooms![n] ? `/${about.rooms![n]}` : "")) ?? null, about.one]; };
  for (const [text, sent, units, several] of [["302這個月繳了嗎", "[P1]這個月繳了嗎", ["安和樓/302", "範例小屋/302"], true], ["範例小屋302房繳了嗎", "[P1][P2]繳了嗎", ["範例小屋/302"], false], ["３０５ 室繳了嗎", "[P1]繳了嗎", ["範例小屋/305室"], false], ["305室王小明繳了嗎", "[P1]〇繳了嗎", ["範例小屋/305室"], false],
    ["3F-A 繳了嗎", "[P1] 繳了嗎", ["範例路 12 號/3F/A"], false], ["三樓A房繳了嗎", "[P1]繳了嗎", ["範例路 12 號/3F/A"], false], ["三樓那間繳了沒", "[P1]那間繳了沒", ["範例路 12 號/3F/A", "範例路 12 號/3F/B房"], true], ["a2 有補繳嗎", "[P1] 有補繳嗎", ["安和樓/A2"], false], ["主臥繳了嗎", "[P1]繳了嗎", ["範例路 12 號/2樓/主臥"], false],
    ["3號房繳了嗎", "[P1]繳了嗎", ["範例路 12 號/2樓/3"], false], ["302 天花板的事", "[P1] 天花板的事", ["安和樓/302", "範例小屋/302"], true]] as [string, string, string[], boolean][]) { const got = read(text); assert.deepEqual([got[0], (got[1] as string[]).sort(), got[2]], [sent, units.sort(), several], text); }
  // Somebody else's: a part of a longer number, a building or an address that isn't ours.
  for (const text of ["302之1繳了嗎", "302 之 2 繳了嗎", "3樓之2繳了嗎", "A棟302繳了嗎", "和平路12號302繳了嗎", "和平路12號3樓302繳了嗎", "中正大廈的302繳了嗎", "帳號 700 302 12 34 對嗎", "他的 line id: w-302-lin 對嗎"]) assert.equal(read(text)[1], null, text);
  assert.equal((read("三樓的302繳了嗎")[1] as string[]).length > 1, true); assert.ok(read("5號302有繳嗎")[1]); assert.deepEqual(read("302 305 繳了嗎")[0], "[P1] [P2] 繳了嗎");
  // Beside a room a name is hidden as it is beside a number, on both sides.
  for (const text of ["林大文302繳了嗎", "林大文 302 繳了嗎", "302林大文已匯", "302 林大文 繳了嗎", "請問林大文的302繳了嗎", "租客林大文302繳了沒", "範例小屋林大文繳了嗎", "林大文範例小屋302繳了嗎", "請問這個月林大文的302有繳嗎"]) { const got = String(read(text)[0]); assert.doesNotMatch(got, /林|大文/, text); assert.match(got, /\[P1\]/, text); }
  for (const text of ["請問林大文繳了嗎", "這個月林大文有匯嗎", "想問一下林大文的房租"]) assert.doesNotMatch(String(read(text)[0]), /林|大文/, text);
  // Whatever the room is called, and with a comma between.
  for (const text of ["請問林大文A2繳了嗎", "請問林大文三樓繳了嗎", "想問林大文主臥繳了沒", "請問林大文範例小屋302繳了嗎", "請問林大文，302繳了嗎", "請問林大文，繳了嗎", "請問林大文住的302繳了嗎"]) assert.doesNotMatch(String(read(text)[0]), /林|大文/, text);
  // A floor, an address or a room that isn't ours is known before the words are hidden. 「三樓的 302」, a day and a question aren't one.
  const strange = (text: string) => { const got = clean(text, names.map(one => one.pattern)); assert.ok(got.status === "ok", text); return got.elsewhere; };
  for (const text of ["十三樓繳了嗎", "二十三樓繳了嗎", "範例路12號5樓繳了嗎", "範例路12號之3繳了嗎", "和平路 12 號繳了嗎", "和平路12號繳了嗎", "A棟302繳了嗎", "302之1繳了嗎", "範例小屋 9 號房繳了嗎", "3樓和5樓繳了嗎", "302弄5號繳了嗎", "302,808繳了嗎"]) assert.equal(strange(text), true, text);
  for (const text of ["三樓的302繳了嗎", "3樓繳了嗎", "5號繳了嗎", "5號302有繳嗎", "範例路12號繳了嗎", "範例小屋的月報好了嗎", "樓下漏水修好了嗎", "302弄好了嗎", "302路由器修好了嗎", "12/3 繳了嗎", "這個月誰還沒繳"]) assert.equal(strange(text), false, text);
  assert.equal(read("十三樓繳了嗎")[1], null); assert.doesNotMatch(String(read("和平路 12 號繳了嗎")[0]), /12|和平/); for (const text of ["302弄好了嗎", "302路由器修好了嗎"]) assert.ok(read(text)[1], text);
  assert.equal(read("匯了302,500嗎")[1], null, "a piece of an amount"); assert.deepEqual(read("302,305繳了嗎")[0], "[P1],[P2]繳了嗎");
  assert.equal(strange("匯了302,500嗎"), true, "an amount that begins like a room: rather no answer than one about all homes"); assert.equal(strange("匯了12,500嗎"), false);
  const third = placeNames([place("範例小屋", "三號房"), place("範例小屋", "三房")]), hears = (text: string) => { const got = clean(text, third.map(one => one.pattern)); assert.ok(got.status === "ok"); return got.named!.length; }; assert.deepEqual(["三號房繳了嗎", "十三號房繳了嗎", "二十三房繳了嗎"].map(hears), [1, 0, 0], "a piece of a longer number, in Chinese too");
  const twins = placeNames([{ ...place("甲", "1F"), name: "範例小屋" }, { ...place("乙", "2F"), name: "範例小屋" }]), twin = clean("範例小屋繳了嗎", twins.map(one => one.pattern)); assert.ok(twin.status === "ok"); assert.equal(placesMeant(twin.named!.map(index => twins[index]), false).one, true, "two homes of one name");
  const inner = placeNames([place("安和", "安和302")]), own = clean("安和302繳了嗎", inner.map(one => one.pattern)); assert.ok(own.status === "ok"); assert.deepEqual([own.words, placesMeant(own.named!.map(index => inner[index]), false).units], ["[P1][P2]繳了嗎", ["安和/安和302"]]);
  for (const text of ["3號繳了嗎", "12/3 繳了嗎", "匯了302元嗎", "1302繳了嗎", "999繳了嗎", "Has a room paid?", "帳號 302-1234-5678 對嗎", "$302 對嗎", "還有誰沒繳"]) assert.equal(read(text)[1], null, text);
  assert.equal(read("範例路12號的月報")[0], "[P1]的月報", "an address that is a home's name is our mark, and any other one is hidden"); assert.doesNotMatch(String(read("範例小屋旁邊的和平路12號繳了嗎")[0]), /和平|12/);
  assert.deepEqual(placesMeant([], true), { units: [], rooms: [], one: false, whole: true }); const home = names.find(one => one.home && one.places[0].home === "範例小屋")!, flat = names.find(one => !one.home && one.places.length === 2 && one.places[0].unitLabel === "302")!;
  assert.deepEqual(placesMeant([home], true).units, [], "a room of that home that isn't here"); assert.deepEqual(placesMeant([flat], false, [home, flat]).units, ["範例小屋/302"], "the home beside it decides"); assert.deepEqual([placesMeant([home], false).whole, placesMeant([home], false).units!.length], [true, 2]);
  for (const odd of ["", " ", "-", "「」", "(.*)", "\\", "[a-z]+", "樓"]) assert.ok(placeNames([{ ...place("範例小屋", "302"), name: odd, unitLabel: odd }]).every(one => one.pattern.global), odd);
  const same = clean("我的電話是 0912345678，[P1] 繳了嗎"); assert.ok(same.status === "ok" && !("named" in same) && !same.words.includes("[P1]"), "nobody can type a mark, and without names nothing changes");
});
test("PLT-60 owners: silence when the day is full, nothing may be said, no page can be opened, or the message isn't text", async () => {
  for (const [over, log] of [[{ ...may(), mayRead: async () => false }, ["owner_group_not_read"]], [{ ...may(), reply: async () => null }, []], [{ ...may(), places: async () => null }, []], [{ ...may(), entry: async () => null }, ["owner_group_no_link"]]] as const) {
    const s = setup(over, undefined, reads("report")); assert.deepEqual(await s.answer(ask("月報好了嗎")), { messages: [] }); assert.deepEqual(s.logs, log);
  }
  let read = 0; const s = setup(may(), undefined, async () => { read++; return null; });
  for (const raw of [event("message", { message: { id: "m3", type: "image" } }), event("messageEdited", { message: { id: "m4", type: "text", text: "月報好了嗎" } }), event("postback", { postback: { data: "x" } })]) assert.deepEqual(await s.answer(raw), { messages: [] });
  await s.answer(say("月報好了嗎")); await s.answer(say("@租多啦小幫手 月報好了嗎")); assert.equal(read, 0, "only LINE's own mark counts"); await s.answer(ask("月報好了嗎"), false); assert.equal(read, 0, "a repeated delivery"); await s.answer(ask("月報好了嗎")); assert.equal(read, 1);
});
test("PLT-60 owners: what changed until right before LINE is called stops the reply", async () => {
  const sent: unknown[] = [], transport = { reply: async (...args: unknown[]) => { sent.push(args); return { status: "accepted" as const }; } };
  for (const [replyHolds, count] of [[async () => true, 1], [async () => false, 0], [async () => { throw new Error("no database"); }, 0]] as const) {
    sent.length = 0; const s = setup({ ...may(), replyHolds }, undefined, reads("report"));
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
  assert.deepEqual(s.calls.map(call => call[0]), ["moved", "heard", "reply", "told", "heard", "reply", "told", "members", "members"]); assert.equal(s.asks.length, 2); const { readBy } = s.asks[0] as { readBy: number }; assert.ok(readBy > start + 20_000 && readBy < start + 28_000, "within the time a worker has");
  s.asks.length = 0; await answerEvents([{ e: say("大家好"), fresh: true }], channel, { helper: s.respond, transport: reply("unknown") }); assert.deepEqual(s.asks, [], "not when LINE didn't take the notice");
});
test("PLT-60 the owners' reader: cleaned words and the day go out, and only a known question comes back", async () => {
  let places = 0; const input = (text: string, readBy?: number) => ({ text, today: "2026-12-26", readBy, places: OWNER_CHECK_PLACES, mayRead: async () => { places++; return true; } });
  const m = model({ wish: "report", month: "2026-11", places: [], elsewhere: false, broken: null }), read = createOwnerReader(m.deps);
  assert.deepEqual(await read(input("我的電話是 0912345678，11月的報表好了嗎？")), { question: "report", month: "2026-11", about: nothing, broken: null }); assert.deepEqual([m.sent.length, places, m.booked], [1, 1, ["owner_group"]]);
  assert.ok(!m.sent[0].includes("0912345678")); assert.ok(m.sent[0].includes("報表好了嗎")); assert.ok(m.sent[0].includes("2026-12-26"));
  assert.equal(await read(input("月報好了嗎", performance.now() + 100)), null, "no time left"); assert.equal(await read(input("👍")), null); assert.deepEqual([m.sent.length, places], [1, 1], "nothing to read takes no place");
  for (const wish of ["rents", "costs", "none"]) assert.equal(await createOwnerReader(model({ wish, month: null, places: [], elsewhere: false, broken: null }).deps)(input("各房明細好了嗎")), null, wish);
  assert.equal(await createOwnerReader({ ...m.deps, env })(input("月報好了嗎")), null, "without a key");
  assert.equal(await createOwnerReader({ ...m.deps, spend: { reserve: async () => null, settle: async () => {} } })(input("月報好了嗎")), null, "over the limit");
  assert.equal(await createOwnerReader(model({ wish: "report", month: null, places: [], elsewhere: false, broken: null }, 600).deps)(input("月報好了嗎", performance.now() + 300)), null, "too slow");
  assert.equal(await read({ ...input("月報好了嗎"), mayRead: async () => { throw new Error("no database"); } }), null);
  const about = async (text: string, places: string[], elsewhere = false) => (await createOwnerReader(model({ wish: "paid", month: null, places, elsewhere, broken: null }).deps)(input(text)))?.about ?? null;
  const room = model({ wish: "paid", month: null, places: ["P2"], elsewhere: false, broken: null }); assert.deepEqual((await createOwnerReader(room.deps)(input("範例小屋305 林大文繳了嗎")))!.about, { units: ["範例小屋 305"], rooms: [null], one: false, whole: false });
  assert.deepEqual(await about("範例小屋繳了嗎", ["P1"]), { units: ["範例小屋 201", "範例小屋 302", "範例小屋 305", "範例小屋 A2"], rooms: [null, null, null, null], one: false, whole: true });
  // A room was named and the reader lost it, or half of the question is about a room that isn't here.
  for (const [text, places, elsewhere] of [["305繳了嗎", [], false], ["範例小屋305繳了嗎", ["P1"], false], ["305跟808繳了嗎", ["P1"], true]] as const) assert.equal(await about(text, [...places], elsewhere), null, text);
  assert.deepEqual((await about("範例小屋的808繳了嗎", ["P1"], true))!.units, []);
  const sent = JSON.parse(room.sent[0]).messages[0].content as string; assert.match(sent, /\[P1\]\[P2\] 〇繳了嗎/); assert.doesNotMatch(sent, /範例|305|林大文/, "neither the home, the room nor a name leaves");
  // Known here: the reader sees only that something was hidden, and it isn't asked to guess.
  assert.deepEqual((await about("範例小屋5樓繳了嗎", ["P1"]))!.units, [], "another floor of a home of ours"); assert.deepEqual((await about("和平路 12 號繳了嗎", []))!.units, [], "never all homes"); assert.equal(await about("305跟和平路12號繳了嗎", ["P1"]), null);
  assert.equal(await createOwnerReader(model({ wish: "paid", month: null, places: ["P9"], elsewhere: false, broken: null }).deps)(input("305繳了嗎")), null, "a mark that isn't ours");
});
test("PLT-60 the owners' reader: which month is meant is worked out here, not by the AI", async () => {
  for (const [today, month, until, want] of [["2026-12-26", "11", null, { month: "2026-11" }], ["2026-12-26", "12", null, { month: "2026-12" }], ["2026-12-26", "02", null, { month: "2026-02" }], ["2027-03-10", "11", null, { month: "2026-11" }], ["2027-03-10", "05", null, { month: "2026-05" }], ["2026-12-26", "2024-03", null, { month: "2024-03" }], ["2026-12-26", null, null, { month: null }],
    ["2026-12-26", "01", null, { month: "2026-01", open: true }], ["2027-03-10", "04", null, { month: "2026-04", open: true }], ["2026-12-26", "2027-01", null, { month: "2027-01" }], ["2026-12-26", "2026-01", null, { month: "2026-01" }],
    ["2026-12-26", "01", "03", { month: "2026-01", until: "2026-03" }], ["2027-02-10", "11", "01", { month: "2026-11", until: "2027-01" }], ["2026-12-26", "2026-01", "2026-12", { month: "2026-01", until: "2026-12" }], ["2026-12-26", "2025-11", "02", { month: "2025-11", until: "2026-02" }], ["2026-12-26", "11", "2026-12", { month: "2026-11", until: "2026-12" }], ["2026-12-26", "03", "03", { month: "2026-03" }],
    ["2026-12-26", null, "03", null], ["2026-12-26", "2026-05", "2026-03", null]] as const) assert.deepEqual(monthsMeant(month, until, today), want, `${today} ${month} ${until}`);
  const input = (text: string) => ({ text, today: "2026-12-26", places: OWNER_CHECK_PLACES, mayRead: async () => true }), says = (month: string | null, until: string | null) => model({ wish: "paid", month, until, places: ["P1"], elsewhere: false, broken: null });
  const got = (await createOwnerReader(says("2026-01", "2026-12").deps)(input("305今年都有繳嗎")))!; assert.deepEqual([got.month, got.until, "open" in got], ["2026-01", "2026-12", false]); assert.deepEqual((await createOwnerReader(says("01", null).deps)(input("305一月繳了嗎")))!.open, true); assert.equal(await createOwnerReader(says("2026-05", "2026-03").deps)(input("305繳了嗎")), null);
  // A year that was hidden like a birthday: nothing is asked and nothing is said about another month.
  const hidden = says(null, null); assert.equal(await createOwnerReader(hidden.deps)(input("305的25年8月繳了嗎")), null); assert.equal(hidden.sent.length, 0);
  const year = says("2025-01", "2025-12"); await createOwnerReader(year.deps)(input("2025年305都有繳嗎")); assert.match(year.sent[0], /2025年\[P1\]都有繳嗎/); const other = clean("2025年都繳了"); assert.ok(other.status === "ok" && other.words.includes("[#1 4 digits]年"), "elsewhere a year alone is a number as before");
});
test("PLT-60 the owners' reader: another form is no answer", () => {
  const about = { places: [], elsewhere: false, broken: null }; assert.deepEqual(ownerChecked({ wish: "paid", month: null, places: ["P2", "[P1]", "P2"], elsewhere: true, broken: "hvac" }, 2), { wish: "paid", month: null, places: [2, 1], elsewhere: true, broken: null });
  for (const [places, elsewhere] of [[["P3"], false], [["P0"], false], [["302"], false], [[1], false], ["P1", false], [[], null]]) assert.equal(ownerChecked({ wish: "paid", month: null, places, elsewhere, broken: null }, 2), null, JSON.stringify(places));
  for (const odd of [null, [], "report", {}, { wish: "report" }, { wish: "report", month: null }, { wish: "refund", month: null, ...about }, { wish: "report", month: "2026-13", ...about }, { wish: "report", month: "11月", ...about }, { wish: "report", month: "1", ...about }, { wish: "report", month: "13", ...about }, { wish: "report", month: "01", until: "2026", ...about }, { wish: "report", month: "", ...about }, { wish: "report", month: null, amount: 1, ...about }]) assert.equal(ownerChecked(odd), null, JSON.stringify(odd));
  const kind = (wish: string, broken: unknown) => ownerChecked({ wish, month: null, ...about, broken }); assert.equal(kind("repair", "hvac")!.broken, "hvac"); assert.equal(kind("repair", null)!.broken, null); for (const odd of ["冷氣", "", 1, undefined]) assert.equal(kind("repair", odd), null);
  const body = JSON.stringify(ownerRequest("月報好了嗎", "2026-12-26")); assert.ok(body.length < 7_000, `${body.length}`);
});
test("PLT-60 the owners' list: 221 messages, and one wrong word is enough to fail", () => {
  assert.equal(OWNER_CHECK_LIST.length, 221); assert.equal(new Set(OWNER_CHECK_LIST.map(one => one.text)).size, 221); assert.ok(OWNER_CHECK_LIST.every(one => (one.wish !== "paid" && one.wish !== "repair") || one.about), "every question about a payment or a repair says which rooms");
  const right = OWNER_CHECK_LIST.map(one => { const got = judgeOwner(one, ownerExpected(one)); assert.ok(got.right, one.text); return { id: one.id, readings: [got, got, got] }; });
  assert.equal(ownerVerdict(right).passed, true); assert.equal(ownerVerdict(right.slice(1)).passed, false);
  const quiet = OWNER_CHECK_LIST.find(one => one.wish === "none")!, question = OWNER_CHECK_LIST.find(one => one.wish === "report" && one.month)!, open = OWNER_CHECK_LIST.find(one => one.wish === "report" && !one.month)!;
  const but = (id: number, reading: ReturnType<typeof judgeOwner>) => ownerVerdict(right.map(one => one.id === id ? { id, readings: [one.readings[0], one.readings[0], reading] } : one));
  const spoke = but(quiet.id, judgeOwner(quiet, { ...ownerExpected(quiet), wish: "report" })); assert.deepEqual([spoke.passed, spoke.spoke], [false, [quiet.id]]);
  for (const [one, month] of [[question, "2026-01"], [question, null], [open, "2026-11"]] as const) assert.deepEqual(but(one.id, judgeOwner(one, { ...ownerExpected(one), month })).month, [one.id]);
  const row = OWNER_CHECK_LIST.find(one => one.until)!, next = OWNER_CHECK_LIST.find(one => one.open && one.wish === "paid")!; for (const [one, over] of [[row, { until: undefined }], [row, { until: "2026-11" }], [next, { open: undefined }], [next, { month: "2027-01", open: undefined }]] as const) assert.equal(judgeOwner(one, { ...ownerExpected(one), ...over }).month, true, one.text);
  const known = OWNER_CHECK_LIST.find(one => typeof one.about === "object" && one.about.length === 1)!, gone = OWNER_CHECK_LIST.find(one => one.about === "elsewhere")!, whole = OWNER_CHECK_LIST.find(one => one.wish === "paid" && one.about === "all")!;
  for (const [one, about] of [[known, nothing], [gone, nothing], [whole, ownerExpected(known).about]] as const) { const wrong = but(one.id, judgeOwner(one, { ...ownerExpected(one), about })); assert.deepEqual([wrong.passed, wrong.place], [false, [one.id]]); }
  // Our own part of it, without the AI: whatever a message names is found on our server.
  const names = placeNames(OWNER_CHECK_PLACES); for (const one of OWNER_CHECK_LIST) if (typeof one.about === "object") { const got = clean(one.text, names.map(name => name.pattern)); assert.ok(got.status === "ok" && got.named!.length, one.text); }
  const repair = OWNER_CHECK_LIST.find(one => one.broken === "hvac")!, mixed = judgeOwner(repair, { ...ownerExpected(repair), broken: "plumbing" }); assert.deepEqual(mixed, { right: false, spoke: false, month: false, place: false }, "another kind isn't right, and the answer names the kind");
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
  const m = model({ wish: "none", month: null, places: [], elsewhere: false, broken: null }), post = (part: string, secret = "local-cron") => new Request(`https://local.invalid/api/cron/helper-ai-check?list=owners&part=${part}`, { method: "POST", headers: { "x-cron-secret": secret } });
  const deps = { ...m.deps, env: { ...m.deps.env, CRON_SECRET: "local-cron" }, now };
  assert.equal((await runOwnerCheck(post("1", "wrong"), deps)).status, 404); assert.equal((await runOwnerCheck(post("29"), deps)).status, 400); assert.equal(m.sent.length, 0);
  const { parts, results } = await (await runOwnerCheck(post("28"), deps)).json() as { parts: number; results: { id: number; readings: object[] }[] };
  assert.deepEqual([parts, results.length, results.every(one => one.readings.length === 3), new Set(m.booked)], [28, 5, true, new Set(["check"])]);
});

test("PLT-60 owners: a message over the limit isn't looked at and gets the fixed reply, blanks don't count, and the stop comes first", async () => {
  const m = model({ wish: "report", month: "2026-11", places: [], elsewhere: false, broken: null }); let places = 0;
  const read = createOwnerReader(m.deps), input = (text: string) => ({ text, today: "2026-12-26", places: OWNER_CHECK_PLACES, mayRead: async () => { places++; return true; } }), full = `${"您好，".repeat(99)}`.slice(0, OWNER_TEXT_MAX - 7);
  assert.ok(await read(input(`${full}11月月報好嗎`.slice(-OWNER_TEXT_MAX)))); assert.ok(await read(input(`11月的月報${" \t\n".repeat(200)}好了嗎`))); assert.deepEqual([m.sent.length, places], [2, 2]);
  assert.equal(await read(input("好".repeat(OWNER_TEXT_MAX + 1))), null); assert.deepEqual([m.sent.length, places], [2, 2], "it isn't sent and takes no place");
  const s = setup({ ...may(), called: async () => "c" }, undefined, input => read({ ...input, places: OWNER_CHECK_PLACES })), long = JSON.stringify((await s.answer(mention(`@租多啦小幫手 ${"請問月報好了嗎？".repeat(60)}`))).messages); assert.ok(long.includes(ownerGroupCopy.called)); assert.equal(m.sent.length, 2);
  // A thousand tabs, in a home with a third floor: some rules once tried every way of splitting them.
  const third = placeNames([{ home: "h", name: "範例小屋", unit: "3樓", unitLabel: "3樓", room: null, roomLabel: null }]).map(one => one.pattern), from = performance.now(); clean(`${"\t".repeat(990)}8月`, third, 1); assert.ok(performance.now() - from < 1_000, "seconds for one message");
});
test("PLT-60 owners: one sentence from an owner ends the answers about their homes, with or without @, before the notice, the AI and every limit", async () => {
  const never = async () => assert.fail("not for the AI"), said = async (s: ReturnType<typeof setup>, raw: WebhookEvent) => JSON.stringify((await s.answer(raw)).messages);
  for (const what of [{ do: "unread" }, { do: "tell", round: 1 }, { do: "read", groupId: "g" }] as const) for (const raw of [say(OWNER_STOP), say(` ${OWNER_STOP}\n`), ask(OWNER_STOP), say(`@租多啦小幫手 ${OWNER_STOP}`)]) {
    const s = setup({ heard: step({ ...what, stop: true }), called: never }, undefined, never); assert.ok((await said(s, raw)).includes(ownerGroupCopy.stopped)); assert.deepEqual(s.calls.map(call => call[0]), ["heard", "stop"]);
    assert.doesNotMatch(JSON.stringify([s.calls, s.logs]), new RegExp(`${OWNER_STOP}|${person}|${groupId}`));
  }
  const off = setup({ heard: step({ do: "silent", stop: true }) }); assert.deepEqual(await off.answer(say(OWNER_STOP)), { messages: [] }); assert.deepEqual(off.calls.map(call => call[0]), ["heard", "stop"], "switched off, so it is kept without a word");
  for (const stop of [async () => null, async () => { throw new Error("no database"); }]) assert.ok((await said(setup({ heard: step({ do: "unread", stop: true }), stop }), say(OWNER_STOP))).includes(JSON.stringify(ownerGroupCopy.stopFailed).slice(1, -1)), "never a stop that isn't one");
  // Not one we recognise, or LINE doesn't say who wrote: the owners whom the company added pause, and the answer says who brings it back.
  for (const raw of [say(OWNER_STOP), { ...say(OWNER_STOP), source: { type: "group", groupId } } as WebhookEvent]) assert.ok((await said(setup({ heard: step({ do: "unread", stop: true }), stop: async () => "paused" as const }), raw)).includes(ownerGroupCopy.stopAsked));
  const wish: string[] = [], reader: OwnerReader = async input => { wish.push(input.text); return null; };
  // Nobody we know, once the group has been told: they hear that nothing has ended, at most once in ten minutes. Before the notice, and while the helper is off, their words aren't compared at all.
  for (const what of [{ do: "read", groupId: "g" }, { do: "unread" }] as const) { const s = setup({ heard: step(what), called: never, stop: async () => "unclear" as const }, undefined, never); const got = await s.answer(say(OWNER_STOP)); assert.ok(JSON.stringify(got!.messages).includes(ownerGroupCopy.stopUnclear)); assert.deepEqual(s.calls.map(call => call[0]), ["heard", "stop"], "the ten minutes begin when LINE has taken it"); await got!.accepted!(); assert.equal(s.calls.at(-1)![0], "stopTold"); }
  assert.deepEqual((await setup({ heard: step({ do: "unread" }), called: never, stop: async () => "noted" as const }, undefined, never).answer(say(OWNER_STOP)))!.messages, []);
  for (const what of [{ do: "tell", round: 1 }, { do: "silent" }] as const) { const s = setup({ heard: step(what) }, undefined, never); assert.ok(!(await said(s, say(OWNER_STOP))).includes(ownerGroupCopy.stopUnclear)); assert.ok(!s.calls.some(call => call[0] === "stop")); }
  for (const [raw, over] of [[say(`${OWNER_STOP}了`), {}], [say(`${OWNER_STOP}？`), { stop: true }], [say(`請${OWNER_STOP}`), { stop: true }], [mention(`@範例屋主甲 ${OWNER_STOP}`, { type: "user", userId: person, isSelf: false }), { stop: true }]] as const) { const s = setup({ heard: step({ do: "read", groupId: "g", ...over }) }, undefined, reader); assert.deepEqual((await s.answer(raw)).messages, []); assert.ok(!s.calls.some(call => call[0] === "stop")); }
  assert.deepEqual(wish, [], "somebody else's sentence, or another one, does nothing and is read by nobody"); assert.ok(ownerGroupCopy.notice.includes(`「${OWNER_STOP}」`) && ownerGroupCopy.stopFailed.includes(`「${OWNER_STOP}」`), "the notice names it");
});
test("PLT-60 owners: who joined and who left goes to the database as hashes", async () => {
  const other = "U" + "c".repeat(32), hash = (id: string) => providerUserHash("provider", id, "pepper"), s = setup({ moved: step({ do: "silent" }) });
  for (const [type, key, left] of [["memberJoined", "joined", false], ["memberLeft", "left", true]] as const) { assert.deepEqual(await s.answer(event(type, { [key]: { members: [{ userId: person }, { userId: other }] } })), { messages: [] }); assert.deepEqual(s.calls.at(-1)!.slice(3), [[hash(person), hash(other)], left, now]); }
  assert.deepEqual(s.tenants, []); assert.doesNotMatch(JSON.stringify(s.calls), new RegExp(`${person}|${other}`));
  const again = setup({ moved: step({ do: "silent" }) }); await again.answer(event("memberLeft", { left: { members: [{ userId: person }] } }), false); assert.equal(again.calls.length, 1, "said twice changes nothing, so it isn't left out");
  // Somebody left and LINE doesn't say who: one empty entry, so whoever was added by hand pauses. A joining nobody can name isn't told like this.
  for (const [members, sent] of [[undefined, [""]], [[{ type: "user" }], [""]], [[{ userId: person }, { type: "user" }], [hash(person), ""]], [[], []]] as const) { const one = setup({ moved: step({ do: "silent" }) }); await one.answer(event("memberLeft", { left: { members } })); assert.deepEqual(one.calls.at(-1)![3], sent); }
  const joined = setup({ moved: step({ do: "silent" }) }); await joined.answer(event("memberJoined", { joined: { members: [{ type: "user" }] } })); assert.deepEqual(joined.calls.at(-1)![3], []);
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
  const one = [await known(1, true)], unknown = ["owner_group_member_unknown"]; assert.deepEqual((await run([await known(2)]))[2], [], "only about somebody who holds the answers back");
  assert.deepEqual(await run([]), [0, 0, []], "nobody to ask"); assert.deepEqual(await run(one), [1, 0, unknown], "LINE has no answer now, and nobody is asked about twice");
  assert.deepEqual(await run(one, { fetchImpl: async () => { throw new Error("network"); } }), [0, 0, unknown]); assert.deepEqual(await run(one, { resolveAccessToken: async () => null }), [0, 0, ["owner_group_not_asked"]]);
  assert.deepEqual(await run([await known(1, true, "a".repeat(64))]), [0, 0, unknown], "a number that isn't this person's is never sent"); assert.deepEqual(await run(one, {}, { readBy: performance.now() }), [0, 0, []], "no time left");
  assert.deepEqual(await run(one, {}, { groupId: "../x" }), [0, 0, []]); assert.deepEqual(await run(one, { store: { toAsk: async () => { throw new Error("no database"); }, asked: async () => {} } }), [0, 0, ["owner_group_not_asked"]]);
});
