import { removeVendorPhoto } from "@/server/b097-vendor-photos";
import { FlowError } from "@/server/errors";
import { readCapped } from "@/server/http-body";
import { isUuid } from "@/server/repair-rules";
import { vendorTokenAcceptable } from "@/server/vendor-repair-rules";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

/** VEN-29-AC4a 「移除」: the vendor's own photo of the finished work, before a report has sent it. In-app only. */
export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return new Response(null, { status: 403, headers });
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return new Response(null, { status: 415, headers });
  }
  const body = await readCapped(request, 4096);
  if (body === null) return new Response(null, { status: 413, headers });
  let fields: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(body);
    if (value && typeof value === "object" && !Array.isArray(value)) fields = value as Record<string, unknown>;
  } catch { /* refused below */ }
  const { token, photoId } = fields;
  if (typeof token !== "string" || !vendorTokenAcceptable(token) || typeof photoId !== "string" || !isUuid(photoId)) {
    return Response.json({ status: "rejected_invalid" }, { status: 400, headers });
  }
  try {
    const status = await removeVendorPhoto(token, photoId);
    return Response.json({ status }, { status: status === "removed" ? 200 : 409, headers });
  } catch (error) {
    if (error instanceof FlowError) return new Response(null, { status: 404, headers });
    const code = (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
    if (code === "55P03" || code === "57014" || code === "40001" || code === "40P01") return Response.json({ status: "busy" }, { status: 503, headers });
    throw error;
  }
}
