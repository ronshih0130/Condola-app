import { ownerLeaseFilesUI3 } from "./esign/signer-ui";
import type { NextLease } from "./own39-next-lease";
import { paperContractAvailableFor, paperContractView3 } from "./paper-contract-v3";
import type { Session } from "./types";

/** OWN-39-AC2: 「下載已簽署的租約」. Both readers check again that this owner may read this lease, and so do the two file routes. */
export async function nextLeaseFiles(session: Session, next: NextLease): Promise<NonNullable<NextLease["files"]>> {
  if (next.state !== "signed") return [];
  const online = await ownerLeaseFilesUI3(session, { leaseId: next.leaseId });
  if (online?.completed && online.caseId && online.versionId) {
    return [{ href: `/api/esign/${online.caseId}/${online.versionId}?final=1&lease=${online.leaseId}`, name: null }];
  }
  if (!(await paperContractAvailableFor(session))) return [];
  const paper = await paperContractView3(session, next.leaseId).catch(() => null);
  return (paper?.contract?.files ?? paper?.legacy ?? []).map(file => ({ href: `/api/paper-contract/${next.leaseId}/${file.id}`, name: file.name }));
}
