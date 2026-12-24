// PLT-60-AC5…AC8, PLT-62-AC1, PLT-69 (staging test 2026-12-22): reporting a repair in the LINE group. The store keeps one
// draft in memory with the same version rule as the database; the SQL itself is tested in line-helper-report.integration.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { answerEvents, type WebhookEvent } from "../webhook";
import { createAiExtract } from "./ai-extract";
import { checkedFields, labelledSlots, NO_FIELDS, type ExtractRepair, type RepairFields } from "./extract";
import { newHandle, sentenceHash } from "./hashes";
import { postedAct, sentences } from "./messages";
import { createHelperResponder, type HelperDeps } from "./respond";
import type { ConfirmResult, HelperDraft, HelperStore } from "./store";
import type { LineReplyMessage } from "../transport";
import { needsPerson, ADDED_WORDS, REPAIR_WORDS, repairMatter, says, startsRepair } from "./words";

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
  let draft: (HelperDraft & { sources: Set<string>; cards: Map<string, { act: string; version: number }> }) | null = null, tenantHash = "", told = over.told ?? true;
  const quiet = new Set<string>(), sent = new Set<string>(), confirms: unknown[][] = [], read: string[] = [], presses: string[] = [], logs: string[] = [], order: string[] = [];
  const store: HelperStore = {
    greet: async () => true, joined: async () => { order.push("joined"); told = false; return "linked"; }, parted: async () => {}, speaker: async () => "unknown", redeem: async () => "linked", saveUrgent: async () => true, left: async () => {}, noticeRound: async () => 0, told: async () => { told = true; order.push("told"); },
    context: async () => ({ setupId: "22222222-2222-4222-8222-222222222222", orgId: org, company: "範例物業", phone: "02-2700-1234", isTenant: false }),
    entry: async () => ({ mode: "unified", liffId: "1234567890-local" }),
    async turn(_c, _g, person, message) {
      tenantHash ||= person; // The first speaker of each test is the group's own tenant.
      return person === tenantHash ? { place, reads: over.reads ?? told, tell: !told, draft: draft && { ...draft, hasMessage: draft.sources.has(message) } } : null;
    },
    async begin(_c, _g, _p, message, text, _at, edited) {
      if (edited && !draft?.sources.has(message)) return null;
      const replaced = !edited && draft !== null && draft.state !== "reading";
      draft = { id: `33333333-3333-4333-8333-${String(++serial).padStart(12, "0")}`, version: 1, state: "reading", fields: fields(), presented: false, hasMessage: false, sources: new Set([message]), cards: new Map() };
      return { id: draft.id, version: 1, text, replaced };
    },
    async answer(id, version, message) {
      if (draft?.id !== id || draft.version !== version) return null;
      draft.sources.add(message); return ++draft.version;
    },
    async show(id, version, step) {
      if (draft?.id !== id || draft.version !== version) return false;
      Object.assign(draft, { version: version + 1, state: step.state, fields: step.fields, presented: false }); for (const { hash, act } of step.cards) draft.cards.set(hash, { act, version: version + 1 }); return true;
    },
    async presented(id, version) { if (draft?.id !== id || draft.version !== version) return false; draft.presented = true; return true; },
    unclear: async () => !quiet.has("answer") && Boolean(quiet.add("answer")),
    async drop(id, version, declined) { order.push(`drop:${declined}`); if (draft?.id !== id || draft.version !== version) return false; draft = null; return true; },
    async gone(_c, _g, message, edited) { order.push(`gone:${edited}`); if (draft?.sources.has(message)) draft = null; },
    sayOnce: async (_c, _g, about) => !quiet.has(about) && Boolean(quiet.add(about)),
    // One tenant, one draft; the full rules are in SQL (line-helper-report.integration.test.ts).
    async press(_c, _g, person, sentence) {
      presses.push(sentence);
      if (sent.has(sentence)) return { result: "already" };
      const card = draft?.cards.get(sentence);
      if (!draft || !card) return { result: "unknown" };
      if (!person) return card.act === "drop" ? null : { result: "needs_person" };
      if (person !== tenantHash) return card.act === "drop" ? null : { result: card.act === "send" ? "not_reporter" : "not_chooser" };
      if (card.act === "send") {
        if (card.version !== draft.version) return { result: "newer" };
        if (!draft.presented) return { result: "unshown", id: draft.id, version: draft.version };
        const { item } = draft.fields; draft = null; sent.add(sentence); return { result: "confirmed", place, item: item! };
      }
      if (card.act === "drop") { draft = null; return { result: "dropped" }; }
      return { result: "time", place, id: draft.id, version: ++draft.version, fields: { ...draft.fields, slots: [card.act as "weekend"] } };
    },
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
  return { run, store, draft: () => draft, sent, presses, confirms, read, logs, order, kept };
}
const ok = (over: Partial<RepairFields>): ExtractRepair => async () => ({ status: "ok", fields: fields(over) });
const json = (value: unknown) => JSON.stringify(value);
type Button = { type: string; label: string; text?: string; uri?: string };
type Card = { type: string; altText: string; contents: { footer: { contents: { style: string; action: Button }[] } } };
const buttons = (message: LineReplyMessage) => (message as Card).contents.footer.contents.map(one => one.action);
/** What a tap on this button posts. */
const posts = (messages: readonly LineReplyMessage[], label: string) => messages.filter(one => one.type === "flex").flatMap(buttons).find(one => one.label === label)?.text ?? assert.fail(`no button ${label}: ${json(messages)}`);
const FORM = `"label":"建立報修","uri":"https://liff.line.me/1234567890-local?portal=tenant&org=${org}&next=%2Ft%2Frepair%2Fnew%3Fgroup%3D22222222-2222-4222-8222-222222222222"`;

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

