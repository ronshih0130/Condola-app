import assert from "node:assert/strict";
import test from "node:test";
import type { WebhookEvent } from "../webhook";
import { phraseHash } from "../helper/hashes";
import { createHelperResponder } from "../helper/respond";
import type { HelperStore } from "../helper/store";
import { HELPER_AI_KEY, type AiDeps } from "../helper/ai-call";
import { answerEvents } from "../webhook";
import { judgeOwner, OWNER_CHECK_LIST, ownerVerdict } from "./check-list";
import { createGroupLook } from "./look";
import { runOwnerCheck } from "../../assistant/check";
import { createOwnerReader, ownerChecked, ownerRequest, type OwnerReader } from "./read";
import { createOwnerGroup, ownerAnswer } from "./respond";
import type { OwnerGroupSaid, OwnerGroupStep, OwnerGroupStore } from "./store";

const now = new Date("2026-12-27T04:00:00Z"), env = { CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: "2027-01-05T00:00:00+08:00", LINE_PLATFORM_ENABLED: "true" };
const channel = { channelId: "channel", providerId: "provider", identityPepper: "pepper", destination: "U" + "f".repeat(32) };
const person = "U" + "a".repeat(32), groupId = "C" + "b".repeat(32), code = "0123456789abcdef01234567";
let serial = 0;
type Raw = Record<string, unknown>;
const event = (type: string, body: Raw = {}) => ({ webhookEventId: `event-${++serial}`, type, timestamp: now.getTime(), replyToken: "token", source: { type: "group", groupId, userId: person }, ...body }) as unknown as WebhookEvent;
const say = (text: string) => event("message", { message: { id: "m1", type: "text", text } });

function setup(over: Partial<OwnerGroupStore> = {}, name: { name: string; members: number } | null = { name: "範例群組", members: 4 }, read: OwnerReader = async () => null, where: Record<string, string> = env) {
  const calls: unknown[][] = [], tenants: string[] = [], logs: string[] = [];
  const record = <A extends unknown[], R>(what: string, run: (...args: A) => Promise<R>) => (...args: A) => { calls.push([what, ...args]); return run(...args); };
  const store: OwnerGroupStore = {
    tie: record("tie", over.tie ?? (async () => null)), shown: record("shown", over.shown ?? (async () => {})), heard: record("heard", over.heard ?? (async () => null)),
    moved: record("moved", over.moved ?? (async () => null)), told: record("told", over.told ?? (async () => {})), removed: record("removed", over.removed ?? (async () => {})),
    mayRead: record("mayRead", over.mayRead ?? (async () => true)), answer: record("answer", over.answer ?? (async () => null)), holds: record("holds", over.holds ?? (async () => true)),
    answered: record("answered", over.answered ?? (async () => {})), entry: record("entry", over.entry ?? (async () => ({ mode: "unified" as const, liffId: "1234567890-abcdefgh" }))),
  };
  // The tenants' helper behind it: only that it was reached matters.
  const helper = new Proxy({}, { get: (_, key: string) => async () => { tenants.push(key); return null; } }) as unknown as HelperStore;
  const log = (one: string) => logs.push(one);
  const keep = async <T>(run: () => Promise<T>, what: string) => { try { return await run(); } catch { log(what); return null; } };
  const respond = createHelperResponder({ env: where, now: () => now, store: helper, log, owners: createOwnerGroup({ store, look: async (...at) => { calls.push(["look", ...at]); return name; }, log, keep, read, today: () => "2026-12-27" }) });
  return { calls, tenants, logs, respond, answer: (raw: WebhookEvent, fresh = true) => respond.answer(raw, channel, fresh) };
}
const step = (one: OwnerGroupStep) => async () => one;

