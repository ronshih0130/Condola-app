import { helperGroupCopy as copy } from "@/i18n/lanes/line-helper";
import type { LineReplyMessage } from "../transport";
import type { HelperEvent } from "./events";
import { checkedFields, labelledSlots, NO_FIELDS, type ExtractRepair, type RepairExtraction, type RepairFields } from "./extract";
import { findDanger, TAP, type Danger } from "./danger";
import { matterHash, messageHash, newHandle, readHandle, sentenceHash } from "./hashes";
import { helperLinks, type HelperLinks } from "./links";
import { aiNoticeMessages, askSymptomMessages, askTimeMessages, draftMessages, formMessages, personMessages, postedAct, sentences, sentMessages, setUpMessages, textMessage, welcomeMessages, type CardAct } from "./messages";
import type { HelperContext, HelperDraft, HelperStore, HelperTurn, PressResult } from "./store";
import type { SlotKind } from "../../b088-visit-rules";
import { needsPerson, plainText, repairMatter, says, startsRepair } from "./words";

/** A reply token lives about a minute, and Workers gives the work after a response about 30 seconds. Reading stops well before that and the form is offered. */
export const EXTRACT_WAIT_MS = 12_000;
export type ReportDeps = { store: HelperStore; extract: ExtractRepair; log: (code: string) => void; waitMs?: number;
  /** `store.speaker`, tried again when the connection drops. */
  speaker: (at: Where, when: Date) => ReturnType<HelperStore["speaker"]> };
/** Everything is a hash except the ids of our own channel. person = null when LINE did not say who it was. */
export type Where = { channelId: string; pepper: string; group: string; person: string | null;
  /** The end of the reading time that all events of one delivery share (`performance.now()`). */
  readBy?: number;
  /** Work for the moment LINE has accepted this event's reply. */
  onAccepted: (run: () => Promise<void>) => void };
/** The buttons repeat these words: with a danger word in them a tap would be answered as an emergency. The form is offered instead. */
const safe = (fields: RepairFields) => {
  const { send, drop, time } = sentences(fields);
  return [[fields.item, fields.symptom, fields.started].filter(Boolean).join("，"), send, drop, ...Object.values(time)].every(text => !findDanger(text));
};
const POINTS = /[它牠]|旁邊|這裡|那裡|那邊|上面/, BARE = /^(?:有點|好像|一直|突然|開始|現在|[還又也在會有它]|旁邊|這裡|那裡|那邊){0,3}(?:漏水|滴水|進水|濕)/;
/** 「房間冷氣」 is 「冷氣」; 「馬桶」 is not. */
const sameThing = (one: string, other: string) => one.includes(other) || other.includes(one);
type Words = Extract<HelperEvent, { kind: "message" | "edit" }>;

