import { withFlagGate } from "@/server/flag-gate";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { canGlobalSearch, globalSearch } from "@/server/b074-global-search";
import { FlowError } from "@/server/errors";
import { readCappedJson } from "@/server/read-capped-json";
import { parseSearchInput } from "@/lib/global-search";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

// POST keeps typed names/phone numbers out of URLs. No mutation or audit.
export const POST = withFlagGate({
  flagKey: "brand_v3", flag: session => brandV3EnabledForOrg(session.orgId), tag: "b074_global_search", sameOrigin: true,
}, async (request, session) => {
  if (!canGlobalSearch(session)) return new Response(null, { status: 403, headers });
  const body = await readCappedJson(request, 2048);
  if (!body.ok) return new Response(null, { status: body.status, headers });
  const input = parseSearchInput(body.value);
  if (!input) return new Response(null, { status: 400, headers });
  try {
    return Response.json(await globalSearch(session, input), { headers });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return new Response(null, { status: 403, headers });
    throw error;
  }
});
