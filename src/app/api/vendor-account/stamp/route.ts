import { SESSION_COOKIE } from "@/server/auth";
import { ORG_COOKIE } from "@/server/org-scope";
import { cookieFrom, vendorWorkbenchAccess } from "@/server/vendor-workbench";
import { vendorStampView, saveVendorStamp } from "@/server/b065-stamp";
import { generateVendorStamp, StampGenerationError } from "@/server/b065-stamp-generator";
import { generateAccountStamp, parseAccountStampRequest } from "@/server/b065-account-stamp";
import { readCapped } from "@/server/http-body";
import { FlowError } from "@/server/errors";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };
const empty = (status: number) => new Response(null, { status, headers });
const denied = (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden";

/** Account generation only. Existing workbench + P1 admission before reading the input; P1 re-admits on every save. */
export async function POST(request: Request) {
  const credential = cookieFrom(request, SESSION_COOKIE);
  const org = cookieFrom(request, ORG_COOKIE);
  if (!credential) return empty(404);
  const admit = async () => {
    const access = await vendorWorkbenchAccess(credential, org);
    if (access.state !== "on") return null;
    // P1 SQL app.b065_stamp_account (20261118110000_b065_stamp.sql) requires the latest issuer type to be exempt_business (42501 otherwise).
    return { orgId: access.scope.orgId, view: await vendorStampView(credential, access.scope.orgId) };
  };
  let admitted;
  try { admitted = await admit(); } catch { return empty(404); }
  if (!admitted) return empty(404);
  if (request.headers.get("origin") !== new URL(request.url).origin) return empty(403);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return empty(415);
  let requestId: string | null;
  try {
    const text = await readCapped(request, 256);
    if (text === null) return empty(413);
    requestId = parseAccountStampRequest(JSON.parse(text));
  } catch { requestId = null; }
  if (!requestId) return empty(400);
  const result = await generateAccountStamp(admitted, requestId, {
    admit, generate: generateVendorStamp,
    save: (orgId, input) => saveVendorStamp(credential, orgId, input),
    denied, invalidGeneration: error => error instanceof StampGenerationError && error.code !== "stamp_font_unavailable",
  });
  return result.status ? Response.json({ status: result.status }, { status: result.http, headers }) : empty(result.http);
}
