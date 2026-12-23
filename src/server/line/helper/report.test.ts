// PLT-60-AC5…AC8, PLT-62-AC1, PLT-69 (staging test 2026-12-22): reporting a repair in the LINE group. The store keeps one
// draft in memory with the same version rule as the database; the SQL itself is tested in line-helper-report.integration.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { answerEvents, type WebhookEvent } from "../webhook";
import { createAiExtract } from "./ai-extract";
import { checkedFields, labelledSlots, NO_FIELDS, type ExtractRepair, type RepairFields } from "./extract";
import { newHandle, readHandle } from "./hashes";
import { createHelperResponder, type HelperDeps } from "./respond";
import type { ConfirmResult, HelperDraft, HelperStore } from "./store";
import type { LineReplyMessage } from "../transport";
import { needsPerson, REPAIR_WORDS, repairMatter, says, startsRepair } from "./words";

const now = new Date("2026-12-22T04:00:00Z"), org = "11111111-1111-4111-8111-111111111111";
const env = { CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: "2026-12-29T00:00:00+08:00" };
const channel = { channelId: "channel", providerId: "provider", identityPepper: "pepper", destination: "U" + "f".repeat(32) };
const tenant = "U" + "a".repeat(32), roommate = "U" + "c".repeat(32), groupId = "C" + "b".repeat(32);
const place = "範例公寓 3A";
let serial = 0;
type Raw = Record<string, unknown>;
const event = (type: string, body: Raw, who: string | null = tenant) => ({ webhookEventId: `e-${++serial}`, type, timestamp: now.getTime(), replyToken: "t",
  source: { type: "group", groupId, ...(who ? { userId: who } : {}) }, ...body }) as unknown as WebhookEvent;
const say = (text: string, who: string | null = tenant, id = `m-${serial}`, mention?: Raw) => event("message", { message: { id, type: "text", text, ...(mention ? { mention } : {}) } }, who);
const edit = (text: string, id: string, who: string | null = tenant) => event("messageEdited", { message: { id, type: "text", text } }, who);
const tap = (data: string, who: string | null = tenant) => event("postback", { postback: { data } }, who);
const fields = (over: Partial<RepairFields> = {}): RepairFields => ({ ...NO_FIELDS, ...over });

function group(over: { reads?: boolean; told?: boolean; extract?: ExtractRepair; store?: Partial<HelperStore>; deps?: Partial<HelperDeps> } = {}) {
  let draft: (HelperDraft & { sources: Set<string> }) | null = null, tenantHash = "", told = over.told ?? true;
  const quiet = new Set<string>(), confirms: unknown[][] = [], read: string[] = [], logs: string[] = [], order: string[] = [];
  const store: HelperStore = {
    joinReady: async () => true, redeem: async () => "linked", saveUrgent: async () => true, left: async () => {}, told: async () => { told = true; order.push("told"); },
    context: async () => ({ setupId: "s", orgId: org, company: "範例物業", phone: "02-2700-1234", isTenant: false }),
    entry: async () => ({ mode: "unified", liffId: "1234567890-local" }),
    async turn(_c, _g, person, message) {
      tenantHash ||= person; // The first speaker of each test is the group's own tenant.
      return person === tenantHash ? { place, reads: over.reads ?? told, tell: !told, draft: draft && { ...draft, hasMessage: draft.sources.has(message) } } : null;
    },
    async begin(_c, _g, _p, message, text, _at, edited) {
      if (edited && !draft?.sources.has(message)) return null;
      draft = { id: `d-${++serial}`, version: 1, state: "reading", fields: fields(), presented: false, hasMessage: false, sources: new Set([message]) };
      return { id: draft.id, version: 1, text };
    },
    async answer(id, version, message) {
      if (draft?.id !== id || draft.version !== version) return null;
      draft.sources.add(message); return ++draft.version;
    },
    async advance(id, version, step) {
      if (draft?.id !== id || draft.version !== version) return false;
      Object.assign(draft, { version: version + 1, state: step.state, fields: step.fields, presented: false }); return true;
    },
    async presented(id, version) { if (draft?.id !== id || draft.version !== version) return false; draft.presented = true; return true; },
    unclear: async () => !quiet.has("answer") && Boolean(quiet.add("answer")),
    async drop(id, version, declined) { order.push(`drop:${declined}`); if (draft?.id !== id || draft.version !== version) return false; draft = null; return true; },
    async gone(_c, _g, message, edited) { order.push(`gone:${edited}`); if (draft?.sources.has(message)) draft = null; },
    sayOnce: async (_c, _g, about) => !quiet.has(about) && Boolean(quiet.add(about)),
    async confirm(...args) { confirms.push(args); return { result: "confirmed", place, item: "冷氣" }; },
    ...over.store,
  };
  const kept: Promise<unknown>[] = [];
  const respond = createHelperResponder({ env, now: () => now, store, log: code => logs.push(code), keep: work => { kept.push(work); },
    extract: over.extract && (async (text, context) => { read.push(text); return over.extract!(text, context); }), ...over.deps });
  // As the webhook does it: what belongs to an accepted reply runs only when LINE accepted it.
  const run = async (raw: WebhookEvent, fresh = true, status: "accepted" | "failed" | "timeout" = "accepted") => {
    let said: readonly LineReplyMessage[] = [];
    await answerEvents([{ e: raw, fresh }], channel, { helper: respond, transport: { reply: async (_token, messages) => { said = messages; return { status }; } } });
    return said;
  };
  return { run, store, draft: () => draft, confirms, read, logs, order, kept };
}
const ok = (over: Partial<RepairFields>): ExtractRepair => async () => ({ status: "ok", fields: fields(over) });
const json = (value: unknown) => JSON.stringify(value);
const FORM = `"label":"建立報修","uri":"https://liff.line.me/1234567890-local?portal=tenant&org=${org}&next=%2Ft%2Frepair%3Fnew%3Dhelper"`;

