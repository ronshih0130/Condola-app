import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { paperContractAvailableFor, paperContractFile3 } from "@/server/paper-contract-v3";
import { getSession } from "@/server/session";

// B001-S3b download (MGT-158-AC5, TEN-60-AC4, OWN-37-AC2): one 3.0 paper file or one legacy B-004 row of the lease, for
// staff (admin / manager with leases.edit), the lease's primary / co-tenant, or a current owner; the persona and party
// are DB facts (app.b001s3b_paper_file). Order: consent → session → effective session → paper admission (OFF or a
// failed lookup → 404) → reader. Every denial is an empty 404.
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

function disposition(name: string) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export async function GET(_request: Request, context: { params: Promise<{ leaseId: string; fileId: string }> }) {
  const blocked = await requireCurrentConsent(undefined, "api");
  if (blocked) return blocked;
  const session = await guardEffectiveSession(await getSession(), "leases.edit").catch(() => null);
  if (!session || !(await paperContractAvailableFor(session))) return new Response(null, { status: 404, headers });
  const { leaseId, fileId } = await context.params;
  const file = await paperContractFile3(session, leaseId, fileId);
  if (!file) return new Response(null, { status: 404, headers });
  return new Response(new Uint8Array(file.bytes), {
    headers: { ...headers, "Content-Type": file.mime, "Content-Disposition": disposition(file.name) },
  });
}
