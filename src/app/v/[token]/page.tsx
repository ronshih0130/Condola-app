import { vendorTenantPhone } from "@/server/b098-vendor-phone";
import { loadVendorDone, loadVendorReopenFacts } from "@/server/b097-vendor-close";
import { estimateDay } from "@/lib/b066-estimate";
import { loadVendorVisit, vendorVisitWaits } from "@/server/b095-vendor-visit";
import { VendorLineMatchEntry } from "@/components/v3/vendor/line-match-entry";
import type { ReactNode } from "react";
import { VendorTokenShell } from "@/components/v3/vendor/token-shell";
import { vendorJobDrawV4 } from "@/components/v4/vendor-job-route";
import { vendorTokenBrand } from "@/server/vendor-token-brand";
import { VendorNotificationCenterEntry } from "@/components/notification-center-entry";
import { vendorCostLine } from "@/i18n/lanes/brand-v3-party-relay";
import { vendorLinkCopy } from "@/i18n/lanes/vendor-link";
import { makeT } from "@/i18n";
import { VendorLinkDetails } from "@/components/vendor-link-details";
import { TicketPhotoUpload } from "@/components/ticket-photos";
import { ErrorBanner, statusKey } from "@/components/ui";
import { actionVendorReport } from "@/server/actions";
import { brandV2Enabled } from "@/server/brand-v2";
import { loadVendorJob } from "@/server/vendor-repair";
import { resolveVendorJobState } from "@/server/vendor-job";
import { requestPrefs } from "@/server/session";
import { vendorLineEntryEnabled } from "@/server/line/vendor-entry";
import { vendorJobLine } from "@/server/line/vendor-connect";
import { VendorLineDone, VendorLineSection } from "@/components/v3/vendor/line-connect";
import { vendorLineReturn } from "@/lib/vendor-line-return";
import { cookieName, SESSION_COOKIE } from "@/lib/cookie-names";
import { cookies } from "next/headers";
import { loadVendorCase, vendorCaseReportReady, vendorCaseStage } from "@/server/b105-vendor-case";
import { VendorCaseView } from "@/components/v3/vendor/vendor-case";
import { b066CaseProps } from "@/server/b066-estimate-versions";
import { loadVendorCaseRelay, relayForPage } from "@/server/b3-vendor-case-relay";
import { VendorJobControls } from "./vendor-job-controls";
import { VendorLineEntry } from "./vendor-line-entry";

export const dynamic = "force-dynamic";