test("PLT-60 without an AI key every start word ends in 「要建立報修嗎？」「建立報修」, once a day for one matter, and the copy is dropped", async () => {
  assert.deepEqual(await createAiExtract({ env })("冷氣壞了", { question: "none", known: NO_FIELDS, signal: new AbortController().signal }), { status: "unavailable" });
  for (const word of REPAIR_WORDS) {
    const g = group();
    const reply = await g.run(say(`房間的東西${word}`));
    assert.equal(reply.length, 1, word); assert.match(json(reply), /要建立報修嗎？/); assert.ok(json(reply).includes(FORM), word);
    assert.equal(g.draft(), null); assert.deepEqual(g.order, ["drop:false"]);
    assert.deepEqual(await g.run(say(`房間的東西${word}`)), [], "the same matter, not twice");
    assert.match(json(await g.run(say(`廁所水管${word}`))), /要建立報修嗎？/, "another matter");
    assert.match(json(await g.run(say(`@租多啦小幫手 ${word}`))), /要建立報修嗎？/, "called by name it answers");
  }
});

test("PLT-60-AC5 what counts as one matter: the clause up to the start word, so two different repairs are never one", () => {
  const at = new Date("2026-12-22T04:59:59Z"), next = new Date("2026-12-22T05:00:00Z"), key = (text: string, when = at) => repairMatter(text, when);
  for (const [one, other] of [["冷氣好像壞了", "馬桶好像壞了"], ["浴室的燈真的壞了", "洗衣機真的壞了"], ["浴室排水孔不通", "廚房排水孔不通"], ["客廳的燈壞了", "廚房的燈壞了"],
    ["我要報修", "我要報修，馬桶一直流"], ["冷氣，壞了", "馬桶，壞了"]]) assert.notEqual(key(one), key(other), `${one} / ${other}`);
  for (const [one, same] of [["你好，房間冷氣壞了", "房間 冷氣壞了啦"], ["冷氣壞了，馬桶塞住", "冷氣壞了"], ["我要報修", "我要報修"]]) assert.equal(key(one), key(same), `${one} / ${same}`);
  assert.equal(key("冷氣壞了"), key("冷氣壞了", next)); assert.notEqual(key("我要報修"), key("我要報修", next), "asking to report is held one hour at most");
});

