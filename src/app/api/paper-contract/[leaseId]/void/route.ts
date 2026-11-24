import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { paperContractAvailableFor, voidPaperContract3 } from "@/server/paper-contract-v3";
import { readCappedJson } from "@/server/read-capped-json";
import { sameOriginMutation } from "@/server/request-origin";
import { getSession } from "@/server/session";

// MGT-158-AC25: consent → effective session → admission, before every input read. Codes only; R22 UI is separate.
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
export async function POST(request: Request, context: { params: Promise<{ leaseId: string }> }) {
  const blocked = await requireCurrentConsent(undefined, "api");
  if (blocked) return blocked;
  const session = await guardEffectiveSession(await getSession(), "leases.edit").catch(() => null);
  if (!session || !(await paperContractAvailableFor(session))) return new Response(null, { status: 404, headers });
  if (!sameOriginMutation(request)) return new Response(null, { status: 403, headers });
  const { leaseId } = await context.params;
  // 2000 astral code points can use 24 KB as JSON surrogate escapes; preserve valid escaped input too.
  const body = await readCappedJson(request, 32 * 1024);
  if (!body.ok) return new Response(null, { status: body.status, headers });
  const v = body.value as Record<string, unknown> | null;
  if (!v || typeof v.requestId !== "string" || typeof v.contractId !== "string" || typeof v.reason !== "string") {
    return Response.json({ ok: false, reason: "invalid" }, { status: 409, headers });
  }
  const result = await voidPaperContract3(session, { leaseId, requestId: v.requestId, contractId: v.contractId, reason: v.reason });
  return Response.json(result, { status: result.ok ? 200 : 409, headers });
}