test("PLT-78-AC3 the normal case: a time, then 「送出報修」; every button names its repair, and only the last one sends", async () => {
  const g = group({ extract: async (_text, { question }) => question === "none"
    ? { status: "ok", fields: fields({ item: "冷氣", symptom: "有風但不涼", started: "昨天晚上開始" }) } : assert.fail("a tap needs no AI") });
  const ask = await g.run(say("你好，房間冷氣從昨天晚上就不冷了，有風但是不涼"));
  assert.equal(ask.length, 1); assert.equal((ask[0] as Card).altText, "收到，冷氣有風但不涼。你什麼時候在家，方便師傅過去？");
  assert.deepEqual(buttons(ask[0]), [["平日白天", "平日白天：冷氣有風但不涼"], ["平日晚上", "平日晚上：冷氣有風但不涼"], ["週末", "週末：冷氣有風但不涼"], ["先不用報修", "先不用報修：冷氣有風但不涼"]]
    .map(([label, text]) => ({ type: "message", label, text })), "in the card, no quick replies, no 授權進入");
  const draft = await g.run(say("平日晚上：冷氣有風但不涼"));
  assert.equal(draft.length, 1); assert.equal(g.sent.size, 0, "choosing a time sends nothing");
  assert.equal((draft[0] as Card).altText, ["要為你建立此筆報修嗎？", place, "冷氣：有風但不涼，昨天晚上開始（小幫手整理）", "方便的時段：平日晚上", "AI 僅協助整理，請核對後再送出。"].join("\n"));
  const [send, change, no] = buttons(draft[0]);
  assert.deepEqual([send, no], [{ type: "message", label: "送出報修", text: "平日晚上，送出報修：冷氣有風但不涼，昨天晚上開始" }, { type: "message", label: "先不用報修", text: "先不用報修：冷氣有風但不涼" }]);
  assert.deepEqual([change.type, change.label], ["uri", "修改或加照片"]);
  assert.equal(new URL(change.uri!).searchParams.get("next"), `/t/repair/new?group=22222222-2222-4222-8222-222222222222&card=${g.draft()!.id}`, "exactly this card, never the newest group or lease");
  assert.deepEqual((draft[0] as Card).contents.footer.contents.map(one => one.style), ["primary", "link", "link"], "one solid button");
  const reads = g.read.length, sent = await g.run(say(send.text!));
  assert.equal(g.read.length, reads, "a tap never goes to AI"); assert.equal(g.sent.size, 1);
  assert.deepEqual(sent[0], { type: "text", text: "報修已送出，你可以在「報修」查看進度。" });
  assert.match(json(sent[1]), new RegExp(`${place}・報修：冷氣（已回報）`)); assert.match(json(sent[1]), /"label":"查看報修"/);
  assert.equal((sent[1] as Card).contents.footer.contents[0].style, "secondary", "solid only for 送出報修 and 建立報修");
  assert.deepEqual(await g.run(say(send.text!)), [{ type: "text", text: "此筆已送出，無法重複操作。" }]);
  assert.equal(g.draft(), null, "the sentence contains 「報修」 and still starts nothing");
});

