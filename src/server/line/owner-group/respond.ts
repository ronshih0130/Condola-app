import { ownerGroupCopy } from "@/i18n/lanes/line-owner-group";
import type { HelperEvent } from "../helper/events";
import { normalizePhrase, phraseHash } from "../helper/hashes";
import { textMessage } from "../helper/messages";
import type { HelperAnswer } from "../helper/respond";
import { createGroupLook, type GroupLook } from "./look";
import { ownerGroupStore, type OwnerGroupStep, type OwnerGroupStore } from "./store";

type At = { channelId: string; group: string; person: string | null; people: string[] };
/** null = not a group of owners: the caller goes on as if this file weren't there. */
export type OwnerGroupResponder = (event: HelperEvent, at: At, fresh: boolean) => Promise<HelperAnswer | null>;
const SILENT: HelperAnswer = { messages: [] };

/**
 * PLT-60, a LINE group of owners. It ties the group, notes who is in it and says the notice. It reads nobody's words yet and answers nothing.
 * `keep` tries again what LINE tells only once.
 */
export function createOwnerGroup(deps: { store?: OwnerGroupStore; look?: GroupLook; log: (code: string) => void;
  keep: <T>(run: () => Promise<T>, code: string) => Promise<T | null> }): OwnerGroupResponder {
  const store = deps.store ?? ownerGroupStore, look = deps.look ?? createGroupLook();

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
      : step.do === "tell" ? { messages: [textMessage(ownerGroupCopy.notice)], accepted: async () => { await deps.keep(() => store.told(channelId, group, step.round), "owner_group_told_not_saved"); } } : SILENT;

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
    return act(await quick(() => store.heard(channelId, group, at.person, event.at), "owner_group_heard_not_saved"));
  };
}
