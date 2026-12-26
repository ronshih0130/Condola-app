import { signerLeaseUI3, signerCompletedUI3, signerVoidedUI3 } from "../../../server/esign/signer-ui";
import { SignerRoute3, SignerPaper3, signerPaperOpen3, TenantSignedFile3, SignerVoidedNotice3 } from "../../esign-signer-v3-route";
import React, { Suspense } from "react";
import { SignerPage3 } from "../../esign-signer-v3";
import { B089_COPY } from "../../../i18n/lanes/brand-v3-b089";
import { makeT } from "../../../i18n";
import { tenantSignedPdfStrings } from "../../../i18n/tenant-signed-pdf";
import { tenantLeaseView } from "../../../server/b090-tenant-lease-repair";
import { signedPdfUploadedAt } from "../../../server/paper-lease-history-time";
import { displaySampleName } from "../../../server/sandbox-data";
import { pageBrandV4 } from "../../../server/brand-v4";
import { SignerRouteV4, SignerVoidedV4 } from "../../v4/signer-pages";
import { LeaseWaysV4, TenantLeaseErrorV4, TenantLeaseV4, TenantNoLeaseV4, TenantPaperV4 } from "../../v4/tenant-lease";
import { tenantMovedOutOn } from "../../../server/tenant-lease-history";
import type { Session } from "../../../server/types";
import { FirstPeriodSummary } from "../../first-period-summary";
import { PdfDownloadButton } from "../../pdf-download-button";
import { TenantClosedLeaseHandoverEntry, TenantHandoverLeaseEntry } from "./handover-entry";
import { TenantSettlementEntry } from "../topup/entry";
import { tenantIntentEntry } from "./intent-entry";
import { TenantLeaseError, TenantLeaseLoading, TenantLeaseV3 } from "./lease";

type Props = { session: Session; leaseId: string; intentEnabled?: boolean };

/**
 * RT-LEASE body in its own boundary so the skeleton shows while the readers run (G-LOAD); a failed read is G-ERR.
 * The signing view owns the photo step. Lease PDF, signed copies (same links), first-period summary and firm line stay.
 */
