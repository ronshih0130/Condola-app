import { finishAfterResponse } from "../../after-response";
import type { LineEnv } from "../config";
import { providerUserHash } from "../identity-hash";
import type { LineReplyMessage } from "../transport";
import type { WebhookEvent } from "../webhook";
import { helperWindow } from "./config";
import { findDanger, type Danger } from "./danger";
import { createAiExtract } from "./ai-extract";
import type { ExtractRepair } from "./extract";
import { readHelperEvent, type HelperEvent } from "./events";
import { groupHash, helperEventHash, normalizePhrase, phraseHash } from "./hashes";
import { dangerMessages, HELPER_REPLY_MAX, joinMessages } from "./messages";
import { createRepairReport, type Where } from "./report";
import { helperStore, type HelperContext, type HelperStore } from "./store";

/** Script section 3: the one reply waits this long for the urgent item, and no longer. Saving goes on. */
export const URGENT_WAIT_MS = 2000;
/** LINE reports an unsend once, so deleting our copy is tried again after these waits. */
export const FORGET_WAITS_MS = [0, 500, 2000, 5000];
export type HelperChannel = { channelId: string; providerId: string; identityPepper: string; destination: string };
/** What to reply with. `accepted` runs only after LINE took that reply. */
export type HelperAnswer = { messages: readonly LineReplyMessage[]; accepted?: () => Promise<void> };
/** It has no way to send anything: the webhook owns the one reply. */
export type HelperResponder = {
  /** A danger message: it is answered before the other events of the same delivery. Reads no data. */
  urgent(event: WebhookEvent, channel: HelperChannel): boolean;
  /** `readBy` = until when words may still be read, shared by all events of one delivery. */
  answer(event: WebhookEvent, channel: HelperChannel, fresh: boolean, readBy?: number): Promise<HelperAnswer>;
};
export type HelperDeps = {
  env?: LineEnv; now?: () => Date; store?: HelperStore; urgentWaitMs?: number;
  /** Reads a tenant's words into the four fields. The built-in one asks the model, and answers "unavailable" without a key. */
  extract?: ExtractRepair; extractWaitMs?: number; forgetWaitsMs?: readonly number[];
  /** Keeps unfinished work alive after the response. */
  keep?: (work: Promise<unknown>) => void;
  log?: (code: string) => void;
};

