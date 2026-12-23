import { readLineConfig, type LineEnv } from "../config";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "../secrets";
import type { LineTransport } from "../transport";
import { helperWindow } from "./config";

const HEADER_SAFE = /^[\x21-\x7e]+$/;
const TIMEOUT_MS = 8000;
// The only endpoint this file can reach. There is no other method here, and none may be added (transport.test.ts).
const ENDPOINT = "reply";

/**
 * Sends one reply to one reply token during the helper's staging window. Outside the window nothing is read or sent.
 * One attempt: a reply token works once, so an unknown outcome is not tried again. Never logs or returns LINE's answer.
 */
export function createHelperReplyTransport(deps: {
  env?: LineEnv; now?: () => Date; fetchImpl?: typeof fetch; resolveAccessToken?: LineAccessTokenResolver; timeoutMs?: number;
} = {}): Pick<LineTransport, "reply"> {
  const open = () => {
    const env = deps.env ?? process.env;
    return readLineConfig(env).platformEnabled && helperWindow(env, deps.now?.() ?? new Date()) !== null;
  };
  return {
    async reply(replyToken, messages, channelId) {
      if (!open() || !channelId || !replyToken || messages.length < 1 || messages.length > 5) return { status: "failed" };
      const resolve = deps.resolveAccessToken ?? (id => resolveLineAccessToken(id, { env: deps.env ?? process.env }));
      const find = async () => { try { return await resolve(channelId); } catch { return null; } };
      // One quick second try: the reply token is still unused, and a dropped database connection must not cost the safety lines.
      const token = await find() ?? await find();
      if (typeof token !== "string" || !HEADER_SAFE.test(token) || !open()) {
        console.warn("helper_group", "reply_not_configured");
        return { status: "failed" };
      }
      try {
        const response = await (deps.fetchImpl ?? globalThis.fetch.bind(globalThis))(`https://api.line.me/v2/bot/message/${ENDPOINT}`, {
          method: "POST", redirect: "manual", signal: AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ replyToken, messages }),
        });
        void response.body?.cancel().catch(() => {});
        if (response.status >= 200 && response.status < 300) return { status: "accepted" };
        console.warn("helper_group", `reply_http_${response.status}`);
        return { status: response.status === 429 || response.status >= 500 ? "timeout" : "failed" };
      } catch {
        console.warn("helper_group", "reply_no_answer");
        return { status: "timeout" };
      }
    },
  };
}
