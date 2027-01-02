import type { LineEnv } from "../config";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "../secrets";

const TIMEOUT_MS = 8000, HEADER_SAFE = /^[\x21-\x7e]+$/;
/** What LINE calls a group, so staff can recognise it. null = LINE didn't say. */
export type GroupLook = (channelId: string, groupId: string) => Promise<string | null>;

/** One read at LINE and nothing else. The group's picture and its people aren't read. Never logs or throws LINE's answer. */
export function createGroupLook(deps: { env?: LineEnv; fetchImpl?: typeof fetch; resolveAccessToken?: LineAccessTokenResolver } = {}): GroupLook {
  return async (channelId, groupId) => {
    if (!/^C[0-9a-f]{32}$/.test(groupId)) return null;
    try {
      const token = await (deps.resolveAccessToken ?? (id => resolveLineAccessToken(id, { env: deps.env ?? process.env })))(channelId);
      if (typeof token !== "string" || !HEADER_SAFE.test(token)) return null;
      const response = await (deps.fetchImpl ?? globalThis.fetch.bind(globalThis))(`https://api.line.me/v2/bot/group/${groupId}/summary`, {
        method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Authorization: `Bearer ${token}` },
      });
      const name = response.status === 200 ? (await response.json() as Record<string, unknown> | null)?.groupName : null;
      return typeof name === "string" && name.trim() ? name : null;
    } catch { return null; }
  };
}