test("PLT-60 owners: another group goes to the tenants' helper as before", async () => {
  for (const [raw, reached] of [[say("冷氣不冷"), "speaker"], [event("memberJoined", { joined: { members: [{ userId: person }] } }), "joined"], [event("memberLeft", { left: { members: [{ userId: person }] } }), "parted"],
    [event("leave"), "left"], [event("join"), "greet"], [event("unsend", { unsend: { messageId: "m" } }), "gone"], [say(code), "redeem"]] as const) {
    const s = setup(); await s.answer(raw); assert.ok(s.tenants.includes(reached), reached);
  }
});
test("PLT-60 owners: the code ties the group in silence, and staff get to see its name", async () => {
  const s = setup({ tie: async () => "tied" });
  assert.deepEqual(await s.answer(say(` ${code.toUpperCase()} `)), { messages: [] });
  assert.deepEqual(s.calls.map(call => call[0]), ["tie", "look", "shown"]); assert.equal(s.calls[0][4], phraseHash(code)); assert.deepEqual(s.calls[0][5], now); assert.deepEqual(s.calls[2].slice(3), ["範例群組", 4]);
  assert.doesNotMatch(JSON.stringify(s.calls.filter(call => call[0] !== "look")), new RegExp(`${code}|${person}|${groupId}`), "only hashes reach the database"); assert.deepEqual(s.tenants, []);
  for (const why of ["ended", "used", "expired", "off", "already"]) {
    const no = setup({ tie: async () => why }); assert.deepEqual(await no.answer(say(code)), { messages: [] }); assert.deepEqual([no.logs, no.tenants, no.calls.length], [[`owner_group_code_${why}`], [], 1]);
  }
});
test("PLT-60 owners: without a name nothing is written down, and the next message asks again", async () => {
  const s = setup({ tie: async () => "tied", heard: step({ do: "look" }) }, null);
  await s.answer(say(code)); await s.answer(say("大家好"));
  assert.deepEqual(s.calls.map(call => call[0]), ["tie", "look", "heard", "look"]); assert.deepEqual(s.logs, ["owner_group_no_name", "owner_group_no_name"]);
});
test("PLT-60 owners: the notice is said when it is due and counts only once LINE took it; everything else is silence", async () => {
  const joined = event("memberJoined", { joined: { members: [{ userId: person }] } });
  for (const [raw, over] of [[say("大家好"), { heard: step({ do: "tell", round: 3 }) }], [event("message", { message: { id: "m2", type: "image" } }), { heard: step({ do: "tell", round: 3 }) }], [joined, { moved: step({ do: "tell", round: 3 }) }]] as const) {
    const s = setup(over), answer = await s.answer(raw);
    assert.equal(answer.messages.length, 1); assert.match(JSON.stringify(answer.messages), /我會讀取此群組的訊息，並交給外部 AI 服務判斷和整理，資料可能傳到美國。/);
    assert.ok(!s.calls.some(call => call[0] === "told")); await answer.accepted!(); assert.deepEqual(s.calls.at(-1)!.slice(0, 1).concat(s.calls.at(-1)!.slice(3)), ["told", 3]); assert.deepEqual(s.tenants, []);
  }
  for (const what of [{ do: "silent" }, { do: "read", groupId: "g", contactId: "c" }] as const) {
    const s = setup({ heard: step(what) }); assert.deepEqual(await s.answer(say("月報好了嗎？")), { messages: [] });
    assert.doesNotMatch(JSON.stringify([s.calls, s.logs]), /月報/, "the words go nowhere"); assert.deepEqual(s.tenants, []);
  }
});
test("PLT-60 owners: a repeated event does nothing, but leaving is always noted", async () => {
  const s = setup({ heard: step({ do: "tell", round: 0 }), moved: step({ do: "tell", round: 0 }), tie: async () => "tied" });
  for (const raw of [say("大家好"), say(code), event("memberJoined", { joined: { members: [{ userId: person }] } })]) assert.deepEqual(await s.answer(raw, false), { messages: [] });
  assert.deepEqual(s.calls, []);
  const left = setup({ moved: step({ do: "silent" }) }); await left.answer(event("memberLeft", { left: { members: [{ userId: person }] } }), false); await left.answer(event("leave"), false);
  assert.deepEqual(left.calls.map(call => call[0]), ["moved", "removed"]); assert.equal(left.calls[0][4], true);
});
test("PLT-60 the group's name: two reads at LINE, only its name and the number of people come back", async () => {
  const seen: string[] = [], answers: Record<string, unknown> = { summary: { groupId, groupName: "範例群組", pictureUrl: "https://example.invalid/p" }, "members/count": { count: 4 } };
  const look = (change: Record<string, unknown> = {}, token: string | null = "local-token", status = 200) => createGroupLook({ env, resolveAccessToken: async () => token,
    fetchImpl: (async (url: unknown, init?: RequestInit) => { seen.push(`${init?.method} ${url}`); const what = String(url).split(`${groupId}/`)[1]; return new Response(JSON.stringify({ ...answers, ...change }[what]), { status }); }) as typeof fetch });
  assert.deepEqual(await look()("channel", groupId), { name: "範例群組", members: 4 });
  assert.deepEqual(seen.sort(), [`GET https://api.line.me/v2/bot/group/${groupId}/members/count`, `GET https://api.line.me/v2/bot/group/${groupId}/summary`]);
  for (const odd of [look({ summary: {} }), look({ summary: null }), look({ "members/count": { count: "4" } }), look({}, null), look({}, "bad token\n"), look({}, "local-token", 404)]) assert.equal(await odd("channel", groupId), null);
  const before = seen.length; assert.equal(await look()("channel", "../../other"), null); assert.equal(seen.length, before);
});

