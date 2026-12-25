import { logServerError } from "../server/errors";
import React from "react";
import type { Session } from "../server/types";
import Link from "./link";
import { readBrandSwitches } from "../server/brand-switches";
import { brandV3EnabledForOrg } from "../server/brand-v3";
import { signerCanAct3, signerState3, type SignerView3 } from "../lib/esign-signer-v3";
import { actionEsignEmail3, actionEsignSign3, actionEsignStep3 } from "../server/esign/actions-v3";
import { signerTasksUI3, signerLeaseUI3, ownerLeaseFilesUI3 } from "../server/esign/signer-ui";
import { SignerV3, SigningTaskV3 } from "./esign-signer-v3";
import { signerCopy3, type SignedWait3 } from "../i18n/lanes/brand-v3-signer";

/** TEN-60-AC14: notice above the normal lease, never a replacement signer page. On the staff page it stands alone, so `home` adds the way back. */
export function SignerVoidedNotice3({ view, home }: { view: Pick<SignerView3, "company" | "cancelled">; home?: string }) {
  return <section className="card pad" data-testid="signer-voided-v3">
    <p>{signerCopy3.voided(view.company)}</p>{!view.cancelled && <p>{signerCopy3.voidedNext(view.company)}</p>}
    {home ? <Link className="btn sec block" href={home}>{signerCopy3.home}</Link> : null}
  </section>;
}
/** MGT-158-AC6: the staff page before step 1 when nothing can check who they are (signerNoIdentity3). Same sentences as step 2. */
export function SignerNoIdentity3({ view }: { view: SignerView3 }) {
  return <><SignerStyle3 /><section className="signer-v3" data-testid="signer-v3-no-identity"><h1>{signerCopy3.signing}</h1>
    <div className="card pad signer-v3-card"><p>{(view.identityMethods.includes("email") ? signerCopy3.paused : signerCopy3.lineUnavailable)(view.company)}</p>
      <Link className="btn sec block" href="/m">{signerCopy3.home}</Link></div></section></>;
}

export function SignerStyle3() {
  // eslint-disable-next-line @next/next/no-css-tags -- only rendered for the gated 3.0 signer slice
  return <link rel="stylesheet" href="/brand/v3/signer.css" />;
}
/** Whether this company takes paper contracts; an open signing is voided first. The switches come from the read that every page makes
 * for its look, so this asks the database nothing more. A failed read is no. */
export async function signerPaperOpen3(orgId: string): Promise<boolean> {
  try {
    const { paperContractAvailableFor } = await import("../server/paper-contract-v3");
    return await paperContractAvailableFor({ orgId }, { lookupFlag: async id => (await readBrandSwitches(id))?.paper, brand: id => brandV3EnabledForOrg(id) });
  } catch (error) { logServerError("esign.signer.optional-files", error); return false; }
}
export function SignerRoute3({ view, party, paper }: { view: SignerView3; party: "t" | "o" | "m"; paper?: boolean }) {
  return <><SignerStyle3 /><SignerV3 key={view.versionId} view={view} party={party} paper={paper} actions={{ email: actionEsignEmail3, step: actionEsignStep3, sign: actionEsignSign3 }} /></>;
}
export async function SigningHome3({ session, leaseId }: { session: Session; leaseId?: string }) {
  const tasks = await signerTasksUI3(session, leaseId);
  if (!tasks.length) return null;
  return <><SignerStyle3 />{tasks.map(view => <SigningTaskV3 key={view.versionId} view={view} party={session.kind === "owner" ? "o" : "t"} />)}</>;
}

/** The tenant's 首頁. `signed`: they have signed, and who is still left; the page's lead says so while there is no bill. */
export async function TenantSigningHome3(session: Session, leaseId: string): Promise<{ signing: React.ReactNode; signed?: SignedWait3; tasks?: SignerView3[] }> {
  const tasks = await signerTasksUI3(session, leaseId);
  if (!tasks.length) return { signing: null };
  return { tasks, signed: tasks.every(view => signerState3(view) === "done") ? tasks[0].waitingFor ?? "others" : undefined,
    signing: <><SignerStyle3 />{tasks.map(view => <SigningTaskV3 key={view.versionId} view={view} party="t" locale={session.locale} />)}</> };
}

