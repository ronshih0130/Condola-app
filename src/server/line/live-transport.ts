import { readLineConfig, type LineEnv } from "./config";
import { LINE_TRANSPORT_TIMEOUT_MS } from "./quota";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "./secrets";
import { createCapturedLineTransport, type LineTransport, type PushOutcome } from "./transport";

/** Printable ASCII without spaces: valid in an HTTP header as-is. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

/** B-137: the live adapter performs HTTP only while every process-level switch is on:
 * B137_LINE_PUSH_ENABLED and LINE_LIVE_TRANSPORT exactly "true", the LINE platform enabled, and a ready quota guard
 * (LINE_PUSH_QUOTA_GUARD on AND an explicitly configured, valid LINE_PUSH_MONTHLY_LIMIT;
 * the config's implicit 180 default is not enough here). Each check validates the
 * same limit value it found present. A closed gate at the point of send makes
 * push, reply and prepared submit return "failed" without starting HTTP.
 *
 * The caller rechecks line_push, notification_delivery_v2 and the lane flag in
 * its reservation transaction. The owner reminder lane prepares credentials first,
 * then authorizes and reserves before submitting the prepared request. A gate
 * closing during credential lookup suppresses preparation before reservation.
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

  async function post(channelId: string, endpoint: "push" | "reply", body: object, retryKey?: string, preparedToken?: string): Promise<number | "failed" | "timeout"> {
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
          let token: string | null | undefined = preparedToken;
          if (token === undefined) {
            try { token = await deps.resolveAccessToken(channelId); }
            catch { return "failed" as const; } // Nothing sent.
          }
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
          // B137_TRANSPORT_REFUSES_IN_FLIGHT: recheck after all awaits and serialization,
          // including when the owner reminder caller supplied a prepared token.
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

  async function pushWithToken(channelId: string, body: object, retryKey: string, preparedToken?: string): Promise<PushOutcome> {
    const status = await post(channelId, "push", body, retryKey, preparedToken);
    if (status === "failed") return { status: "failed" };
    if (typeof status === "number") {
      if (status >= 200 && status < 300) return { status: "accepted" };
      if (status === 409) return { status: "duplicateAccepted" };
      if ([400, 401, 403, 404].includes(status)) return { status: "failed" };
      if (status === 429 || (status >= 500 && status < 600)) return { status: "retryable" };
    }
    return { status: "timeout" };
  }

  // 2xx and push 409 settle the existing reservation (same retry key).
  // Explicit 400/401/403/404 rejections are safe for fallback. 429/5xx are
  // retryable non-acceptance; OPR releases its hold and retries the same key.
  // The shared B-033 dispatcher retains its existing unknown/retry policy.
  // Network errors, deadlines and other push statuses remain uncertain.
  // Reply has no retry key: 2xx accepts, uncertainty times out, others fail.
  return {
    push(req) {
      return pushWithToken(req.channelId, { to: req.to, messages: req.messages }, req.headers["X-Line-Retry-Key"]);
    },
    async preparePush(req) {
      const { channelId, to, messages } = req;
      const retryKey = req.headers["X-Line-Retry-Key"];
      if (!liveLineTransportReady(deps.env) || !channelId || !HEADER_SAFE.test(retryKey ?? "")) return { status: "suppressed" };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Credential resolution has its own bounded wait and cannot start HTTP.
        // Keep the checked token inside this one request's submit closure.
        const token = await Promise.race([
          deps.resolveAccessToken(channelId),
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
        ]);
        if (!liveLineTransportReady(deps.env)) return { status: "suppressed" };
        if (typeof token !== "string" || !HEADER_SAFE.test(token)) return { status: "pre_send_failure" };
        return { status: "ready", submit: () => pushWithToken(channelId, { to, messages }, retryKey, token) };
      } catch { return { status: liveLineTransportReady(deps.env) ? "pre_send_failure" : "suppressed" }; }
      finally { if (timer !== undefined) clearTimeout(timer); }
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
export function selectLineTransport(env: LineEnv = process.env, deps: Partial<Dependencies> & { errorLog?: "caller" } = {}): LineTransport {
  if (!liveLineTransportReady(env)) return createCapturedLineTransport({ mode: "failed" });
  return createLiveLineTransport({
    ...deps,
    env,
    fetchImpl: deps.fetchImpl ?? globalThis.fetch.bind(globalThis),
    resolveAccessToken: deps.resolveAccessToken ?? (channelId => resolveLineAccessToken(channelId, { env, errorLog: deps.errorLog })),
  });
}
