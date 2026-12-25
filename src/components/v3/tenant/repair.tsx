import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { dictionary, type Locale } from "../../../i18n";
import { brandV3TenantLeaseRepairCopy } from "../../../i18n/lanes/brand-v3-tenant-lease-repair";
import { brandV3TenantVisitCopy, fill } from "../../../i18n/lanes/brand-v3-tenant-visit";
import { staffVisitAnswerCopy } from "../../../i18n/lanes/brand-v3-staff-visit-answer";
import { SLOT_KINDS, type SlotKind, type TenantVisit, type TimeState } from "../../../server/b088-visit-rules";
import { formatDate } from "../../../server/format";
import type { RepairStage, RepairStep, TenantRepairProgress, TenantRepairRow, TenantRepairVisit, TenantSharedRepairRow } from "../../../server/b090-tenant-lease-repair";
import type { CalendarMode } from "../../../server/types";
import { Illustration } from "../illustrations";

/** The badge word for a stage: the step name, or 已取消. */
export function repairStageLabel(stage: RepairStage, locale: Locale): string {
  const copy = brandV3TenantLeaseRepairCopy(locale).repair;
  return stage === "cancelled" ? copy.cancelled : copy.steps[stage];
}

/** The list's badge: the step that the repair's own page marks, so 約好時間 before the work starts, once a time is asked, agreed or announced. */
function repairBadge(stage: RepairStage, time: TimeState | undefined, locale: Locale): string {
  return (stage === "reported" || stage === "dispatched") && time && time !== "none" ? scheduledLabel(time, locale) : repairStageLabel(stage, locale);
}
const scheduledLabel = (time: TimeState | undefined, locale: Locale) =>
  time === "question" ? brandV3TenantVisitCopy(locale).scheduledAsk : brandV3TenantLeaseRepairCopy(locale).repair.steps.scheduled;

/** TEN-56-AC4: one sentence on whose turn it is / what happens next, from the ticket status only (PR-042). */
export function repairLead(stage: RepairStage, locale: Locale, company: string): string {
  return brandV3TenantLeaseRepairCopy(locale).repair.lead[stage].replace("{company}", company);
}

/**
 * RT-REPAIR list (`/t/repair`). Each repair is the RT-HOME card: 「報修・{title}」, its step badge and 「看進度」 (text).
 * No repairs: drawing 08 with today's empty words. Today's 新增報修 form follows (`newForm`, rendered by the route).
 * `shared` (PLT-60-AC14f-4): repairs of the others on the lease, by category, with their steps and agreed visit. They open nothing.
 */
export function TenantRepairListV3({ repairs, visits = [], shared, locale, calendar, notices, empty, newForm }: {
  repairs: TenantRepairRow[]; /** Of the open repairs, for their badges. */ visits?: readonly TenantVisit[]; shared?: { items: TenantSharedRepairRow[]; categoryLabel: (repair: TenantSharedRepairRow) => string };
  locale: Locale; calendar?: CalendarMode; notices: ReactNode; empty: { title: string; hint: string }; newForm: ReactNode;
}) {
  const copy = brandV3TenantLeaseRepairCopy(locale).repair;
  return <section className="v3-tenant-repair" data-testid="tenant-repair-v3" data-view="list">
    <h1 className="t-rp-lead">{copy.title}</h1>
    {notices}
    {repairs.length === 0 && !shared?.items.length ? <div className="t-rp-card t-rp-empty" data-testid="repair-tenant-empty">
      <Illustration name="08" />
      <p><b>{empty.title}</b></p>
      <p className="t-rp-muted">{empty.hint}</p>
    </div> : null}
    {repairs.map(repair => <div key={repair.id} className="t-rp-card" data-testid={`tenant-repair-${repair.number}`}>
      <div className="t-rp-row">
        <h2>{copy.cardTitle.replace("{title}", repair.title)}</h2>
        {repair.stage ? <span className="t-rp-badge" data-testid={`tenant-repair-status-${repair.number}`}>{repairBadge(repair.stage, visits.find(v => v.ticketId === repair.id)?.state, locale)}</span> : null}
      </div>
      <Link className="t-rp-text" href={`/t/repair?id=${encodeURIComponent(repair.id)}`}>{copy.viewProgress}</Link>
    </div>)}
    {shared?.items.map((repair, i) => <div key={i} className="t-rp-card" data-testid="tenant-shared-repair">
      <div className="t-rp-row">
        <h2>{copy.cardTitle.replace("{title}", () => shared.categoryLabel(repair))}</h2>
        {repair.stage ? <span className="t-rp-badge">{repairBadge(repair.stage, repair.when ? "agreed" : undefined, locale)}</span> : null}
      </div>
      {repair.when ? <p>{fill(brandV3TenantVisitCopy(locale).agreed, repair.when)}</p> : null}
      <RepairSteps steps={repair.steps} locale={locale} calendar={calendar ?? "gregorian"} />
    </div>)}
    {newForm ? <div className="t-rp-card t-rp-form" id="new-repair">{newForm}</div> : null}
  </section>;
}