export default async function VendorJobPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ error?: string; visit?: string; line?: string }>;
}) {
  const v2 = brandV2Enabled();
  const { token } = await params;
  const query = await searchParams;
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  const job = await loadVendorJob(token);
  if (!job?.vendorLink || job.vendorLink.capability === "invalid") {
    return (
      <div className="card pad" data-testid="vendor-job" style={{ maxWidth: 560, margin: "24px auto" }}>
        <h1>{t("i_vendor_page_title")}</h1>
        <p data-testid="vendor-closed">{t("i_vendor_job_closed")}</p>
      </div>
    );
  }
  const tokenBrand = await vendorTokenBrand(token, job.vendorLink.sharingApproved);
  // B-105: the RV case replaces the V-TOKEN job content only when vendor_job_v3 admits this shared link.
  const vendorCase = tokenBrand && job.vendorLink.sharingApproved ? await loadVendorCase(token) : null;
  if (tokenBrand && vendorCase) {
    // VEN-01 / J5.2: the admitted link's description is the manager-approved work text.
    const heading = tokenBrand.property || t("i_vendor_page_title");
    const stage = vendorCase.state === "ready" ? vendorCaseStage(vendorCase.value) : "unavailable";
    // PLT-52-AC9/AC10: relay only for an open case, read again with the turn in one snapshot (null draws none).
    const relay = vendorCase.state === "ready" && stage === "open"
      ? relayForPage(await loadVendorCaseRelay(token), vendorCaseReportReady(vendorCase.value)) : null;
    // J5.3: owner_wait also reads the visit, only so the 約定到場 row keeps an agreed time; every
    // other visit use (lead, picker, primary, error banner) stays open-stage only.
    const visitRead = stage === "open" || stage === "owner_wait"
      ? await Promise.all([stage === "open" && vendorVisitWaits(token),loadVendorVisit(token)])
        .then(([waits,value])=>({value,waits:waits&&value?.blocker!==null,failed:false})).catch(()=>({value:null,waits:false,failed:true}))
      : {value:null,waits:false,failed:false};
    const visit = visitRead.value;
    const reopenRead = (stage === "open" || stage === "accept") && !visitRead.failed
      && (!visit || visit.state === "none")
      ? await loadVendorReopenFacts(token).then(facts => ({
        value: facts ? { date: estimateDay(facts.date, facts.timezone), reason: facts.reason } : null, failed: false,
      })).catch(() => ({ value: null, failed: true }))
      : { value: null, failed: false };
    const reopened = reopenRead.value ?? undefined;
    // The existing time page also supports a phone-only turn when B095 is unavailable.
    // After a reopen neither does anything until the tenant has chosen again (VEN-29-AC6).
    const reopenCanSchedule = stage === "open" && !!reopened && !visitRead.waits && (visit?.choice === "home" && visit.blocker === null ||
      !!await vendorTenantPhone(token).catch(() => null));
    // MGT-206-AC6: closed by this vendor's own report, not by the company. Without an answer the page says neither.
    const closedByReport = stage === "closed" && (await loadVendorDone(token).catch(() => null))?.closedByThisJob === true;
    // VEN-33: read only where it can show. A connected vendor finds 「通知設定」 on a new job as well.
    const showLine = await vendorLineEntryEnabled(token, true);
    const lineReturned = vendorLineReturn(query.line);
    const line = stage === "accept" || stage === "open" || stage === "owner_wait"
      ? await vendorJobLine(token, (await cookies()).get(cookieName(SESSION_COOKIE))?.value, lineReturned === "connected") : { state: "none" as const };
    const lineSection = <VendorLineSection locale={prefs.locale} token={token} company={tokenBrand.company} line={line} offer={showLine}
      accepted={stage === "open" || stage === "owner_wait"} returned={lineReturned} failed={t("i_vendor_line_failed")} />;
    // Brand 4.0, the company's own switch: the same case view, drawn differently.
    const draw = tokenBrand.brandV4 ? await vendorJobDrawV4({ locale: prefs.locale, token, brand: tokenBrand, place: job.place, open: stage === "open",
      line: lineSection, lineDone: <VendorLineDone locale={prefs.locale} line={line} returned={lineReturned} /> }) : undefined;
    const caseView = vendorCase.state === "ready" ? <VendorCaseView draw={draw} locale={prefs.locale} token={token} heading={heading} sharedDescription={job.description} sharedPhotos={job.issuePhotos}
      dispatch={job.vendorLink.capability === "write" && (stage === "accept" || stage === "open" || stage === "owner_wait")
        ? { address: job.address, contactWindow: job.window, status: t(statusKey(tokenBrand.status)) } : undefined}
      company={vendorCase.value.company} stage={stage} closedByReport={closedByReport} presetDate={null}
      proxy={vendorCase.value.proxy} scheduledOn={vendorCase.value.scheduledOn} ownerWaitVersion={vendorCase.value.ownerWaitVersion}
      estimates={vendorCase.value.estimates} report={vendorCaseReportReady(vendorCase.value)} relay={relay} cost={job.costSent} visit={visit} visitUnavailable={(stage === "open" && visitRead.failed) || reopenRead.failed} reopened={reopened} reopenCanSchedule={reopenCanSchedule} visitWaits={visitRead.waits} visitSent={query.visit==="sent"} lineDone={<VendorLineDone locale={prefs.locale} line={line} returned={lineReturned} />} line={lineSection} {...b066CaseProps(vendorCase.value)} /> : <VendorCaseView draw={draw} locale={prefs.locale} token={token} heading={heading}
      company="" stage="unavailable" presetDate={null} scheduledOn={null} ownerWaitVersion={null} estimates={false} />;
    const caseMatch = showLine ? <VendorLineMatchEntry token={token} /> : null;
    return <VendorTokenShell locale={prefs.locale} context={tokenBrand} notificationHref={`/v/${encodeURIComponent(token)}/notifications`}
      loginEntry={caseMatch} title="" address="" window="" status=""
      reported={false} canReport={false} caseView={caseView}>{null}</VendorTokenShell>;
  }
  const vendorState = !job.vendorLink.sharingApproved || job.vendorLink.capability !== "write"
    ? null : await resolveVendorJobState(token);
  // B-035: only while every strict vendor LINE gate is ON. OFF keeps the original child slot, so even useId output is unchanged.
  const matchEntry = tokenBrand && await vendorLineEntryEnabled(token, true) ? <VendorLineMatchEntry token={token} /> : null;
  const showLine = !tokenBrand && await vendorLineEntryEnabled(token);
  const lineEntry = showLine
    ? <VendorLineEntry token={token} copy={{ label: t("i_vendor_line_continue"), hint: t("i_vendor_line_hint"), failed: t("i_vendor_line_failed") }} />
    : null;
  const photoMessages = {
    size: t("i_photo_size"),
    type: t("i_photo_type"),
    heic: t("i_photo_heic"),
    storage: t("i_photo_storage"),
    limit: t("i_photo_limit"),
    generic: t("i_generic"),
    internal: t("i_repair_internal"),
    wait: t("i_repair_upload_wait"),
    failed: t("i_repair_photo_failed"),
    over: t("i_vendor_photos_over"),
  };
  // VEN-29-AC4a: above each button that finishes the job, while photos wait to be sent with it.
  const photosGo = job.unsentPhotos
    ? <p data-testid="vendor-photos-go">{t(job.unsentPhotos === 1 ? "i_vendor_photo_goes" : "i_vendor_photos_go", { n: job.unsentPhotos })}</p> : null;
  const costLine = job.costSent
    ? <p data-testid="vendor-sent" data-v2-status={v2 ? "sent" : undefined}>{vendorCostLine(prefs.locale, job.costSent)}</p> : null;
  function renderReportControls() {
    const upload = job!.photosOver !== undefined
      ? <p data-testid="vendor-photos-over">{t("i_vendor_photos_over", { company: job!.photosOver })}</p> : (
      <div style={{ marginTop: 16 }} data-v2-upload={v2 ? "vendor" : undefined}>
        <TicketPhotoUpload
          ticketId=""
          label={t("i_repair_photo_add")}
          chooseLabel={t("i_repair_photo_choose")}
          hint={t("i_repair_photo_hint")}
          allowInternal={false}
          messages={photoMessages}
          signPath="/api/vendor-jobs/photos/sign"
          confirmPath="/api/vendor-jobs/photos/confirm"
          extra={{ token }}
          inputTestId="vendor-photo"
        />
      </div>
    );
    return (
      <>
        {job!.reported ? costLine : (
          <form action={actionVendorReport} data-v2-report={v2 ? "vendor" : undefined}>
            <input type="hidden" name="token" value={token} />
            <label className="small">
              <input type="checkbox" name="done" required data-testid="vendor-done" /> {t("i_vlink_done")}
            </label>
            <div className="fg">
              <label className="f">
                {t("i_vendor_cost")} ({job!.currency})
              </label>
              <input className="inp" name="cost" inputMode="decimal" required data-testid="vendor-cost" />
            </div>
            {v2 ? upload : null}
            {photosGo}
            <button className="btn pri" type="submit" data-testid="vendor-submit">
              {t("i_vendor_submit")}
            </button>
          </form>
        )}
        {job!.reported || !v2 ? upload : null}
      </>
    );
  }
  function renderVendorJobControls() {
    if (vendorState === null) return null;
    if (!job!.vendorLink!.sharingApproved || job!.vendorLink!.capability !== "write") return null;
    if (vendorState.locked) {
      return <p data-testid="vendor-pending-approval">{t("i_vendor_pending_owner_approval")}</p>;
    }
    return (
      <VendorJobControls key={vendorState.requestId}
        copy={{ reported: t("i_vendor_reported_awaiting_company"), unavailable: t("i_generic") }}>
        {vendorState.currentEvent === "vendor_completion_submitted"
          ? <p>{t("i_vendor_reported_awaiting_company")}</p> : null}
        <form action="/api/vendor-job-response" method="post">
          <input type="hidden" name="token" value={token} />
          <input type="hidden" name="requestId" value={vendorState.requestId} />
          <input type="hidden" name="versionId" value={vendorState.versionId} />
          <input type="hidden" name="action" value="propose" />
          <fieldset>
            <legend>{t("i_vendor_propose_time")}</legend>
            <label>{t("i_vendor_window")} (1)
              <input className="inp" type="datetime-local" name="proposedStart" required />
            </label>
            <label>{t("i_vendor_window")} (2)
              <input className="inp" type="datetime-local" name="proposedEnd" required />
            </label>
          </fieldset>
          <button className="btn pri" type="submit" style={{ minHeight: 44, minWidth: 44 }} data-testid="vendor-propose">
            {t("i_vendor_propose_time")}
          </button>
        </form>
        <form action="/api/vendor-job-response" method="post">
          <input type="hidden" name="token" value={token} />
          <input type="hidden" name="requestId" value={vendorState.requestId} />
          <input type="hidden" name="versionId" value={vendorState.versionId} />
          <input type="hidden" name="action" value="reject" />
          <label>{t("i_vendor_reject_reason")}
            <textarea className="inp" name="reason" required maxLength={4000} />
          </label>
          <button className="btn" type="submit" style={{ minHeight: 44, minWidth: 44 }} data-testid="vendor-reject">
            {t("i_vendor_reject")}
          </button>
        </form>
        <form action="/api/vendor-job-completion" method="post">
          <input type="hidden" name="token" value={token} />
          <input type="hidden" name="requestId" value={vendorState.requestId} />
          <input type="hidden" name="versionId" value={vendorState.versionId} />
          <input type="hidden" name="action" value="complete" />
          <label>{t("i_vendor_completion_reason")}
            <textarea className="inp" name="reason" required={job!.donePhotos.length === 0} maxLength={4000} />
          </label>
          {photosGo}
          <button className="btn pri" type="submit" style={{ minHeight: 44, minWidth: 44 }} data-testid="vendor-complete">
            {t("i_vendor_complete")}
          </button>
        </form>
      </VendorJobControls>
    );
  }
  function wrapTokenPage(content: ReactNode) {
    if (!tokenBrand) return content;
    const reported = job!.reported || vendorState?.currentEvent === "vendor_completion_submitted";
    const shared = job!.vendorLink!.sharingApproved;
    const writable = job!.vendorLink!.capability === "write";
    const statusKey = {
      open: "i_st_open", triaged: "i_st_triaged", assigned: "i_st_assigned", in_progress: "i_st_progress",
      on_hold: "i_st_hold", resolved: "i_st_resolved", closed: "i_st_closed", cancelled: "i_st_cancelled",
    }[tokenBrand.status];
    return <VendorTokenShell locale={prefs.locale} context={tokenBrand} notificationHref={`/v/${encodeURIComponent(token)}/notifications`}
      loginEntry={matchEntry}
      title={job!.title} address={job!.address} window={job!.window}
      status={job!.costSent?.checked && statusKey ? t(statusKey) : reported ? t("i_vendor_reported_awaiting_company")
        : !shared ? vendorLinkCopy(prefs.locale).waiting : !writable ? t("i_vlink_read_only")
        : vendorState?.locked ? t("i_vendor_pending_owner_approval")  : statusKey ? t(statusKey) : t("i_vlink_status")}
      reported={reported} canReport={shared && writable && !vendorState?.locked && !reported}>
      {content}
    </VendorTokenShell>;
  }
  return wrapTokenPage(
    <VendorLinkDetails
      job={job}
      vendorLink={job.vendorLink}
      token={token}
      t={t}
      locale={prefs.locale}
    >
      <ErrorBanner t={t} error={query.error} />
      {tokenBrand ? null : lineEntry ? <><VendorNotificationCenterEntry token={token} locale={prefs.locale} />{lineEntry}</>
        : <VendorNotificationCenterEntry token={token} locale={prefs.locale} />}
      {(vendorState === null || !vendorState.locked) && job.vendorLink.sharingApproved && job.vendorLink.capability === "write" ? renderReportControls() : null}
      {job.vendorLink.capability !== "write" ? costLine : null}
      {renderVendorJobControls()}
    </VendorLinkDetails>
  );
}
