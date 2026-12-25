import type { VendorVisit } from "../../../server/b095-vendor-visit";
import { visitDisplay, visitSelection } from "../../../lib/b095-visit-time";
import { visitAgainCopy, vendorVisitCopy as visitCopy } from "../../../i18n/lanes/brand-v3-vendor-visit";

import React, { useId, type ReactNode } from "react";
import type { Locale } from "../../../i18n";
import { vendorCaseCopy } from "../../../i18n/lanes/brand-v3-vendor-case";
import { vendorTokenCopy } from "../../../i18n/lanes/brand-v3-vendor-token";
import type { VendorCase, VendorCaseStage } from "../../../server/b105-vendor-case";
import { CaseDecision, ReloadButton } from "./vendor-case-decision";
import { CaseShareEntry } from "./case-share-entry";
import { VendorSharedPhoto } from "./vendor-shared-photo";
import { vendorCloseCopy } from "../../../i18n/lanes/brand-v3-vendor-close";
import { brandV3Copy } from "../../../i18n/lanes/brand-v3";
import { partyRelayCopy, vendorCostLine } from "../../../i18n/lanes/brand-v3-party-relay";
import { ticketRelayCopy } from "../../../i18n/lanes/brand-v3-ticket-relay";
import { vendorRelayDrawn, type VendorRelayKind } from "../../../lib/b3-party-relay";
import { VendorCaseRelay } from "../party-relay";
import type { CaseRevision } from "../../../server/b105-vendor-case";
import type { CaseCompletion, CaseEstimateView } from "../../../server/b066-estimate-versions";
import { estimateStateCopy, vendorEstimateCopy } from "../../../i18n/lanes/brand-v3-vendor-estimate";

/**
 * B-105 Round 7 batch 3 job content inside the V-TOKEN shell (VEN-26-AC1 amended; GS-25, GS-26, GS-49).
 * Only the approved frames are drawn (GS-44): RV-JOB-ACCEPT with the RV-DECLINE sheet, RV-JOB-WAIT, and the
 * declined toast sentence. Stages whose back end is not built yet show the job card and 其他 with no lead
 * and no solid button (GS-01). 開通與類型 is not listed until its page exists (B-065).
 * Drawn on the server, so the page's data holds what is on the page: the buttons that need the browser are in
 * vendor-case-decision.tsx and get only what they show.
 */
