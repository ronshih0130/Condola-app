import type { LineEnv } from "../config";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "../secrets";

const TIMEOUT_MS = 8000, HEADER_SAFE = /^[\x21-\x7e]+$/;
/** What LINE calls a group and how many people are in it, so staff can recognise it. null = LINE didn't say both. */
export type GroupLook = (channelId: string, groupId: string) => Promise<{ name: string; members: number } | null>;

/** Two reads at LINE and nothing else. The group's picture isn't read. Never logs or throws LINE's answer. */
export function createGroupLook(deps: { env?: LineEnv; fetchImpl?: typeof fetch; resolveAccessToken?: LineAccessTokenResolver } = {}): GroupLook {
  return async (channelId, groupId) => {
    if (!/^C[0-9a-f]{32}$/.test(groupId)) return null;
    try {
      const token = await (deps.resolveAccessToken ?? (id => resolveLineAccessToken(id, { env: deps.env ?? process.env })))(channelId);
      if (typeof token !== "string" || !HEADER_SAFE.test(token)) return null;
      const read = async (what: "summary" | "members/count") => {
        const response = await (deps.fetchImpl ?? globalThis.fetch.bind(globalThis))(`https://api.line.me/v2/bot/group/${groupId}/${what}`, {
          method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Authorization: `Bearer ${token}` },
        });
        return response.status === 200 ? await response.json() as Record<string, unknown> | null : null;
      };
      const [summary, count] = await Promise.all([read("summary"), read("members/count")]);
      const name = summary?.groupName, members = count?.count;
      return typeof name === "string" && name.trim() && Number.isSafeInteger(members) && (members as number) >= 0 ? { name, members: members as number } : null;
    } catch { return null; }
  };
}
