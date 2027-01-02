import type { LineEnv } from "../config";
import { providerUserHash } from "../identity-hash";
import { decryptRecipient } from "../recipient-crypto";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "../secrets";
import { ownerGroupStore, type OwnerGroupStore } from "./store";

const CALL_MS = 4_000, ALL_MS = 10_000, AT_ONCE = 8, ROUNDS = 4, HEADER_SAFE = /^[\x21-\x7e]+$/;
export type MembersAt = { channelId: string; group: string; /** LINE's own number of the group. It comes with the event and is kept nowhere. */ groupId: string; pepper: string; readBy?: number };
/** Brings what we know about who is in this group up to date. It says nothing itself: whether a home may be mentioned is decided by the database, which sees who is still open. */
export type GroupMembers = (at: MembersAt) => Promise<void>;

/**
 * Asks LINE about people the database names, one by one: owners of the company, and the tenants of the homes that are shown and the company's vendors. LINE has no list for an ordinary
 * account. Only LINE's status is used, yes or no; the name and picture in its answer are never read. Never throws, and logs only a code.
 */
export function createGroupMembers(deps: { store?: Pick<OwnerGroupStore, "toAsk" | "asked">; env?: LineEnv; fetchImpl?: typeof fetch; resolveAccessToken?: LineAccessTokenResolver; log: (code: string) => void }): GroupMembers {
  const store = deps.store ?? ownerGroupStore, env = deps.env ?? process.env;
  return async ({ channelId, group, groupId, pepper, readBy = Infinity }) => {
    if (!/^C[0-9a-f]{32}$/.test(groupId)) return;
    const end = Math.min(performance.now() + ALL_MS, readBy), tried = new Set<string>();
    let unknown = 0;
    let token: string | null | undefined;
    const inside = async (userId: string): Promise<boolean | null> => {
      const left = Math.floor(Math.min(CALL_MS, end - performance.now()));
      if (left < 100) return null;
      const response = await (deps.fetchImpl ?? globalThis.fetch.bind(globalThis))(`https://api.line.me/v2/bot/group/${groupId}/member/${userId}`, {
        method: "GET", redirect: "manual", signal: AbortSignal.timeout(left), headers: { Authorization: `Bearer ${token}` },
      });
      await response.body?.cancel().catch(() => {});
      // 404: not in this group, or LINE doesn't say. Anything else tells us nothing.
      return response.status === 200 ? true : response.status === 404 ? false : null;
    };
    try {
      // Whom to ask depends on the owners found before: their homes have tenants.
      for (let round = 0; round < ROUNDS && performance.now() < end; round++) {
        const wanted = await store.toAsk(channelId, group), open = wanted.filter(one => !tried.has(one.identityId));
        if (!open.length) return;
        token ??= await (deps.resolveAccessToken ?? (id => resolveLineAccessToken(id, { env })))(channelId);
        if (typeof token !== "string" || !HEADER_SAFE.test(token)) { deps.log("owner_group_not_asked"); return; }
        const at = new Date(), said = new Map<string, boolean>();
        const next = async (): Promise<void> => {
          for (let one = open.shift(); one; one = open.shift()) {
            tried.add(one.identityId);
            const inHere = await (async () => {
              const userId = await decryptRecipient(one.recipient, { providerId: one.providerId, providerUserHash: one.hash }, env);
              // The number has to be the person it is kept for.
              return userId && providerUserHash(one.providerId, userId, pepper) === one.hash ? inside(userId) : null;
            })().catch(() => null);
            if (inHere !== null) said.set(one.identityId, inHere); else if (one.needed) unknown++;
          }
        };
        await Promise.all(Array.from({ length: AT_ONCE }, next));
        const those = (yes: boolean) => [...said].filter(one => one[1] === yes).map(one => one[0]);
        if (said.size) await store.asked(wanted[0].groupId, those(true), those(false), at);
      }
    } catch { deps.log("owner_group_not_asked"); }
    // As long as this goes on no state is said in the group.
    finally { if (unknown) deps.log("owner_group_member_unknown"); }
  };
}
