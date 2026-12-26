import { signerFileUI3 } from "./esign/signer-ui";
import { logServerError } from "./errors";
import { paperContractEnabled, paperContractRead3, type PaperContractView } from "./paper-contract-v3";
import type { Session } from "./types";

export type PastLeaseContract = { state: "ready"; online: { caseId: string; versionId: string } | null; paper: PaperContractView | null } | { state: "none" | "failed" };

/**
 * Brand 4.0: the contract of a lease that has ended, for the tenant who signed it (Dev and CoS, 2026-12-26). Nothing new is opened: both reads
 * are those of 我的租約, and each decides again who may read, as do the two download addresses. A lease is signed online or on paper, never both.
 * "none" also covers a contract whose file was deleted after its retention: no link, and no error.
 */
export async function pastLeaseContract(session: Session, leaseId: string): Promise<PastLeaseContract> {
  if (session.kind !== "tenant") return { state: "none" };
  try {
    const online = await signerFileUI3(session, leaseId);
    if (online.state === "ready") return { state: "ready", online: { caseId: online.caseId, versionId: online.versionId }, paper: null };
    // The company's switch is asked by the database function itself, so a switch that can't be read is a failed read here.
    const paper = paperContractEnabled() ? await paperContractRead3(session, leaseId) : { state: "none" as const };
    if (paper.state === "ready" && paper.view.contract) return { state: "ready", online: null, paper: paper.view };
    return { state: online.state === "failed" || paper.state === "failed" ? "failed" : "none" };
  } catch (error) { logServerError("past_lease_contract", error); return { state: "failed" }; }
}
