import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { clearTodaySnooze, saveTodaySnooze, type SnoozeResult } from "@/server/b077-today-snooze";
import { withFlagGate } from "@/server/flag-gate";
import { readCappedJson } from "@/server/read-capped-json";
import { readTodayTurns } from "@/server/today-v3";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const STATUS = { refused: 409, invalid: 422, forbidden: 403, failed: 503 } as const;

/**
 * B-077 / MGT-142 今天「稍後再說」 and 「現在放回來」: JSON `{ action: "save", key, choice }` or `{ action: "clear", key }`.
 * Consent → session → same origin → brand_v3 run in withFlagGate (brand_v3 OFF or a failed lookup is a 404 before any
 * permission, body, read or write). Then JSON only (415) and a 1 KiB body (413). saveTodaySnooze / clearTodaySnooze
 * apply guardEffectiveSession + dash.view, re-read the viewer's own 今天 and call the service-only gateways.
 * 409 = refused (a payment report waiting for the company, 待你回覆, or a row not in the viewer's 輪到你). Nothing is sent.
 */
export const POST = withFlagGate({
  flagKey: "brand_v3",
  flag: session => brandV3EnabledForOrg(session.orgId),
  tag: "b077_snooze_route",
  headers,
  sameOrigin: true,
}, async (request, session) => {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return new Response(null, { status: 415, headers });
  const body = await readCappedJson(request, 1024);
  if (!body.ok) return new Response(null, { status: body.status, headers });
  const action = (body.value as { action?: unknown } | null)?.action;
  let result: SnoozeResult;
  if (action === "save") result = await saveTodaySnooze(session, body.value, { turns: readTodayTurns });
  else if (action === "clear") result = await clearTodaySnooze(session, body.value);
  else return new Response(null, { status: 422, headers });
  if (result.ok) return Response.json(result.status === "saved" ? { status: "saved", until: result.until } : { status: "cleared" }, { headers });
  return new Response(null, { status: STATUS[result.reason], headers });
});
