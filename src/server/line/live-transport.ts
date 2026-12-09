import { readLineConfig, type LineEnv } from "./config";
import { LINE_TRANSPORT_TIMEOUT_MS } from "./quota";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "./secrets";
import { createCapturedLineTransport, type LineTransport } from "./transport";

/** Printable ASCII without spaces: valid in an HTTP header as-is. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

type Dependencies = {
  fetchImpl: typeof fetch;
  resolveAccessToken: LineAccessTokenResolver;
  timeoutMs?: number;
  // LineTransport.reply has no channel argument. Bind it to the already
  // authorized webhook channel, never guess a channel from the reply token.
  replyChannelId?: string;
};

/** Server-only B-137 phase 0 adapter. Use selectLineTransport in production
 * after the caller has authorized its channel. No retries inside the adapter.
 */
export function createLiveLineTransport(deps: Dependencies): LineTransport {
  const requestedTimeout = deps.timeoutMs ?? LINE_TRANSPORT_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(requestedTimeout, LINE_TRANSPORT_TIMEOUT_MS) : LINE_TRANSPORT_TIMEOUT_MS;

  async function post(channelId: string, endpoint: "push" | "reply", body: object, retryKey?: string): Promise<number | "failed" | "timeout"> {
    if (!channelId) return "failed";
    // A blank or non-header-safe retry key would make fetch throw locally (misread as uncertain).
    if (endpoint === "push" && !HEADER_SAFE.test(retryKey ?? "")) return "failed";
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        new Promise<"timeout">(resolve => {
          timer = setTimeout(() => {
            controller.abort();
            resolve("timeout");
          }, timeoutMs);
        }),
        (async () => {
          let token: string | null;
          try { token = await deps.resolveAccessToken(channelId); }
          catch { return "failed" as const; } // Nothing sent.
          // A slow resolver must not start a request after the deadline.
          if (controller.signal.aborted) return "timeout" as const;
          // Untrimmed or control-character tokens fail closed here: fetch would reject the
          // header before sending, which must count as "definitely not delivered", not uncertain.
          if (typeof token !== "string" || !HEADER_SAFE.test(token)) return "failed" as const;
          const response = await deps.fetchImpl(`https://api.line.me/v2/bot/message/${endpoint}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              ...(endpoint === "push" ? { "X-Line-Retry-Key": retryKey! } : {}),
            },
            body: JSON.stringify(body),
            redirect: "manual",
            signal: controller.signal,
          });
          // Never parse, log or return the provider's response body; release it unread.
          void response.body?.cancel().catch(() => {});
          return controller.signal.aborted ? "timeout" as const : response.status;
        })(),
      ]);
    } catch { return "timeout"; }
    finally { if (timer !== undefined) clearTimeout(timer); }
  }

  // 2xx and push 409 settle the existing reservation (same retry key).
  // Explicit 400/401/403/404 rejections are safe for fallback. Rate limiting,
  // server errors and uncertain outcomes keep the reservation unknown so the
  // dispatcher can retry the SAME key. Other push statuses are also uncertain.
  // Reply has no retry key: 2xx accepts, uncertainty times out, others fail.
  return {
    async push(req) {
      const status = await post(req.channelId, "push", { to: req.to, messages: req.messages }, req.headers["X-Line-Retry-Key"]);
      if (status === "failed") return { status: "failed" };
      if (typeof status === "number") {
        if (status >= 200 && status < 300) return { status: "accepted" };
        if (status === 409) return { status: "duplicateAccepted" };
        if ([400, 401, 403, 404].includes(status)) return { status: "failed" };
      }
      return { status: "timeout" };
    },
    async reply(replyToken, messages) {
      const status = await post(deps.replyChannelId ?? "", "reply", { replyToken, messages });
      if (typeof status === "number" && status >= 200 && status < 300) return { status: "accepted" };
      if (status === "timeout" || status === 429 || (typeof status === "number" && status >= 500 && status < 600)) return { status: "timeout" };
      return { status: "failed" };
    },
  };
}

/** Default OFF. Captured mode cannot perform HTTP and does not claim delivery.
 * Unwired in slice A; the future runner must also gate its own side effects.
 */
export function selectLineTransport(env: LineEnv = process.env, deps: Partial<Dependencies> = {}): LineTransport {
  const config = readLineConfig(env);
  if (env.LINE_LIVE_TRANSPORT !== "true" || !config.platformEnabled || !config.guardReady) {
    return createCapturedLineTransport({ mode: "failed" });
  }
  return createLiveLineTransport({
    ...deps,
    fetchImpl: deps.fetchImpl ?? globalThis.fetch.bind(globalThis),
    resolveAccessToken: deps.resolveAccessToken ?? (channelId => resolveLineAccessToken(channelId, { env })),
  });
}