test("PLT-78-AC3 the sentence is matched before start words and AI; only its keyed hash reaches the store", async () => {
  const both = fields({ item: "冷氣", symptom: "不冷", slots: ["weekday_day", "weekend"] });
  assert.equal(sentences(both).send, "平日白天、週末，送出報修：冷氣不冷");
  for (const [text, act] of [["平日白天、週末，送出報修：冷氣不冷", "send"], ["週末, 送出報修: 冷氣不冷", "send"], ["週末：冷氣不冷", "time"], ["先不用報修：冷氣不冷", "drop"],
    ["送出報修", null], ["週末", null], ["先不用報修", null], ["週末在家，冷氣不冷", null], ["我想送出報修：冷氣不冷", null]] as const) assert.equal(postedAct(text), act, text);
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) });
  const text = posts(await g.run(say("冷氣不冷")), "送出報修"); await g.run(say(text));
  assert.deepEqual(g.presses, [sentenceHash("channel", text, "pepper")]);
  assert.notEqual(sentenceHash("channel", text, "pepper"), sentenceHash("other", text, "pepper"));
  const old = group({ extract: async () => assert.fail("an old sentence is not read") });
  await old.run(say("你好"));
  assert.deepEqual(await old.run(say(text)), [{ type: "text", text: "這張卡片已失效，請再說一次哪裡壞了。" }], "no card has it any more");
  assert.deepEqual(await old.run(say("先不用報修：冷氣不冷")), []);
});

test("PLT-78-AC3 somebody else's tap changes and sends nothing; LINE not naming the person leads to the form", async () => {
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷" }) }), ask = await g.run(say("冷氣不冷")), before = json(g.draft());
  assert.deepEqual(await g.run(say(posts(ask, "週末"), roommate)), [{ type: "text", text: "請由報修的租客選擇時段。" }]);
  assert.deepEqual(await g.run(say(posts(ask, "先不用報修"), roommate)), []);
  const nobody = await g.run(say(posts(ask, "週末"), null));
  assert.ok(json(nobody).includes(FORM)); assert.deepEqual(await g.run(say(posts(ask, "先不用報修"), null)), []);
  assert.equal(json(g.draft()), before);
  const card = await g.run(say(posts(ask, "週末")));
  assert.deepEqual(await g.run(say(posts(card, "送出報修"), roommate)), [{ type: "text", text: "請由報修的租客送出。" }]);
  assert.ok(json(await g.run(say(posts(card, "送出報修"), null))).includes(FORM));
  assert.equal(g.sent.size, 0); assert.equal(g.read.length, 1, "none of these was read");
});

