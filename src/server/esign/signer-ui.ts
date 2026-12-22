import { headers } from "next/headers";
import { logServerError } from "../errors";
import { signerCanAct3, signerHasFrame3, signerState3 } from "../../lib/esign-signer-v3";
/** B001-S3 signer UI read wiring only. No actions, sends, binding or state changes. */
import { brandV3ReadForOrg } from "../brand-v3";
import type { Session } from "../types";
import { esignAvailableFor, esignEnabled } from "./access";
import { esignFlowV3 } from "./v3";

type Reads = Pick<typeof esignFlowV3, "signerLeaseVersion" | "signerView" | "tasks">;
export type SignerReadDeps = {
  enabled: () => boolean; brand: (id: string) => Promise<boolean>;
  available: (session: Session) => Promise<boolean>; flow: Reads; link?: () => Promise<string | null>;
};
const defaults: SignerReadDeps = { enabled: esignEnabled, brand: brandV3ReadForOrg, available: esignAvailableFor, flow: esignFlowV3,
  link: async () => (await headers()).get("x-esign-link") };
async function admitted(session: Session, deps: SignerReadDeps) {
  if (session.kind !== "tenant" && session.kind !== "owner") return false;
  if (!deps.enabled()) return false;
  try { return await deps.brand(session.orgId) && await deps.available(session); }
  catch (error) { logServerError("esign.signer.admission", error); return false; }
}
/** Shared contracts destination: admission only, before reading request input or lease data. */
export async function signerAvailableFor3(session: Session, deps = defaults) {
  return admitted(session, deps);
}
async function signerLeaseRead3(session: Session, leaseId: string, deps = defaults) {
  if (!(await admitted(session, deps))) return null;
  try {
    const version = await deps.flow.signerLeaseVersion(session, leaseId, await deps.link?.());
    if (version?.voidedCompany) return { company: version.voidedCompany, cancelled: false, versionStatus: "voided" } as const;
    if (version?.cancelledCompany) return { company: version.cancelledCompany, cancelled: true, versionStatus: "voided" } as const;
    return version ? await deps.flow.signerView(session, version.caseId, version.versionId) : null;
  } catch (error) { logServerError("esign.signer.optional-read", error); return null; }
}
export async function signerTasksUI3(session: Session, leaseId?: string, deps = defaults) {
  if (!(await admitted(session, deps))) return [];
  try {
    // TEN-62: on the selected lease, a previous signature may still need a photo upload.
    const tasks = await deps.flow.tasks(session, leaseId);
    const views = [];
    for (const task of tasks) {
      if (leaseId && task.leaseId !== leaseId) continue;
      const latest = await deps.flow.signerLeaseVersion(session, task.leaseId);
      if (latest?.versionId !== task.versionId || latest.caseId !== task.caseId) continue;
      views.push(await deps.flow.signerView(session, task.caseId, task.versionId));
    }
    // Re-check state after the task read: a completed/halted/expired signing no longer needs a home card.
    return views.filter(view => signerCanAct3(view) || (leaseId && session.kind === "tenant" && signerState3(view) === "done"));
  } catch (error) { logServerError("esign.signer.tasks", error); return []; }
}

export async function signerLeaseUI3(session: Session, leaseId: string, deps = defaults) {
  const view = await signerLeaseRead3(session, leaseId, deps);
  return view && "versionId" in view && signerHasFrame3(view) ? view : null;
}
export async function signerVoidedUI3(session: Session, leaseId: string, deps = defaults) {
  const view = await signerLeaseRead3(session, leaseId, deps);
  return view?.versionStatus === "voided" ? view : null;
}
export async function signerCompletedUI3(session: Session, leaseId: string, deps = defaults) {
  const view = await signerLeaseRead3(session, leaseId, deps);
  return view && "versionId" in view && ["completed", "superseded"].includes(view.versionStatus) ? view : null;
}
export async function ownerLeaseFilesUI3(session: Session, target: Parameters<typeof esignFlowV3.ownerLeaseFiles>[1],
  deps: SignerReadDeps & { ownerFiles: typeof esignFlowV3.ownerLeaseFiles } = { ...defaults, ownerFiles: esignFlowV3.ownerLeaseFiles.bind(esignFlowV3) }) {
  if (!(await admitted(session, deps)) || session.kind !== "owner") return null;
  try { return await deps.ownerFiles(session, target); }
  catch (error) { logServerError("esign.signer.optional-read", error); return null; }
}