export type VendorCaseViewProps = {
  locale: Locale;
  token: string;
  heading: string;
  /** VEN-01: approved shared work description from the admitted vendor link. */
  sharedDescription?: string;
  /** MGT-184-AC2: the photos staff ticked in the approval that counts now, as the page's own read lists them. */
  sharedPhotos?: { id: string }[];
  /** VEN-01: only the active, shared job. Contact hours are not an appointment. */
  dispatch?: { address: string; contactWindow: string; status: string };
  company: string;
  /** unavailable: the case read failed (GS-02 read error in place). */
  stage: VendorCaseStage | "unavailable";
  /** MGT-104-AC2: a date set at dispatch (not stored before B-042d-D3; always null today). */
  presetDate: string | null;
  /** MGT-104-AC4: the agreed date cannot be before the visit date. */
  scheduledOn: string | null;
  ownerWaitVersion: number | null;
  estimates: boolean;
  /** B-097: the 回報完工 stage (accepted, open, a 處理前 photo exists) gets its solid primary to RV-DONE. */
  report?: boolean;
  /** MGT-206-AC1: 「回報完工」 under 其他 and what it still needs; null: not an accepted open job. */
  completion?: CaseCompletion | null;
  /** PLT-52-AC9/AC10: the admitted one-snapshot projection for an open case; null draws no relay. */
  relay?: VendorRelayKind | null;
  /** MGT-218-AC9: for a closed case, and for an open one whose cost is checked. Until then its relay says it. Absent: no cost was reported. */
  cost?: { company: string; checked: boolean };
  /** B-066 (VEN-19-AC1, AC8, AC11): this job's estimate lead and primary; null keeps today's. */
  estimate?: CaseEstimateView | null;
  /** B095 S2: exact admitted current visit; absent leaves the old case unchanged. */
  visit?: VendorVisit | null;
  visitSent?: boolean;
  visitUnavailable?: boolean;
  /** B-066 (VEN-19-AC10): where 「再送一版」 sits, independent of the lead and primary. */
  revision?: CaseRevision | null;
  /** B-066 (MGT-123-AC6): this job's own number for 看估價 while waiting; null omits the link. Absent: ownerWaitVersion. */
  waitVersion?: number | null;
  /** B-119 B4: company-recorded acceptance, only shown during an active accepted case. */
  proxy?: VendorCase["proxy"];
  /** RV-REOPENED: only an admitted, current B097 reopen awaiting a new visit.
   * From the scoped current-job reopen reader. */
  reopened?: { date: string; reason: string };
  reopenCanSchedule?: boolean;
  /** VEN-29-AC6: a reopened case whose tenant has not chosen again. It says so, and nothing else about a time. */
  visitWaits?: boolean;
  /** MGT-206-AC6: the repair is closed by the completion this job reported. */
  closedByReport?: boolean;
  /** VEN-33: said right after connecting LINE, above everything. */
  lineDone?: ReactNode;
  /** VEN-33: the vendor's LINE, below the job's next step. */
  line?: ReactNode;
  /** Another look for the same page: it gets what this one worked out, and decides nothing itself. */
  draw?: (view: VendorCaseDrawing) => ReactNode;
};
export type VendorCaseDrawing = {
  stage: VendorCaseStage | "unavailable"; path: string; lead: string | null; waitLead: string | null; proxyLead: string | null;
  /** The company's sentence that sent the job, when `lead` is the reopen's. */ acceptLead: string | null; costLine: string | null; sent: boolean;
  dispatch?: { address: string; contactWindow: string }; arrival: { day: string; time: string } | null; agreedLead: boolean;
  description?: string; photos: { id: string; src: string; label: string }[]; decision: boolean; presetDate: string | null; scheduledOn: string | null; estimate: CaseEstimateView | null; revision: CaseRevision | null;
  visit: VendorVisit | null; when: string | null; failed: boolean; pick: boolean; before: boolean; report: boolean;
  others: { href: string; label: string }[]; completion: { href: string | null; missing: string | null } | null;
};

const nothing: Omit<VendorCaseDrawing, "stage" | "path"> = { lead: null, waitLead: null, proxyLead: null, acceptLead: null, costLine: null, sent: false, arrival: null, agreedLead: false,
  photos: [], decision: false, presetDate: null, scheduledOn: null, estimate: null, revision: null, visit: null, when: null, failed: false, pick: false, before: false, report: false, others: [], completion: null };