type FormAction = (formData: FormData) => void | Promise<void>;
/** B-088: the forms behind 「可以」, 「換個時間」 and 「取消授權進入」, and which sheet the URL opened. */
/** `keep` (GS-02): the kept slots query (`&slots=…`) carried by every link that reopens a sheet. */
export type VisitControls = { sheet: "change" | "withdraw" | null; keep?: string; requestId: string; respond: FormAction; withdraw: FormAction; chooseAgain: FormAction; changeAnswer: FormAction };

/** The lead: the B-088 time sentence when one applies (TEN-56-AC3, AC9), else today's whose-turn sentence. */
export function visitLead(visit: TenantRepairVisit | undefined, locale: Locale): string | null {
  const v = brandV3TenantVisitCopy(locale);
  if (!visit) return null;
  if (visit.state === "waiting") return v.waiting;
  if (!visit.when) return null;
  if (visit.state === "question") return fill(v.question, visit.when);
  if (visit.state === "agreed") return fill(v.agreed, visit.when);
  if (visit.state === "informed") return fill(v.informed, visit.when);
  return null;
}

function stepLabel(step: RepairStep, visit: TenantRepairVisit | undefined, locale: Locale): string {
  return step.id === "scheduled" ? scheduledLabel(step.current ? visit?.state : undefined, locale) : brandV3TenantLeaseRepairCopy(locale).repair.steps[step.id];
}

function RepairSteps({ steps, visit, locale, calendar }: { steps: RepairStep[]; visit?: TenantRepairVisit; locale: Locale; calendar: CalendarMode }) {
  const copy = brandV3TenantLeaseRepairCopy(locale).repair;
  // list-style:none drops list semantics in some screen readers: the steps keep an explicit list role.
  return steps.length ? <ol className="t-rp-steps" role="list" data-testid="tenant-repair-steps">
    {steps.map(step => <li key={step.id} className={step.state} aria-current={step.current ? "step" : undefined}>
      <i aria-hidden="true" />
      {step.date ? copy.stepAt.replace("{step}", copy.steps[step.id]).replace("{date}", formatDate(step.date, locale, calendar, dictionary(locale))) : stepLabel(step, visit, locale)}
    </li>)}
  </ol> : null;
}

/** Slot pills 平日白天／平日晚上／週末: all three, the given ones pre-selected (TEN-56-AC9). */
function SlotPills({ locale, checked }: { locale: Locale; checked: readonly SlotKind[] }) {
  const v = brandV3TenantVisitCopy(locale);
  return <div className="t-rp-pills" data-testid="tenant-visit-pills">
    {SLOT_KINDS.map(kind => <label key={kind} className="t-rp-pill">
      <input type="checkbox" name="slots" value={kind} defaultChecked={checked.includes(kind)} /> {v.slots[kind]}
    </label>)}
  </div>;
}

