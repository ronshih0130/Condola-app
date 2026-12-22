import { finishAfterResponse } from "../../after-response";
import type { LineEnv } from "../config";
import { providerUserHash } from "../identity-hash";
import type { LineReplyMessage } from "../transport";
import type { WebhookEvent } from "../webhook";
import { helperWindow } from "./config";
import { findDanger, type Danger } from "./danger";
import { readHelperEvent, type HelperEvent } from "./events";
import { groupHash, helperEventHash, normalizePhrase, phraseHash } from "./hashes";
import { dangerMessages, HELPER_REPLY_MAX, joinMessages, setUpMessages } from "./messages";
import { helperStore, type HelperContext, type HelperStore } from "./store";

/** Script section 3: the one reply waits this long for the urgent item, and no longer. Saving goes on. */
export const URGENT_WAIT_MS = 2000;
export type HelperChannel = { channelId: string; providerId: string; identityPepper: string; destination: string };
/** What to reply with. `accepted` runs only after LINE took that reply. */
export type HelperAnswer = { messages: readonly LineReplyMessage[]; accepted?: () => Promise<void> };
/** It has no way to send anything: the webhook owns the one reply. */
export type HelperResponder = {
  /** A danger message: it is answered before the other events of the same delivery. Reads no data. */
  urgent(event: WebhookEvent, channel: HelperChannel): boolean;
  answer(event: WebhookEvent, channel: HelperChannel, fresh: boolean): Promise<HelperAnswer>;
};
export type HelperDeps = {
  env?: LineEnv; now?: () => Date; store?: HelperStore; urgentWaitMs?: number;
  /** Keeps unfinished work alive after the response. */
  keep?: (work: Promise<unknown>) => void;
  log?: (code: string) => void;
};

export function createHelperResponder(deps: HelperDeps = {}): HelperResponder {
  const store = deps.store ?? helperStore;
  const keep = deps.keep ?? (work => { void finishAfterResponse(work); });
  // Codes only: never the text, a name, or a LINE id, not even a hash.
  const log = deps.log ?? (code => { console.warn("helper_group", code); });

  async function danger(found: Danger, event: HelperEvent, channel: HelperChannel, group: string, person: string | null, fresh: boolean) {
    const read = () => store.context(channel.channelId, group, person);
    let context: HelperContext | null;
    // One quick second try: a dropped connection must not cost the safety lines.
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
    return dangerMessages(found, { name: context.company, phone: context.phone }, urgent);
  }

  async function answer(event: HelperEvent, channel: HelperChannel, fresh: boolean): Promise<LineReplyMessage[]> {
    const group = groupHash(channel.providerId, event.groupId, channel.identityPepper);
    const person = event.userId ? providerUserHash(channel.providerId, event.userId, channel.identityPepper) : null;
    if (event.kind === "leave") { await store.left(channel.channelId, group); return []; }
    if (event.kind === "message" || event.kind === "edit") {
      // Danger first, from anyone, on every message and edit, before consent and without a model.
      const found = findDanger(event.raw);
      if (found) return danger(found, event, channel, group, person, fresh);
    }
    if (!fresh) return [];
    if (event.kind === "join") return await store.joinReady(channel.channelId) ? joinMessages() : [];
    if (event.kind === "message") {
      const phrase = normalizePhrase(event.text);
      if (phrase) {
        const code = person ? await store.redeem(channel.channelId, group, person, phraseHash(phrase)) : "no_user_id";
        if (code === "linked") return setUpMessages();
        log(`phrase_${code}`);
        return [];
      }
    }
    return [];
  }

  const read = (raw: WebhookEvent, channel: HelperChannel) =>
    helperWindow(deps.env ?? process.env, deps.now?.() ?? new Date()) ? readHelperEvent(raw, channel.destination) : null;
  return {
    urgent(raw, channel) {
      const event = read(raw, channel);
      return (event?.kind === "message" || event?.kind === "edit") && findDanger(event.raw) !== null;
    },
    async answer(raw, channel, fresh) {
      const event = read(raw, channel);
      if (!event) return { messages: [] };
      return { messages: (await answer(event, channel, fresh)).slice(0, HELPER_REPLY_MAX) };
    },
  };
}
