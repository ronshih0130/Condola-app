import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { paperContractAvailableFor, paperVoidHistory3 } from "@/server/paper-contract-v3";
import { getSession } from "@/server/session";

// MGT-158-AC25 / TEN-60-AC9: staff-only history; input is untouched when admission is OFF or fails.
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const notFound = () => new Response(null, { status: 404, headers });
export async function GET(request: Request, context: { params: Promise<{ leaseId: string }> }) {
  const blocked = await requireCurrentConsent(undefined, "api");
  if (blocked) return blocked;
  const session = await guardEffectiveSession(await getSession(), "leases.edit").catch(() => null);
  if (!session || !(await paperContractAvailableFor(session))) return notFound();
  const { leaseId } = await context.params;
  const search = new URL(request.url).searchParams;
  const at = search.get("beforeAt"), id = search.get("beforeId");
  if ((at === null) !== (id === null)) return notFound();
  const history = await paperVoidHistory3(session, leaseId, {
    limit: search.has("limit") ? Number(search.get("limit")) : undefined,
    cursor: at !== null && id !== null ? { voidedAt: at, contractId: id } : null,
  });
  return history ? Response.json(history, { headers }) : notFound();
}
