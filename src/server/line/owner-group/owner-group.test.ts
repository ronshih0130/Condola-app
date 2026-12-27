import assert from "node:assert/strict";
import test from "node:test";
import type { WebhookEvent } from "../webhook";
import { phraseHash } from "../helper/hashes";
import { createHelperResponder } from "../helper/respond";
import type { HelperStore } from "../helper/store";
import { createGroupLook } from "./look";
import { createOwnerGroup } from "./respond";
import type { OwnerGroupStep, OwnerGroupStore } from "./store";

const now = new Date("2026-12-27T04:00:00Z"), env = { CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: "2027-01-05T00:00:00+08:00", LINE_PLATFORM_ENABLED: "true" };
const channel = { channelId: "channel", providerId: "provider", identityPepper: "pepper", destination: "U" + "f".repeat(32) };
const person = "U" + "a".repeat(32), groupId = "C" + "b".repeat(32), code = "0123456789abcdef01234567";
let serial = 0;
type Raw = Record<string, unknown>;
const event = (type: string, body: Raw = {}) => ({ webhookEventId: `event-${++serial}`, type, timestamp: now.getTime(), replyToken: "token", source: { type: "group", groupId, userId: person }, ...body }) as unknown as WebhookEvent;
const say = (text: string) => event("message", { message: { id: "m1", type: "text", text } });

function setup(over: Partial<OwnerGroupStore> = {}, name: { name: string; members: number } | null = { name: "範例群組", members: 4 }, where: Record<string, string> = env) {
  const calls: unknown[][] = [], tenants: string[] = [], logs: string[] = [];
  const record = <A extends unknown[], R>(what: string, run: (...args: A) => Promise<R>) => (...args: A) => { calls.push([what, ...args]); return run(...args); };
  const store: OwnerGroupStore = {
    tie: record("tie", over.tie ?? (async () => null)), shown: record("shown", over.shown ?? (async () => {})), heard: record("heard", over.heard ?? (async () => null)),
    moved: record("moved", over.moved ?? (async () => null)), told: record("told", over.told ?? (async () => {})), removed: record("removed", over.removed ?? (async () => {})),
  };
  // The tenants' helper behind it: only that it was reached matters.
  const helper = new Proxy({}, { get: (_, key: string) => async () => { tenants.push(key); return null; } }) as unknown as HelperStore;
  const log = (one: string) => logs.push(one);
  const keep = async <T>(run: () => Promise<T>, what: string) => { try { return await run(); } catch { log(what); return null; } };
  const respond = createHelperResponder({ env: where, now: () => now, store: helper, log, owners: createOwnerGroup({ store, look: async (...at) => { calls.push(["look", ...at]); return name; }, log, keep }) });
  return { calls, tenants, logs, answer: (raw: WebhookEvent, fresh = true) => respond.answer(raw, channel, fresh) };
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
test("PLT-60 owners: a failure here is tried once more, then the tenants' helper goes on, also with its own phrase", async () => {
  const broken = async () => { throw new Error("no database"); }, s = setup({ heard: broken, tie: broken });
  await s.answer(say("冷氣不冷")); assert.deepEqual([s.calls.map(call => call[0]), s.logs, s.tenants.includes("speaker")], [["heard", "heard"], ["owner_group_heard_not_saved"], true]);
  s.calls.length = s.logs.length = 0; await s.answer(say(code)); assert.deepEqual(s.calls.map(call => call[0]), ["tie", "tie", "heard", "heard"]); assert.ok(s.tenants.includes("redeem"));
});
test("PLT-60 owners: after the test window who joined or left is still noted, and nothing is said", async () => {
  const s = setup({ moved: step({ do: "tell", round: 1 }), heard: step({ do: "tell", round: 1 }) }, undefined, { ...env, HELPER_GROUP_TEST_UNTIL: "2026-12-26T00:00:00+08:00" });
  for (const type of ["memberJoined", "memberLeft"]) assert.deepEqual(await s.answer(event(type, { [type === "memberJoined" ? "joined" : "left"]: { members: [{ userId: person }] } })), { messages: [] });
  assert.deepEqual(await s.answer(say("大家好")), { messages: [] }); assert.deepEqual(s.calls.map(call => [call[0], call[4]]), [["moved", false], ["moved", true]]);
  const other = setup({}, undefined, { ...env, HELPER_GROUP_TEST_UNTIL: "2026-12-26T00:00:00+08:00" }); await other.answer(event("memberJoined", { joined: { members: [{ userId: person }] } })); assert.deepEqual(other.tenants, [], "a tenants' group as before");
});
