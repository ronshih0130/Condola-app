import { helperGroupCopy as copy } from "@/i18n/lanes/line-helper";
import type { LineReplyMessage } from "../transport";
import type { HelperEvent } from "./events";
import { checkedFields, labelledSlots, NO_FIELDS, type ExtractRepair, type RepairExtraction, type RepairFields } from "./extract";
import { matterHash, messageHash, newHandle, readHandle } from "./hashes";
import { helperLinks, type HelperLinks } from "./links";
import { aiNoticeMessages, askSymptomMessages, askTimeMessages, draftMessages, formMessages, joinMessages, personMessages, sentMessages, setUpMessages, textMessage } from "./messages";
import type { HelperContext, HelperDraft, HelperStore, HelperTurn } from "./store";
import { needsPerson, repairMatter, says, startsRepair } from "./words";

/** A reply token lives about a minute, and Workers gives the work after a response about 30 seconds. Reading stops well before that and the form is offered. */
export const EXTRACT_WAIT_MS = 12_000;
export type ReportDeps = { store: HelperStore; extract: ExtractRepair; log: (code: string) => void; waitMs?: number };
/** Everything is a hash except the ids of our own channel. person = null when LINE did not say who it was. */
export type Where = { channelId: string; pepper: string; group: string; person: string | null;
  /** The end of the reading time that all events of one delivery share (`performance.now()`). */
  readBy?: number;
  /** Work for the moment LINE has accepted this event's reply. */
  onAccepted: (run: () => Promise<void>) => void };
type Words = Extract<HelperEvent, { kind: "message" | "edit" }>;

