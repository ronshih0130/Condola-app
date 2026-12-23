"use client";

import type { VendorVisit } from "../../../server/b095-vendor-visit";
import { visitDisplay, visitSelection } from "../../../lib/b095-visit-time";
import { visitAgainCopy, vendorVisitCopy as visitCopy } from "../../../i18n/lanes/brand-v3-vendor-visit";

import React, { useId, useRef, useState } from "react";
import type { Locale } from "../../../i18n";
import { vendorCaseCopy } from "../../../i18n/lanes/brand-v3-vendor-case";
import { vendorTokenCopy } from "../../../i18n/lanes/brand-v3-vendor-token";
import type { VendorCase, VendorCaseStage } from "../../../server/b105-vendor-case";
import { createDecisionController } from "./vendor-case-controller";
import { CaseShareEntry } from "./case-share-entry";
import { vendorCloseCopy } from "../../../i18n/lanes/brand-v3-vendor-close";
import { brandV3Copy } from "../../../i18n/lanes/brand-v3";
import { partyRelayCopy } from "../../../i18n/lanes/brand-v3-party-relay";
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
 */
export type VendorCaseViewProps = {
  locale: Locale;
  token: string;
  heading: string;
  /** VEN-01: approved shared work description from the admitted vendor link. */
  sharedDescription?: string;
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
};

type Pending = "accepted" | "declined" | null;