test("PLT-60 the normal case: question, draft, 「確認」; the words come from the script", async () => {
  const g = group({ extract: async (_text, { question }) => question === "none"
    ? { status: "ok", fields: fields({ item: "冷氣", symptom: "有風但不涼", started: "昨天晚上開始" }) } : assert.fail("the fixed labels need no AI") });
  const [ask] = await g.run(say("你好，房間冷氣從昨天晚上就不冷了，有風但是不涼"));
  assert.ok(ask.type === "text" && "quickReply" in ask);
  assert.equal(ask.text, "收到，冷氣有風但不涼。你什麼時候在家，方便師傅過去？");
  assert.deepEqual(ask.quickReply.items.map(i => [i.action.type, i.action.label]), [["message", "平日白天"], ["message", "平日晚上"], ["message", "週末"],
    ["uri", "我不在也可以進來（授權進入）"], ["message", "先不用報修"]]);
  const draft = await g.run(say("平日晚上跟週末都可以"));
  assert.equal(draft.length, 1);
  const card = draft[0] as { altText: string; contents: { footer: { contents: { action: { type: string; label: string; data?: string } }[] } } };
  assert.equal(card.altText, ["要為你建立此筆報修嗎？", place, "冷氣：有風但不涼，昨天晚上開始（小幫手整理）", "方便的時段：平日晚上、週末（小幫手整理）", "AI 僅協助整理，請核對後再確認。"].join("\n"));
  const [confirm, change] = card.contents.footer.contents.map(b => b.action);
  assert.deepEqual([confirm.type, confirm.label, change.type, change.label], ["postback", "確認", "uri", "修改"]);
  assert.match(confirm.data!, /^helper:[A-Za-z0-9_-]{43}$/, "an opaque value, no id");
  const sent = await g.run(tap(confirm.data!));
  assert.equal(g.confirms[0][3], readHandle(confirm.data!), "only the hash reaches the store");
  assert.deepEqual(sent[0], { type: "text", text: "報修已送出，你可以在「報修」查看進度。" });
  assert.match(json(sent[1]), new RegExp(`${place}・報修：冷氣（已回報）`)); assert.match(json(sent[1]), /"label":"查看報修"/);
});

test("PLT-60 short words: what is wrong first, then when; times already said are not asked again", async () => {
  const g = group({ extract: async (_t, { question }) => question === "none" ? { status: "ok", fields: fields({ item: "冷氣", symptom: "壞了" }) } : { status: "ok", fields: fields({ symptom: "打不開" }) } });
  assert.deepEqual(await g.run(say("冷氣壞了")), [{ type: "text", text: "收到，冷氣怎麼了？例如不冷、有怪聲，或是打不開。" }]);
  assert.match(json(await g.run(say("打不開"))), /了解，冷氣打不開。你什麼時候在家，方便師傅過去？/);
  const all = group({ extract: ok({ item: "熱水器", symptom: "沒熱水", slots: ["weekend"] }) });
  assert.match(json(await all.run(say("熱水器沒熱水，週末在家"))), /方便的時段：週末（小幫手整理）/);
});

test("PLT-60 typed 「確認」: the whole message, the reporter, an open draft. Everyone else: silence", async () => {
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) });
  assert.deepEqual(await g.run(say("確認")), [], "no draft: ordinary talk");
  await g.run(say("冷氣不冷"));
  for (const raw of [say("確認", roommate), say("確認", null), say("我確認一下"), say("冷氣不冷", roommate)]) assert.deepEqual(await g.run(raw), []);
  assert.equal(g.confirms.length, 0);
  assert.match(json(await g.run(say(" 「確認」。"))), /報修已送出/);
  assert.equal(g.confirms[0][3], null);
});

test("PLT-60 typed 「確認」 with somebody's name in it is a message to that person, not a confirmation", async () => {
  const at = (index: number, length: number, more: Raw) => ({ index, length, ...more });
  for (const word of ["確認", "先不用報修"]) {
    const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) });
    await g.run(say("冷氣不冷"));
    for (const raw of [say(`@室友 ${word}`, tenant, "n1", { mentionees: [at(0, 3, { userId: roommate })] }), say(`${word} @室友`, tenant, "n2", { mentionees: [at(word.length + 1, 3, { userId: roommate })] }),
      say(`@小幫手 @室友 ${word}`, tenant, "n3", { mentionees: [at(0, 4, { isSelf: true }), at(5, 3, { userId: roommate })] }), say(`@All ${word}`, tenant, "n4", { mentionees: [at(0, 4, { type: "all" })] }),
      say(`@室友 ${word}`, tenant, "n5")]) await g.run(raw);
    assert.equal(g.confirms.length, 0, word); assert.equal(g.draft()?.state, "review", word); assert.deepEqual(g.order, [], word);
  }
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) });
  await g.run(say("冷氣不冷")); await g.run(say("@租多啦小幫手 確認"));
  assert.equal(g.confirms.length, 0, "the whole message must be the word");
});

