import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { createPhotoRepair, photoRepairAllowed, photoRepairEnabledForOrg } from "@/server/b074-photo-repair";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { withFlagGate } from "@/server/flag-gate";
import { readCappedJson } from "@/server/read-capped-json";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const BODY_LIMIT = 4 * 1024;

/**
 * B-074 slice A3 (MGT-143-AC3, R6-PHOTO): create a repair from the phone 「拍照建立報修」 form, JSON
 * `{ requestId, unitId, description }`. Consent → session (401) → same origin (403) → brand_v3 → photo_repair_v1 run in
 * withFlagGate: either flag OFF, or a failed lookup, is a 404 before permission or the body. Then tickets.update and
 * ticket photos (403), content type (415) and the capped body (400/413). The writer is the unchanged staff createTicket
 * path with a request receipt (one repair per request id); vacant / several active leases → 409. Nothing is sent.
 */
export const POST = withFlagGate({
  flagKey: "photo_repair_v1",
  flag: async session => await brandV3EnabledForOrg(session.orgId) && await photoRepairEnabledForOrg(session.orgId),
  tag: "b074_photo_repair_route",
  headers,
  sameOrigin: true,
}, async (request, signedIn) => {
  const session = await guardEffectiveSession(signedIn, "tickets.update").catch(() => null);
  if (!session || !photoRepairAllowed(session)) return Response.json({ ok: false, error: "errors.forbidden" }, { status: 403, headers });
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return new Response(null, { status: 415, headers });
  const body = await readCappedJson(request, BODY_LIMIT);
  if (!body.ok) return Response.json({ ok: false, error: "errors.invalid" }, { status: body.status, headers });
  const result = await createPhotoRepair(session, body.value);
  if (result.ok) return Response.json(result, { headers });
  const status = result.error === "errors.forbidden" ? 403 : result.error === "errors.notFound" ? 404
    : result.error === "vacant" || result.error === "multiple" ? 409 : result.error === "errors.invalid" ? 400 : 500;
  return Response.json(result, { status, headers });
});
