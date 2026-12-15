import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { NextResponse } from "next/server";
import { statementPdfForSession } from "@/server/pdf-download";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const headers = { "Cache-Control": "private, no-store" };
  if (!UUID.test(id)) return new NextResponse("Not found", { status: 404, headers });
  const session = await guardEffectiveSession(await getSession(), "stmt.view");
  const blocked = await requireCurrentConsent(session, "api");
  if (blocked) return blocked;
  const pins = new URL(_request.url).searchParams.getAll("version");
  if (pins.length > 1 || (pins.length === 1 && pins[0] !== "base" && !UUID.test(pins[0]))) {
    return new NextResponse(null, { status: 404, headers });
  }
  const doc = await statementPdfForSession(session, id, pins[0]).catch(() => undefined);
  if (doc === undefined) return new NextResponse(null, { status: 503, headers });
  if (!doc) return new NextResponse("Not found", { status: 404, headers });
  return NextResponse.json(doc, { headers });
}
