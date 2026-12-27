import { ownerGroupCopy as copy } from "@/i18n/lanes/line-owner-group";
import { taipeiToday } from "../../money";
import type { HelperEvent } from "../helper/events";
import { normalizePhrase, phraseHash } from "../helper/hashes";
import { cardMessage, textMessage } from "../helper/messages";
import type { HelperAnswer } from "../helper/respond";
import type { LineReplyMessage } from "../transport";
import { buildLiffUrl, LIFF_ID } from "../liff-url";
import { createGroupLook, type GroupLook } from "./look";
import type { OwnerQuestion, OwnerReader } from "./read";
import { ownerGroupStore, type OwnerGroupSaid, type OwnerGroupStep, type OwnerGroupStore } from "./store";

type At = { channelId: string; group: string; person: string | null; people: string[]; readBy?: number };
/** null = not a group of owners: the caller goes on as if this file weren't there. */
export type OwnerGroupResponder = (event: HelperEvent, at: At, fresh: boolean) => Promise<HelperAnswer | null>;
const SILENT: HelperAnswer = { messages: [] };

/** One sentence and its button. No amount, no tenant and no home: this function never gets one. */
export function ownerAnswer(question: OwnerQuestion, { said, month }: Pick<OwnerGroupSaid, "said" | "month">, link: (next: string) => string, today: string): LineReplyMessage {
  const button = (label: string, next: string) => ({ type: "uri" as const, label, uri: link(next) });
  if (question !== "report") return cardMessage([question === "paid" ? copy.paid : copy.repair], [button(copy.homes, "/o")]);
  if (!month) return cardMessage([copy.reportAny], [button(copy.report, "/o/statements")]);
  const [year, number] = month.split("-"), name = `${year === today.slice(0, 4) ? "" : `${year} 年 `}${Number(number)}`, say = (text: string) => text.replace("{month}", name);
  if (said === "not_yet") return textMessage(say(copy.reportNotYet));
  return cardMessage([say(said === "ready" ? copy.reportReady : copy.reportMonth)], [button(copy.report, `/o/statements?month=${month}`)]);
}

/**
 * PLT-60, a LINE group of owners. It ties the group, notes who is in it, says the notice, and answers three questions with a sentence and a button.
 * Everything else is silence, and so is an AI that is down, slow, over its limit or unsure. Nobody's words are stored or logged.
 * `keep` tries again what LINE tells only once.
 */
export function createOwnerGroup(deps: { store?: OwnerGroupStore; look?: GroupLook; log: (code: string) => void; read: OwnerReader; today?: () => string;
  keep: <T>(run: () => Promise<T>, code: string) => Promise<T | null> }): OwnerGroupResponder {
  const store = deps.store ?? ownerGroupStore, look = deps.look ?? createGroupLook();

  /** One message of an owner whose words may be read. */
  async function reply(text: string, groupId: string, { channelId, group, person, readBy }: At, when: Date): Promise<HelperAnswer> {
    const today = (deps.today ?? taipeiToday)();
    const wish = await deps.read({ text, today, readBy, mayRead: async () => { const free = await store.mayRead(groupId); if (!free) deps.log("owner_group_day_full"); return free; } });
    if (!wish) return SILENT;
    const got = await store.answer(channelId, group, person, when, wish.question, wish.month);
    if (!got) return SILENT;
    const entry = await store.entry(channelId, got.orgId);
    if (!entry || !LIFF_ID.test(entry.liffId)) { deps.log("owner_group_no_link"); return SILENT; }
    const link = (next: string) => buildLiffUrl({ liffId: entry.liffId, mode: entry.mode, portal: "owner", orgId: got.orgId, next });
    return { messages: [ownerAnswer(wish.question, got, link, today)], still: () => store.holds(got.id, channelId, group, person, when),
      accepted: async () => { await deps.keep(() => store.answered(got.id), "owner_group_answered_not_saved"); } };
  }
  /** For every message of every group: twice at once, without the long waits, so a failure here doesn't hold up the tenants' helper behind it. */
  const quick = async <T>(run: () => Promise<T>, code: string): Promise<T | null> => {
    for (let n = 0; n < 2; n++) try { return await run(); } catch { /* Tried again. */ }
    deps.log(code);
    return null;
  };

  return async (event, at, fresh) => {
    const { channelId, group } = at;
    const show = async () => {
      const seen = await look(channelId, event.groupId);
      if (seen) await store.shown(channelId, group, seen.name, seen.members); else deps.log("owner_group_no_name");
      return SILENT;
    };
    const act = (step: OwnerGroupStep | null): Promise<HelperAnswer> | HelperAnswer | null => !step ? null : step.do === "look" ? show()
      : step.do === "tell" ? { messages: [textMessage(copy.notice)], accepted: async () => { await deps.keep(() => store.told(channelId, group, step.round), "owner_group_told_not_saved"); } } : SILENT;

    // Both tables forget: the caller ends a tenants' group the same way.
    if (event.kind === "leave") { await deps.keep(() => store.removed(channelId, group, event.at), "owner_group_removed_not_saved"); return null; }
    if (event.kind === "parted") return act(await deps.keep(() => store.moved(channelId, group, at.people, true, event.at), "owner_group_parted_not_saved"));
    if (!fresh || event.kind === "unsend" || event.kind === "join") return null;
    if (event.kind === "joined") return act(await deps.keep(() => store.moved(channelId, group, at.people, false, event.at), "owner_group_joined_not_saved"));
    const code = event.kind === "message" ? normalizePhrase(event.text) : null;
    if (code) {
      const tied = await quick(() => store.tie(channelId, group, at.person, phraseHash(code), event.at), "owner_group_tie_failed");
      if (tied === "tied") return show();
      if (tied) { deps.log(`owner_group_code_${tied}`); return SILENT; }
    }
    const step = await quick(() => store.heard(channelId, group, at.person, event.at), "owner_group_heard_not_saved");
    if (step?.do !== "read" || event.kind !== "message") return act(step);
    return reply(event.text, step.groupId, at, event.at);
  };
}
