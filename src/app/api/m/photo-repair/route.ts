import { NextResponse } from "next/server";
import { createPhotoRepair, photoRepairEnabledForOrg } from "@/server/b074-photo-repair";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { readSession } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * B-074 slice A3 (MGT-143-AC3, R6-PHOTO): create a repair from the phone 「拍照建立報修」 form.
 * brand_v3 AND photo_repair_v1 OFF, or a failed lookup, is a 404 before the body is read. The writer is the unchanged
 * staff createTicket path with a request receipt (one repair per request id). Nothing is sent outside the app.
 */
export async function POST(request: Request) {
  const session = await guardEffectiveSession(await readSession(), "tickets.update").catch(() => null);
  if (!session) return NextResponse.json({ ok: false, error: "errors.forbidden" }, { status: 401 });
  if (!(await brandV3EnabledForOrg(session.orgId).catch(() => false)) || !(await photoRepairEnabledForOrg(session.orgId))) return NextResponse.json({ ok: false, error: "errors.notFound" }, { status: 404 });
  const blocked = await requireCurrentConsent(session, "api");
  if (blocked) return blocked;
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ ok: false, error: "errors.invalid" }, { status: 400 }); }
  const result = await createPhotoRepair(session, body);
  if (result.ok) return NextResponse.json(result);
  const status = result.error === "errors.forbidden" ? 403 : result.error === "errors.notFound" ? 404
    : result.error === "vacant" || result.error === "multiple" ? 409 : result.error === "errors.invalid" ? 400 : 500;
  return NextResponse.json(result, { status });
}
