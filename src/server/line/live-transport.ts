import { readLineConfig, type LineEnv } from "./config";
import { LINE_TRANSPORT_TIMEOUT_MS } from "./quota";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "./secrets";
import { createCapturedLineTransport, type LineAnswer, type LineTransport, type PushOutcome } from "./transport";
import { lineSwitchOn } from "../tx-settings";

/** LINE's two documented texts for a 429 that is about the whole account. Any other text counts as being about the person. */
const ACCOUNT_LIMITS: Readonly<Record<string, LineAnswer>> = {
  "You have reached your monthly limit.": "line_month",
  "The API rate limit has been exceeded. Try again later.": "line_rate",
};
/** Told when the request leaves and when LINE's answer is there. */
type Watch = { sent(): void; answered(response: Response): Promise<void> };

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

  async function post(channelId: string, endpoint: "push" | "reply", body: object, retryKey?: string, preparedToken?: string, watch?: Watch): Promise<number | "failed" | "timeout"> {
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
          watch?.sent();
          const response = await deps.fetchImpl(`https://api.line.me/v2/bot/message/${endpoint}`, init);
          await watch?.answered(response);
          // Never log or return the provider's response body, and don't read it, except for a 429 in ask().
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
    async ask(req) {
      const closed = (): LineAnswer => lineSwitchOn(deps.env) ? "settings" : "switch";
      let sent = false, status: number | undefined, limit: LineAnswer = "line_person";
      const result = await post(req.channelId, "push", { to: req.to, messages: req.messages }, req.headers["X-Line-Retry-Key"], undefined, {
        sent() { sent = true; },
        async answered(response) {
          // Kept outside: if reading the text takes too long, LINE's 429 itself still counts.
          status = response.status;
          if (status !== 429) return;
          try {
            const body: unknown = JSON.parse(await response.text());
            const message = typeof body === "object" && body && "message" in body ? body.message : null;
            if (typeof message === "string" && Object.hasOwn(ACCOUNT_LIMITS, message)) limit = ACCOUNT_LIMITS[message];
          } catch { /* About the person. */ }
        },
      });
      // Nothing left the server: a closed switch, no channel, no usable token, or no token in time.
      if (!sent) return result === "failed" || result === "timeout" ? closed() : "unclear";
      if (status === undefined) return "unclear";
      if ((status >= 200 && status < 300) || status === 409) return "accepted";
      if (status === 429) return limit;
      return status >= 400 && status < 500 ? "refused" : "unclear";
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
export function selectLineTransport(env: LineEnv = process.env, deps: Partial<Dependencies> = {}): LineTransport {
  if (!liveLineTransportReady(env)) return createCapturedLineTransport({ mode: "failed" });
  return createLiveLineTransport({
    ...deps,
    env,
    fetchImpl: deps.fetchImpl ?? globalThis.fetch.bind(globalThis),
    resolveAccessToken: deps.resolveAccessToken ?? (channelId => resolveLineAccessToken(channelId, { env })),
  });
}
