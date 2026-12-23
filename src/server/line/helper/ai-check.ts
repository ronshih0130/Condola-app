import { cronAuthorized } from "../../cron-auth";
import type { LineEnv } from "../config";
import { AI_CHECK_LIST, judge, nextStep } from "./ai-check-list";
import { createAiExtract, HELPER_AI_MODEL, type AiCall, type AiDeps } from "./ai-extract";
import { NANO_PER_INPUT_TOKEN, NANO_PER_OUTPUT_TOKEN } from "./ai-spend";
import { helperWindow } from "./config";
import { NO_FIELDS } from "./extract";
import { EXTRACT_WAIT_MS } from "./report";

const PART = 12, AT_ONCE = 4;
/**
 * PLT-42 check 6: runs the fixed made-up list, and nothing else, through the same reader, key and US$1 cap as the group.
 * Staging and the test window only, with the cron secret; it sends nothing to LINE. `?part=1` to 6, at most twelve messages each.
 */
export async function runAiCheck(request: Request, deps: AiDeps & { now?: Date } = {}): Promise<Response> {
  const env: LineEnv = deps.env ?? process.env, secret = env.CRON_SECRET?.trim();
  if (!secret || !helperWindow(env, deps.now ?? new Date()) || !cronAuthorized(request.headers.get("x-cron-secret"), secret))
    return new Response(null, { status: 404 });
  const part = Number(new URL(request.url).searchParams.get("part") ?? "1"), parts = Math.ceil(AI_CHECK_LIST.length / PART);
  if (!Number.isInteger(part) || part < 1 || part > parts) return new Response(null, { status: 400 });
  const waiting = AI_CHECK_LIST.slice((part - 1) * PART, part * PART), results: Record<string, unknown>[] = [];
  const work = async () => {
    for (let one = waiting.shift(); one; one = waiting.shift()) {
      const calls: AiCall[] = []; let answer: unknown = null;
      const read = createAiExtract({ ...deps, env, purpose: "check", onCall: call => { calls.push(call); }, onAnswer: value => { answer = value; } });
      const got = await read(one.text, { question: one.question, known: NO_FIELDS, signal: AbortSignal.timeout(EXTRACT_WAIT_MS) });
      const nano = calls.reduce((sum, { usage }) => sum + (usage ? usage.input * NANO_PER_INPUT_TOKEN + usage.output * NANO_PER_OUTPUT_TOKEN : 0), 0);
      results.push({ id: one.id, question: one.question, text: one.text, status: got.status, fields: got.status === "ok" ? got.fields : null, model: answer,
        broken: got.status === "unavailable" ? null : got.broken ?? null, quiet: one.quiet ?? false, next: nextStep(one.question, got, one.text), ...judge(one, got), calls, usd: nano / 1e9 });
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  results.sort((a, b) => Number(a.id) - Number(b.id));
  return Response.json({ model: HELPER_AI_MODEL, part, parts, results }, { headers: { "cache-control": "no-store" } });
}