test("PLT-78-AC3 another time replaces the first; the earlier card sends nothing; a second repair says it replaces the open one", async () => {
  let item = "冷氣";
  const g = group({ extract: async () => ({ status: "ok", fields: fields({ item, symptom: "壞了一半" }) }) });
  const ask = await g.run(say("冷氣壞了")), evening = await g.run(say(posts(ask, "平日晚上"))), weekend = await g.run(say(posts(ask, "週末")));
  assert.match(json(weekend), /方便的時段：週末"/); assert.doesNotMatch(json(weekend), /平日晚上/);
  assert.deepEqual(await g.run(say(posts(evening, "送出報修"))), [{ type: "text", text: "這張卡片已失效，請使用最新的卡片。" }]);
  assert.equal(g.sent.size, 0); assert.deepEqual(await g.run(say("週末")), [], "after the card it is an ordinary word");
  item = "馬桶";
  const other = await g.run(say("馬桶壞了"));
  assert.match((other[0] as Card).altText, /^上一筆報修尚未送出，已由這一筆取代。\n收到，馬桶/);
  assert.deepEqual(await g.run(say(posts(other, "先不用報修"))), [{ type: "text", text: "好，需要時再跟我說。" }]);
  assert.doesNotMatch(json(await g.run(say("馬桶壞了"))), /上一筆/);
});

test("PLT-78 a repair whose words would read as danger is not put on buttons: the form", async () => {
  const g = group({ extract: ok({ item: "天花板", symptom: "冒煙" }) });
  assert.ok(json(await g.run(say("天花板壞了，一直滴水"))).includes(FORM)); assert.equal(g.draft(), null);
  // Spec-Change: PLT-65-AC1, amended 2026-12-23: a small leak is an ordinary repair, so it gets the card, and its button raises no alarm.
  const leak = group({ extract: ok({ item: "冷氣", symptom: "漏水" }) }), card = await leak.run(say("冷氣有點漏水"));
  assert.match(json(card), /收到，冷氣漏水。你什麼時候在家/); assert.doesNotMatch(json(card), /119|急件|可能有危險/);
});

test("PLT-65-AC1 a question and its answer that are danger only together raise the urgent item, without the AI, and end the question", async () => {
  for (const reads of [true, false]) {
    const saved: string[] = []; let calls = 0;
    const g = group({ extract: async (...args) => { calls++; return ok({ item: "插座" })(...args); }, store: { saveUrgent: async (_c, _g, _e, word) => { saved.push(word); return true; } } });
    assert.match(json(await g.run(say("我要報修插座"))), /插座怎麼了/); assert.equal(calls, 1);
    if (!reads) { const turn = g.store.turn; g.store.turn = async (...args) => { const found = await turn(...args); return found && { ...found, reads: false }; }; }
    assert.deepEqual(await g.run(say("漏水")), [{ type: "text", text: "急件已建立，等待管理方接手。" }]);
    assert.deepEqual([saved, calls, g.draft()], [["漏水"], 1, null]);
  }
});

test("PLT-65-AC1 what is joined with the open draft: the answer, a bare 「漏水」 after the card or as a correction; not a second repair, an ordinary answer or somebody else's words", async () => {
  const began = async (item: string, symptom: string | null, slots: RepairFields["slots"] = []) => {
    const saved: string[] = [], g = group({ extract: ok({ item, symptom, slots }), store: { saveUrgent: async (_c, _g, _e, word) => { saved.push(word); return true; } } });
    await g.run(say(`${item}壞了`, tenant, "m-first")); return { g, saved };
  };
  const card = await began("插座", "鬆了", ["weekend"]); assert.equal(card.g.draft()?.state, "review");
  await card.g.run(say("在漏水")); assert.deepEqual([card.saved, card.g.draft()], [["漏水"], null], "after the card");
  const fixed = await began("插座", null); await fixed.g.run(edit("漏水", "m-first")); assert.deepEqual([fixed.saved, fixed.g.draft()], [["漏水"], null], "a correction");
  for (const [item, symptom, text, who] of [["插座", null, "馬桶漏水", tenant], ["插座", null, "漏水", roommate], ["冷氣", "漏水", "整個週末都在", tenant], ["冷氣", "漏水", "到了按電鈴", tenant],
    ["冷氣", "漏水", "不嚴重，週末都可以", tenant], ["瓦斯爐", "點不著", "來之前先說一聲", tenant], ["瓦斯爐", "點不著", "19:00以後", tenant], ["瓦斯爐", "點不著", "隨時都行", tenant], ["瓦斯爐", "點不著", "看你們安排", tenant],
    ["瓦斯爐", "點不著", "按電鈴就好", tenant]] as const) {
    const { g, saved } = await began(item, symptom); await g.run(say(text, who)); assert.deepEqual(saved, [], text);
  }
  const other = await began("插座", "鬆了", ["weekend"]); await other.g.run(say("浴室漏水")); assert.deepEqual(other.saved, [], "after the card, another place");
  const it = await began("插座", null); await it.g.run(say("洗衣機漏水滴到它")); assert.deepEqual(it.saved, ["漏水"], "it names the 插座 as 它");
  const second = await began("插座", "鬆了"); await second.g.run(say("馬桶漏水")); assert.deepEqual(second.saved, [], "a second repair, also after the symptom");
  const stove = await began("瓦斯爐", null); assert.equal(stove.g.draft()?.state, "ask_symptom", "「瓦斯爐怎麼了？」, not the form");
  const loose = group({ extract: ok({ item: "瓦斯爐", symptom: "鬆了", started: "換新以後" }) }); assert.ok(json(await loose.run(say("瓦斯爐鬆了，換新以後就壞了"))).includes(FORM), "a time button that would raise an alarm: the form");
  const failed = group({ extract: ok({ item: "插座" }), store: { saveUrgent: async () => false } });
  await failed.run(say("插座壞了")); assert.match(json(await failed.run(say("漏水"))), /尚未通知管理方，請直接聯絡/);
});

test("PLT-78-AC2 who else writes: unknown people get the form and are never read; staff, a paused group and another party: silence", async () => {
  for (const who of ["unknown", "staff", "outsider", "paused", null] as const) {
    const asked: unknown[] = [];
    const g = group({ extract: async () => assert.fail("read"), store: { turn: async () => null, speaker: async (_c, _g, identity) => { asked.push(identity); return who; } } });
    const reply = json(await g.run(say("冷氣不冷", roommate)));
    if (who === "unknown") assert.ok(reply.includes(FORM)); else assert.equal(reply, "[]", String(who));
    for (const text of ["大家好", "@租多啦小幫手 可以晚繳嗎", "先不用報修"]) assert.deepEqual(await g.run(say(text, roommate)), []);
    assert.equal(asked.length, 4, "asked for every message, so another party pauses the group with any word");
    assert.match(json(await g.run(say("有瓦斯味", roommate))), /急件已建立/, "danger is always answered");
  }
});

test("PLT-78-AC1 every newcomer is told, and nothing is read until LINE took the welcome", async () => {
  const joined = (...who: string[]) => event("memberJoined", { joined: { members: who.map(userId => ({ type: "user", userId })) } }, null);
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷" }) });
  const [card] = await g.run(joined(roommate));
  assert.match((card as Card).altText, /^歡迎加入。我是租多啦小幫手.*\n我會讀取此群組的訊息，.*外部 AI 服務整理，資料可能傳到美國。.*\n報修內容和你方便的時段/);
  assert.equal(buttons(card)[0].label, "小幫手可以幫你做什麼"); assert.deepEqual(g.order, ["joined", "told"]);
  assert.match(json(await g.run(joined(roommate))), /歡迎加入/, "no once-a-day limit");
  await g.run(joined(roommate), true, "failed");
  assert.match(json(await g.run(say("冷氣不冷"))), /外部 AI 服務整理/, "LINE did not take the welcome: told first"); assert.equal(g.read.length, 0);
  const waiting = group({ store: { joined: async () => "waiting" } });
  assert.match(json(await waiting.run(joined(roommate))), /此群組完成設定後/); assert.deepEqual(waiting.order, []);
  const silent = group({ store: { joined: async () => null } });
  assert.deepEqual(await silent.run(joined(roommate)), []);
  const people: string[][] = [], left = group({ store: { parted: async (_c, _g, who) => { people.push(who); } } });
  assert.deepEqual(await left.run(event("memberLeft", { left: { members: [{ type: "user", userId: roommate }, { type: "user", userId: "x" }] } }, null)), []);
  assert.match(people[0].join(), /^[0-9a-f]{64}$/, "one person, as a hash");
});

test("PLT-60 short words: what is wrong first, then when; times already said are not asked again", async () => {
  const g = group({ extract: async (_t, { question }) => question === "none" ? { status: "ok", fields: fields({ item: "冷氣", symptom: "壞了" }) } : { status: "ok", fields: fields({ symptom: "打不開" }) } });
  assert.deepEqual(await g.run(say("冷氣壞了")), [{ type: "text", text: "收到，冷氣怎麼了？例如不冷、有怪聲，或是打不開。" }]);
  assert.match(json(await g.run(say("打不開"))), /了解，冷氣打不開。你什麼時候在家，方便師傅過去？/);
  const all = group({ extract: ok({ item: "熱水器", symptom: "沒熱水", slots: ["weekend"] }) });
  assert.match(json(await all.run(say("熱水器沒熱水，週末在家"))), /方便的時段：週末（小幫手整理）/);
});

test("PLT-60 typed 「先不用報修」 with somebody's name in it is a message to that person", async () => {
  const at = (index: number, length: number, more: Raw) => ({ index, length, ...more }), word = "先不用報修";
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) });
  await g.run(say("冷氣不冷"));
  for (const raw of [say(`@室友 ${word}`, tenant, "n1", { mentionees: [at(0, 3, { userId: roommate })] }), say(`${word} @室友`, tenant, "n2", { mentionees: [at(word.length + 1, 3, { userId: roommate })] }),
    say(`@All ${word}`, tenant, "n4", { mentionees: [at(0, 4, { type: "all" })] })]) await g.run(raw);
  assert.deepEqual(g.order.filter(one => one === "drop:true"), []);
  for (const text of ["確認", "我確認一下", "我想送出報修單"]) { await g.run(say(text)); assert.equal(g.sent.size, 0, text); }
});

