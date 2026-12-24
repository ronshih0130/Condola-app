import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { openSettlementEvidence } from "@/server/deposit-settlement-evidence";
import { FlowError } from "@/server/errors";
import { withFlagGate } from "@/server/flag-gate";
import { sqlDenied } from "@/server/read-retry";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" };
/** TEN-48-AC1 / OWN-22-AC2: one file of a sent version. The gateway checks the lease, the version and the line before and after the read. */
export const GET = withFlagGate({ flagKey: "brand_v3", flag: s => brandV3EnabledForOrg(s.orgId), tag: "sent_settlement_file" }, async (request, session) => {
  const missing = () => new Response("Not found", { status: 404, headers });
  if (session.kind !== "tenant" && session.kind !== "owner") return missing();
  const q = new URL(request.url).searchParams, id = (key: string) => q.get(key) ?? "";
  try {
    const file = await openSettlementEvidence(session, { leaseId: id("leaseId"), settlementId: id("settlementId"), lineId: id("lineId"), evidenceId: id("evidenceId"), versionNo: Number(q.get("versionNo")) });
    return file ? new Response(new Uint8Array(file.bytes), { headers: { ...headers, "Content-Type": file.mime, "Content-Disposition": "inline" } }) : missing();
  } catch (error) {
    if (sqlDenied(error) || (error instanceof FlowError && error.key !== "errors.photoStorage")) return missing();
    throw error;
  }
});
