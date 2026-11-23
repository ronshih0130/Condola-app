import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { withFlagGate } from "@/server/flag-gate";
import { discardTenantHandoverUpload } from "@/server/handover";
import { readCappedJson } from "@/server/read-capped-json";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" };

/**
 * B-114 (TEN-58, Codex code r2): the v3 tenant's leave-page / cancel cleanup. JSON `{ intentId }`; same-origin only.
 * Consent → session → origin → brand_v3 run in withFlagGate before the body (brandV3EnabledForOrg never rejects).
 * A route rather than a server action so the browser can send it with `keepalive` while the page unloads.
 * discardTenantHandoverUpload only discards an intent this session prepared; anything else is 404 with nothing changed.
 */
export const POST = withFlagGate<{ params: Promise<{ leaseId: string }> }>({
  flagKey: "brand_v3",
  flag: session => brandV3EnabledForOrg(session.orgId),
  tag: "b114_tenant_handover_discard",
  headers,
  sameOrigin: true,
}, async (request, session, ctx) => {
  const admitted = await guardEffectiveSession(session, "leases.edit");
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return new Response(null, { status: 415, headers });
  const body = await readCappedJson(request);
  if (!body.ok) return new Response(null, { status: body.status, headers });
  const intentId = (body.value as { intentId?: unknown } | null)?.intentId;
  if (typeof intentId !== "string") return new Response(null, { status: 404, headers });
  const { leaseId } = await ctx.params;
  try { await discardTenantHandoverUpload(admitted, leaseId, intentId); }
  catch { return new Response(null, { status: 404, headers }); }
  return Response.json({ ok: true }, { headers });
});