test("PLT-60 a draft counts as shown only after LINE accepted the reply", async () => {
  for (const status of ["failed", "timeout"] as const) {
    const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) });
    assert.match(json(await g.run(say("冷氣不冷"), true, status)), /要為你建立此筆報修嗎？/);
    assert.equal(g.draft()?.presented, false, status);
    assert.deepEqual(await g.run(say("確認")), [], status); assert.equal(g.confirms.length, 0, status);
  }
  let tries = 0;
  const flaky = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }), store: { presented: async () => { if (!tries++) throw new Error("dropped"); return true; } } });
  await flaky.run(say("冷氣不冷")); assert.deepEqual([tries, flaky.logs], [2, []]);
  const down = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }), store: { presented: async () => { throw new Error("private"); } } });
  await down.run(say("冷氣不冷")); assert.deepEqual(down.logs, ["draft_not_shown"]);
});

test("PLT-69-AC3 an unsend that could not be saved is tried again, then logged as a code only", async () => {
  let failures = 2;
  const back = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }), deps: { forgetWaitsMs: [0, 1, 1] },
    store: { gone: async () => { if (failures-- > 0) throw new Error("private"); } } });
  assert.deepEqual(await back.run(event("unsend", { unsend: { messageId: "m-x" } })), []);
  assert.deepEqual([failures, back.logs], [-1, []]);
  let tries = 0;
  const down = group({ deps: { forgetWaitsMs: [0, 1, 1] }, store: { gone: async () => { tries++; throw new Error("private detail m-x"); } } });
  assert.deepEqual(await down.run(event("unsend", { unsend: { messageId: "m-x" } })), []);
  assert.deepEqual([tries, down.logs], [3, ["unsend_not_saved"]]);
});

test("PLT-60 a 「確認」 that could not be saved twice says so in the approved sentence", async () => {
  let tries = 0;
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }), store: { confirm: async () => { tries++; throw new Error("private"); } } });
  await g.run(say("冷氣不冷"));
  assert.deepEqual(await g.run(tap(newHandle().data)), [{ type: "text", text: "無法儲存，請再試一次。" }]);
  assert.deepEqual(await g.run(say("確認")), [{ type: "text", text: "無法儲存，請再試一次。" }]);
  assert.deepEqual([tries, g.logs], [4, ["confirm_not_saved", "confirm_not_saved"]]);
});

test("PLT-60 a tap: each answer of the database has its one sentence; a foreign or invented value is silence", async () => {
  const lines: [ConfirmResult["result"], string][] = [["already", "此筆已確認，無法重複操作。"], ["changed", "狀態已變更，請重新整理。"],
    ["unsent", "訊息已收回，這筆報修沒有建立。需要時再跟我說。"], ["not_reporter", "請由報修的租客確認。"], ["needs_typed", "請報修的租客輸入「確認」。"]];
  for (const [result, text] of lines) {
    const g = group({ store: { confirm: async () => ({ result }) as ConfirmResult } });
    assert.deepEqual(await g.run(tap(newHandle().data)), [{ type: "text", text }]);
    assert.deepEqual(await g.run(tap(newHandle().data), false), [], "a repeated event");
  }
  const none = group({ store: { confirm: async () => null } });
  assert.deepEqual(await none.run(tap(newHandle().data)), []);
  const g = group();
  for (const data of ["", "helper:", "helper:short", `helper:${"a".repeat(44)}`, `other:${"a".repeat(43)}`, org]) assert.deepEqual(await g.run(tap(data)), []);
  assert.equal(g.confirms.length, 0);
  let tries = 0;
  const flaky = group({ store: { confirm: async () => { if (!tries++) throw new Error("dropped"); return { result: "already" }; } } });
  assert.match(json(await flaky.run(tap(newHandle().data))), /此筆已確認/);
});

