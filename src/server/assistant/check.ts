import { cronAuthorized } from "../cron-auth";
import { HELPER_AI_MODEL, type AiCall, type AiDeps } from "../line/helper/ai-call";
import { NANO_PER_INPUT_TOKEN, NANO_PER_OUTPUT_TOKEN } from "../line/helper/ai-spend";
import { helperWindow } from "../line/helper/config";
import { ABILITIES } from "./abilities";
import { CHECK_LIST, CHECK_TODAY, judge, type Judged } from "./check-list";
import { createReader } from "./reader";

const PART = 8, AT_ONCE = 4, READINGS = 3, WAIT_MS = 12_000;
/**
 * Reads the assistant's made-up list, each message three times, and nothing else. Staging and the test window only, with the cron secret, and
 * within the limit for checks that the database holds. It sends nothing to LINE and saves nothing. `?list=abilities&part=1` and on.
 */
export async function runAbilityCheck(request: Request, deps: AiDeps & { now?: Date } = {}): Promise<Response> {
  const env = deps.env ?? process.env, secret = env.CRON_SECRET?.trim();
  if (!secret || !helperWindow(env, deps.now ?? new Date()) || !cronAuthorized(request.headers.get("x-cron-secret"), secret)) return new Response(null, { status: 404 });
  const part = Number(new URL(request.url).searchParams.get("part") ?? "1"), parts = Math.ceil(CHECK_LIST.length / PART);
  if (!Number.isInteger(part) || part < 1 || part > parts) return new Response(null, { status: 400 });
  const cases = CHECK_LIST.slice((part - 1) * PART, part * PART);
  const results = cases.map(one => ({ id: one.id, kind: one.kind, text: one.text, readings: [] as (Judged & { status: string; model: unknown; ms: number[]; usd: number })[] }));
  // Why something was unavailable: "cap_or_closed" is our limit, not the model.
  const codes = new Set<string>();
  const waiting = cases.flatMap((one, index) => Array.from({ length: READINGS }, () => ({ one, index })));
  const work = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const { one, index } = next, calls: AiCall[] = []; let model: unknown = null;
      const read = createReader({ ...deps, env, purpose: "check", log: code => { codes.add(code); }, onCall: call => { calls.push(call); }, onAnswer: answer => { model = answer; } });
      const got = await read({ text: one.text, abilities: ABILITIES.map(ability => ability.name), today: CHECK_TODAY, last: one.last, signal: AbortSignal.timeout(WAIT_MS) });
      const nano = calls.reduce((sum, { usage }) => sum + (usage ? usage.input * NANO_PER_INPUT_TOKEN + usage.output * NANO_PER_OUTPUT_TOKEN : 0), 0);
      results[index].readings.push({ ...judge(one, got), status: got.status, model, ms: calls.map(call => call.ms), usd: nano / 1e9 });
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return Response.json({ model: HELPER_AI_MODEL, part, parts, codes: [...codes], results }, { headers: { "cache-control": "no-store" } });
}
