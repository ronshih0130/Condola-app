/** B001-S3 signer UI read wiring only. No actions, sends, binding or state changes. */
import { brandV3EnabledForOrg } from "../brand-v3";
import type { Session } from "../types";
import { EsignDenied, EsignUnavailable, esignAvailableFor, esignEnabled } from "./access";
import { esignFlowV3 } from "./v3";

type Reads = Pick<typeof esignFlowV3, "signerLeaseVersion" | "signerView" | "tasks">;
export type SignerReadDeps = {
  enabled: () => boolean; brand: (id: string) => Promise<boolean>;
  available: (session: Session) => Promise<boolean>; flow: Reads;
};
const defaults: SignerReadDeps = { enabled: esignEnabled, brand: brandV3EnabledForOrg, available: esignAvailableFor, flow: esignFlowV3 };
async function admitted(session: Session, deps: SignerReadDeps) {
  if (session.kind !== "tenant" && session.kind !== "owner") return false;
  if (!deps.enabled()) return false;
  try { return await deps.brand(session.orgId) && await deps.available(session); }
  catch { return false; }
}
export async function signerLeaseUI3(session: Session, leaseId: string, deps = defaults) {
  if (!(await admitted(session, deps))) return null;
  try {
    const version = await deps.flow.signerLeaseVersion(session, leaseId);
    return version ? await deps.flow.signerView(session, version.caseId, version.versionId) : null;
  } catch (error) {
    if (error instanceof EsignUnavailable || error instanceof EsignDenied) return null;
    throw error;
  }
}
export async function signerTasksUI3(session: Session, leaseId?: string, deps = defaults) {
  if (!(await admitted(session, deps))) return [];
  try {
    const tasks = await deps.flow.tasks(session);
    const views = [];
    for (const task of tasks) {
      if (leaseId && task.leaseId !== leaseId) continue;
      views.push(await deps.flow.signerView(session, task.caseId, task.versionId));
    }
    // Re-check state after the task read: a completed/halted/expired signing no longer needs a home card.
    return views.filter(v => !v.expired && !v.halted && v.versionStatus !== "voided" && v.status !== "completed");
  } catch (error) {
    if (error instanceof EsignUnavailable || error instanceof EsignDenied) return [];
    throw error;
  }
}

export async function ownerLeaseFilesUI3(session: Session, target: Parameters<typeof esignFlowV3.ownerLeaseFiles>[1]) {
  if (!(await admitted(session, defaults)) || session.kind !== "owner") return null;
  return esignFlowV3.ownerLeaseFiles(session, target);
}
