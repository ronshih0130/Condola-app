import { vendorTenantPhone } from "@/server/b098-vendor-phone";
import { loadVendorReopenFacts } from "@/server/b097-vendor-close";
import { estimateDay } from "@/lib/b066-estimate";
import { loadVendorVisit, vendorVisitWaits } from "@/server/b095-vendor-visit";
import { VendorLineMatchEntry } from "@/components/v3/vendor/line-match-entry";
import type { ReactNode } from "react";
import { VendorTokenShell } from "@/components/v3/vendor/token-shell";
import { vendorTokenBrand } from "@/server/vendor-token-brand";
import { VendorNotificationCenterEntry } from "@/components/notification-center-entry";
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
  searchParams: Promise<{ error?: string; visit?: string }>;
}) {
  const v2 = brandV2Enabled();
  const { token } = await params;
  const query = await searchParams;
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  const job = await loadVendorJob(token);
  if (!job || job.vendorLink?.capability === "invalid") {
    return (
      <div className="card pad" data-testid="vendor-job" style={{ maxWidth: 560, margin: "24px auto" }}>
        <h1>{t("i_vendor_page_title")}</h1>
        <p data-testid="vendor-closed">{t("i_vendor_job_closed")}</p>
      </div>
    );
  }
  const tokenBrand = await vendorTokenBrand(token, !job.vendorLink || job.vendorLink.sharingApproved);
  // B-105: the RV case replaces the V-TOKEN job content only when vendor_job_v3 admits this shared link.
  const vendorCase = tokenBrand && job.vendorLink?.sharingApproved ? await loadVendorCase(token) : null;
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
    const caseView = vendorCase.state === "ready" ? <VendorCaseView locale={prefs.locale} token={token} heading={heading} sharedDescription={job.description}
      dispatch={job.vendorLink?.capability === "write" && (stage === "accept" || stage === "open" || stage === "owner_wait")
        ? { address: job.address, contactWindow: job.window, status: t(statusKey(tokenBrand.status)) } : undefined}
      company={vendorCase.value.company} stage={stage} presetDate={null}
      proxy={vendorCase.value.proxy} scheduledOn={vendorCase.value.scheduledOn} ownerWaitVersion={vendorCase.value.ownerWaitVersion}
      estimates={vendorCase.value.estimates} report={vendorCaseReportReady(vendorCase.value)} relay={relay} visit={visit} visitUnavailable={(stage === "open" && visitRead.failed) || reopenRead.failed} reopened={reopened} reopenCanSchedule={reopenCanSchedule} visitWaits={visitRead.waits} visitSent={query.visit==="sent"} {...b066CaseProps(vendorCase.value)} /> : <VendorCaseView locale={prefs.locale} token={token} heading={heading}
      company="" stage="unavailable" presetDate={null} scheduledOn={null} ownerWaitVersion={null} estimates={false} />;
    const caseMatch = await vendorLineEntryEnabled(token, true) ? <VendorLineMatchEntry token={token} /> : null;
    return <VendorTokenShell locale={prefs.locale} context={tokenBrand} notificationHref={`/v/${encodeURIComponent(token)}/notifications`}
      loginEntry={caseMatch} title="" address="" window="" status=""
      reported={false} canReport={false} caseView={caseView}>{null}</VendorTokenShell>;
  }
  const vendorState = job.vendorLink && (!job.vendorLink.sharingApproved || job.vendorLink.capability !== "write")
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
  function renderReportControls(enhanced = false) {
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
        {job!.reported ? (
          <p data-testid="vendor-sent" data-v2-status={v2 ? "sent" : undefined}>{t("i_vendor_sent")}</p>
        ) : (
          <form action={actionVendorReport} data-v2-report={v2 ? "vendor" : undefined}>
            <input type="hidden" name="token" value={token} />
            <label className="small">
              <input type="checkbox" name="done" required data-testid="vendor-done" /> {t(enhanced ? "i_vlink_done" : "i_vendor_done")}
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
    if (job!.vendorLink && (!job!.vendorLink.sharingApproved || job!.vendorLink.capability !== "write")) return null;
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
    const shared = !job!.vendorLink || job!.vendorLink.sharingApproved;
    const writable = !job!.vendorLink || job!.vendorLink.capability === "write";
    const statusKey = {
      open: "i_st_open", triaged: "i_st_triaged", assigned: "i_st_assigned", in_progress: "i_st_progress",
      on_hold: "i_st_hold", resolved: "i_st_resolved", closed: "i_st_closed", cancelled: "i_st_cancelled",
    }[tokenBrand.status];
    return <VendorTokenShell locale={prefs.locale} context={tokenBrand} notificationHref={`/v/${encodeURIComponent(token)}/notifications`}
      loginEntry={matchEntry}
      title={job!.title} address={job!.address} window={job!.window}
      status={reported ? t("i_vendor_reported_awaiting_company")
        : !shared ? vendorLinkCopy(prefs.locale).waiting : !writable ? t("i_vlink_read_only")
        : vendorState?.locked ? t("i_vendor_pending_owner_approval")  : statusKey ? t(statusKey) : t("i_vlink_status")}
      reported={reported} canReport={shared && writable && !vendorState?.locked && !reported}>
      {content}
    </VendorTokenShell>;
  }
  if (job.vendorLink !== undefined) {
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
        {(vendorState === null || !vendorState.locked) && job.vendorLink.sharingApproved && job.vendorLink.capability === "write" ? renderReportControls(true) : null}
        {renderVendorJobControls()}
      </VendorLinkDetails>
    );
  }
  return wrapTokenPage(
    <div className="card pad" data-testid="vendor-job" data-v2-page={v2 ? "v-job" : undefined} style={{ maxWidth: 560, margin: "24px auto" }}>
      <h1>{t("i_vendor_page_title")}</h1>
      {tokenBrand ? null : lineEntry ? <><VendorNotificationCenterEntry token={token} locale={prefs.locale} />{lineEntry}</>
        : <VendorNotificationCenterEntry token={token} locale={prefs.locale} />}
      <ErrorBanner t={t} error={query.error} />
      <p className="f">{t("i_vendor_address")}</p>
      <p data-testid="vendor-address">{job.address}</p>
      <p className="f">{t("i_vendor_issue")}</p>
      <p data-testid="vendor-issue" data-v2-issue={v2 ? "title" : undefined}>{job.title}</p>
      {job.description ? <p>{job.description}</p> : null}
      <p className="f">{t("i_vendor_window")}</p>
      <p data-testid="vendor-window-view">{job.window}</p>
      <h2>{t("i_vendor_photos")}</h2>
      {job.issuePhotos.length ? (
        <div className="repair-photos">
          {job.issuePhotos.map((photo, index) => (
            // Ticket photos are private objects. The link check happens on this route.
            // eslint-disable-next-line @next/next/no-img-element
            <img key={photo.id} src={`/api/vendor-jobs/${encodeURIComponent(token)}/photos/${photo.id}`} alt={t("i_repair_photo_alt", { n: index + 1 })} data-testid="vendor-issue-photo" />
          ))}
        </div>
      ) : null}
      {job.donePhotos.length ? (
        <>
          <h2>{t("i_vendor_done_photos")}</h2>
          <div className="repair-photos">
            {job.donePhotos.map((photo, index) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img key={photo.id} src={`/api/vendor-jobs/${encodeURIComponent(token)}/photos/${photo.id}`} alt={t("i_repair_photo_alt", { n: index + 1 })} data-testid="vendor-done-photo" />
            ))}
          </div>
        </>
      ) : null}
      {vendorState === null || !vendorState.locked ? renderReportControls() : null}
      {renderVendorJobControls()}
    </div>
  );
}