/** Script sections 1, 2, 4 and 5, after the danger words. Returns the reply; an empty list is silence. */
export function createRepairReport({ store, extract, log, waitMs = EXTRACT_WAIT_MS }: ReportDeps) {
  const context = (at: Where) => store.context(at.channelId, at.group, at.person);
  async function links(at: Where, known?: HelperContext | null): Promise<HelperLinks> {
    try {
      const found = known ?? await context(at);
      const entry = found ? await store.entry(at.channelId, found.orgId) : null;
      if (!entry) log("no_link");
      return helperLinks(entry, found?.orgId ?? "");
    } catch { log("no_link"); return helperLinks(null, ""); }
  }
  /** This reply carries the AI notice: from the moment LINE accepts it, the group counts as told. Not noted = told again next time. */
  function tells(at: Where) {
    const note = () => store.told(at.channelId, at.group);
    at.onAccepted(async () => { try { await note().catch(note); } catch { log("notice_not_saved"); } });
  }
  /** 「要建立報修嗎？」, once a day for one matter, unless the helper was called by name. */
  async function offer(at: Where, called: boolean, matter: string): Promise<LineReplyMessage[]> {
    const first = await store.sayOnce(at.channelId, at.group, `offer:${matterHash(at.channelId, matter, at.pepper)}`);
    return first || called ? formMessages("offer", (await links(at)).form) : [];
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
      if (answer?.status === "unclear") return { status: "unclear" };
      return answer?.status === "ok" ? { status: "ok", fields: checkedFields(answer.fields) } : { status: "unavailable" };
    } catch { log("extract_failed"); return { status: "unavailable" }; } finally { clearTimeout(timer); }
  }

  /** One question at a time: what is wrong, then when, then the draft. */
  async function next(at: Where, place: string, draft: { id: string; version: number }, fields: RepairFields, after: boolean, called: boolean) {
    const state = !fields.symptom ? "ask_symptom" as const : !fields.slots.length ? "ask_time" as const : "review" as const;
    const handle = state === "review" ? newHandle() : null;
    const saved = await store.advance(draft.id, draft.version, { state, fields, handle: handle?.hash ?? null, called });
    // Unsent, edited, withdrawn or replaced while it was being read, or 「先不用報修」 today: nothing is said.
    if (!saved) return [];
    if (state === "ask_symptom") return askSymptomMessages(fields.item!);
    // Nobody can confirm a draft that LINE did not deliver: it counts as shown only once LINE accepted this reply.
    if (handle) {
      const shown = () => store.presented(draft.id, draft.version + 1);
      at.onAccepted(async () => { try { await shown().catch(shown); } catch { log("draft_not_shown"); } });
    }
    const { form } = await links(at);
    return handle ? draftMessages(place, fields, handle.data, form) : askTimeMessages(fields, after, form);
  }

  async function start(at: Where, event: Words, place: string, called: boolean): Promise<LineReplyMessage[]> {
    const draft = await store.begin(at.channelId, at.group, at.person!, messageHash(at.channelId, event.messageId, at.pepper), event.text, event.at, event.kind === "edit");
    if (!draft) return [];
    const found = await read(at, draft.text, "none", NO_FIELDS);
    if (found.status === "ok" && found.fields.item) return next(at, place, draft, found.fields, false, called);
    // If the draft is gone already (unsent, withdrawn), silence; otherwise the form.
    return await store.drop(draft.id, draft.version, false) ? offer(at, called, repairMatter(event.text, event.at)) : [];
  }

  async function answer(at: Where, event: Words, turn: HelperTurn, draft: HelperDraft): Promise<LineReplyMessage[]> {
    const question = draft.state === "ask_symptom" ? "symptom" as const : "time" as const;
    const found = await read(at, event.text, question, draft.fields);
    if (found.status === "unavailable") return offer(at, event.mentioned, draft.id);
    const fields = found.status === "ok" ? {
      item: draft.fields.item, symptom: draft.fields.symptom ?? found.fields.symptom, started: draft.fields.started ?? found.fields.started,
      slots: found.fields.slots.length ? found.fields.slots : draft.fields.slots,
    } : null;
    if (!fields || (question === "symptom" ? !fields.symptom : !fields.slots.length))
      return await store.unclear(draft.id, draft.version) ? formMessages("unclear", (await links(at)).form) : [];
    const version = await store.answer(draft.id, draft.version, messageHash(at.channelId, event.messageId, at.pepper), event.text, event.at);
    return version ? next(at, turn.place, { id: draft.id, version }, fields, true, event.mentioned) : [];
  }

  async function confirm(at: Where, handle: string | null, when: Date): Promise<LineReplyMessage[]> {
    const run = () => store.confirm(at.channelId, at.group, at.person, handle, when);
    // Exactly once in the database, so a second try after a dropped connection cannot make a second repair.
    let done: Awaited<ReturnType<typeof run>>;
    try { done = await run().catch(run); } catch { log("confirm_not_saved"); return [textMessage(copy.saveFailed)]; }
    if (!done) return [];
    if (done.result === "confirmed") return sentMessages(done.place, done.item, (await links(at)).repairs);
    return [textMessage({ already: copy.already, changed: copy.stale, unsent: copy.unsent, not_reporter: copy.notReporter, needs_typed: copy.typeConfirm }[done.result])];
  }

  async function words(event: Words, at: Where): Promise<LineReplyMessage[]> {
    const starts = startsRepair(event.text);
    if (!at.person) {
      // LINE did not say who wrote this: the words are not read, only the form is offered. An edited message still ends its old draft.
      if (event.kind === "edit") await store.gone(at.channelId, at.group, messageHash(at.channelId, event.messageId, at.pepper), true);
      return event.kind === "message" && starts && await context(at) ? offer(at, event.mentioned, repairMatter(event.text, event.at)) : [];
    }
    const turn = await store.turn(at.channelId, at.group, at.person, messageHash(at.channelId, event.messageId, at.pepper), event.at);
    if (!turn) return [];
    const { draft } = turn;
    if (event.kind === "edit") {
      if (!draft?.hasMessage) return [];
      if (turn.reads) return start(at, event, turn.place, true);
      // The new words may not be read, and the draft no longer says what the message says.
      await store.gone(at.channelId, at.group, messageHash(at.channelId, event.messageId, at.pepper), true);
      return [];
    }
    // The whole message, not what is left after an @name.
    if (says(event.raw, copy.confirm) && !event.others) return draft?.state === "review" && draft.presented ? confirm(at, null, event.at) : [];
    if (says(event.text, copy.noRepair) && !event.others) return draft && await store.drop(draft.id, draft.version, true) ? [textMessage(copy.noRepairDone)] : [];
    const answers = draft && (draft.state === "ask_symptom" || draft.state === "ask_time") && (event.mentioned || !event.others) && event.text;
    if (answers && turn.reads) return answer(at, event, turn, draft);
    if (starts && turn.reads) return start(at, event, turn.place, event.mentioned);
    if ((starts || answers) && turn.tell) {
      // A group from before the notice: it is told now, these words stay unread, and the form is offered. The next words are read.
      tells(at);
      return [...aiNoticeMessages(), ...await offer(at, true, repairMatter(event.text, event.at))];
    }
    if (starts) return offer(at, event.mentioned, repairMatter(event.text, event.at));
    if (!event.mentioned) return [];
    const known = await context(at);
    if (!known) return [];
    if (!event.text) return formMessages("need", (await links(at, known)).form);
    if (needsPerson(event.text)) return personMessages(known.company);
    return await store.sayOnce(at.channelId, at.group, "unclear") ? formMessages("unclear", (await links(at, known)).form) : [];
  }

  /** The group was greeted: the join message carries the notice. */
  function joined(at: Where): LineReplyMessage[] { tells(at); return joinMessages(); }
  /** The phrase was right. A group that was not told on joining (or that we cannot be sure about) is told here. */
  async function linked(at: Where & { person: string }, event: Words): Promise<LineReplyMessage[]> {
    const turn = await store.turn(at.channelId, at.group, at.person, messageHash(at.channelId, event.messageId, at.pepper), event.at).catch(() => null);
    const tell = turn?.tell ?? true;
    if (tell) tells(at);
    return [...(tell ? aiNoticeMessages() : []), ...setUpMessages((await links(at)).explain)];
  }

  return {
    words, joined, linked,
    async tap(data: string, when: Date, at: Where): Promise<LineReplyMessage[]> {
      const handle = readHandle(data);
      return handle ? confirm(at, handle, when) : [];
    },
    gone: (messageId: string, edited: boolean, at: Where) => store.gone(at.channelId, at.group, messageHash(at.channelId, messageId, at.pepper), edited),
  };
}