test("PLT-78-AC3 「送出報修」 typed: the own card is sent, once; without one the form, never AI; 「確認」 is ordinary talk", async () => {
  const card = ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }), never: ExtractRepair = async () => assert.fail("read by AI");
  const g = group({ extract: card }); await g.run(say("冷氣不冷"));
  for (const text of ["確認", "「送出報修」嗎", "送出報修了嗎，確認一下"]) { if (text === "確認") assert.deepEqual(await g.run(say(text)), []); assert.equal(g.sent.size, 0, text); }
  assert.ok(json(await g.run(say("送出報修", roommate))).includes(FORM), "a roommate's words are about their own card"); assert.equal(g.sent.size, 0);
  assert.match(json(await g.run(say("送出報修。"))), /報修已送出/); assert.equal(g.sent.size, 1);
  assert.ok(json(await g.run(say("送出報修"))).includes(FORM), "no card is open any more"); assert.equal(g.sent.size, 1);
  for (const who of [tenant, null]) for (let n = 0; n < 2; n++) assert.ok(json(await group({ extract: never }).run(say("送出報修", who))).includes(FORM), "each time, so nobody believes it was sent");
  // LINE never confirmed the card: it is shown again, and nothing is sent unseen.
  const unseen = group({ extract: card }); await unseen.run(say("冷氣不冷"), true, "failed");
  assert.match(json(await unseen.run(say("送出報修"))), /要為你建立此筆報修嗎？/); assert.equal(unseen.sent.size, 0);
  assert.match(json(await unseen.run(say("送出報修"))), /報修已送出/); assert.equal(unseen.sent.size, 1);
});

