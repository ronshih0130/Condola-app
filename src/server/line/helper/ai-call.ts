import type { LineEnv } from "../config";
import { aiSpend, NANO_PER_INPUT_TOKEN, NANO_PER_OUTPUT_TOKEN, type AiPurpose, type AiResult, type AiSpend, type AiUsage } from "./ai-spend";

/** PLT-42 note of 2026-12-22: this model only, no other vendor and no other model when it fails. */
export const HELPER_AI_MODEL = "claude-haiku-5-5";
/** The Worker secret with the key. Without it nothing is sent and the approved buttons are used. */
export const HELPER_AI_KEY = "HELPER_ANTHROPIC_API_KEY";
export const MAX_OUTPUT_TOKENS = 2048;
const TRIES = 2, TRY_MS = 5_000;
/** A token is at least one byte, so the bytes of the request bound its input; this is for what the API adds itself. */
const ADDED_TOKENS = 1_500;

/** One question to the model: fixed rules, one message, an answer in a fixed form. */
export type AiRequest = {
  model: typeof HELPER_AI_MODEL; max_tokens: number; system: string;
  messages: { role: "user"; content: string }[];
  output_config: { effort: "low"; format: { type: "json_schema"; schema: Record<string, unknown> } };
};
/** The most one call can cost, in billionths of a US dollar. */
export const mostNano = (request: AiRequest) =>
  (new TextEncoder().encode(JSON.stringify(request)).length + ADDED_TOKENS) * NANO_PER_INPUT_TOKEN + request.max_tokens * NANO_PER_OUTPUT_TOKEN;

export type AiCall = { result: AiResult; ms: number; usage: AiUsage | null };
export type AiDeps = {
  env?: LineEnv; spend?: AiSpend; purpose?: AiPurpose; tryMs?: number;
  fetch?: typeof globalThis.fetch;
  /** Codes only: never the words, the answer or the key. */
  log?: (code: string) => void;
  onCall?: (call: AiCall) => void;
  /** Only for the made-up lists: what the model said before it was checked. */
  onAnswer?: (answer: unknown) => void;
};
export const aiKey = (env: LineEnv = process.env) => env[HELPER_AI_KEY]?.trim() || null;

/** One paid call. null = it may be tried once more. */
async function call(key: string, request: AiRequest, signal: AbortSignal, deps: AiDeps): Promise<{ answer: object } | "stop" | null> {
  const spend = deps.spend ?? aiSpend, log = deps.log ?? (code => { console.warn("helper_ai", code); });
  let id: string | null;
  try { id = await spend.reserve(deps.purpose ?? "group", mostNano(request)); } catch { log("no_counter"); return "stop"; }
  if (!id) { log("cap_or_closed"); return "stop"; }
  const begin = performance.now();
  let result: AiResult = "failed", usage: AiUsage | null = null, again = false, answer: unknown;
  try {
    // Loaded only when a call is really made, so nothing else in the app carries it.
    const { default: Anthropic, APIConnectionTimeoutError, APIConnectionError, APIError } = await import("@anthropic-ai/sdk");
    try {
      // The key and the address are given here, not by ANTHROPIC_API_KEY or ANTHROPIC_BASE_URL. The SDK would still add headers from
      // ANTHROPIC_CUSTOM_HEADERS; the Worker has no such setting.
      const client = new Anthropic({ apiKey: key, authToken: null, webhookKey: null, baseURL: "https://api.anthropic.com", maxRetries: 0,
        timeout: deps.tryMs ?? TRY_MS, logLevel: "off", openTelemetry: false, fetch: deps.fetch ?? ((url, init) => globalThis.fetch(url, init)) });
      const message = await client.messages.create(request, { signal });
      usage = { input: message.usage.input_tokens + (message.usage.cache_creation_input_tokens ?? 0) + (message.usage.cache_read_input_tokens ?? 0),
        output: message.usage.output_tokens };
      if (message.stop_reason === "refusal") result = "refused";
      else if (message.stop_reason !== "end_turn") result = "cut_short";
      else {
        result = "malformed";
        const body = message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
        answer = JSON.parse(body);
        if (answer && typeof answer === "object" && !Array.isArray(answer)) result = "ok";
      }
    } catch (error) {
      if (error instanceof APIConnectionTimeoutError) { result = "timeout"; again = true; }
      else if (error instanceof APIConnectionError) { result = "failed"; again = true; }
      else if (error instanceof APIError && error.status) { result = "http_error"; again = error.status === 429 || error.status >= 500; }
      else if (result !== "malformed") result = "failed";
    }
  } catch { result = "failed"; }
  const ms = Math.round(performance.now() - begin);
  try { await spend.settle(id, usage, ms, result); } catch { log("not_settled"); }
  deps.onCall?.({ result, ms, usage });
  if (result === "ok") { deps.onAnswer?.(answer); return { answer: answer as object }; }
  log(result);
  return again && !signal.aborted ? null : "stop";
}

/** The one way to the model: booked before, corrected after, at most two tries. Null = no answer, whatever the reason. */
export async function askModel(key: string, request: AiRequest, signal: AbortSignal, deps: AiDeps = {}): Promise<object | null> {
  for (let n = 0; n < TRIES && !signal.aborted; n++) {
    const done = await call(key, request, signal, deps);
    if (done === "stop") return null;
    if (done) return done.answer;
  }
  return null;
}