/** Script sections 1, 2, 4 and 5, after the danger words. Returns the reply; an empty list is silence. */
export function createRepairReport({ store, extract, log, speaker, waitMs = EXTRACT_WAIT_MS }: ReportDeps) {
  const context = (at: Where) => store.context(at.channelId, at.group, at.person);
  async function links(at: Where, draftId?: string | null, known?: HelperContext | null): Promise<HelperLinks> {
    try {
      const found = known ?? await context(at);
      const entry = found ? await store.entry(at.channelId, found.orgId) : null;
      if (!entry) log("no_link");
      return helperLinks(entry, found, draftId);
    } catch { log("no_link"); return helperLinks(null, null); }
  }
  /** This reply carries the AI notice: from the moment LINE accepts it, the group counts as told. Not noted = told again next time. */
  async function tells(at: Where) {
    const round = await store.noticeRound(at.channelId, at.group), note = () => store.told(at.channelId, at.group, round);
    at.onAccepted(async () => { try { await note().catch(note); } catch { log("notice_not_saved"); } });
  }
  /** 「要建立報修嗎？」, once a day for one matter, unless the helper was called by name. */
  async function offer(at: Where, called: boolean, matter: string, draftId?: string): Promise<LineReplyMessage[]> {
    const first = await store.sayOnce(at.channelId, at.group, `offer:${matterHash(at.channelId, matter, at.pepper)}`);
    return first || called ? formMessages("offer", (await links(at, draftId)).form) : [];
  }

  async function read(at: Where, text: string, question: "none" | "symptom" | "time", known: RepairFields): Promise<RepairExtraction> {
    if (question === "time") {
      const slots = labelledSlots(text);
      if (slots) return { status: "ok", fields: { ...NO_FIELDS, slots } };
    }
    const left = Math.min(waitMs, (at.readBy ?? Infinity) - performance.now());
    if (left <= 0) { log("no_time_left"); return { status: "unavailable" }; }
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<RepairExtraction>(resolve => { timer = setTimeout(() => { resolve({ status: "unavailable" }); stop.abort(); }, left); });
      const answer = await Promise.race([extract(text, { question, known, signal: stop.signal }), late]);
      if (answer?.status === "unclear") return { status: "unclear", broken: answer.broken === true };
      return answer?.status === "ok" ? { status: "ok", fields: checkedFields(answer.fields), broken: answer.broken === true } : { status: "unavailable" };
    } catch { log("extract_failed"); return { status: "unavailable" }; } finally { clearTimeout(timer); }
  }

  /** One question at a time: what is wrong, then when, then the draft. */
  async function next(at: Where, place: string, draft: { id: string; version: number }, fields: RepairFields,
    { after = false, called = false, note = "", chosen = false }: { after?: boolean; called?: boolean; note?: string; chosen?: boolean }) {
    const state = !fields.symptom ? "ask_symptom" as const : !fields.slots.length ? "ask_time" as const : "review" as const;
    const handle = state === "review" ? newHandle() : null;
    const card = (act: CardAct, sentence: string) => ({ act, hash: sentenceHash(at.channelId, sentence, at.pepper) }), say = sentences(fields);
    const cards = state === "ask_symptom" ? [] : [card("drop", say.drop), ...handle ? [card("send", say.send)] : (Object.keys(say.time) as SlotKind[]).map(slot => card(slot, say.time[slot]))];
    const show = () => store.show(draft.id, draft.version, { state, fields, handle: handle?.hash ?? null, called, cards });
    const saved = await show().catch(show);
    // Unsent, edited, withdrawn or replaced while it was being read, or 「先不用報修」 today: nothing is said.
    if (!saved) return [];
    if (state === "ask_symptom") return askSymptomMessages(fields.item!, note);
    // Nobody can send a draft that LINE did not deliver: it counts as shown only once LINE accepted this reply.
    if (handle) {
      const shown = () => store.presented(draft.id, draft.version + 1);
      at.onAccepted(async () => { try { await shown().catch(shown); } catch { log("draft_not_shown"); } });
    }
    return handle ? draftMessages(place, fields, (await links(at, draft.id)).form, note, chosen) : askTimeMessages(fields, after, note);
  }

  async function start(at: Where, event: Words, place: string, called: boolean, before?: RepairExtraction): Promise<LineReplyMessage[]> {
    const draft = await store.begin(at.channelId, at.group, at.person!, messageHash(at.channelId, event.messageId, at.pepper), event.text, event.at, event.kind === "edit");
    if (!draft) return [];
    const found = before ?? await read(at, draft.text, "none", NO_FIELDS);
    if (found.status === "ok" && found.fields.item && safe(found.fields)) return next(at, place, draft, found.fields, { called, note: draft.replaced ? copy.replaced : "" });
    // If the draft is gone already (unsent, withdrawn), silence; otherwise the form.
    return await store.drop(draft.id, draft.version, false) ? offer(at, called, repairMatter(event.text, event.at)) : [];
  }

  async function answer(at: Where, event: Words, turn: HelperTurn, draft: HelperDraft): Promise<LineReplyMessage[]> {
    const question = draft.state === "ask_symptom" ? "symptom" as const : "time" as const;
    const found = await read(at, event.text, question, draft.fields);
    if (found.status === "unavailable") return offer(at, event.mentioned, draft.id, draft.id);
    const fields = found.status === "ok" ? {
      item: draft.fields.item, symptom: draft.fields.symptom ?? found.fields.symptom, started: draft.fields.started ?? found.fields.started,
      slots: found.fields.slots.length ? found.fields.slots : draft.fields.slots,
    } : null;
    if (fields && !safe(fields)) return offer(at, event.mentioned, draft.id, draft.id);
    if (!fields || (question === "symptom" ? !fields.symptom : !fields.slots.length))
      return await store.unclear(draft.id, draft.version) ? formMessages("unclear", (await links(at, draft.id)).form) : [];
    const version = await store.answer(draft.id, draft.version, messageHash(at.channelId, event.messageId, at.pepper), event.text, event.at);
    return version ? next(at, turn.place, { id: draft.id, version }, fields, { after: true, called: event.mentioned }) : [];
  }

  /** The 「確認」 button of a card from before 2026-12-23. */
  async function confirm(at: Where, handle: string, when: Date): Promise<LineReplyMessage[]> {
    const run = () => store.confirm(at.channelId, at.group, at.person, handle, when);
    // Exactly once in the database, so a second try after a dropped connection cannot make a second repair.
    let done: Awaited<ReturnType<typeof run>>;
    try { done = await run().catch(run); } catch { log("confirm_not_saved"); return [textMessage(copy.saveFailed)]; }
    if (!done) return [];
    if (done.result === "confirmed") return sentMessages(done.place, done.item, (await links(at)).repairs);
    if (done.result === "needs_typed") return formMessages("offer", (await links(at)).form);
    return [textMessage({ already: copy.already, changed: copy.lost, unsent: copy.lost, not_reporter: copy.notReporter }[done.result])];
  }

  /** A button's sentence. Matched as a whole, before start words and without AI. null = no card has it. */
  async function press(event: Words, at: Where, sentence = event.raw): Promise<LineReplyMessage[] | null> {
    const run = () => store.press(at.channelId, at.group, at.person, sentenceHash(at.channelId, sentence, at.pepper), messageHash(at.channelId, event.messageId, at.pepper), event.at);
    let done: PressResult | null;
    try {
      done = await run().catch(run);
      if (done?.result === "unshown") { await store.presented(done.id, done.version); done = await run().catch(run); }
    } catch { log("confirm_not_saved"); return [textMessage(copy.saveFailed)]; }
    if (!done) return [];
    switch (done.result) {
      case "unknown": return null;
      case "confirmed": return sentMessages(done.place, done.item, (await links(at)).repairs);
      case "time": return next(at, done.place, done, checkedFields(done.fields), { after: true, called: true, chosen: true });
      case "needs_person": return formMessages("offer", (await links(at)).form);
      case "unshown": return [textMessage(copy.saveFailed)];
      default: return [textMessage({ already: copy.already, lost: copy.lost, newer: copy.newer, not_reporter: copy.notReporter, not_chooser: copy.notChooser, dropped: copy.noRepairDone }[done.result])];
    }
  }

  /** `alarm` saves the urgent item and gives its answer. */
  async function words(event: Words, at: Where, alarm: (found: Danger) => Promise<LineReplyMessage[]>): Promise<LineReplyMessage[]> {
    const posted = event.kind === "message" ? postedAct(event.raw) : null;
    if (posted) { const said = await press(event, at); if (said) return said; }
    const starts = startsRepair(event.text), sure = starts === "sure" || event.mentioned;
    /** The whole message, not what is left after an @name. */
    const sends = event.kind === "message" && !event.others && says(event.raw, copy.send);
    const look = () => store.turn(at.channelId, at.group, at.person!, messageHash(at.channelId, event.messageId, at.pepper), event.at);
    const turn = at.person ? await look().catch(look) : null;
    if (!turn) {
      // Not a tenant of this lease, a paused group, or LINE did not say who: the words are never read. An edited message still ends its old draft.
      if (event.kind === "edit") await store.gone(at.channelId, at.group, messageHash(at.channelId, event.messageId, at.pepper), true);
      // Asked for everyone LINE names, whatever they write: a vendor, an owner or another lease's tenant pauses the group.
      const who = at.person || starts ? await speaker(at, event.at) : null;
      if (who === "outsider") log("paused");
      if (who !== "unknown" || event.kind === "edit") return [];
      if (sends) return formMessages("offer", (await links(at)).form);
      return starts && sure && posted !== "drop" && !says(event.text, copy.noRepair) ? offer(at, event.mentioned, repairMatter(event.text, event.at)) : [];
    }
    // Taken back before it was handled.
    if (turn.gone) return [];
    // A sentence no card has any more: too old, and never for AI. 「先不用報修：…」 needs no answer.
    if (posted === "drop") return [];
    if (posted === "send" || posted && starts) return [textMessage(copy.lost)];
    // 「平日晚上：七點以後都可以」 is no button: the answer to this person's own open question, or ordinary talk.
    if (posted && turn.draft?.state !== "ask_time") return [];
    const draft = turn.draft ?? turn.late ?? null;
    const answers = turn.draft && (turn.draft.state === "ask_symptom" || turn.draft.state === "ask_time") && (event.mentioned || !event.others) && event.text;
    // 「插座怎麼了？」 「漏水」: only the two together are clear danger. Fixed words, no AI, and the open draft ends. 「馬桶漏水」 is a second repair, not the answer.
    // A bare 「漏水」 is about the draft's thing as well when it corrects an earlier answer or follows the finished card.
    const bare = !event.others && BARE.test(plainText(event.text)) && (event.kind === "edit" ? draft?.hasMessage : draft?.state === "review");
    if (draft && (event.kind === "message" && answers && (!TAP.test(event.text) || POINTS.test(event.text)) || bare)) {
      const { id, version, fields } = draft, together = findDanger([fields.item, fields.symptom, event.text].filter(Boolean).join("，"));
      if (together) {
        const said = await alarm(together);
        try { await store.drop(id, version, false); } catch { log("draft_not_ended"); }
        return said;
      }
    }
    // Words that may not be read yet: `begin` refuses them and ends the old draft.
    if (event.kind === "edit") return draft?.hasMessage ? start(at, event, turn.place, true) : [];
    if (sends) {
      // Typed instead of tapped (PLT-78-AC3): it sends the person's own card, if LINE has shown it. Without a card, the form, so nobody believes it was sent.
      if (draft?.state !== "review") return formMessages("offer", (await links(at, draft?.id)).form);
      return (draft.presented ? await press(event, at, sentences(draft.fields).send) : null) ?? next(at, turn.place, draft, draft.fields, { after: true, called: true });
    }
    if (says(event.text, copy.noRepair) && !event.others) return draft && await store.drop(draft.id, draft.version, true) ? [textMessage(copy.noRepairDone)] : [];
    // 「週末」 typed instead of tapped is read without AI, so it counts whenever it was said.
    if (event.kind === "message" && !turn.reads && !turn.tell && turn.draft?.state === "ask_time" && answers && labelledSlots(event.text)) return answer(at, event, turn, turn.draft);
    if (answers && turn.reads) {
      // 「馬桶不通」 while the helper asks about the 冷氣 is a second report, not the answer.
      const other = starts ? await read(at, event.text, "none", NO_FIELDS) : null;
      if (other?.status === "ok" && other.fields.item && (sure || other.broken) && !sameThing(other.fields.item, turn.draft!.fields.item!))
        return start(at, event, turn.place, event.mentioned, other);
      return answer(at, event, turn, turn.draft!);
    }
    if (starts && turn.reads) {
      // PLT-78-AC8: only an added word. It is read before anything is kept, so ordinary talk leaves nothing behind and replaces no open card.
      const first = sure ? undefined : await read(at, event.text, "none", NO_FIELDS);
      if (first && (first.status === "unavailable" || !first.broken)) return [];
      return start(at, event, turn.place, event.mentioned, first);
    }
    if (starts && !sure && !answers) return [];
    if ((starts || answers) && turn.tell) {
      // A group from before the notice: it is told now, these words stay unread, and the form is offered. The next words are read. This offer does not use up
      // the day's one for the matter: the tenant will say the same again.
      await tells(at);
      return [...aiNoticeMessages(), ...formMessages("offer", (await links(at)).form)];
    }
    if (starts) return offer(at, event.mentioned, repairMatter(event.text, event.at));
    if (!event.mentioned) return [];
    const known = await context(at);
    if (!known) return [];
    if (!event.text) return formMessages("need", (await links(at, null, known)).form);
    if (needsPerson(event.text)) return personMessages(known.company);
    return await store.sayOnce(at.channelId, at.group, "unclear") ? formMessages("unclear", (await links(at, null, known)).form) : [];
  }

  /** The phrase was right. The reply always carries the notice: the tenant is in the group now, and may not have been when the helper joined. */
  async function linked(at: Where): Promise<LineReplyMessage[]> {
    await tells(at);
    return setUpMessages((await links(at)).explain);
  }

  /** Somebody joined: they are told as well, every time. Until LINE has taken this, nothing in the group is read. */
  async function welcome(at: Where): Promise<LineReplyMessage[]> {
    await tells(at);
    return welcomeMessages((await links(at)).explain);
  }

  return {
    words, linked, welcome,
    async tap(data: string, when: Date, at: Where): Promise<LineReplyMessage[]> {
      const handle = readHandle(data);
      return handle ? confirm(at, handle, when) : [];
    },
    gone: (messageId: string, edited: boolean, at: Where) => store.gone(at.channelId, at.group, messageHash(at.channelId, messageId, at.pepper), edited),
  };
}
