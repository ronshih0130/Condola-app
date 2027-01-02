import { svc } from "../db";
import { readLineConfig, type LineEnv } from "./config";
import { groupHash } from "./helper/hashes";
import type { HelperChannel } from "./helper/respond";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "./secrets";
import type { WebhookEvent } from "./webhook";

/** Longer than a code that is being used right now can wait for its lock (3 s): one whose time runs out in that moment is a tie by the second question. */
const PAUSE_MS = 5000;
const TIMEOUT_MS = 8000, HEADER_SAFE = /^[\x21-\x7e]+$/;
type LeaveDeps = {
  env?: LineEnv; fetchImpl?: typeof fetch; resolveAccessToken?: LineAccessTokenResolver;
  /** True only when the database is certain that nobody set this group up. */
  unknown?: (channelId: string, group: string) => Promise<boolean>;
  pause?: (ms: number) => Promise<void>;
  log?: (code: string) => void;
};
export type GroupLeave = (event: WebhookEvent, channel: HelperChannel, fresh: boolean) => Promise<void>;

/** The one address this file can reach: LINE's "leave" for the group or the multi-person chat the event came from. */
function placeOf(event: WebhookEvent): { id: string; path: string } | null {
  const source = event.source as { type?: unknown; groupId?: unknown; roomId?: unknown } | undefined;
  if (source?.type === "group" && typeof source.groupId === "string" && /^C[0-9a-f]{32}$/.test(source.groupId)) return { id: source.groupId, path: `group/${source.groupId}` };
  if (source?.type === "room" && typeof source.roomId === "string" && /^R[0-9a-f]{32}$/.test(source.roomId)) return { id: source.roomId, path: `room/${source.roomId}` };
  return null;
}
const askDatabase = (channelId: string, group: string) => svc(null, async c =>
  (await c.query<{ leave: boolean }>("SELECT app.line_group_to_leave($1,$2) AS leave", [channelId, group])).rows[0].leave);

/** What shows that the account is in the group now. An "unsend" or an edit concerns something older, and after "leave" it is gone. */
const HERE = new Set<unknown>(["join", "message", "memberJoined", "memberLeft", "postback"]);

/**
 * When nobody set a group up, or its tie has ended, and no code waits either, the account leaves without a word: right after it was added, or
 * at the next event if that was missed or the setup ended since. Leaving can't be undone by us, so only on a clear yes. Any error means it stays.
 */
export function createGroupLeave(deps: LeaveDeps = {}): GroupLeave {
  const env = deps.env ?? process.env, unknown = deps.unknown ?? askDatabase, pause = deps.pause ?? (ms => new Promise<void>(done => { setTimeout(done, ms); }));
  // Codes only: never the group.
  const log = deps.log ?? (code => { console.warn("line_group", code); });
  return async (event, channel, fresh) => {
    const place = HERE.has(event.type) ? placeOf(event) : null;
    if (!place || !fresh || !readLineConfig(env).platformEnabled) return;
    try {
      const group = groupHash(channel.providerId, place.id, channel.identityPepper);
      if (await unknown(channel.channelId, group) !== true) return;
      const token = await (deps.resolveAccessToken ?? (id => resolveLineAccessToken(id, { env })))(channel.channelId);
      if (typeof token !== "string" || !HEADER_SAFE.test(token)) { log("leave_not_configured"); return; }
      // Asked again a little later: a code may have been made or posted in the meantime.
      await pause(PAUSE_MS);
      if (await unknown(channel.channelId, group) !== true) return;
      const response = await (deps.fetchImpl ?? globalThis.fetch.bind(globalThis))(`https://api.line.me/v2/bot/${place.path}/leave`, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Authorization: `Bearer ${token}` },
      });
      void response.body?.cancel().catch(() => {});
      log(response.status >= 200 && response.status < 300 ? "left" : `leave_http_${response.status}`);
    } catch { log("leave_failed"); }
  };
}