export function createHelperResponder(deps: HelperDeps = {}): HelperResponder {
  const store = deps.store ?? helperStore;
  const keep = deps.keep ?? (work => { void finishAfterResponse(work); });
  // Codes only: never the text, a name, or a LINE id, not even a hash.
  const log = deps.log ?? (code => { console.warn("helper_group", code); });

  const report = createRepairReport({ store, extract: deps.extract ?? createAiExtract({ env: deps.env, log: deps.log }), log, waitMs: deps.extractWaitMs,
    speaker: (at, when) => keepTrying(() => store.speaker(at.channelId, at.group, at.person, when), "speaker_not_saved") });

  async function danger(found: Danger, event: HelperEvent, channel: HelperChannel, group: string, person: string | null, fresh: boolean) {
    const read = () => store.context(channel.channelId, group, person);
    let context: HelperContext | null;
    // One quick second try: a dropped connection must not cost the answer.
    try { context = await read(); } catch { context = await read(); }
    if (!context) return [];
    const saving = store.saveUrgent(channel.channelId, group, helperEventHash(channel.channelId, event.eventId), found.word)
      .then(ok => { if (!ok) log("urgent_not_saved"); return ok ? "saved" as const : "failed" as const; },
        () => { log("urgent_not_saved"); return "failed" as const; });
    // LINE sent the same event again: make sure the item exists, say nothing.
    if (!fresh) { await saving; return []; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const urgent = await Promise.race([saving, new Promise<"unknown">(resolve => {
      timer = setTimeout(() => resolve("unknown"), deps.urgentWaitMs ?? URGENT_WAIT_MS);
    })]);
    clearTimeout(timer);
    if (urgent === "unknown") { log("urgent_slow"); keep(saving); }
    return dangerMessages({ name: context.company, phone: context.phone }, urgent);
  }

  /** What LINE tells us once and we must not lose is tried again. Never throws; null and a code when it failed for good. */
  async function keepTrying<T>(run: () => Promise<T>, code: string): Promise<T | null> {
    for (const wait of deps.forgetWaitsMs ?? FORGET_WAITS_MS) {
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      try { return await run(); } catch { /* Tried again. */ }
    }
    log(code);
    return null;
  }
  /** Our copy of an unsent or edited message, and the open draft made from it, go. */
  const forget = (messageId: string, edited: boolean, at: Where) => keepTrying(() => report.gone(messageId, edited, at), edited ? "edit_not_saved" : "unsend_not_saved");
  /** Whoever writes anything: a vendor, an owner or another lease's tenant pauses the group, also with a photo or a danger word. */
  const seen = async (channel: HelperChannel, group: string, person: string, when: Date) => {
    if (await keepTrying(() => store.speaker(channel.channelId, group, person, when), "speaker_not_saved") === "outsider") log("paused");
  };

  async function answer(event: HelperEvent, channel: HelperChannel, fresh: boolean, readBy: number | undefined, onAccepted: Where["onAccepted"]): Promise<LineReplyMessage[]> {
    const group = groupHash(channel.providerId, event.groupId, channel.identityPepper);
    const person = event.userId ? providerUserHash(channel.providerId, event.userId, channel.identityPepper) : null;
    const at: Where = { channelId: channel.channelId, pepper: channel.identityPepper, group, person, readBy, onAccepted };
    if (event.kind === "leave") { await store.left(channel.channelId, group); return []; }
    // LINE gives no reply to an unsend. Our copy goes even when LINE repeats the event.
    if (event.kind === "unsend") { await forget(event.messageId, false, at); return []; }
    if (event.kind === "message" || event.kind === "edit") {
      // Danger first, from anyone, on every message and edit, before the AI notice and without a model.
      const found = findDanger(event.raw);
      if (found) {
        const reply = await danger(found, event, channel, group, person, fresh);
        // The edited words are no repair any more: the draft made from the old ones stops. The answer does not wait for it.
        if (event.kind === "edit") keep(forget(event.messageId, true, at));
        if (person && fresh) keep(seen(channel, group, person, event.at));
        return reply;
      }
    }
    const people = event.kind === "joined" || event.kind === "parted" ? event.people.map(one => providerUserHash(channel.providerId, one, channel.identityPepper)) : [];
    if (event.kind === "parted") { await keepTrying(() => store.parted(channel.channelId, group, people, event.at), "parted_not_saved"); return []; }
    if (!fresh) return [];
    if (event.kind === "seen") { if (person) await seen(channel, group, person, event.at); return []; }
    if (event.kind === "join") return await store.greet(channel.channelId, group) ? joinMessages() : [];
    if (event.kind === "joined") {
      const state = await keepTrying(() => store.joined(channel.channelId, group, people, event.at), "joined_not_saved");
      return state === "linked" ? report.welcome(at) : state === "waiting" ? joinMessages() : [];
    }
    if (event.kind === "postback") return report.tap(event.data, event.at, at);
    if (event.kind === "message") {
      const phrase = normalizePhrase(event.text);
      if (phrase) {
        const code = person ? await store.redeem(channel.channelId, group, person, phraseHash(phrase)) : "no_user_id";
        if (code === "linked") return report.linked(at);
        log(`phrase_${code}`);
        return [];
      }
    }
    return report.words(event, at, found => danger(found, event, channel, group, person, fresh));
  }

  const read = (raw: WebhookEvent, channel: HelperChannel) => {
    const env = deps.env ?? process.env, open = helperWindow(env, deps.now?.() ?? new Date()) !== null;
    // Deleting goes on after the test: an unsent message and a left group are still handled on staging. Neither gets a reply.
    if (!open && !(env.CONDOLA_ENV === "staging" && (raw.type === "unsend" || raw.type === "leave"))) return null;
    return readHelperEvent(raw, channel.destination);
  };
  return {
    urgent(raw, channel) {
      const event = read(raw, channel);
      return (event?.kind === "message" || event?.kind === "edit") && findDanger(event.raw) !== null;
    },
    async answer(raw, channel, fresh, readBy) {
      const event = read(raw, channel);
      if (!event) return { messages: [] };
      let accepted: (() => Promise<void>) | undefined;
      const messages = (await answer(event, channel, fresh, readBy, run => { accepted = run; })).slice(0, HELPER_REPLY_MAX);
      return { messages, ...(accepted ? { accepted } : {}) };
    },
  };
}