export function VendorCaseView(props: VendorCaseViewProps) {
  const copy = vendorCaseCopy(props.locale);
  const id = useId();
  const path = `/v/${encodeURIComponent(props.token)}`;
  if (props.stage === "unavailable") {
    return <>
      <CaseStyles />
      <section className="v-token-card v-case-card" aria-labelledby={`${id}-job`}>
        <h2 id={`${id}-job`}>{props.heading}</h2>
        <div className="v-case-error" role="alert">
          <p>{copy.readError}</p>
          <button type="button" className="v-token-secondary" onClick={() => window.location.reload()}>{copy.retry}</button>
        </div>
      </section>
    </>;
  }
  if (props.stage === "declined") {
    return <>
      <CaseStyles />
      <div className="v-token-lead" role="status"><h1>{copy.declined.replace("{company}", props.company)}</h1></div>
    </>;
  }
  const reopened = props.stage === "open" || props.stage === "accept" ? props.reopened : undefined;
  // GS-62 / GS-63: only an open case with one of the drawn projections gets a relay (RV-RELAY, RV-RELAY-WAIT).
  const relay = !reopened && props.stage === "open" && vendorRelayDrawn(props.relay ?? null) ? props.relay! : null;
  // No 回報完工 primary while the company holds the case, nor on R7a (completion already reported; its own
  // 開立費用文件 primary has no job-link destination yet, OQ-097).
  const noPrimary = relay === "confirm_cost" || relay === "dispatch" || relay === "report_cost";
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
  const visit = !reopened && props.stage === "open" && !noPrimary && props.visit?.choice === "home" && usable
    && (estimate?.kind !== "fill" || moving) && estimate?.kind !== "returned" ? props.visit : null;
  const when = visit ? visitDisplay(visit.start,visit.timezone) : null;
  const dispatch = props.stage === "closed" ? undefined : props.dispatch;
  const labels = vendorTokenCopy(props.locale);
  // J5.3 V-TOKEN 約定到場: the agreed visit itself, not the open-stage `visit` gate above, so an
  // agreed time stays shown while an estimate is being filled, returned or waiting on the owner.
  // Keeps the agreement gates (home visit, no blocker, not reopened); drops only the estimate/primary/stage ones.
  const agreed = !reopened && (props.stage === "open" || props.stage === "owner_wait") && props.visit?.state === "agreed"
    && props.visit.choice === "home" && usable ? props.visit : null;
  const arrival = agreed && !props.visitUnavailable ? visitSelection(agreed.start, agreed.timezone) : null;
  const visitLead = visit?.state === "question" && when ? visitCopy.waiting.replace("{when}",when)
    : visit?.state === "waiting" ? visitCopy.changed.replace("{slots}",visit.slots.map(slot=>visitCopy.slot[slot]).join("、"))
    : visit?.state === "agreed" && when ? visitCopy.agreed.replace("{when}",when) : null;
  const visitPick = visit?.state === "none" || visit?.state === "waiting";
  const visitBefore = visit?.state === "agreed" && !props.report;
  const acceptLead = props.stage === "accept" ? copy.leadAccept.replace("{company}", props.company) : null;
  const lead = reopened ? copy.leadReopened.replace(/\{(company|date|原因)\}/g, (_, key: string) =>
      key === "company" ? props.company : key === "date" ? reopened.date : reopened.reason)
    : acceptLead ? acceptLead
    : props.stage === "owner_wait" ? copy.leadWait
    : relay === "confirm_cost" ? partyRelayCopy(props.locale).costSent.replace("{company}", firm)
    : relay === "dispatch" ? partyRelayCopy(props.locale).awaitDispatch.replace("{company}", firm)
    : visitLead ?? (estimate?.kind === "approved" && !waits ? copy.leadApproved : null);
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
  const completion = props.completion && !reportButton && relay !== "dispatch" ? <li className="v-case-completion" data-testid="vendor-case-completion">
    {need === null || need === "photo" ? <a href={`${path}/done`}>{close.report}</a> : <span>{close.report}</span>}
    {missing ? <p className="v-case-help">{missing}</p> : null}</li> : null;
  const waitLead = waits ? visitAgainCopy(props.locale).vendor : null;
  return <>
    <CaseStyles />
    {lead || waitLead || proxyLead ? <div className="v-token-lead">{lead || waitLead ? <h1>{lead ?? waitLead}</h1> : null}
      {lead && waitLead ? <p role="status">{waitLead}</p> : null}
      {reopened && acceptLead ? <p>{acceptLead}</p> : null}{proxyLead ? <p role="status">{proxyLead}</p> : null}</div> : null}
    {props.visitSent && visit && (visit.state==="question"||visit.state==="agreed") ? <p className="v-case-toast" role="status">{visitCopy.sent}</p> : null}
    <section className="v-token-card v-case-card" aria-labelledby={`${id}-job`} data-stage={props.stage}>
      <h2 id={`${id}-job`}>{props.heading}</h2>
      {badge || dispatch || props.sharedDescription ? <dl>
        {badge || dispatch ? <div><dt>{copy.status}</dt><dd>{badge
          ? <span className={`v-case-badge v-case-badge-${badge.tone}`}>{badge.text}</span>
          : dispatch?.status}</dd></div> : null}
        {dispatch ? <>
          <div><dt>{labels.address}</dt><dd>{dispatch.address || "—"}</dd></div>
          <div><dt>{labels.appointment}</dt><dd>{arrival ? `${arrival.day} ${arrival.time}` : "—"}</dd></div>
          {dispatch.contactWindow ? <div><dt>{labels.contactWindow}</dt><dd>{dispatch.contactWindow}</dd></div> : null}
        </> : null}
        {props.sharedDescription ? <div className="v-case-description"><dt>{copy.workDescription}</dt><dd>{props.sharedDescription}</dd></div> : null}
      </dl> : null}
      {props.stage === "accept" || proxy ? <CaseDecision {...props} /> : null}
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
        <button type="button" className="v-token-secondary" onClick={()=>window.location.reload()}>{copy.retry}</button></div>:null}
      {visit?.state==="question"&&when?<dl><div><dt>{visitCopy.sentTime}</dt><dd>{when}</dd></div>
        {visit.proposalReason?<div><dt>{visitCopy.reason}</dt><dd>{visit.proposalReason}</dd></div>:null}</dl>:null}
      {visit?.state==="waiting"&&visit.priorStart?<dl><div><dt>{visitCopy.sentTime}</dt><dd><s>{visitDisplay(visit.priorStart,visit.timezone)}</s></dd></div></dl>:null}
      {(reopened && props.stage === "open" && !waits && props.reopenCanSchedule !== false) || visitPick ? <a className="v-token-primary v-case-block" href={`${path}/time`} data-testid="b095-case-visit">{reopened ? vendorCloseCopy(props.locale).timeTitle : visitCopy.title}</a> : null}
      {visitBefore ? <a className="v-token-primary v-case-block" href={`${path}/photos?phase=before`} data-testid="b095-case-before">{visitCopy.beforePhoto}</a> : null}
      {/* RV-RELAY-WAIT: while the company holds the case the vendor has no solid primary. */}
      {reportButton ? <a className="v-token-primary v-case-block" href={`${path}/done`}
        data-testid="vendor-case-report">{vendorCloseCopy(props.locale).report}</a> : null}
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

