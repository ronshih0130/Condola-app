import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { signedHomeCopy3, signerCopy3 as c, type SignedWait3 } from "@/i18n/lanes/brand-v3-signer";
import { signerCopy4 as c4, signingDay4, slashDay } from "@/i18n/lanes/brand-v4-signer";
import { signerState3, type SignerView3 } from "@/lib/esign-signer-v3";
import type { OwnerLeaseFile3 } from "@/components/esign-signer-v3-route";
import type { PaperContractView } from "@/server/paper-contract-v3";
import { actionEsignEmail3, actionEsignSign3, actionEsignStep3 } from "@/server/esign/actions-v3";
import type { Locale } from "@/i18n";
import { SignerV4 } from "./signer";

const t = makeT("zh-TW");
const Page = ({ children, ...rest }: { children: ReactNode; "data-testid": string }) => <div className="b4"><div className="b4-region"><section {...rest} className="b4-sign">{children}</section></div></div>;

export function SignerRouteV4({ view, party, paper }: { view: SignerView3; party: "t" | "o" | "m"; paper?: boolean }) {
  return <SignerV4 key={view.versionId} view={view} party={party} paper={paper} actions={{ email: actionEsignEmail3, step: actionEsignStep3, sign: actionEsignSign3 }} />;
}

/** ow-void, d-sign-void: the page when nothing else is left. Above a lease (`home` left out) it is only the notice. */
export function SignerVoidedV4({ view, home }: { view: Pick<SignerView3, "company" | "cancelled">; home?: string }) {
  const next = view.cancelled ? null : <p>{c.voidedNext(view.company)}</p>;
  if (!home) return <div className="b4"><div className="b4-region"><div className="b4-note" role="status" data-testid="signer-voided-v4"><p><b>{c.voided(view.company)}</b></p>{next}</div></div></div>;
  return <Page data-testid="signer-voided-v4"><h1 className="b4-h1">{c.voided(view.company)}</h1>{next}<Link className="b4-btn wide" href={home}>{c.home}</Link></Page>;
}

/** MGT-158-AC6: before step 1, when nothing can check who they are. */
export function SignerNoIdentityV4({ view }: { view: SignerView3 }) {
  return <Page data-testid="signer-v4-no-identity"><h1 className="b4-h1">{c.signing}</h1>
    <p className="b4-note warn">{(view.identityMethods.includes("email") ? c.paused : c.lineUnavailable)(view.company)}</p><Link className="b4-btn wide" href="/m">{c.home}</Link></Page>;
}

const Files = ({ title, children }: { title: string; children: ReactNode }) => <section><h2 className="b4-h2">{title}</h2><ul className="b4-list">{children}</ul></section>;

/** The files of a lease signed on paper. */
export function SignerPaperFilesV4({ view, leaseId }: { view: PaperContractView | null; leaseId: string }) {
  if (!view?.contract) return null;
  return <Files title={c4.files}>{view.contract.files.map(file => <li key={file.id}><div><span className="b4-sign-file">{file.name}</span></div>
    <a className="b4-lk" href={`/api/paper-contract/${leaseId}/${file.id}`} target="_blank" rel="noreferrer" aria-label={`${c4.download} ${file.name}`}>{c4.download}</a></li>)}
    <li><div className="b4-m">{c4.paper(slashDay(view.contract.signedOn))}</div></li></Files>;
}

/** ow-signed and ow-all: what the owner finds here once their own part is over. */
export function OwnerLeaseV4({ lease, paper }: { lease: OwnerLeaseFile3; paper?: ReactNode }) {
  const signed = lease.completed && !paper;
  const facts = <dl className="b4-facts">{lease.tenantName ? <div><dt>{c4.tenant}</dt><dd>{lease.tenantName}</dd></div> : null}
    <div><dt>{c4.period}</dt><dd>{slashDay(lease.startDate)}～{slashDay(lease.endDate)}</dd></div>
    {lease.completed && lease.signedOn ? <div><dt>{c4.signed}</dt><dd>{c4.signedOnline(slashDay(lease.signedOn))}</dd></div> : null}</dl>;
  return <Page data-testid="owner-lease-v4">
    <h1 className="b4-h1">{lease.waiting ? c.done : signed ? c.allDone : c4.lease}</h1>
    {lease.place ? <p className="b4-m">{lease.place}</p> : null}
    {signed ? facts : <section><h2 className="b4-h2">{lease.waiting ? c.waitingHeading : c4.current}</h2>{facts}</section>}
    {paper ?? (lease.completed && lease.caseId && lease.versionId ? <Files title={c4.signedFile}><li><div>{c4.signedFile}{lease.pages !== null ? <><br /><span className="b4-m">{c4.pages(lease.pages)}</span></> : null}</div>
      <a className="b4-lk" href={`/api/esign/${lease.caseId}/${lease.versionId}?final=1&lease=${lease.leaseId}`} target="_blank" rel="noreferrer">{c4.download}</a></li></Files> : null)}
    {lease.waiting ? <Link className="b4-btn wide" href="/o">{c.home}</Link> : null}
  </Page>;
}

/** Only the paper files, when nothing else about the lease can be read. */
export const OwnerPaperOnlyV4 = ({ paper }: { paper: ReactNode }) => <Page data-testid="owner-lease-v4"><h1 className="b4-h1">{c4.lease}</h1>{paper}</Page>;

/** te-sign-home and te-sign-wait. `lead`: there is no bill, so signing is what the page is about and its button is the solid one. */
export function TenantSigningV4({ view, lead, locale }: { view: SignerView3; lead: boolean; locale: Locale }) {
  const state = signerState3(view), words = signedHomeCopy3(locale), H = lead ? "h1" : "h2", heading = lead ? "b4-h1" : "b4-h2", button = lead ? "b4-btn pri wide" : "b4-lk";
  if (state === "done") {
    const waits: SignedWait3 = view.waitingFor ?? "others";
    return lead ? <header data-testid="tenant-signing-v4"><h1 className="b4-h1">{words[waits]}</h1><p>{words.next}</p></header> : <p className="b4-m" data-testid="tenant-signing-v4">{words[waits]}</p>;
  }
  return <section className="b4-tenant-sign" data-testid="tenant-signing-v4">
    <H className={heading}>{view.status === "completed" ? c.done : lead ? c.invite(view.company) : c.title}</H>
    <dl className="b4-facts"><div><dt>{c4.place}</dt><dd>{view.place}</dd></div>{view.status === "completed" ? null : <div><dt>{c.deadline}</dt><dd>{signingDay4(view.signBy, view.timezone)}</dd></div>}</dl>
    {state === "photos" ? <><p>{view.status === "completed" ? c4.photosSigned : c.photos}</p><a className={button} href="/t/id">{t("idv_start")}</a></>
      : state === "wait-for-id" ? <p>{t("idv_sign_wait")}</p> : <a className={button} href="/t/lease">{c.entry}</a>}
  </section>;
}
