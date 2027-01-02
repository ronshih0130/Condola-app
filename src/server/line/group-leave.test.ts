// PLT-60: the shared LINE account leaves a group that nobody set up, or whose tie has ended, when it is added or at the next event. LINE and the database are stand-ins; all ids are made up.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createGroupLeave } from "./group-leave";
import { groupHash } from "./helper/hashes";
import type { WebhookEvent } from "./webhook";

const env = { LINE_PLATFORM_ENABLED: "true" }, groupId = "C" + "1".repeat(32), roomId = "R" + "2".repeat(32);
const channel = { channelId: "channel", providerId: "provider", identityPepper: "pepper", destination: "bot" };
const event = (over: object = {}): WebhookEvent => ({ type: "join", webhookEventId: "e", timestamp: 1, replyToken: "t", source: { type: "group", groupId }, ...over }) as never;
function harness(answers: (boolean | "down")[], over: { env?: object; token?: string | null; status?: number | "down" } = {}) {
  const asked: string[][] = [], waits: number[] = [], sent: { url: string; init: RequestInit }[] = [], logs: string[] = [];
  const leave = createGroupLeave({ env: { ...env, ...over.env } as never, log: code => logs.push(code), pause: async ms => { waits.push(ms); },
    resolveAccessToken: async () => over.token === undefined ? "local-token" : over.token,
    unknown: async (id, group) => { asked.push([id, group]); const next = answers.shift(); if (next === "down" || next === undefined) throw new Error("private detail"); return next; },
    fetchImpl: (async (url: unknown, init: RequestInit) => { sent.push({ url: String(url), init }); if (over.status === "down") throw new Error("private detail"); return new Response("{}", { status: over.status ?? 200 }); }) as typeof fetch });
  return { leave, asked, waits, sent, logs };
}

test("PLT-60 added to a group or a multi-person chat nobody set up: it leaves, and sends nothing else", async () => {
  for (const [source, id, path] of [[{ type: "group", groupId }, groupId, "group"], [{ type: "room", roomId }, roomId, "room"]] as const) {
    const h = harness([true, true]);
    await h.leave(event({ source }), channel, true);
    const group = groupHash("provider", id, "pepper");
    assert.deepEqual(h.asked, [["channel", group], ["channel", group]], "asked again right before leaving; only the hash goes to the database");
    assert.equal(h.sent.length, 1); assert.equal(h.sent[0].url, `https://api.line.me/v2/bot/${path}/${id}/leave`);
    assert.equal(h.sent[0].init.method, "POST"); assert.equal(h.sent[0].init.body, undefined);
    assert.deepEqual([h.logs, h.waits], [["left"], [5000]], "one pause between the two questions");
  }
});
test("PLT-60 it stays when the group is known, when a code appears in between, and when the answer isn't certain", async () => {
  for (const answers of [[false], [true, false], ["down"], [true, "down"]] as const) {
    const h = harness([...answers]); await h.leave(event(), channel, true); assert.deepEqual(h.sent, [], answers.join());
    assert.deepEqual(h.logs, answers.includes("down" as never) ? ["leave_failed"] : []);
  }
  for (const odd of [null, "true", 1]) { const h = harness([odd as never, odd as never]); await h.leave(event(), channel, true); assert.deepEqual(h.sent, []); }
});
test("PLT-60 whatever shows that it is in the group now is asked about, as when it was added", async () => {
  for (const type of ["join", "message", "memberJoined", "memberLeft", "postback"]) { const h = harness([true, true]); await h.leave(event({ type }), channel, true); assert.equal(h.sent.length, 1, type);
    const known = harness([false]); await known.leave(event({ type }), channel, true); assert.deepEqual([known.asked.length, known.waits, known.sent], [1, [], []], type); }
});
test("PLT-60 nothing about an older message, no repeat and no odd address is ever asked about", async () => {
  const h = harness([]);
  for (const type of ["leave", "unsend", "messageEdited", "follow"]) await h.leave(event({ type }), channel, true);
  await h.leave(event(), channel, false);
  for (const source of [undefined, { type: "user", userId: "U" + "3".repeat(32) }, { type: "group" }, { type: "group", groupId: roomId }, { type: "room", groupId }, { type: "group", groupId: groupId + "/x" }, { type: "group", groupId: "../" + groupId }])
    await h.leave(event({ source }), channel, true);
  for (const off of [{ LINE_PLATFORM_ENABLED: "false" }, { LINE_PLATFORM_ENABLED: undefined }]) { const no = harness([true, true], { env: off }); await no.leave(event(), channel, true); assert.deepEqual([no.asked, no.sent], [[], []]); }
  assert.deepEqual([h.asked, h.sent, h.logs], [[], [], []]);
});
test("PLT-60 no token or a refusal by LINE ends quietly, with a code that names nobody", async () => {
  for (const token of [null, "", "two words"]) { const h = harness([true, true], { token }); await h.leave(event(), channel, true); assert.deepEqual([h.sent, h.logs], [[], ["leave_not_configured"]]); }
  for (const [status, code] of [[404, "leave_http_404"], [500, "leave_http_500"], ["down", "leave_failed"]] as const) {
    const h = harness([true, true], { status }); await h.leave(event(), channel, true); assert.equal(h.sent.length, 1); assert.deepEqual(h.logs, [code]);
  }
});
test("PLT-60 the file has one address and no way to write to anybody", () => {
  const source = readFileSync("src/server/line/group-leave.ts", "utf8");
  assert.deepEqual(source.match(/https?:\/\/[^`"]*/g), ["https://api.line.me/v2/bot/${place.path}/leave"]);
  assert.doesNotMatch(source, /replyToken|messages|\bpush\b|multicast|broadcast/);
  assert.match(readFileSync("src/app/api/line/webhook/route.ts", "utf8"), /leave: createGroupLeave\(\)/);
});