/**
 * RT-REPAIR progress (`/t/repair?id=`): the lead, steps 已回報 → 已派工 → 約好時間 → 處理中 → 已完成 (date on 已完成),
 * 「你送出的內容」 and 「有問題傳訊息」 (text). No cost, vendor or internal line (TEN-56-AC4). Once it has ended, 「新增報修」
 * is the way forward (TEN-56-AC5). Today's cancel control and comment/photo thread are rendered by the route and passed in.
 * B-088: the time question 「可以」 (the page's one solid button) / 「換個時間」, the agreed / informed / waiting leads, the
 * visit-choice line, 「取消授權進入」, and the two AC9 sheets (opened by `?change=1` / `?withdraw=1`). After a reopen the tenant
 * chooses the times again (TEN-56-AC12).
 */
export function TenantRepairProgressV3({ repair, locale, calendar, company, notices, category, cancel, thread, controls }: {
  repair: TenantRepairProgress; locale: Locale; calendar: CalendarMode; company: string; notices: ReactNode;
  category: { label: string; value: string }; cancel: ReactNode; thread: ReactNode; controls?: VisitControls;
}) {
  const copy = brandV3TenantLeaseRepairCopy(locale).repair;
  const v = brandV3TenantVisitCopy(locale);
  const ended = repair.stage === "done" || repair.stage === "cancelled";
  const visit = repair.visit;
  const reopened = !ended && repair.reopened;
  const reopenedVisitLead = reopened ? visitLead(visit, locale) : null;
  const back = `/t/repair?id=${encodeURIComponent(repair.id)}`;
  const answerable = controls && visit?.appointmentId && (visit.state === "question" || visit.state === "agreed");
  const recorded = visit?.recorded, recordedCopy = staffVisitAnswerCopy(locale);
  const changeable = controls && visit?.recorded?.canChange && !ended;
  // Somebody who has moved out takes 授權進入 back without new times.
  const withdraw = visit?.withdraw ?? (visit?.choice === "authorised_entry" ? "with_times" : undefined);
  const authorised = controls && withdraw && !ended;
  const hidden = (response: string) => <>
    <input type="hidden" name="ticketId" value={repair.id} />
    <input type="hidden" name="appointmentId" value={visit?.appointmentId ?? ""} />
    <input type="hidden" name="requestId" value={controls?.requestId ?? ""} />
    <input type="hidden" name="response" value={response} />
  </>;
  return <section className="v3-tenant-repair" data-testid="tenant-repair-v3" data-view="progress" data-stage={repair.stage}>
    <h1 className="t-rp-lead" data-testid="tenant-repair-lead">{reopened
      ? copy.reopenedLead.replace("{company}", () => company)
      : visitLead(visit, locale) ?? repairLead(repair.stage, locale, company)}</h1>
    {notices}
    {/* Keep the approved reopen lead without hiding the new proposal's date/time or waiting sentence. */}
    {reopenedVisitLead ? <p className="t-rp-muted">{reopenedVisitLead}</p> : null}
    {answerable || authorised ? <div className="t-rp-card" data-testid="tenant-visit-time">
      {answerable && visit.state === "question" ? <>
        {visit.proposalReason ? <p className="t-rp-muted" data-testid="tenant-visit-proposal-reason">{fill(v.proposalReason,{reason:visit.proposalReason})}</p> : null}
        <div className="t-rp-actions">
          <form action={controls.respond}>{hidden("accepted")}<button className="btn pri" type="submit" data-testid="tenant-visit-yes">{v.yes}</button></form>
          <Link className="t-rp-outline" href={`${back}&change=1${controls.keep ?? ""}`} data-testid="tenant-visit-change">{v.change}</Link>
        </div>
        {visit.currentSlots.length && !recorded ? <p className="t-rp-muted">{fill(v.changeHint, { slots: visit.currentSlots.map(k => v.slots[k]).join(v.slotJoin) })}</p> : null}
      </> : null}
      {answerable && visit.state === "agreed" ? <>
        {visit.autoSlot&&!recorded?<p className="t-rp-muted" data-testid="tenant-visit-auto-basis">{fill(v.autoAgreement,{slot:v.slots[visit.autoSlot]})}</p>:null}
        {visit.phoneAgreed?<p className="t-rp-muted" data-testid="tenant-visit-phone-basis">{v.phoneAgreement}</p>:null}
        <Link className="t-rp-outline" href={`${back}&change=1${controls.keep ?? ""}`} data-testid="tenant-visit-change">{v.change}</Link>
      </> : null}
      {authorised ? <Link className="t-rp-text" href={`${back}&withdraw=1${controls.keep ?? ""}`} data-testid="tenant-visit-withdraw">{v.withdraw}</Link> : null}
    </div> : null}
    {/* MGT-205-AC3, AC4: what the company wrote down, said as that; the tenant has the last word. The sentence names
        only what this page offers: 修改時段, 換個時間, or neither. */}
    {recorded ? <div className="t-rp-card" data-testid="tenant-visit-recorded">
      <p>{fill(changeable ? recordedCopy.tenantRecorded : answerable ? recordedCopy.tenantRecordedAgreed : recordedCopy.tenantRecordedOnly, { company, slots: recorded.slots.map(k => v.slots[k]).join(v.slotJoin) })}</p>
      {changeable && controls.sheet !== "change" ? <Link className="t-rp-outline" href={`${back}&change=1${controls.keep ?? ""}`} data-testid="tenant-visit-change-answer">{recordedCopy.tenantChange}</Link> : null}
    </div> : null}
    {changeable && controls.sheet === "change" ? <div className="t-rp-card t-rp-sheet" role="dialog" aria-labelledby="tenant-visit-answer-title" data-testid="tenant-visit-answer-sheet">
      <h2 id="tenant-visit-answer-title">{recordedCopy.tenantChange}</h2>
      <form action={controls.changeAnswer}>
        <input type="hidden" name="ticketId" value={repair.id} />
        <input type="hidden" name="requestId" value={controls.requestId} />
        <input type="hidden" name="reopenId" value={visit.recorded?.reopenId ?? ""} />
        <SlotPills locale={locale} checked={visit.currentSlots} />
        <div className="t-rp-actions"><button className="btn pri" type="submit">{v.send}</button><Link className="t-rp-text" href={`${back}${controls.keep ?? ""}`}>{v.notNow}</Link></div>
      </form>
    </div> : null}
    {/* TEN-56-AC12: the earlier answer ended with the reopen. MGT-205-AC10: or nobody has answered yet. 授權進入 is not offered (AC9). */}
    {controls && visit?.chooseAgain !== undefined && !ended ? <form className="t-rp-card" action={controls.chooseAgain} data-testid="tenant-visit-again">
      <h2>{v.visitLabel}</h2>
      <p>{visit.byStaff && !visit.chooseAgain ? fill(recordedCopy.tenantAsked, { company }) : v.home}</p>
      <input type="hidden" name="ticketId" value={repair.id} />
      <input type="hidden" name="requestId" value={controls.requestId} />
      <input type="hidden" name="reopenId" value={visit.chooseAgain} />
      <fieldset className="fg t-rp-visit"><legend className="f">{v.slotsLabel}</legend><SlotPills locale={locale} checked={visit.currentSlots} /></fieldset>
      <p className="t-rp-muted">{v.nobodyHome.replace("{company}", () => company)}</p>
      <div className="t-rp-actions"><button className="btn pri" type="submit">{v.send}</button></div>
    </form> : null}
    {answerable && controls.sheet === "change" ? <div className="t-rp-card t-rp-sheet" role="dialog" aria-labelledby="tenant-visit-change-title" data-testid="tenant-visit-change-sheet">
      <h2 id="tenant-visit-change-title">{v.change}</h2>
      <p>{v.changeSheetLine}</p>
      <form action={controls.respond}>{hidden("change_requested")}
        <SlotPills locale={locale} checked={visit.currentSlots} />
        <div className="t-rp-actions"><button className="btn pri" type="submit">{v.send}</button><Link className="t-rp-text" href={`${back}${controls.keep ?? ""}`}>{v.notNow}</Link></div>
      </form>
    </div> : null}
    {authorised && controls.sheet === "withdraw" ? <div className="t-rp-card t-rp-sheet" role="dialog" aria-labelledby="tenant-visit-withdraw-title" data-testid="tenant-visit-withdraw-sheet">
      <h2 id="tenant-visit-withdraw-title">{v.withdrawTitle}</h2>
      {withdraw === "with_times" ? <p>{v.withdrawLine}</p> : null}
      <form action={controls.withdraw}>
        <input type="hidden" name="ticketId" value={repair.id} />
        <input type="hidden" name="requestId" value={controls.requestId} />
        {withdraw === "with_times" ? <SlotPills locale={locale} checked={visit?.currentSlots ?? []} /> : <input type="hidden" name="withoutTimes" value="1" />}
        <div className="t-rp-actions"><button className="btn pri" type="submit">{v.withdrawConfirm}</button><Link className="t-rp-text" href={`${back}${controls.keep ?? ""}`}>{v.notNow}</Link></div>
      </form>
    </div> : null}
    <div className="t-rp-card" data-testid="repair-detail">
      <div className="t-rp-row">
        <h2>{repair.title}</h2>
        {repair.stage === "cancelled" ? <span className="t-rp-badge">{copy.cancelled}</span> : null}
      </div>
      <RepairSteps steps={repair.steps} visit={visit} locale={locale} calendar={calendar} />
    </div>
    <div className="t-rp-card" data-testid="tenant-repair-sent">
      <h2>{copy.sent}</h2>
      {repair.description ? <p>{repair.description}</p> : null}
      <p className="t-rp-kv"><span>{category.label}</span><b>{category.value}</b></p>
      {visit?.choice && !recorded ? <p className="t-rp-kv" data-testid="tenant-visit-choice"><span>{v.visitLabel}</span><b>{visit.choice === "home" ? v.sentHome : v.entry}</b></p> : null}
      <div className="t-rp-actions">
        <Link className="t-rp-text" href="/t/messages" data-testid="tenant-repair-message">{copy.message}</Link>
        {ended ? <Link className="t-rp-text" href="/t/repair#new-repair" data-testid="tenant-repair-new">{copy.newRepair}</Link> : null}
      </div>
      {cancel}
    </div>
    <div className="t-rp-card t-rp-thread">{thread}</div>
  </section>;
}

/** G-LOAD (GS-02 = A): skeleton only, no status, count or amount. */
export function TenantRepairLoading() {
  return <section className="v3-tenant-repair" data-testid="tenant-repair-loading" aria-busy="true">
    <div className="t-rp-skel t-rp-skel-lead" aria-hidden="true" />
    <div className="t-rp-skel t-rp-skel-card" aria-hidden="true" />
    <div className="t-rp-skel t-rp-skel-card" aria-hidden="true" />
  </section>;
}

/** G-ERR (GS-02 = A): the approved read-error line with 「再試一次」 (outline link back to the same page). */
export function TenantRepairError({ locale, retryHref }: { locale: Locale; retryHref: string }) {
  const copy = brandV3TenantLeaseRepairCopy(locale);
  return <section className="v3-tenant-repair" data-testid="tenant-repair-error">
    <h1 className="t-rp-lead">{copy.repair.title}</h1>
    <div className="t-rp-card" role="alert"><p>{copy.readFailed}</p><Link className="t-rp-outline" href={retryHref}>{copy.retry}</Link></div>
  </section>;
}
