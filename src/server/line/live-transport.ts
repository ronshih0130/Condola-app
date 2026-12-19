import { readLineConfig, type LineEnv } from "./config";
import { LINE_TRANSPORT_TIMEOUT_MS } from "./quota";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "./secrets";
import { createCapturedLineTransport, type LineTransport } from "./transport";

/** Printable ASCII without spaces: valid in an HTTP header as-is. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

/** B-137: the live adapter performs HTTP only while every process-level switch is on:
 * B137_LINE_PUSH_ENABLED and LINE_LIVE_TRANSPORT exactly "true", the LINE platform enabled, and a ready quota guard
 * (LINE_PUSH_QUOTA_GUARD on AND an explicitly configured, valid LINE_PUSH_MONTHLY_LIMIT;
 * the config's implicit 180 default is not enough here). Each check must validate the
 * same limit value it found present. If a gate closes during token resolution, both
 * push and reply must return "failed" without starting HTTP. Per-push flag gates (line_push,
 * notification_delivery_v2 and the lane flag) are rechecked by dispatchLinePush in its
 * decision transaction before the reservation, which is the only path that reaches push().
 */
export function liveLineTransportReady(env: LineEnv): boolean {
  if (env.B137_LINE_PUSH_ENABLED !== "true") return false;
  const rawLimit = env.LINE_PUSH_MONTHLY_LIMIT;
  if (rawLimit === undefined) return false;
  const config = readLineConfig({
    LINE_PUSH_MONTHLY_LIMIT: rawLimit,
    LINE_PLATFORM_ENABLED: env.LINE_PLATFORM_ENABLED,
    LINE_PUSH_QUOTA_GUARD: env.LINE_PUSH_QUOTA_GUARD,
  });
  return env.LINE_LIVE_TRANSPORT === "true" && config.platformEnabled && config.guardReady;
}

type Dependencies = {
  /** Checked before token lookup and again immediately before fetch. */
  env: LineEnv;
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
    // B137_TRANSPORT_REFUSES_WITHOUT_GUARD: no token lookup and no HTTP unless every switch is on.
    if (!liveLineTransportReady(deps.env)) return "failed";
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
          const init: RequestInit = {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              ...(endpoint === "push" ? { "X-Line-Retry-Key": retryKey! } : {}),
            },
            body: JSON.stringify(body),
            redirect: "manual",
            signal: controller.signal,
          };
          // B137_TRANSPORT_REFUSES_IN_FLIGHT: the gates may have closed while resolving the token.
          if (!liveLineTransportReady(deps.env)) return "failed" as const;
          const response = await deps.fetchImpl(`https://api.line.me/v2/bot/message/${endpoint}`, init);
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
 * The scheduled runner checks the same readiness before any database access.
 */
export function selectLineTransport(env: LineEnv = process.env, deps: Partial<Dependencies> = {}): LineTransport {
  if (!liveLineTransportReady(env)) return createCapturedLineTransport({ mode: "failed" });
  return createLiveLineTransport({
    ...deps,
    env,
    fetchImpl: deps.fetchImpl ?? globalThis.fetch.bind(globalThis),
    resolveAccessToken: deps.resolveAccessToken ?? (channelId => resolveLineAccessToken(channelId, { env })),
  });
}
