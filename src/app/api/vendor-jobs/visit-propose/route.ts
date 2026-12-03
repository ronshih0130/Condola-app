import { parseProposeInput, proposeVendorVisit } from "@/server/b095-vendor-visit";
import { readCapped } from "@/server/http-body";
import { FlowError } from "@/server/errors";
import { vendorTokenAcceptable } from "@/server/vendor-repair-rules";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

/** B095 S2, in-app proposal only. The S1 gateway rechecks the case, current
 * vendor, feature gates, request identity and work permission in its transaction. */
export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return new Response(null, { status: 403, headers });
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return new Response(null, { status: 415, headers });
  let token: string;
  let input: NonNullable<ReturnType<typeof parseProposeInput>>;
  try {
    const body = await readCapped(request,8000);
    if(body===null)return new Response(null,{status:413,headers});
    const raw: unknown = JSON.parse(body);
    const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string,unknown> : {};
    const parsed = parseProposeInput(raw);
    if (typeof value.token !== "string" || !vendorTokenAcceptable(value.token) || !parsed)
      return Response.json({ status: "rejected_invalid" }, { status: 400, headers });
    token = value.token;
    input = parsed;
  } catch {
    return Response.json({ status: "rejected_invalid" }, { status: 400, headers });
  }
  try {
    const result = await proposeVendorVisit(token,input);
    const status = result.status === "recorded" ? 200 : result.status === "busy" ? 503
      : result.status === "rejected_conflict" || result.status === "rejected_state" || result.status === "rejected_closed" ? 409 : 400;
    return Response.json(result,{status,headers});
  } catch (error) {
    if (error instanceof FlowError) return new Response(null,{status:404,headers});
    return Response.json({ status:"unavailable" },{status:503,headers});
  }
}
