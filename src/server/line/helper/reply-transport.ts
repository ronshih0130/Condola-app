import { readLineConfig, type LineEnv } from "../config";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "../secrets";
import type { LineTransport } from "../transport";
import { helperWindow, ownerGroupsLive } from "./config";

const HEADER_SAFE = /^[\x21-\x7e]+$/;
const TIMEOUT_MS = 8000;
// The only endpoint this file can reach. There is no other method here, and none may be added (transport.test.ts).
const ENDPOINT = "reply";

type ReplyDeps = {
  env?: LineEnv; now?: () => Date; fetchImpl?: typeof fetch; resolveAccessToken?: LineAccessTokenResolver; timeoutMs?: number;
};
export function createHelperReplyTransport(deps: ReplyDeps = {}) {
  return replyTransport(deps, null);
}
export function createDirectReplyTransport(deps: ReplyDeps & { enabled: () => Promise<boolean> }) {
  return replyTransport(deps, deps.enabled);
}

/** One attempt per token. Never log or return LINE's answer. */
function replyTransport(deps: ReplyDeps, direct: (() => Promise<boolean>) | null): Pick<LineTransport, "reply"> {
  const tag = direct === null ? "helper_group" : "assistant_direct";
  const open = () => {
    const env = deps.env ?? process.env;
    return readLineConfig(env).platformEnabled && (direct === null ? helperWindow(env, deps.now?.() ?? new Date()) !== null || ownerGroupsLive(env) : env.CONDOLA_ENV === "staging");
  };
  return {
    async reply(replyToken, messages, channelId) {
      if (!open() || !channelId || !replyToken || messages.length < 1 || messages.length > 5) return { status: "failed" };
      const resolve = deps.resolveAccessToken ?? (id => resolveLineAccessToken(id, { env: deps.env ?? process.env }));
      const find = async () => { try { return await resolve(channelId); } catch { return null; } };
      // One quick second try: the reply token is still unused, and a dropped database connection must not cost the reply.
      const token = await find() ?? await find();
      if (typeof token !== "string" || !HEADER_SAFE.test(token) || !open()) {
        console.warn(tag, "reply_not_configured");
        return { status: "failed" };
      }
      if (direct !== null) {
        const on = await direct().catch(() => { console.warn(tag, "switch_not_read"); return false; });
        if (on !== true || !open()) return { status: "failed" };
      }
      try {
        const response = await (deps.fetchImpl ?? globalThis.fetch.bind(globalThis))(`https://api.line.me/v2/bot/message/${ENDPOINT}`, {
          method: "POST", redirect: "manual", signal: AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ replyToken, messages }),
        });
        void response.body?.cancel().catch(() => {});
        if (response.status >= 200 && response.status < 300) return { status: "accepted" };
        console.warn(tag, `reply_http_${response.status}`);
        return { status: response.status === 429 || response.status >= 500 ? "timeout" : "failed" };
      } catch {
        console.warn(tag, "reply_no_answer");
        return { status: "timeout" };
      }
    },
  };
}
