import { ownerLeaseFilesUI3 } from "@/server/esign/signer-ui";
import { esignFlowV3 } from "@/server/esign/v3";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { notFound } from "next/navigation";
import { requireCurrentConsent } from "@/server/consent-gate";
import { getSession } from "@/server/session";
import { esignAvailableFor, esignEnabled } from "@/server/esign/access";
import { esignFlow } from "@/server/esign/flow";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ caseId: string; versionId: string }> }) {
  const denied = await requireCurrentConsent(undefined, "api");
  if (denied) return denied;
  if (!esignEnabled()) notFound();
  const session = await guardEffectiveSession(await getSession(), "leases.edit");
  if (!(await esignAvailableFor(session))) notFound();
  const { caseId, versionId } = await context.params;
  const url = new URL(request.url);
  try {
    const page = url.searchParams.has("page") ? Number(url.searchParams.get("page")) : undefined;
    // OWN-37-AC2: current owners may read the completed company/tenant PDF through S3a's existing reader.
    const final = url.searchParams.get("final") === "1";
    const ownerLease = url.searchParams.get("lease");
    const ownerFile = final && ownerLease && session.kind === "owner"
      ? await ownerLeaseFilesUI3(session, { leaseId: ownerLease }) : null;
    const result = ownerFile?.completed && ownerFile.caseId === caseId && ownerFile.versionId === versionId
      ? await esignFlowV3.ownerFinalPdf(session, ownerFile.leaseId, caseId, versionId)
      : await esignFlow.pdf(session, caseId, versionId, final, page);
    return new Response(new Uint8Array(result.bytes).buffer, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": 'inline; filename="contract.pdf"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Document-SHA256": result.digest,
      },
    });
  } catch {
    return new Response(null, { status: 404, headers: { "Cache-Control": "private, no-store" } });
  }
}
