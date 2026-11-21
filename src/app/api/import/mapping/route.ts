import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { GRID_LOOKUP_BODY_LIMIT, authorizeImportGrid, importGridEnabledForOrg, isHeaderSignature, rememberedImportMapping } from "@/server/b058-import-grid";
import { withFlagGate } from "@/server/flag-gate";
import { readCappedJson } from "@/server/read-capped-json";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

/**
 * B-058 / MGT-117-AC10: the remembered column mapping for an exact header signature, JSON `{ headerSignature }` →
 * `{ mapping }` (a field per column, or null). Guarded like POST /api/import plus the flag: consent, session,
 * same origin, brand_v3, ai_import_grid (OFF or a failed lookup = 404 before the body; brand_v3 first, so
 * ai_import_grid is read only while brand_v3 is ON), then props.edit (403; admin and manager, MGT-117-AC12), the
 * JSON content type (415) and the capped body (413/400). Read only, RLS-scoped; nothing is written or sent.
 */
export const POST = withFlagGate({
  flagKey: "ai_import_grid",
  flag: async session => await brandV3EnabledForOrg(session.orgId) && await importGridEnabledForOrg(session.orgId),
  tag: "b058_import_mapping_route",
  headers,
  sameOrigin: true,
}, async (request, session) => {
  const authorized = await authorizeImportGrid(session);
  if (!authorized) return new Response(null, { status: 403, headers });
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return new Response(null, { status: 415, headers });
  const body = await readCappedJson(request, GRID_LOOKUP_BODY_LIMIT);
  if (!body.ok) return new Response(null, { status: body.status, headers });
  const signature = body.value && typeof body.value === "object" ? (body.value as { headerSignature?: unknown }).headerSignature : undefined;
  if (!isHeaderSignature(signature)) return new Response(null, { status: 400, headers });
  const mapping = await rememberedImportMapping(authorized, signature);
  return Response.json({ mapping }, { headers });
});
