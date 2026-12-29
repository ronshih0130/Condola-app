import type { LineEnv } from "../config";
import { startLink } from "../group-link";
import { providerUserHash } from "../identity-hash";
import type { LineReplyMessage } from "../transport";
import { createOwnerReader } from "../owner-group/read";
import { createOwnerGroup, type OwnerGroupResponder } from "../owner-group/respond";
import type { WebhookEvent } from "../webhook";
import { groupsEnding, helperWindow, ownerGroupsLive } from "./config";
import { createAiExtract } from "./ai-extract";
import type { ExtractRepair } from "./extract";
import { readHelperEvent, type HelperEvent } from "./events";
import { groupHash, normalizePhrase, phraseHash } from "./hashes";
import { HELPER_REPLY_MAX, joinMessages } from "./messages";
import { createRepairReport, type Where } from "./report";
import { helperStore, type HelperStore } from "./store";

/** LINE reports an unsend once, so deleting our copy is tried again after these waits. */
export const FORGET_WAITS_MS = [0, 500, 2000, 5000];
export type HelperChannel = { channelId: string; providerId: string; identityPepper: string; destination: string };
/** What to reply with. `still` is asked right before it is sent: anything but true sends nothing. `accepted` runs only after LINE took that reply. */
/** unread = we couldn't ask whose group this is, so nobody looks at the words. */
export type HelperAnswer = { unread?: true; messages: readonly LineReplyMessage[]; still?: () => Promise<boolean>; accepted?: () => Promise<void>;
  /** What may wait until every event of the delivery is answered, and only if LINE took this reply. */ after?: (readBy: number) => Promise<void> };
/** It has no way to send anything: the webhook owns the one reply. */
export type HelperResponder = {
  /** `readBy` = until when words may still be read, shared by all events of one delivery. */
  answer(event: WebhookEvent, channel: HelperChannel, fresh: boolean, readBy?: number): Promise<HelperAnswer>;
};
export type HelperDeps = {
  env?: LineEnv; now?: () => Date; store?: HelperStore;
  /** Asked first: a group of owners is never a group of tenants. */
  owners?: OwnerGroupResponder;
  /** Reads a tenant's words into the four fields. The built-in one asks the model, and answers "unavailable" without a key. */
  extract?: ExtractRepair; extractWaitMs?: number; forgetWaitsMs?: readonly number[];
  log?: (code: string) => void;
};

export function createHelperResponder(deps: HelperDeps = {}): HelperResponder {
  const store = deps.store ?? helperStore;
  // Codes only: never the text, a name, or a LINE id, not even a hash.
  const log = deps.log ?? (code => { console.warn("helper_group", code); });

  const report = createRepairReport({ store, extract: deps.extract ?? createAiExtract({ env: deps.env, log: deps.log }), log, waitMs: deps.extractWaitMs,
    speaker: (at, when) => keepTrying(() => store.speaker(at.channelId, at.group, at.person, when), "speaker_not_saved") });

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
  /** Whoever writes anything: a vendor, an owner or another lease's tenant pauses the group, also with a photo. */
  const seen = async (channel: HelperChannel, group: string, person: string, when: Date) => {
    if (await keepTrying(() => store.speaker(channel.channelId, group, person, when), "speaker_not_saved") === "outsider") log("paused");
  };

  const owners = deps.owners ?? createOwnerGroup({ log, keep: keepTrying, read: createOwnerReader({ env: deps.env, log: deps.log }), startLink: token => startLink(token, deps.env) });

  async function answer(event: HelperEvent, open: boolean, channel: HelperChannel, fresh: boolean, readBy: number | undefined, onAccepted: Where["onAccepted"], onStill: (still: () => Promise<boolean>) => void, onAfter: (after: HelperAnswer["after"]) => void): Promise<readonly LineReplyMessage[]> {
    const group = groupHash(channel.providerId, event.groupId, channel.identityPepper);
    const person = event.userId ? providerUserHash(channel.providerId, event.userId, channel.identityPepper) : null;
    const at: Where = { channelId: channel.channelId, pepper: channel.identityPepper, group, person, readBy, onAccepted };
    const people = event.kind === "joined" || event.kind === "parted" ? event.people.map(one => providerUserHash(channel.providerId, one, channel.identityPepper)) : [];
    const tenants = (deps.env ?? process.env).CONDOLA_ENV === "staging";
    const given = (said: HelperAnswer) => { if (said.accepted) onAccepted(said.accepted); if (said.still) onStill(said.still); onAfter(said.after); return said.messages; };
    const owned = await owners(event, { channelId: channel.channelId, group, person, people, pepper: channel.identityPepper, readBy }, fresh);
    // Groups of tenants are on staging only: elsewhere nothing below this line runs, not even a note. Whether a group is one of owners only the database knows, so that is asked before.
    if (!tenants) return owned ? given(owned) : [];
    // LINE tells it once: the draft from the old words goes, and an outsider pauses the group. Neither needs the words.
    if (owned?.unread && event.kind === "edit") await forget(event.messageId, true, at);
    if (owned?.unread && event.kind === "message" && person) await seen(channel, group, person, event.at);
    if (owned) return given(owned);
    if (!open && (event.kind === "joined" || event.kind === "parted")) return [];
    if (event.kind === "leave") { await store.left(channel.channelId, group, event.at); return []; }
    // LINE gives no reply to an unsend. Our copy goes even when LINE repeats the event.
    if (event.kind === "unsend") { await forget(event.messageId, false, at); return []; }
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
        const code = person ? await store.redeem(channel.channelId, group, person, phraseHash(phrase), event.at) : "no_user_id";
        if (code === "linked") return report.linked(at);
        log(`phrase_${code}`);
        return [];
      }
    }
    return report.words(event, at);
  }

  const read = (raw: WebhookEvent, channel: HelperChannel) => {
    const env = deps.env ?? process.env, open = helperWindow(env, deps.now?.() ?? new Date()) !== null || ownerGroupsLive(env);
    // After the test, or once production is closed, these are still handled: deleting, and that somebody joined or left a group of owners, which LINE tells only once. No reply.
    if (!open && !(groupsEnding(env) && ["unsend", "leave", "memberJoined", "memberLeft"].includes(raw.type))) return null;
    const event = readHelperEvent(raw, channel.destination);
    return event && { event, open };
  };
  return {
    async answer(raw, channel, fresh, readBy) {
      const known = read(raw, channel);
      if (!known) return { messages: [] };
      let accepted: (() => Promise<void>) | undefined, still: (() => Promise<boolean>) | undefined, after: HelperAnswer["after"];
      const messages = (await answer(known.event, known.open, channel, fresh, readBy, run => { accepted = run; }, run => { still = run; }, run => { after = run; })).slice(0, HELPER_REPLY_MAX);
      return known.open ? { messages, ...(still ? { still } : {}), ...(accepted ? { accepted } : {}), ...(after ? { after } : {}) } : { messages: [] };
    },
  };
}