const org = "00000000-0000-4000-8000-000000000001", asked: OwnerGroupStep = { do: "read", groupId: "g", contactId: "c" };
const said = (what: OwnerGroupSaid["said"], month: string | null = "2026-11"): Partial<OwnerGroupStore> => ({ heard: step(asked), answer: async () => ({ id: "a", orgId: org, said: what, month }) });
const reads = (question: "report" | "paid" | "repair", month: string | null = null): OwnerReader => async input => await input.mayRead() ? { question, month } : null;
test("PLT-60 owners: a question gets one sentence and a button that names the company, a fixed page and at most a month", async () => {
  const s = setup(said("ready"), undefined, reads("report", "2026-11")), answer = await s.answer(say("11月的報表好了嗎？"));
  assert.deepEqual(s.calls.map(call => call[0]), ["heard", "mayRead", "answer", "entry"]); assert.deepEqual(s.calls[2].slice(4), [now, "report", "2026-11"]); assert.deepEqual(s.calls[3].slice(1), ["channel", org]);
  assert.match(JSON.stringify(answer.messages), /11 月月報已完成/); const uri = JSON.stringify(answer.messages).match(/"uri":"(https[^"]+)"/)![1];
  assert.deepEqual([...new URL(uri).searchParams], [["portal", "owner"], ["org", org], ["next", "/o/statements?month=2026-11"]]);
  assert.equal(await answer.still!(), true); await answer.accepted!(); assert.deepEqual(s.calls.slice(4).map(call => call.slice(0, 2)), [["holds", "a"], ["answered", "a"]]);
  assert.doesNotMatch(JSON.stringify([s.calls, s.logs]), new RegExp(`報表|${person}|${groupId}`), "neither words nor LINE's numbers reach the database or the log");
});
test("PLT-60 owners: every sentence, and none holds an amount", () => {
  const at = (question: "report" | "paid" | "repair", what: OwnerGroupSaid["said"], month: string | null) => JSON.stringify(ownerAnswer(question, { said: what, month }, next => `https://example.invalid${next}`, "2027-01-04"));
  const all = [at("report", "ready", "2027-01"), at("report", "ready", "2026-12"), at("report", "not_yet", "2027-01"), at("report", "button", "2026-12"), at("report", "button", null), at("paid", "button", null), at("repair", "button", null)];
  for (const [index, words] of ([[0, "1 月月報已完成"], [1, "2026 年 12 月月報已完成"], [2, "1 月月報尚未完成"], [3, "2026 年 12 月月報是否已完成，請登入查看"], [4, "請登入查看月報。"], [5, "各房繳款狀況"], [6, "報修進度"]] as const)) assert.ok(all[index].includes(words), words);
  assert.ok(!all[2].includes("uri"), "nothing to open yet"); for (const one of [5, 6]) assert.match(all[one], /example\.invalid\/o"/); for (const one of all) assert.doesNotMatch(one, /元|\$|TWD|\{[a-z]+\}/i);
});
test("PLT-60 owners: silence when the day is full, nothing may be said, no page can be opened, or the message isn't text", async () => {
  for (const [over, log] of [[{ ...said("ready"), mayRead: async () => false }, ["owner_group_not_read"]], [{ ...said("ready"), answer: async () => null }, []], [{ ...said("ready"), entry: async () => null }, ["owner_group_no_link"]]] as const) {
    const s = setup(over, undefined, reads("report")); assert.deepEqual(await s.answer(say("月報好了嗎")), { messages: [] }); assert.deepEqual(s.logs, log);
  }
  let read = 0; const s = setup(said("ready"), undefined, async () => { read++; return null; });
  for (const raw of [event("message", { message: { id: "m3", type: "image" } }), event("messageEdited", { message: { id: "m4", type: "text", text: "月報好了嗎" } }), event("postback", { postback: { data: "x" } })]) assert.deepEqual(await s.answer(raw), { messages: [] });
  assert.equal(read, 0); await s.answer(say("月報好了嗎"), false); assert.equal(read, 0, "a repeated delivery");
});
test("PLT-60 owners: what changed until right before LINE is called stops the reply", async () => {
  const sent: unknown[] = [], transport = { reply: async (...args: unknown[]) => { sent.push(args); return { status: "accepted" as const }; } };
  for (const [holds, count] of [[async () => true, 1], [async () => false, 0], [async () => { throw new Error("no database"); }, 0]] as const) {
    sent.length = 0; const s = setup({ ...said("ready"), holds }, undefined, reads("report"));
    await answerEvents([{ e: say("月報好了嗎"), fresh: true }], channel, { helper: s.respond, transport });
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
test("PLT-60 owners: a failure here is tried once more, then the tenants' helper goes on, also with its own phrase", async () => {
  const broken = async () => { throw new Error("no database"); }, s = setup({ heard: broken, tie: broken });
  await s.answer(say("冷氣不冷")); assert.deepEqual([s.calls.map(call => call[0]), s.logs, s.tenants.includes("speaker")], [["heard", "heard"], ["owner_group_heard_not_saved"], true]);
  s.calls.length = s.logs.length = 0; await s.answer(say(code)); assert.deepEqual(s.calls.map(call => call[0]), ["tie", "tie", "heard", "heard"]); assert.ok(s.tenants.includes("redeem"));
});
test("PLT-60 owners: after the test window who joined or left is still noted, and nothing is said", async () => {
  const s = setup({ moved: step({ do: "tell", round: 1 }), heard: step({ do: "tell", round: 1 }) }, undefined, undefined, { ...env, HELPER_GROUP_TEST_UNTIL: "2026-12-26T00:00:00+08:00" });
  for (const type of ["memberJoined", "memberLeft"]) assert.deepEqual(await s.answer(event(type, { [type === "memberJoined" ? "joined" : "left"]: { members: [{ userId: person }] } })), { messages: [] });
  assert.deepEqual(await s.answer(say("大家好")), { messages: [] }); assert.deepEqual(s.calls.map(call => [call[0], call[4]]), [["moved", false], ["moved", true]]);
  const other = setup({}, undefined, undefined, { ...env, HELPER_GROUP_TEST_UNTIL: "2026-12-26T00:00:00+08:00" }); await other.answer(event("memberJoined", { joined: { members: [{ userId: person }] } })); assert.deepEqual(other.tenants, [], "a tenants' group as before");
});
test("PLT-60 the owners' list runs only with the cron secret, three times each, within the limit for checks", async () => {
  const m = model({ wish: "none", month: null }), post = (part: string, secret = "local-cron") => new Request(`https://local.invalid/api/cron/helper-ai-check?list=owners&part=${part}`, { method: "POST", headers: { "x-cron-secret": secret } });
  const deps = { ...m.deps, env: { ...m.deps.env, CRON_SECRET: "local-cron" }, now };
  assert.equal((await runOwnerCheck(post("1", "wrong"), deps)).status, 404); assert.equal((await runOwnerCheck(post("20"), deps)).status, 400); assert.equal(m.sent.length, 0);
  const { parts, results } = await (await runOwnerCheck(post("19"), deps)).json() as { parts: number; results: { id: number; readings: object[] }[] };
  assert.deepEqual([parts, results.length, results.every(one => one.readings.length === 3), new Set(m.booked)], [19, 6, true, new Set(["check"])]);
});