test("PLT-78-AC8 an added word alone: silence unless the AI finds something broken in the home; nothing is kept, no open card is touched", async () => {
  let answer: Awaited<ReturnType<ExtractRepair>> = { status: "ok", fields: fields({ item: "車子", symptom: "卡住" }) };
  const g = group({ extract: async () => answer });
  const quiet = async (text: string, who: string | null = tenant) => { const before = g.order.length; assert.deepEqual(await g.run(say(text, who)), [], text); assert.equal(g.order.length, before, text); };
  for (const word of ADDED_WORDS) await quiet(`車子${word}`);
  await quiet("車子不能用了"); assert.equal(g.draft(), null); assert.deepEqual(g.kept, []);
  for (const other of [{ status: "unavailable" }, { status: "unclear" }] as const) { answer = other; await quiet("車子卡住了"); }
  for (const who of [roommate, null]) await quiet("車子卡住了", who);
  // Called by name, or one of the first twelve words: as before.
  assert.match(json(await g.run(say("@租多啦小幫手 車子卡住了"))), /要建立報修嗎？/); assert.match(json(await g.run(say("車子卡住了，冷氣也壞了"))), /要建立報修嗎？/);
  answer = { status: "ok", fields: fields({ item: "水龍頭", symptom: "滴水", slots: ["weekend"] }), broken: true };
  const card = await g.run(say("水龍頭滴水")); assert.match(json(card), /要為你建立此筆報修嗎？/);
  answer = { status: "unclear" }; await quiet("他都沒反應");
  assert.match(json(await g.run(say(posts(card, "送出報修")))), /報修已送出/, "the open card is still good");
  answer = { status: "unclear", broken: true }; assert.match(json(await g.run(say("那個壞掉了"))), /要建立報修嗎？/, "something is broken, but not what");
});

test("PLT-78-AC3 a second report while the helper asks gets its own card; more about the same thing is the answer", async () => {
  const items: [RegExp, Partial<RepairFields>][] = [[/馬桶/, { item: "馬桶", symptom: "不通", slots: ["weekend"] }], [/冷氣/, { item: "房間冷氣", symptom: "不冷", slots: ["weekend"] }]];
  const reader = (first: Partial<RepairFields>): ExtractRepair => { let n = 0; return async text => n++ ? { status: "ok", fields: fields(items.find(([word]) => word.test(text))?.[1] ?? { symptom: "打不開" }) } : { status: "ok", fields: fields(first) }; };
  for (const first of [{ item: "冷氣", symptom: "不冷" }, { item: "冷氣" }]) {
    const other = group({ extract: reader(first) }); await other.run(say("冷氣壞了"));
    assert.match((((await other.run(say("馬桶不通，週末在家")))[0]) as Card).altText, /^上一筆報修尚未送出，已由這一筆取代。\n.*\n.*\n馬桶：不通/);
    const same = group({ extract: reader(first) }); await same.run(say("冷氣壞了"));
    assert.match(json(await same.run(say("冷氣不冷，週末在家"))), /冷氣：不冷（小幫手整理）.*方便的時段：週末/); assert.deepEqual(same.order, []);
  }
  const answer = group({ extract: reader({ item: "冷氣" }) }); await answer.run(say("冷氣壞了"));
  assert.match(json(await answer.run(say("打不開"))), /了解，冷氣打不開。你什麼時候在家/);
});

test("PLT-78 what LINE says once is not lost: who joined or left, and who else writes, is tried again", async () => {
  const deps = { forgetWaitsMs: [0, 0, 0] }, fails = (n: number) => { let calls = 0; return { count: () => calls, run: async () => { if (++calls <= n) throw new Error("dropped"); } }; };
  const people = (type: string, key: string) => event(type, { [key]: { members: [{ type: "user", userId: roommate }] } }, null);
  const join = fails(2), left = fails(2), who = fails(1);
  const g = group({ deps, store: { joined: async () => { await join.run(); return "linked"; }, parted: left.run, speaker: async () => { await who.run(); return "outsider"; } } });
  assert.match(json(await g.run(people("memberJoined", "joined"))), /歡迎加入/); await g.run(people("memberLeft", "left"), false);
  assert.deepEqual([join.count(), left.count(), g.logs], [3, 3, []]);
  // A photo or a danger word tells us just as well who is in the group.
  assert.deepEqual(await g.run(event("message", { message: { id: "p", type: "image" } }, roommate)), []); assert.equal(who.count(), 2);
  const text = fails(1), first = fails(1), wrote = group({ deps, store: { turn: async () => { await first.run(); return null; }, speaker: async () => { await text.run(); return "outsider"; } } });
  assert.deepEqual(await wrote.run(say("大家好", roommate)), []); assert.deepEqual([first.count(), text.count(), wrote.logs], [2, 2, ["paused"]]);
  assert.match(json(await g.run(say("有瓦斯味", roommate))), /急件已建立/); await Promise.all(g.kept); assert.equal(who.count(), 3);
  assert.deepEqual(g.logs, ["paused", "paused"]);
  const lost = group({ deps, store: { joined: async () => { throw new Error("down"); } } });
  assert.deepEqual(await lost.run(people("memberJoined", "joined")), []); assert.deepEqual(lost.logs, ["joined_not_saved"]);
});