test("PLT-60 「先不用報修」, unsend and edit", async () => {
  const extract = ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] });
  const no = group({ extract });
  assert.deepEqual(await no.run(say("先不用報修")), []);
  await no.run(say("冷氣不冷"));
  assert.deepEqual(await no.run(say("先不用報修")), [{ type: "text", text: "好，需要時再跟我說。" }]);
  assert.deepEqual(no.order, ["drop:true"]);

  const unsent = group({ extract });
  await unsent.run(say("冷氣不冷", tenant, "m-first"));
  assert.deepEqual(await unsent.run(event("unsend", { unsend: { messageId: "m-first" } }), false), [], "even a repeated event deletes");
  assert.equal(unsent.draft(), null);

  const edited = group({ extract });
  await edited.run(say("冷氣不冷", tenant, "m-first"));
  const old = edited.draft()!.id;
  assert.match(json(await edited.run(edit("冷氣不冷，週末在家", "m-first"))), /要為你建立此筆報修嗎？/);
  assert.notEqual(edited.draft()!.id, old);
  assert.deepEqual(await edited.run(edit("冷氣不冷", "m-other")), [], "an edit of a message no draft was made from");
  const nobody = group({ extract });
  await nobody.run(say("冷氣不冷", tenant, "m-first"));
  assert.deepEqual(await nobody.run(edit("其實好了", "m-first", null)), []);
  assert.equal(nobody.draft(), null, "LINE may not say who edited: the old draft still stops");
  assert.match(json(await edited.run(edit("冷氣冒煙", "m-first"))), /請先撥打 119/);
  await Promise.all(edited.kept);
  assert.equal(edited.draft(), null, "the old words are no repair any more");

  let finish: (v: Awaited<ReturnType<ExtractRepair>>) => void = () => {};
  const late = group({ extract: () => new Promise(resolve => { finish = resolve; }) });
  const waiting = late.run(say("冷氣不冷", tenant, "m-late"));
  await new Promise(resolve => setImmediate(resolve));
  await late.run(event("unsend", { unsend: { messageId: "m-late" } }));
  finish({ status: "ok", fields: fields({ item: "冷氣", symptom: "不冷" }) });
  assert.deepEqual(await waiting, [], "PLT-69-AC3: a late result after an unsend is refused");
});

test("PLT-69 a group that was not told yet is told first; the words that caused it stay unread, the next ones are read", async () => {
  const g = group({ told: false, extract: ok({ item: "冷氣", symptom: "不冷" }) });
  const first = await g.run(say("冷氣不冷"));
  assert.match(json(first[0]), /我是租多啦小幫手。在這裡說.*外部 AI 服務整理，資料可能傳到美國.*群組裡的人都看得到/);
  assert.match(json(first[1]), /要建立報修嗎？/, "nobody is left without a way");
  assert.deepEqual([g.read, g.draft(), g.order], [[], null, ["told"]]);
  assert.match(json(await g.run(say("冷氣不冷"))), /你什麼時候在家/);
  assert.deepEqual(g.read, ["冷氣不冷"]);
});
test("PLT-69 the same words right after the notice are always answered, also when AI cannot help", async () => {
  const g = group({ told: false, extract: async () => ({ status: "unavailable" }) });
  assert.match(json(await g.run(say("冷氣不冷"))), /外部 AI 服務整理.*要建立報修嗎？/);
  assert.match(json(await g.run(say("冷氣不冷"))), /要建立報修嗎？/);
});
test("PLT-69 a draft from before the notice: neither the answer nor an edit is read until the group was told", async () => {
  let reads = true, asked = 0;
  const g = group({ extract: async () => { asked++; return { status: "ok", fields: fields({ item: "冷氣", symptom: "不冷" }) }; } });
  await g.run(say("冷氣不冷", tenant, "m-old"));
  assert.equal(asked, 1);
  const turn = g.store.turn; g.store.turn = async (...args) => { const now = await turn(...args); return now && { ...now, reads, tell: !reads }; };
  reads = false;
  assert.match(json(await g.run(say("週末在家"))), /外部 AI 服務整理.*要建立報修嗎？/);
  g.store.begin = async () => null; // The database refuses an edit it may not read, and ends the draft.
  assert.deepEqual(await g.run(edit("冷氣很吵", "m-old")), []);
  assert.equal(asked, 1);
});
test("PLT-69 before the group was told, after an earlier 「改用自行填寫」, and for a message without a person, the words are never read", async () => {
  const no = group({ reads: false, extract: async () => assert.fail("read too early") });
  assert.match(json(await no.run(say("冷氣不冷"))), /要建立報修嗎？/);
  assert.equal(no.draft(), null);
  const nobody = group({ extract: async () => assert.fail("read without a person") });
  assert.match(json(await nobody.run(say("冷氣不冷", null))), /要建立報修嗎？/);
  assert.deepEqual(await nobody.run(say("你好", null)), []);
  const other = group({ extract: ok({ item: "冷氣" }) });
  await other.run(say("你好"));
  for (const text of ["冷氣不冷", "@租多啦小幫手 冷氣壞了", "@租多啦小幫手 可以晚繳嗎"]) assert.deepEqual(await other.run(say(text, roommate)), []);
  assert.deepEqual(other.read, [], "another member's words are never read");
});