async function TenantLeaseBody({ session, leaseId, intentEnabled = false }: Props) {
  const v4 = await pageBrandV4(session.orgId);
  const paper = await SignerPaper3({ session, leaseId, ...(v4 ? { files: TenantPaperV4 } : {}) });
  const task = paper ? null : await signerLeaseUI3(session, leaseId);
  // TEN-60-AC3: after a personal signature keep the lease visible, even if a new upload is needed.
  const signing = task?.status === "completed" ? null : task;
  if (signing && v4) return <SignerRouteV4 view={signing} party="t" paper={await signerPaperOpen3(session.orgId)} />;
  if (signing) return <SignerRoute3 view={signing} party="t" paper={await signerPaperOpen3(session.orgId)} />;
  const voided = await signerVoidedUI3(session, leaseId);
  if (voided?.cancelled) return v4 ? <SignerVoidedV4 view={voided} home="/t" /> : <SignerVoidedNotice3 view={voided} />;
  const t = makeT(session.locale);
  const view = await tenantLeaseView(session, leaseId);
  if (v4 && view.state === "error") return <TenantLeaseErrorV4 locale={session.locale} />;
  if (v4 && view.state === "empty") return <TenantNoLeaseV4 locale={session.locale} />;
  if (view.state === "error") return <TenantLeaseError locale={session.locale} />;
  if (view.state === "empty") return <p>{intentEnabled ? B089_COPY.noLease : t("i_empty")}</p>;
  const { money, signedPdfs } = view;
  const signedCopy = tenantSignedPdfStrings(session.locale);
  const intent = intentEnabled ? await tenantIntentEntry(session, leaseId, money.lease.firm) : null;
  // DS-2: inactive includes future leases, not just ended/moved-out leases. Use the
  // already-admitted S1 property-local today; preserve today's pre-start lease contents.
  const future = intent?.noLease && money.lease.status === "active" && money.lease.start_date > intent.today;
  const closed = money.lease.status === "ended" || money.lease.status === "terminated";
  if (intentEnabled && (closed || (intent?.noLease && !future && money.lease.status !== "pending_signature"))) {
    if (v4) return <TenantNoLeaseV4 locale={session.locale}><LeaseWaysV4 session={session} leaseId={leaseId} /></TenantNoLeaseV4>;
    return <TenantLeaseHandoverOnly session={session} leaseId={leaseId} />;
  }
  const signedOnline = await signerCompletedUI3(session, leaseId);
  // MGT-203-AC6: once a signed copy is on this page, the unsigned file this app would make isn't offered beside it. No copy to
  // offer (tenant_signed_pdf off, a paper or imported lease without a file, a failed read) keeps the download. An earlier
  // scan counts only on a lease in force or closed, with no signing that is open or was voided.
  const scanned = signedPdfs.length > 0 && !task && !voided && (money.lease.status === "active" || closed);
  const signed = Boolean(signedOnline || paper || scanned);
  // The renewal question and its answers aren't drawn for 4.0 yet: that page stays the 3.0 one.
  if (v4 && (!intent || intent.noLease)) return <>{voided ? <SignerVoidedV4 view={voided} /> : null}<TenantLeaseV4 terms={view.terms} place={displaySampleName(money.lease.place)} locale={session.locale} calendar={session.calendar}
    status={money.lease.status} movedOutOn={await tenantMovedOutOn(session, leaseId)} firm={money.lease.firm} photos={Boolean(task?.needsIdPhotos)} online={signedOnline} paper={paper} draft={signed ? null : `/api/pdf/leases/${leaseId}`} signedPdfs={signedPdfs} firstPeriod={money.lease.first_period_basis}
    ways={files => <LeaseWaysV4 session={session} leaseId={leaseId}>{files}</LeaseWaysV4>} /></>;
  const lease = <TenantLeaseV3 terms={view.terms} place={displaySampleName(money.lease.place)} locale={session.locale} calendar={session.calendar}
    before={<>{intent?.noLease ? null : intent?.node}{task?.needsIdPhotos ? <SignerRoute3 view={task} party="t" /> : null}</>}
    after={<>
      <TenantSettlementEntry session={session} leaseId={leaseId} />
      {paper}
      <FirstPeriodSummary basis={money.lease.first_period_basis} locale={session.locale} />
      {!signed || signedOnline || signedPdfs.length > 0 ? <div className="t-ls-card t-ls-docs">
        <TenantSignedFile3 view={signedOnline} />
        {signed ? null : <p><PdfDownloadButton href={`/api/pdf/leases/${leaseId}`} label={t("s_874a842")} failed={t("pdf_failed")} fontFailed={t("pdf_font_missing")} testId="download-lease-pdf" /></p>}
        {signedPdfs.length > 0 ? <section aria-label={signedCopy.title}>
          <h3>{signedCopy.title}</h3>
          <p>{signedCopy.notice}</p>
          <ul>
            {signedPdfs.map(pdf => <li key={pdf.id}>
              <span>{pdf.current ? signedCopy.current : signedCopy.historical}</span>
              {" · "}
              <span>{signedCopy.uploaded}{session.locale === "zh-TW" ? "：" : ": "}{signedPdfUploadedAt(pdf.created_at, session.locale, session.calendar)?.label}</span>
              {" · "}
              <a href={`/t/lease/signed/${pdf.id}`} target="_blank" rel="noopener noreferrer">{signedCopy.view}</a>
              {" · "}
              <a href={`/t/lease/signed/${pdf.id}`} download>{signedCopy.download}</a>
            </li>)}
          </ul>
        </section> : null}
      </div> : null}
      <TenantHandoverLeaseEntry session={session} leaseId={leaseId} />
      <p className="fn">{t("i_firm_uses", { firm: money.lease.firm, brand: t("i_brand") })}</p>
    </>} />;
  return voided ? <><SignerVoidedNotice3 view={voided} />{lease}</> : lease;
}

/** DS-2: keep only the already-authorized TEN-58 handover entry for the closed lease, and its sent settlement (TEN-48). */
export function TenantLeaseHandoverOnly({ session, leaseId }: Pick<Props, "session" | "leaseId">) {
  return <><p>{B089_COPY.noLease}</p><TenantHandoverLeaseEntry session={session} leaseId={leaseId} /><TenantSettlementEntry session={session} leaseId={leaseId} /></>;
}

/** NOLEASE entry: selection is deferred to the server GET, never cookie-less admission here. */
export async function TenantLeaseHandoverSelection({ session }: Pick<Props, "session">) {
  if (await pageBrandV4(session.orgId)) return <TenantNoLeaseV4 locale={session.locale}><LeaseWaysV4 session={session} leaseId="" handover="/t/lease/closed-handover" /></TenantNoLeaseV4>;
  return <><p>{B089_COPY.noLease}</p><TenantClosedLeaseHandoverEntry locale={session.locale} /></>;
}

export function TenantLeaseV3Route(props: Props) {
  // The held step is this person's: the root layout already sends a tenant their own user id on every page.
  return <SignerPage3 key={`${props.session.userId}:${props.leaseId}`}><Suspense fallback={<TenantLeaseLoading label={props.intentEnabled ? B089_COPY.loading : undefined} />}><TenantLeaseBody {...props} /></Suspense></SignerPage3>;
}