test("PLT-78 never to AI: a message taken back already, an old button, and an edit while the group is paused, which ends the old draft", async () => {
  const never: ExtractRepair = async () => assert.fail("read by AI");
  const gone = group({ extract: never, store: { turn: async () => ({ place, reads: true, tell: false, gone: true, draft: null }) } });
  for (const text of ["他都沒反應", "冷氣不冷", "送出報修"]) assert.deepEqual(await gone.run(say(text)), [], text);
  const g = group({ extract: never });
  for (const text of ["平日晚上：冷氣不冷", "週末，送出報修：冷氣不冷"]) assert.deepEqual(await g.run(say(text)), [{ type: "text", text: "這張卡片已失效，請再說一次哪裡壞了。" }]);
  assert.deepEqual(await g.run(say("先不用報修：冷氣不冷")), []);
  const paused = group({ extract: never, store: { turn: async () => null, speaker: async () => "paused" } });
  assert.deepEqual(await paused.run(edit("已經好了", "m")), []); assert.deepEqual(paused.order, ["gone:true"]);
  // The button would post a danger word, and the tap would be answered as an emergency: the form instead.
  const joined = group({ extract: ok({ item: "插座漏", symptom: "電，不通", slots: ["weekend"] }) }); assert.ok(json(await joined.run(say("插座不通"))).includes(FORM));
});

test("PLT-78-AC3 a card that could not be saved is tried once more; an hour-old question is still replaced with the note", async () => {
  let calls = 0; const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) }), show = g.store.show;
  g.store.show = async (...args) => { if (!calls++) throw new Error("dropped"); return show(...args); };
  assert.match(json(await g.run(say("冷氣不冷"))), /要為你建立此筆報修嗎？/); assert.equal(calls, 2);
  const turn = g.store.turn; g.store.turn = async (...args) => { const got = (await turn(...args))!; return { ...got, draft: null, late: { ...got.draft!, state: "ask_time" } }; };
  assert.match(json(await g.run(say("冷氣壞了"))), /上一筆報修尚未送出/);
});

test("PLT-78 sent while the AI reads the next report: the new card does not say the first one was not sent", async () => {
  let send: (() => Promise<unknown>) | null = null;
  const g = group({ extract: async text => {
    if (!/廁所燈/.test(text)) return { status: "ok", fields: fields({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) };
    await send?.(); return { status: "ok", broken: true, fields: fields({ item: "廁所燈", symptom: "不亮", slots: ["weekend"] }) };
  } });
  const press = () => g.run(say("週末，送出報修：冷氣不冷"));
  await g.run(say("冷氣不冷")); send = async () => assert.match(json(await press()), /報修已送出/);
  const next = json(await g.run(say("廁所燈不亮"))); assert.match(next, /要為你建立此筆報修嗎？/); assert.doesNotMatch(next, /尚未送出/);
  send = null; assert.match(json(await g.run(say("廁所燈不亮"))), /上一筆報修尚未送出/, "this one really was replaced");
});

test("PLT-78 a typed time with a colon answers the open question; without one it is ordinary talk", async () => {
  let asked = 0; const extract: ExtractRepair = async (_t, { question }) => { asked++; return { status: "ok", fields: question === "none" ? fields({ item: "冷氣", symptom: "不冷" }) : fields({ slots: ["weekday_evening"] }) }; };
  const g = group({ extract }); await g.run(say("冷氣不冷"));
  assert.match(json(await g.run(say("平日晚上：七點以後都可以"))), /要為你建立此筆報修嗎？/); assert.equal(asked, 2);
  const quiet = group({ extract }); assert.deepEqual(await quiet.run(say("週末：大家一起打掃")), []); assert.equal(asked, 2, "never read");
  assert.deepEqual(await quiet.run(say("週末：冷氣不冷")), [{ type: "text", text: "這張卡片已失效，請再說一次哪裡壞了。" }]);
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

test("PLT-78-AC3 a tap that could not be saved twice says so in the approved sentence; one dropped connection is tried again", async () => {
  let tries = 0;
  const fails = async () => { tries++; throw new Error("private"); };
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }), store: { press: fails, confirm: fails } });
  const send = posts(await g.run(say("冷氣不冷")), "送出報修");
  assert.deepEqual(await g.run(say(send)), [{ type: "text", text: "無法儲存，請再試一次。" }]);
  assert.deepEqual(await g.run(tap(newHandle().data)), [{ type: "text", text: "無法儲存，請再試一次。" }]);
  assert.deepEqual([tries, g.logs], [4, ["confirm_not_saved", "confirm_not_saved"]]);
  let dropped = 0;
  const flaky = group({ store: { press: async () => { if (!dropped++) throw new Error("dropped"); return { result: "already" }; } } });
  assert.match(json(await flaky.run(say(send))), /此筆已送出/);
});