/** TEN-60-AC4/AC9 and OWN-37-AC2: the S3b reader omits voided files; no local history fallback. */
export async function SignerPaper3({ session, leaseId, files }: { session: Session; leaseId: string; /** Another drawing of the same files. */ files?: typeof SignerPaperFiles3 }) {
  try {
    const { paperContractAvailableFor, paperContractView3 } = await import("../server/paper-contract-v3");
    if (!(await paperContractAvailableFor(session))) return null;
    const view = await paperContractView3(session, leaseId);
    return view?.contract ? React.createElement(files ?? SignerPaperFiles3, { view, leaseId }) : null;
  } catch (error) { logServerError("esign.signer.optional-files", error); return null; }
}
export function SignerPaperFiles3({ view, leaseId }: { view: import("../server/paper-contract-v3").PaperContractView | null; leaseId: string }) {
  if (!view?.contract) return null;
  return <section className="card pad" data-testid="signer-paper-v3"><h2>已簽約（紙本）</h2>
    <p>簽約日 {view.contract.signedOn}</p>
    {view.contract.files.map(file => <p key={file.id}><span>{file.name}</span>{" · "}
      <a href={`/api/paper-contract/${leaseId}/${file.id}`} target="_blank" rel="noreferrer">下載</a></p>)}
  </section>;
}

/** R15-OWN-FILES: entry appended only after RO-UNIT's own authorization succeeds. */
export async function OwnerLeaseFilesEntry3({ session, unitId, roomId }: { session: Session; unitId: string; roomId: string | null }) {
  try {
    const lease = await ownerLeaseFilesUI3(session, { unitId, roomId });
    if (!lease) return null;
    const signing = lease.completed ? null : await signerLeaseUI3(session, lease.leaseId);
    const paper = lease.completed || signing ? null : await SignerPaper3({ session, leaseId: lease.leaseId });
    if (!lease.v3 && !lease.completed && !signing && !paper) return null;
    return <section className="owner-unit-card card"><a className="owner-unit-lines" href={`/o/leases/${lease.leaseId}/esign`}>租約與合約</a>
      {lease.completed ? <p>已完成簽署・線上</p> : paper ? <p>已簽約（紙本）</p> : signing && signerCanAct3(signing) ? <p>待簽署</p> : null}</section>;
  } catch (error) { logServerError("esign.signer.optional-files", error); return null; }
}
export type OwnerLeaseFile3 = NonNullable<Awaited<ReturnType<typeof ownerLeaseFilesUI3>>>;
export function OwnerSignedFile3({ lease, paper }: { lease: OwnerLeaseFile3; paper?: React.ReactNode }) {
  return <section className="card pad"><h1>租約與合約</h1><h2>{lease.waiting ? signerCopy3.waitingHeading : "目前租約"}</h2>
    <dl>
      {lease.tenantName ? <><dt>租客</dt><dd>{lease.tenantName}</dd></> : null}
      <dt>期間</dt><dd>{lease.startDate}～{lease.endDate}</dd>
      {lease.completed && lease.signedDate ? <><dt>簽署</dt><dd>線上簽署・{lease.signedDate} 完成</dd></> : null}
    </dl>
    {paper ?? (lease.completed && lease.caseId && lease.versionId ? <div>
      <h2>已簽署的租約</h2>{lease.pages !== null ? <p>PDF・{lease.pages} 頁</p> : null}
      <a href={`/api/esign/${lease.caseId}/${lease.versionId}?final=1&lease=${lease.leaseId}`} target="_blank" rel="noreferrer">下載</a>
    </div> : null)}
    {lease.waiting ? <Link className="btn sec block" href="/o">{signerCopy3.waitingHome}</Link> : null}
  </section>;
}
export function TenantSignedFile3({ view }: { view: SignerView3 | null }) {
  if (!view || !["completed", "superseded"].includes(view.versionStatus)) return null;
  return <p><a href={`/api/esign/${view.caseId}/${view.versionId}?final=1`} download>下載已簽署的租約</a></p>;
}

/** MGT-203-AC5: the owner's 首頁 lists the leases waiting for this owner in 待你處理, and its first line counts them. */
export async function OwnerSigningHome3(session: Session): Promise<{ signing: React.ReactNode; signings: number }> {
  const tasks = await signerTasksUI3(session);
  return { signings: tasks.length, signing: tasks.length ? <><SignerStyle3 />{tasks.map(view => <SigningTaskV3 key={view.versionId} view={view} party="o" />)}</> : null };
}
