import { cronAuthorized } from "../cron-auth";
import { HELPER_AI_MODEL, type AiCall, type AiDeps } from "../line/helper/ai-call";
import { NANO_PER_INPUT_TOKEN, NANO_PER_OUTPUT_TOKEN } from "../line/helper/ai-spend";
import { helperWindow } from "../line/helper/config";
import { ABILITIES } from "./abilities";
import { CHECK_LIST, CHECK_TODAY, judge, type Judged } from "./check-list";
import { createReader } from "./reader";
import { judgeOwner, OWNER_CHECK_LIST, OWNER_CHECK_PEOPLE, OWNER_CHECK_PLACES, OWNER_CHECK_TODAY, type OwnerJudged } from "../line/owner-group/check-list";
import { readOwnerWish } from "../line/owner-group/read";

const PART = 8, AT_ONCE = 4, READINGS = 3, WAIT_MS = 12_000;
type CheckDeps = AiDeps & { now?: Date };
/** One of the list's messages, read once. `reader` books it as a check and notes what the model said. */
type ReadOnce<C, R> = (one: C, reader: AiDeps & { purpose: "check" }, signal: AbortSignal) => Promise<R>;
/**
 * Reads a made-up list, each message three times, and nothing else. Staging and the test window only, with the cron secret, and
 * within the limit for checks that the database holds. It sends nothing to LINE and saves nothing. `&part=1` and on.
 */
export async function runCheck<C extends { id: number; text: string }, R extends object>(request: Request, deps: CheckDeps, list: readonly C[], show: (one: C) => object, once: ReadOnce<C, R>): Promise<Response> {
  const env = deps.env ?? process.env, secret = env.CRON_SECRET?.trim();
  if (!secret || !helperWindow(env, deps.now ?? new Date()) || !cronAuthorized(request.headers.get("x-cron-secret"), secret)) return new Response(null, { status: 404 });
  const part = Number(new URL(request.url).searchParams.get("part") ?? "1"), parts = Math.ceil(list.length / PART);
  if (!Number.isInteger(part) || part < 1 || part > parts) return new Response(null, { status: 400 });
  const cases = list.slice((part - 1) * PART, part * PART);
  const results = cases.map(one => ({ id: one.id, ...show(one), text: one.text, readings: [] as (R & { model: unknown; ms: number[]; usd: number })[] }));
  // Why something was unavailable: "cap_or_closed" is our limit, not the model.
  const codes = new Set<string>();
  const waiting = cases.flatMap((one, index) => Array.from({ length: READINGS }, () => ({ one, index })));
  const work = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const { one, index } = next, calls: AiCall[] = []; let model: unknown = null;
      const got = await once(one, { ...deps, env, purpose: "check", log: code => { codes.add(code); }, onCall: call => { calls.push(call); }, onAnswer: answer => { model = answer; } }, AbortSignal.timeout(WAIT_MS));
      const nano = calls.reduce((sum, { usage }) => sum + (usage ? usage.input * NANO_PER_INPUT_TOKEN + usage.output * NANO_PER_OUTPUT_TOKEN : 0), 0);
      results[index].readings.push({ ...got, model, ms: calls.map(call => call.ms), usd: nano / 1e9 });
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return Response.json({ model: HELPER_AI_MODEL, part, parts, codes: [...codes], results }, { headers: { "cache-control": "no-store" } });
}
/** The tenants' list: `?list=abilities`. */
export const runAbilityCheck = (request: Request, deps: CheckDeps = {}) =>
  runCheck(request, deps, CHECK_LIST, one => ({ kind: one.kind }), async (one, reader, signal): Promise<Judged & { status: string }> => {
    const got = await createReader(reader)({ text: one.text, abilities: ABILITIES.map(ability => ability.name), today: CHECK_TODAY, last: one.last, signal });
    return { ...judge(one, got), status: got.status };
  });
/** The list for groups of owners: `?list=owners`. */
export const runOwnerCheck = (request: Request, deps: CheckDeps = {}) =>
  runCheck(request, deps, OWNER_CHECK_LIST, one => ({ wish: one.wish, month: one.month, until: one.until, open: one.open, about: one.about, plain: one.plain }), async (one, reader, signal): Promise<OwnerJudged> =>
    judgeOwner(one, (await readOwnerWish({ text: one.text, today: OWNER_CHECK_TODAY, places: OWNER_CHECK_PLACES, people: OWNER_CHECK_PEOPLE, mayRead: async () => true, signal }, reader))?.heard ?? null));