test("PLT-78-AC3 every answer of the database to a tap has its one sentence", async () => {
  const send = "週末，送出報修：冷氣不冷";
  for (const [result, text] of [["already", "此筆已送出，無法重複操作。"], ["lost", "這張卡片已失效，請再說一次哪裡壞了。"], ["newer", "這張卡片已失效，請使用最新的卡片。"],
    ["not_reporter", "請由報修的租客送出。"], ["not_chooser", "請由報修的租客選擇時段。"], ["dropped", "好，需要時再跟我說。"]] as const) {
    const g = group({ store: { press: async () => ({ result }) } });
    assert.deepEqual(await g.run(say(send)), [{ type: "text", text }], result);
  }
  assert.ok(json(await group({ store: { press: async () => ({ result: "needs_person" }) } }).run(say(send, null))).includes(FORM));
  assert.deepEqual(await group({ store: { press: async () => null } }).run(say(send)), []);
});

test("PLT-78-AC3 LINE gave no answer to the reply with the card, but its button was used: shown is noted and the tap counts, once", async () => {
  const g = group({ extract: ok({ item: "冷氣", symptom: "不冷", slots: ["weekend"] }) });
  const card = await g.run(say("冷氣不冷"), true, "timeout"), send = posts(card, "送出報修");
  assert.equal(g.draft()!.presented, false);
  assert.deepEqual((await g.run(say(send)))[0], { type: "text", text: "報修已送出，你可以在「報修」查看進度。" });
  assert.equal(g.sent.size, 1);
});

test("PLT-60 a card from before 2026-12-23: its 「確認」 still works, with today's words; a foreign or invented value is silence", async () => {
  const lines: [ConfirmResult["result"], string][] = [["already", "此筆已送出，無法重複操作。"], ["changed", "這張卡片已失效，請再說一次哪裡壞了。"],
    ["unsent", "這張卡片已失效，請再說一次哪裡壞了。"], ["not_reporter", "請由報修的租客送出。"]];
  for (const [result, text] of lines) {
    const g = group({ store: { confirm: async () => ({ result }) as ConfirmResult } });
    assert.deepEqual(await g.run(tap(newHandle().data)), [{ type: "text", text }]);
    assert.deepEqual(await g.run(tap(newHandle().data), false), [], "a repeated event");
  }
  assert.ok(json(await group({ store: { confirm: async () => ({ result: "needs_typed" }) } }).run(tap(newHandle().data))).includes(FORM));
  const none = group({ store: { confirm: async () => null } });
  assert.deepEqual(await none.run(tap(newHandle().data)), []);
  const g = group();
  for (const data of ["", "helper:", "helper:short", `helper:${"a".repeat(44)}`, `other:${"a".repeat(43)}`, org]) assert.deepEqual(await g.run(tap(data)), []);
  assert.equal(g.confirms.length, 0);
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
  assert.match(json(await edited.run(edit("冷氣冒煙", "m-first"))), /急件已建立/);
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
  for (const text of ["冷氣不冷", "@租多啦小幫手 冷氣壞了", "@租多啦小幫手 可以晚繳嗎"]) await other.run(say(text, roommate));
  assert.deepEqual([other.read, other.draft()], [[], null], "the words of somebody who is not a tenant of the lease are never read");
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
  // PLT-78-AC8.
  for (const text of ["馬桶壞掉了", "洗衣機不能用了", "洗衣機不能用，怎麼辦", "洗衣機不能用 可以幫忙看嗎", "洗衣機不能用\n謝謝", "洗衣機不能用😭", "洗衣機不能用~", "洗衣機不能用了啦", "沒有熱水", "燈不亮", "冷氣不太冷", "遙控器沒反應", "大門鎖不起來"]) assert.ok(startsRepair(text), text);
  for (const text of ["冷氣冷不冷", "洗衣機能不能用", "有沒有熱水", "不能用洗衣機嗎", "維修好了嗎", "師傅什麼時候來修理", "停車位可以借嗎"]) assert.ok(!startsRepair(text), text);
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
