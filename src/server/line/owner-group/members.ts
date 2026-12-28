import type { LineEnv } from "../config";
import { providerUserHash } from "../identity-hash";
import { decryptRecipient } from "../recipient-crypto";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "../secrets";
import { ownerGroupStore, type OwnerGroupStore } from "./store";

const CALL_MS = 4_000, ALL_MS = 10_000, AT_ONCE = 8, ROUNDS = 4, HEADER_SAFE = /^[\x21-\x7e]+$/;
export type MembersAt = { channelId: string; group: string; /** LINE's own number of the group. It comes with the event and is kept nowhere. */ groupId: string; pepper: string; readBy?: number };
/** Brings what we know about who is in this group up to date. True = nobody is left whom LINE still has to be asked about before a home is mentioned. */
export type GroupMembers = (at: MembersAt) => Promise<boolean>;

/**
 * Asks LINE about people the database names, one by one: owners of the company, and the tenants of the homes that are shown. LINE has no list for an ordinary
 * account. Only LINE's status is used, yes or no; the name and picture in its answer are never read. Never throws, and logs only a code.
 */
export function createGroupMembers(deps: { store?: Pick<OwnerGroupStore, "toAsk" | "asked">; env?: LineEnv; fetchImpl?: typeof fetch; resolveAccessToken?: LineAccessTokenResolver; log: (code: string) => void }): GroupMembers {
  const store = deps.store ?? ownerGroupStore, env = deps.env ?? process.env;
  return async ({ channelId, group, groupId, pepper, readBy = Infinity }) => {
    if (!/^C[0-9a-f]{32}$/.test(groupId)) return false;
    const end = Math.min(performance.now() + ALL_MS, readBy), tried = new Set<string>();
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
      for (let round = 0; round < ROUNDS; round++) {
        const wanted = await store.toAsk(channelId, group), open = wanted.filter(one => !tried.has(one.identityId));
        if (!open.length) return !wanted.some(one => one.needed);
        token ??= await (deps.resolveAccessToken ?? (id => resolveLineAccessToken(id, { env })))(channelId);
        if (typeof token !== "string" || !HEADER_SAFE.test(token)) { deps.log("owner_group_not_asked"); return false; }
        const at = new Date(), yes: string[] = [], no: string[] = [];
        const next = async (): Promise<void> => {
          for (let one = open.shift(); one; one = open.shift()) {
            tried.add(one.identityId);
            const said = await (async () => {
              const userId = await decryptRecipient(one.recipient, { providerId: one.providerId, providerUserHash: one.hash }, env);
              // The number has to be the person it is kept for.
              return userId && providerUserHash(one.providerId, userId, pepper) === one.hash ? inside(userId) : null;
            })().catch(() => null);
            if (said !== null) (said ? yes : no).push(one.identityId);
          }
        };
        await Promise.all(Array.from({ length: AT_ONCE }, next));
        if (yes.length || no.length) await store.asked(wanted[0].groupId, yes, no, at);
        if (performance.now() >= end) break;
      }
      return !(await store.toAsk(channelId, group)).some(one => one.needed);
    } catch { deps.log("owner_group_not_asked"); return false; }
  };
}