export function VendorCaseView(props: VendorCaseViewProps) {
  const copy = vendorCaseCopy(props.locale);
  const id = useId();
  const path = `/v/${encodeURIComponent(props.token)}`;
  if (props.stage === "unavailable") {
    if (props.draw) return props.draw({ ...nothing, stage: "unavailable", path });
    return <>
      <CaseStyles />
      <section className="v-token-card v-case-card" aria-labelledby={`${id}-job`}>
        <h2 id={`${id}-job`}>{props.heading}</h2>
        <div className="v-case-error" role="alert">
          <p>{copy.readError}</p>
          <ReloadButton label={copy.retry} />
        </div>
      </section>
    </>;
  }
  if (props.stage === "declined") {
    if (props.draw) return props.draw({ ...nothing, stage: "declined", path, lead: copy.declined.replace("{company}", props.company) });
    return <>
      <CaseStyles />
      <div className="v-token-lead" role="status"><h1>{copy.declined.replace("{company}", props.company)}</h1></div>
    </>;
  }
  const reopened = props.stage === "open" || props.stage === "accept" ? props.reopened : undefined;
  // GS-62 / GS-63: only an open case with one of the drawn projections gets a relay (RV-RELAY, RV-RELAY-WAIT).
  const drawn = !reopened && props.stage === "open" && vendorRelayDrawn(props.relay ?? null) ? props.relay! : null;
  // MGT-218-AC9: the turn stays at 核對費用 when the cost was booked by a draft. Once it is checked nothing waits: no relay, only the sentence.
  const checked = drawn === "confirm_cost" && props.cost?.checked === true, relay = checked ? null : drawn;
  // No 回報完工 primary while the company holds the case, nor on R7a (completion already reported; its own
  // 開立費用文件 primary has no job-link destination yet, OQ-097).
  const noPrimary = checked || relay === "confirm_cost" || relay === "dispatch" || relay === "report_cost";
  // B-066: an estimate lead/primary shows only when no relay holds the turn; its solid revision then moves to 其他.
  const estimate = !reopened && props.stage === "open" && !relay && !noPrimary ? props.estimate ?? null : null;
  const revision = props.revision === "solid" && estimate?.kind !== "returned" ? "other" : props.revision ?? null;
  const est = vendorEstimateCopy(props.locale);
  const estPath = `${path}/estimate?compose=1`;
  const firm = props.company.trim() || brandV3Copy(props.locale).m;
  // A time agreed without an estimate can still be moved after the company switches estimates on (VEN-27-AC3), so the
  // tenant's request for another time shows although the estimate is not filled in yet.
  const moving = props.visit?.state === "waiting";
  const waits = props.stage === "open" && props.visitWaits === true;
  // An agreed time stays when the tenant who agreed to it has left since; only a new one needs a tenant (no_choice).
  const usable = !waits && (props.visit?.blocker === null || (props.visit?.blocker === "no_choice" && props.visit.state === "agreed"));
  const visit = !reopened && props.stage === "open" && !noPrimary && (props.visit?.choice === "home" || props.visit?.state === "agreed") && usable
    && (estimate?.kind !== "fill" || moving) && estimate?.kind !== "returned" ? props.visit : null;
  const when = visit ? visitDisplay(visit.start,visit.timezone) : null;
  const dispatch = props.stage === "closed" ? undefined : props.dispatch;
  const labels = vendorTokenCopy(props.locale);
  const photos = props.stage === "closed" ? [] : props.sharedPhotos ?? [];
  // J5.3 V-TOKEN 約定到場: the agreed visit itself, not the open-stage `visit` gate above, so an
  // agreed time stays shown while an estimate is being filled, returned or waiting on the owner.
  // Keeps the agreement gates (no blocker, not reopened); drops only the estimate/primary/stage ones.
  const agreed = !reopened && (props.stage === "open" || props.stage === "owner_wait") && props.visit?.state === "agreed"
    && usable ? props.visit : null;
  const arrival = agreed && !props.visitUnavailable ? visitSelection(agreed.start, agreed.timezone) : null;
  const visitLead = visit?.state === "question" && when ? visitCopy.waiting.replace("{when}",when)
    : visit?.state === "waiting" ? visitCopy.changed.replace("{slots}",visit.slots.map(slot=>visitCopy.slot[slot]).join("、"))
    : visit?.state === "agreed" && when ? visitCopy.agreed.replace("{when}",when) : null;
  const visitPick = visit?.state === "none" || visit?.state === "waiting";
  const visitBefore = visit?.state === "agreed" && !props.report;
  const acceptLead = props.stage === "accept" ? copy.leadAccept.replace("{company}", props.company) : null;
  const lead = props.stage === "closed" && props.closedByReport ? vendorCloseCopy(props.locale).closedByReport
    : reopened ? copy.leadReopened.replace(/\{(company|date|原因)\}/g, (_, key: string) =>
      key === "company" ? props.company : key === "date" ? reopened.date : reopened.reason)
    : acceptLead ? acceptLead
    : props.stage === "owner_wait" ? copy.leadWait
    : props.stage === "closed" && props.cost ? vendorCostLine(props.locale, props.cost)
    : relay === "confirm_cost" ? partyRelayCopy(props.locale).costSent.replace("{company}", firm)
    : relay === "dispatch" ? partyRelayCopy(props.locale).awaitDispatch.replace("{company}", firm)
    : visitLead ?? (estimate?.kind === "approved" && !waits ? copy.leadApproved : props.cost?.checked ? vendorCostLine(props.locale, props.cost) : null);
  // B-119 B4 (MGT-152-AC4): keep the existing lead and add the proxy status on active accepted cases only.
  const proxy = props.stage === "open" || props.stage === "owner_wait" ? props.proxy : null;
  const proxyLead = proxy ? copy.proxyRecorded
    .replace("{date}", () => `${Number(proxy.recordedOn.slice(5, 7))}/${Number(proxy.recordedOn.slice(8, 10))}`)
    .replace("{company}", () => props.company) : null;
  const status = ticketRelayCopy(props.locale).mntStatus;
  const badge = props.stage === "accept" ? { text: copy.badgeAccept, tone: "info" }
    : props.stage === "owner_wait" ? { text: copy.badgeWait, tone: "warn" }
    : reopened && !waits ? { text: copy.badgeReopened, tone: "info" }
    : relay === "dispatch" ? { text: status.awaiting_dispatch, tone: "info" }
    : relay === "confirm_cost" || relay === "report_cost" ? { text: status.in_progress, tone: "info" }
    : visit?.state === "question" ? { text: visitCopy.waitingBadge, tone: "info" }
    : visit?.state === "agreed" ? { text: visitCopy.agreedBadge, tone: "info" } : null;
  const others: { href: string; label: string }[] = [];
  const waitVersion = props.waitVersion === undefined ? props.ownerWaitVersion : props.waitVersion;
  if (props.stage === "owner_wait" && props.estimates && waitVersion !== null) {
    others.push({ href: `${path}/estimate`, label: copy.viewEstimate.replace("{n}", String(waitVersion)) });
  }
  if (visit?.state === "question") others.push({ href: `${path}/time`, label: visitCopy.phoneTitle });
  if (props.stage !== "accept") others.push({ href: `${path}/photos`, label: copy.photos });
  if (revision === "other") others.push({ href: estPath, label: est.sendAgain });
  // MGT-206-AC1: whatever the visit or the 處理前 photo say. A cost can be reported before completion and closes nothing, so
  // the row stays then; only a vendor who has turned the job down (the company dispatches again) doesn't get it. With the big button on the page the row is left out: never both. RV-DONE takes the 處理後 photo, so only an
  // estimate that doesn't allow the work leaves the row without a link.
  const close = vendorCloseCopy(props.locale), need = props.completion?.need ?? null;
  const missing = need === null ? null : need === "photo" ? `${close.afterPhotos}　${close.atLeastOne}`
    : need === "pending_approval" ? estimateStateCopy(props.locale).pendingLine : estimateStateCopy(props.locale)[need];
  const reportButton = !reopened && props.stage === "open" && Boolean(props.report) && !noPrimary && !props.visitUnavailable && (!visit || visit.state === "agreed");
  const completes = Boolean(props.completion) && !reportButton && relay !== "dispatch";
  const completion = completes ? <li className="v-case-completion" data-testid="vendor-case-completion">
    {need === null || need === "photo" ? <a href={`${path}/done`}>{close.report}</a> : <span>{close.report}</span>}
    {missing ? <p className="v-case-help">{missing}</p> : null}</li> : null;
  const waitLead = waits ? visitAgainCopy(props.locale).vendor : null;
  const pick = (reopened && props.stage === "open" && !waits && props.reopenCanSchedule !== false) || visitPick;
  if (props.draw) return props.draw({ stage: props.stage, path, lead, waitLead, proxyLead, acceptLead: reopened ? acceptLead : null,
    costLine: props.stage === "closed" && props.closedByReport && props.cost ? vendorCostLine(props.locale, props.cost) : null,
    sent: Boolean(props.visitSent && visit && (visit.state === "question" || visit.state === "agreed")), dispatch, arrival, agreedLead: lead !== null && lead === visitLead && visit?.state === "agreed",
    description: props.sharedDescription, photos: photos.map((photo, index) => ({ id: photo.id, src: `/api/vendor-jobs/${encodeURIComponent(props.token)}/photos/${photo.id}`,
      label: copy.sharedPhoto.replace("{n}", String(index + 1)) })),
    decision: props.stage === "accept" || Boolean(proxy), presetDate: props.presetDate, scheduledOn: props.scheduledOn, estimate, revision, visit, when, failed: Boolean(props.visitUnavailable), pick, before: visitBefore, report: reportButton,
    others, completion: completes ? { href: need === null || need === "photo" ? `${path}/done` : null, missing } : null });
  const report = reportButton ? <a className="v-token-primary v-case-block" href={`${path}/done`}
    data-testid="vendor-case-report">{vendorCloseCopy(props.locale).report}</a> : null;
  const details = badge || dispatch || props.sharedDescription ? <dl>
    {badge || dispatch ? <div><dt>{copy.status}</dt><dd>{badge
      ? <span className={`v-case-badge v-case-badge-${badge.tone}`}>{badge.text}</span>
      : dispatch?.status}</dd></div> : null}
    {dispatch ? <>
      <div><dt>{labels.address}</dt><dd>{dispatch.address || "—"}</dd></div>
      <div><dt>{labels.appointment}</dt><dd>{arrival ? `${arrival.day} ${arrival.time}` : "—"}</dd></div>
      {dispatch.contactWindow ? <div><dt>{labels.contactWindow}</dt><dd>{dispatch.contactWindow}</dd></div> : null}
    </> : null}
    {props.sharedDescription ? <div className="v-case-description"><dt>{copy.workDescription}</dt><dd>{props.sharedDescription}</dd></div> : null}
  </dl> : null;
  const shared = photos.length ? <div className="v-case-shared" role="group" aria-labelledby={`${id}-photos`} data-testid="vendor-case-shared">
    <h3 id={`${id}-photos`}>{copy.sharedPhotos}</h3>
    <ul className="v-case-tiles">{photos.map((photo, index) => <li key={photo.id}>
      <VendorSharedPhoto src={`/api/vendor-jobs/${encodeURIComponent(props.token)}/photos/${photo.id}`} label={copy.sharedPhoto.replace("{n}", String(index + 1))} />
    </li>)}</ul>
  </div> : null;
  return <>
    {props.lineDone ? <><CaseStyles />{props.lineDone}</> : <CaseStyles />}
    {lead || waitLead || proxyLead ? <div className="v-token-lead">{lead || waitLead ? <h1>{lead ?? waitLead}</h1> : null}
      {lead && waitLead ? <p role="status">{waitLead}</p> : null}
      {props.stage === "closed" && props.closedByReport && props.cost ? <p role="status">{vendorCostLine(props.locale, props.cost)}</p> : null}
      {reopened && acceptLead ? <p>{acceptLead}</p> : null}{proxyLead ? <p role="status">{proxyLead}</p> : null}</div> : null}
    {props.visitSent && visit && (visit.state==="question"||visit.state==="agreed") ? <p className="v-case-toast" role="status">{visitCopy.sent}</p> : null}
    <section className="v-token-card v-case-card" aria-labelledby={`${id}-job`} data-stage={props.stage}>
      <h2 id={`${id}-job`}>{props.heading}</h2>
      {shared ? <>{details}{shared}</> : details}
      {props.stage === "accept" || proxy ? <CaseDecision locale={props.locale} token={props.token} stage={props.stage}
        presetDate={props.stage === "accept" ? props.presetDate : null} scheduledOn={props.stage === "accept" ? props.scheduledOn : null} /> : null}
      {relay ? <VendorCaseRelay kind={relay} firm={props.company} locale={props.locale} /> : null}
      {estimate?.kind === "fill" ? <div className="v-case-est" data-testid="vendor-case-fill">
        <p className="v-case-help">{copy.leadFill}</p>
        <a className={`${visit ? "v-token-secondary" : "v-token-primary"} v-case-block`} href={estPath}>{est.fill}</a>
        <a className="v-token-secondary v-case-block" href={`${path}/photos?phase=before`}>{copy.beforePhoto}</a>
      </div> : null}
      {estimate?.kind === "returned" ? <div className="v-case-est" data-testid="vendor-case-returned">
        <p className="v-case-est-lead">{estimateStateCopy(props.locale)[estimate.state]}</p>
        {estimate.reason ? <p className="v-case-help">{est.reason.replace("{reason}", estimate.reason)}</p> : null}
        <VersionLine template={est.versionLine} n={estimate.jobVersionNo} amount={estimate.amount} day={estimate.day} />
        {revision === "solid" ? <a className="v-token-primary v-case-block" href={estPath}>{est.sendAgain}</a> : null}
      </div> : null}
      {revision === "outline" ? <a className="v-token-secondary v-case-block" href={estPath} data-testid="vendor-case-send-again">{est.sendAgain}</a> : null}
      {props.visitUnavailable?<div className="v-case-error" role="alert"><p>{copy.readError}</p>
        <ReloadButton label={copy.retry} /></div>:null}
      {visit?.state==="question"&&when?<dl><div><dt>{visitCopy.sentTime}</dt><dd>{when}</dd></div>
        {visit.proposalReason?<div><dt>{visitCopy.reason}</dt><dd>{visit.proposalReason}</dd></div>:null}</dl>:null}
      {visit?.state==="waiting"&&visit.priorStart?<dl><div><dt>{visitCopy.sentTime}</dt><dd><s>{visitDisplay(visit.priorStart,visit.timezone)}</s></dd></div></dl>:null}
      {pick ? <a className="v-token-primary v-case-block" href={`${path}/time`} data-testid="b095-case-visit">{reopened ? vendorCloseCopy(props.locale).timeTitle : visitCopy.title}</a> : null}
      {visitBefore ? <a className="v-token-primary v-case-block" href={`${path}/photos?phase=before`} data-testid="b095-case-before">{visitCopy.beforePhoto}</a> : null}
      {/* RV-RELAY-WAIT: while the company holds the case the vendor has no solid primary. */}
      {props.line ? <>{report}{props.line}</> : report}
    </section>
    {others.length || completion ? <section className="v-token-card v-case-other" aria-labelledby={`${id}-other`}>
      <h2 id={`${id}-other`}>{copy.other}</h2>
      <ul className="v-case-list">{others.map(item => <li key={item.href}><a href={item.href}>{item.label}</a></li>)}
        {completion}
        {/* B-110 ven-copy-link: only after close, only when the case has an issued or voided document (VEN-25-AC1). */}
        {props.stage === "closed" ? <li><CaseShareEntry locale={props.locale} token={props.token} /></li> : null}</ul>
    </section> : null}
  </>;
}

/** 「第 {n} 版 {金額}・{M/D}」 (R10-EST-BACK-VEN); the amount stays one tabular, unbroken span (VEN-19-AC6). */
function VersionLine({ template, n, amount, day }: { template: string; n: number; amount: string; day: string }) {
  const [before, after = ""] = template.replace("{n}", String(n)).replace("{day}", day).split("{amount}");
  return <p className="v-case-help">{before}<span className="v-case-num">{amount}</span>{after}</p>;
}

export function CaseStyles() {
  // eslint-disable-next-line @next/next/no-css-tags -- bearer-org ON-only stylesheet, scoped like vendor-token.css
  return <link rel="stylesheet" href="/brand/v3/vendor-case.css" />;
}