/** Shared decision controls: acceptance form only on the accept stage; the same decline button and sheet on both. */
function CaseDecision(props: VendorCaseViewProps) {
  const copy = vendorCaseCopy(props.locale);
  const id = useId();
  const sheet = useRef<HTMLDialogElement>(null);
  const acceptForm = useRef<HTMLFormElement>(null);
  const declineForm = useRef<HTMLFormElement>(null);
  const [date, setDate] = useState(props.presetDate ?? "");
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState<Pending>(null);
  const [failed, setFailed] = useState<Pending>(null);
  // One request id per decision kind for this page, so a retry is a replay, never a second write.
  const [controller] = useState(() => createDecisionController({
    fetch: (input, init) => fetch(input, init), reload: () => window.location.reload(),
  }));

  async function decide(decision: "accepted" | "declined") {
    if (controller.busy) return;
    setPending(decision); setFailed(null);
    const outcome = await controller.submit(props.token, decision, { agreedOn: date, reason });
    setPending(null);
    // recorded / conflict reload the page (the stored decision shows); invalid and failed keep every input.
    if (outcome === "invalid" || outcome === "failed") setFailed(decision);
  }
  // 「再試一次」 resubmits the form, so the browser checks (date min, required) run again.
  const retry = (decision: "accepted" | "declined") =>
    (decision === "accepted" ? acceptForm : declineForm).current?.requestSubmit();
  const failure = (decision: "accepted" | "declined") => failed === decision ? <div className="v-case-error" role="alert">
    <p>{copy.saveError}</p>
    <button type="button" className="v-token-secondary" onClick={() => retry(decision)} disabled={pending !== null}>{copy.retry}</button>
  </div> : null;

  const declineButton = <button type="button" className="v-token-secondary v-case-block" aria-haspopup="dialog" disabled={pending !== null}
    onClick={() => sheet.current?.showModal()}>{copy.decline}</button>;

  return <>
    {props.stage === "accept" ? <form ref={acceptForm} className="v-case-form" onSubmit={event => { event.preventDefault(); void decide("accepted"); }}>
      {props.presetDate ? <p className="v-case-help">{copy.duePreset}</p> : null}
      <label className="v-case-field" htmlFor={`${id}-due`}>{copy.dueLabel}</label>
      <input id={`${id}-due`} className="v-case-input" type="date" name="agreedOn" value={date}
        min={props.scheduledOn ?? undefined} required={props.presetDate !== null}
        aria-describedby={`${id}-due-help`} onChange={event => { setDate(event.target.value); setFailed(null); }} />
      <p className="v-case-help" id={`${id}-due-help`}>{copy.dueHelp}</p>
      {failure("accepted")}
      <button type="submit" className="v-token-primary v-case-block" disabled={pending !== null} aria-busy={pending === "accepted"}>{copy.accept}</button>
      {declineButton}
    </form> : declineButton}
    <dialog ref={sheet} className="v-token-sheet v-case-sheet" aria-labelledby={`${id}-sheet`}>
      <form ref={declineForm} onSubmit={event => { event.preventDefault(); void decide("declined"); }}>
        <h2 id={`${id}-sheet`}>{copy.declineTitle}</h2>
        <label className="v-case-field" htmlFor={`${id}-reason`}>{copy.declineReason}</label>
        <input id={`${id}-reason`} className="v-case-input" type="text" name="reason" maxLength={500} value={reason}
          onChange={event => { setReason(event.target.value); setFailed(null); }} />
        {failure("declined")}
        <button type="submit" className="v-token-primary v-case-block" disabled={pending !== null} aria-busy={pending === "declined"}>{copy.declineConfirm}</button>
        <button type="button" className="v-case-text v-case-block" onClick={() => sheet.current?.close()}>{copy.cancel}</button>
      </form>
    </dialog>
  </>;
}