test("PLT-60 AI that fails, is slow, or finds nothing ends in the approved form, never in silence or an error text", async () => {
  for (const extract of [async () => { throw new Error("private"); }, async () => ({ status: "unclear" }), async () => ({ status: "ok", fields: null }), async () => null,
    ok({ symptom: "不冷" }), () => new Promise(() => {})] as ExtractRepair[]) {
    const g = group({ extract, deps: { extractWaitMs: 5 } });
    assert.ok(json(await g.run(say("冷氣不冷"))).includes(FORM));
    assert.equal(g.draft(), null); assert.doesNotMatch(g.logs.join(), /private/);
  }
  const g = group({ extract: async (_t, { question }) => question === "none" ? { status: "ok", fields: fields({ item: "冷氣", symptom: "不冷" }) } : { status: "unclear" } });
  await g.run(say("冷氣不冷"));
  assert.match(json(await g.run(say("看情況"))), /不好意思，我沒有看懂。需要什麼協助？/);
  assert.deepEqual(await g.run(say("再說吧")), [], "once only");
  assert.match(json(await g.run(say("週末"))), /要為你建立此筆報修嗎？/, "the question is still open");
});

test("PLT-60 called by name: help, a person decides, not understood once", async () => {
  const g = group();
  assert.ok(json(await g.run(say("@租多啦小幫手"))).includes("需要什麼協助？"));
  assert.deepEqual(await g.run(say("@租多啦小幫手 這個月可以晚兩天繳嗎？")), [{ type: "text", text: "這要由範例物業決定。" }]);
  assert.match(json(await g.run(say("@租多啦小幫手 那個又來了"))), /不好意思，我沒有看懂。需要什麼協助？/);
  assert.deepEqual(await g.run(say("@租多啦小幫手 就是那個")), []);
  assert.deepEqual(await g.run(say("這個月可以晚兩天繳嗎？")), [], "without the @ the manager just answers");
  assert.ok(needsPerson("我要找真人") && !needsPerson("那個又來了"));
});

test("PLT-42-AC2 only four short fields pass; numbers, amounts, addresses, links and names do not", () => {
  assert.deepEqual(checkedFields({ item: " 冷氣 ", symptom: "有風\n但不涼", started: "昨天", slots: ["weekend", "weekday_day"], price: 500, lease: "x" }),
    { item: "冷氣", symptom: "有風 但不涼", started: "昨天", slots: ["weekday_day", "weekend"] });
  for (const bad of ["0912345678", "０９１２", "500 元", "中正路 5 號", "https://x", "王小姐", "密碼是一二三", "x".repeat(61), 5, null, {}]) assert.equal(checkedFields({ symptom: bad }).symptom, null, String(bad));
  assert.equal(checkedFields({ symptom: "壞了" }).symptom, null, "vague: ask what is wrong");
  assert.deepEqual(checkedFields({ slots: ["weekend", "any"] }).slots, []);
  assert.deepEqual([labelledSlots("平日晚上跟週末都可以"), labelledSlots("周末"), labelledSlots("週末不行"), labelledSlots("晚上"), labelledSlots("平日白天、平日晚上")],
    [["weekday_evening", "weekend"], ["weekend"], null, null, ["weekday_day", "weekday_evening"]]);
  assert.ok(startsRepair("沒 熱 水") && !startsRepair("今天很冷"));
  assert.ok(says("確認", "確認") && !says("確認一下", "確認"));
});

test("PLT-60 nothing the group sees or the log holds carries the message, an id, or anyone's name", async () => {
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) });
  const out = json([await g.run(say("我是陳小明 0912345678 冷氣不冷")), await g.run(say("確認")), g.logs]);
  assert.doesNotMatch(out, /陳小明|0912345678/); assert.ok(!out.includes(tenant) && !out.includes(groupId));
  const link = group({ store: { entry: async () => null } });
  assert.deepEqual(await link.run(say("冷氣不冷")), [{ type: "text", text: "要建立報修嗎？" }]);
  assert.deepEqual(link.logs, ["no_link"]);
});
