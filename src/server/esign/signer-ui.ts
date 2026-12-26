import { headers } from "next/headers";
import { signerCanAct3, signerHasFrame3, signerState3 } from "../../lib/esign-signer-v3";
/** B001-S3 signer UI read wiring only. No actions, sends, binding or state changes. */
import { brandV3ReadForOrg } from "../brand-v3";
import type { Session } from "../types";
import { FlowError, logServerError } from "../errors";
import { can } from "../perms";
import { esignAvailableFor, esignEnabled, management } from "./access";
import { esignFlowV3 } from "./v3";

type Reads = Pick<typeof esignFlowV3, "signerLeaseVersion" | "signerView" | "tasks">;
export type SignerReadDeps = {
  enabled: () => boolean; brand: (id: string) => Promise<boolean>;
  available: (session: Session) => Promise<boolean>; flow: Reads; link?: () => Promise<string | null>;
};
const defaults: SignerReadDeps & { flow: Pick<typeof esignFlowV3, "openSignings"> } = { enabled: esignEnabled, brand: brandV3ReadForOrg, available: esignAvailableFor, flow: esignFlowV3,
  link: async () => (await headers()).get("x-esign-link") };
/** The answer itself; a switch that can't be read throws. */
async function admission(session: Session, deps: Omit<SignerReadDeps, "flow">) {
  // MGT-158-AC6: staff in a role that may sign. Being the named signer is decided per lease by the reads below.
  if (session.kind !== "tenant" && session.kind !== "owner" && !management(session)) return false;
  return deps.enabled() && await deps.brand(session.orgId) && await deps.available(session);
}
async function admitted(session: Session, deps: Omit<SignerReadDeps, "flow">) {
  try { return await admission(session, deps); }
  catch (error) { logServerError("esign.signer.admission", error); return false; }
}
/** Shared contracts destination: admission only, before reading request input or lease data. */
export async function signerAvailableFor3(session: Session, deps: SignerReadDeps = defaults) {
  return admitted(session, deps);
}
async function signerVersion3(session: Session, leaseId: string, deps: SignerReadDeps) {
  const version = await deps.flow.signerLeaseVersion(session, leaseId, await deps.link?.());
  if (version?.voidedCompany) return { company: version.voidedCompany, cancelled: false, versionStatus: "voided" } as const;
  if (version?.cancelledCompany) return { company: version.cancelledCompany, cancelled: true, versionStatus: "voided" } as const;
  return version ? await deps.flow.signerView(session, version.caseId, version.versionId) : null;
}
async function signerLeaseRead3(session: Session, leaseId: string, deps: SignerReadDeps = defaults) {
  if (!(await admitted(session, deps))) return null;
  try {
    return await signerVersion3(session, leaseId, deps);
  } catch (error) { logServerError("esign.signer.optional-read", error); return null; }
}
export async function signerTasksUI3(session: Session, leaseId?: string, deps: SignerReadDeps = defaults) {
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

/** The leases in the open company that wait for this person's own signature. A failed read marks none. */
export async function leasesToSign3(session: Session, deps: SignerReadDeps = defaults): Promise<string[]> {
  return (await signerTasksUI3(session, undefined, deps)).map(view => view.leaseId);
}

export async function signerLeaseUI3(session: Session, leaseId: string, deps: SignerReadDeps = defaults) {
  const view = await signerLeaseRead3(session, leaseId, deps);
  return view && "versionId" in view && signerHasFrame3(view) ? view : null;
}
export async function signerVoidedUI3(session: Session, leaseId: string, deps: SignerReadDeps = defaults) {
  const view = await signerLeaseRead3(session, leaseId, deps);
  return view?.versionStatus === "voided" ? view : null;
}
export async function signerCompletedUI3(session: Session, leaseId: string, deps: SignerReadDeps = defaults) {
  const view = await signerLeaseRead3(session, leaseId, deps);
  return view && "versionId" in view && ["completed", "superseded"].includes(view.versionStatus) ? view : null;
}
const refused = (error: unknown) => error instanceof FlowError && ["errors.forbidden", "errors.notFound"].includes(error.key);
/** Brand 4.0, a lease that has ended: the signed file, no file (also once it was deleted after its retention), or a read that failed.
 * The same reads and checks as signerCompletedUI3, which can't tell the last two apart. */
export async function signerFileUI3(session: Session, leaseId: string, deps: SignerReadDeps = defaults): Promise<{ state: "ready"; caseId: string; versionId: string } | { state: "none" | "failed" }> {
  try {
    if (!(await admission(session, deps))) return { state: "none" };
    const view = await signerVersion3(session, leaseId, { ...deps, link: undefined });
    return view && "versionId" in view && ["completed", "superseded"].includes(view.versionStatus) ? { state: "ready", caseId: view.caseId, versionId: view.versionId } : { state: "none" };
  } catch (error) { if (refused(error)) return { state: "none" }; logServerError("esign.signer.file", error); return { state: "failed" }; }
}
/** MGT-158-AC6: admission for the staff page and 今天. Refused or off is false; a failed read is an error, or the named
 * signer would meet a 404 and 今天 could say everything is done. */
export async function companySigningAvailable3(session: Session, deps: Omit<SignerReadDeps, "flow"> = defaults) {
  if (session.kind !== "staff") return false;
  try { return await admission(session, deps); }
  catch (error) { if (refused(error)) return false; throw error; }
}
/** MGT-158-AC6: the staff signing page. The lease's current signing for the company's named signer, or its company-only
 * void notice; null for everyone else. A refusal is null; a failed read is an error, never "not found" to the signer. */
export async function companySigningUI3(session: Session, leaseId: string, deps: SignerReadDeps = defaults) {
  if (!(await companySigningAvailable3(session, deps))) return null;
  // A link to a voided version is for that version's signer; anyone else gets the current signing, if it names them.
  try { return await signerVersion3(session, leaseId, deps) ?? await signerVersion3(session, leaseId, { ...deps, link: undefined }); }
  catch (error) { if (refused(error)) return null; throw error; }
}
export type OpenSigning3 = Awaited<ReturnType<typeof esignFlowV3.openSignings>>[number];
/** MGT-210: 今天's signing rows. The caller maps a thrown read to 今天's own failure state. */
export async function companySigningsToday3(session: Session, deps: Omit<SignerReadDeps, "flow"> & { flow: Pick<typeof esignFlowV3, "openSignings"> } = defaults) {
  if (!(await companySigningAvailable3(session, deps))) return { state: "off" as const };
  try {
    const rows = await deps.flow.openSignings(session);
    // A role that may sign but not open leases gets its own signings only: no names it can't see anywhere else.
    return { state: "ready" as const, rows: can(session, "props.view") ? rows : rows.filter(row => row.mine) };
  }
  catch (error) { if (refused(error)) return { state: "off" as const }; throw error; }
}
export async function ownerLeaseFilesUI3(session: Session, target: Parameters<typeof esignFlowV3.ownerLeaseFiles>[1],
  deps: SignerReadDeps & { ownerFiles: typeof esignFlowV3.ownerLeaseFiles } = { ...defaults, ownerFiles: esignFlowV3.ownerLeaseFiles.bind(esignFlowV3) }) {
  if (!(await admitted(session, deps)) || session.kind !== "owner") return null;
  try { return await deps.ownerFiles(session, target); }
  catch (error) { logServerError("esign.signer.optional-read", error); return null; }
}
