import type { ReactNode } from "react";
import Link from "@/components/link";
import { dictionary, makeT, type Locale } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { staffVisitAnswerCopy } from "@/i18n/lanes/brand-v3-staff-visit-answer";
import { brandV3TenantLeaseRepairCopy } from "@/i18n/lanes/brand-v3-tenant-lease-repair";
import { brandV3TenantVisitCopy, fill } from "@/i18n/lanes/brand-v3-tenant-visit";
import { brandV4TenantCopy } from "@/i18n/lanes/brand-v4-tenant";
import { REPAIR_CAT_KEY } from "@/lib/repair-labels";
import { actionTicketComment } from "@/server/actions";
import { SLOT_KINDS, type RepairCreateState, type RepairDraft, type SlotKind, type TenantVisit } from "@/server/b088-visit-rules";
import { repairVisit, type RepairStage, type RepairStep, type TenantRepairProgress, type TenantRepairRow, type TenantRepairView, type TenantSharedRepairRow } from "@/server/b090-tenant-lease-repair";
import { formatDate } from "@/server/format";
import type { CalendarMode } from "@/server/types";
import { repairLead, repairStageLabel, visitLead, type VisitControls } from "../v3/tenant/repair";
import type { NewRepairLabels } from "../v3/tenant/repair-new-visit";
import { NewRepairFormV4, NewRepairVisitFormV4 } from "./repair-new";
import { helperSheetCopy } from "@/i18n/lanes/line-helper";
import { uploadRecoveryCopy } from "@/i18n/upload-recovery";
import { RepairPhotosV4, RepairUploadV4 } from "./repair-photos";
import { SheetV4 } from "./sheet";

type FormAction = (formData: FormData) => void | Promise<void>;
type List = Extract<TenantRepairView, { state: "list" }>;
type Progress = Extract<TenantRepairView, { state: "progress" }>;
const ended = (stage: RepairStage | null) => stage === "done" || stage === "cancelled";
const Chevron = () => <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;
/** The list this page came from. A page of the LINE group's lease leads back to that lease, never to the picker's (PLT-78-AC4). */
const listHref = (group: boolean) => `/t/repair${group ? "?view=list" : ""}`;
const newHref = (group: boolean) => `/t/repair?new=1${group ? "&view=list" : ""}`;

function Page({ view, stage, children, after }: { view: string; stage?: RepairStage; children: ReactNode; after?: ReactNode }) {
  return <div className="b4"><div className="b4-region"><section className="b4-tenant b4-repair" data-testid="tenant-repair-v4" data-view={view} data-stage={stage}>{children}</section>{after}</div></div>;
}
function Back({ href, locale }: { href: string; locale: Locale }) {
  return <Link className="b4-back" href={href} data-testid="tenant-repair-back"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{brandV3TenantLeaseRepairCopy(locale).repair.title}</Link>;
}

/** A failed read (wave3 t-fail). */
export function TenantRepairErrorV4({ locale, retryHref }: { locale: Locale; retryHref: string }) {
  const copy = brandV3TenantLeaseRepairCopy(locale);
  return <Page view="error"><h1 className="b4-h1">{copy.repair.title}</h1>
    <div className="b4-empty" role="alert"><p className="b4-say">{copy.readFailed}</p><Link className="b4-btn" href={retryHref}>{copy.retry}</Link></div></Page>;
}

/** The line below an own repair: what waits for the tenant or when somebody comes, else whose turn it is. */
function rowLine(repair: TenantRepairRow, visits: readonly TenantVisit[], locale: Locale, company: string): string | null {
  if (!repair.stage) return null;
  if (ended(repair.stage)) return repairStageLabel(repair.stage, locale);
  const visit = visits.find(v => v.ticketId === repair.id), status = repair.stage === "reported" ? "open" : repair.stage === "dispatched" ? "assigned" : "in_progress";
  return (visit && visitLead(repairVisit(visit, status, locale), locale)) ?? repairLead(repair.stage, locale, company);
}

/**
 * wave3 t-list, t-shared, t-empty: what is open, then what was. 「新增報修」 is a page of its own. The repairs of the others on
 * the lease show their category, stage and agreed time, and open nothing (PLT-60-AC14f-4).
 */
export function TenantRepairListV4({ view, visits, locale, company, message, canReport, group, sent = false }: {
  view: List; visits: readonly TenantVisit[]; locale: Locale; company: string; message: string | null; canReport: boolean; group: boolean; /** Sent, but the repair itself can't be opened here. */ sent?: boolean;
}) {
  const t = makeT(locale), copy = brandV3TenantLeaseRepairCopy(locale).repair, copy4 = brandV4TenantCopy(locale);
  const shared = view.shared ?? [], empty = !view.repairs.length && !shared.length;
  const add = canReport ? <Link className="b4-btn pri" id="new-repair" href={newHref(group)} data-testid="tenant-repair-new">{copy.newRepair}</Link> : null;
  const sharedRow = (r: TenantSharedRepairRow, i: number) => <li key={`shared-${i}`} data-testid="tenant-shared-repair"><div>
    <b>{r.repairCategory ?? t(REPAIR_CAT_KEY[r.category] ?? "i_cat_other")}</b>
    {r.stage || r.when ? <><br /><span className="b4-m">{r.when && !ended(r.stage) ? fill(brandV3TenantVisitCopy(locale).agreed, r.when) : r.stage ? repairStageLabel(r.stage, locale) : null}</span></> : null}</div></li>;
  const part = (title: string, over: boolean) => {
    const own = view.repairs.filter(r => ended(r.stage) === over), others = shared.filter(r => ended(r.stage) === over);
    return own.length || others.length ? <section><h2 className="b4-h2">{title}</h2><ul className="b4-list">
      {own.map(r => { const line = rowLine(r, visits, locale, company); return <li key={r.id} className="b4-open"><Link href={`/t/repair?id=${encodeURIComponent(r.id)}`} data-testid={`tenant-repair-${r.number}`}>
        <span><b>{r.title}</b>{line ? <><br />{line}</> : null}</span><Chevron /></Link></li>; })}
      {others.map(sharedRow)}
    </ul></section> : null;
  };
  return <Page view="list">
    <div className="b4-ttl"><h1 className="b4-h1">{copy.title}</h1>{empty ? null : add}</div>
    {message ? <p className="b4-note danger" role="alert" data-testid="error-banner">{message}</p> : null}
    {sent ? <p className="b4-note" role="status" data-testid="repair-sent">{t("i_repair_success_alone")}</p> : null}
    {empty ? <div className="b4-empty" data-testid="repair-tenant-empty"><p className="b4-say">{t("i_repair_tenant_empty")}</p>
      {canReport ? <p className="b4-m">{t("i_repair_tenant_empty_hint")}</p> : null}{add}</div> : null}
    {part(copy4.openRepairs, false)}
    {part(copy4.earlierRepairs, true)}
  </Page>;
}

/** wave3 t-new: 新增報修 as a page of its own. */
export function TenantRepairNewV4({ locale, leaseId, group, message, words, visitsOn, prefill, helperDraft, requestId, create, ticket }: {
  locale: Locale; leaseId: string; group: boolean; message: string | null; words: NewRepairLabels; visitsOn: boolean; prefill?: RepairDraft; helperDraft?: string; requestId: string;
  create: (state: RepairCreateState, formData: FormData) => Promise<RepairCreateState>; ticket: FormAction;
}) {
  // The 3.0 label carries a star for 「必填」; here the optional fields say so instead.
  const t = makeT(locale), sheet = helperSheetCopy[locale === "zh-TW" ? "zh-TW" : "en"];
  const photo = { add: sheet.photos, remove: uploadRecoveryCopy(locale).remove, uploading: t("i_repair_upload_wait"), sent: sheet.sent, retry: t("im_retry"), view: sheet.view,
    size: t("i_photo_size"), type: t("i_photo_type"), heic: t("i_photo_heic"), storage: t("i_photo_storage"), limit: t("i_photo_limit") };
  const words4 = { ...words, short: words.short.replace(/\s*\*$/, ""), missingTitle: t("i_repair_required_short"), photo };
  const lease = { leaseId, fromHelper: group, helperDraft, prefill, words: words4 };
  return <Page view="new"><Back href={listHref(group)} locale={locale} />
    <h1 className="b4-h1">{words.heading}</h1>
    {message ? <p className="b4-note danger" role="alert" data-testid="error-banner">{message}</p> : null}
    {visitsOn ? <NewRepairVisitFormV4 {...lease} requestId={requestId} action={create} /> : <NewRepairFormV4 {...lease} action={ticket} />}
  </Page>;
}

/** The line as drawn: while a time is asked for or awaited, the repair still stands at 已派工. */
export function RepairStepsV4({ steps, locale }: { steps: RepairStep[]; locale: Locale }) {
  const copy = brandV3TenantLeaseRepairCopy(locale).repair, now = steps.findIndex(s => s.current);
  const at = steps[now]?.id === "scheduled" && steps[now].state === "now" ? now - 1 : now;
  // list-style:none drops list semantics in some screen readers: the steps keep an explicit list role.
  return steps.length ? <ol className="b4-steps" role="list" data-testid="tenant-repair-steps">
    {steps.map((step, i) => <li key={step.id} className={i < at || (i === at && step.id === "done") ? "dn" : i === at ? "nw" : undefined} aria-current={i === at ? "step" : undefined}>{copy.steps[step.id]}</li>)}
  </ol> : null;
}

function Times({ locale, checked }: { locale: Locale; checked: readonly SlotKind[] }) {
  const v = brandV3TenantVisitCopy(locale);
  return <fieldset className="b4-pick" data-testid="tenant-visit-pills"><legend>{v.slotsLabel}</legend>
    <div>{SLOT_KINDS.map(kind => <label key={kind}><input type="checkbox" name="slots" value={kind} defaultChecked={checked.includes(kind)} /><span>{v.slots[kind]}</span></label>)}</div></fieldset>;
}

/**
 * wave3 t-sent … t-cancelled: one repair. The title, the line, one sentence, what is asked of the tenant, then what was sent and
 * the messages. Questions with an address of their own (`&change=1`, `&withdraw=1`, `&cancel=1`) open in a panel. Every
 * condition is TenantRepairProgressV3's.
 */
export function TenantRepairProgressV4({ view, kept, locale, calendar, company, group, controls, cancelling, failed, message, cancel }: {
  view: Progress; /** The repair with the times of a failed save ticked again. */ kept: TenantRepairProgress;
  locale: Locale; calendar: CalendarMode; company: string; group: boolean; controls?: VisitControls; cancelling: boolean; failed: boolean; message: string | null; cancel: FormAction;
}) {
  const { repair } = view, t = makeT(locale), copy = brandV3TenantLeaseRepairCopy(locale).repair, copy4 = brandV4TenantCopy(locale), v = brandV3TenantVisitCopy(locale), staff = staffVisitAnswerCopy(locale);
  const day = (at: string) => formatDate(at, locale, calendar, dictionary(locale)), doneOn = repair.steps.find(s => s.date)?.date;
  const over = ended(repair.stage), visit = repair.visit, ticked = kept.visit?.currentSlots ?? [];
  const page = `/t/repair?id=${encodeURIComponent(repair.id)}`, back = `${page}${controls?.keep ?? ""}`, open = (sheet: string) => `${page}&${sheet}=1${controls?.keep ?? ""}`;
  const lead = visitLead(visit, locale), reopened = !over && repair.reopened;
  const answerable = Boolean(controls && visit?.appointmentId && (visit.state === "question" || visit.state === "agreed"));
  const recorded = visit?.recorded, changeable = Boolean(controls && recorded?.canChange && !over);
  // Somebody who has moved out takes 授權進入 back without new times.
  const withdraw = visit?.withdraw ?? (visit?.choice === "authorised_entry" ? "with_times" as const : undefined), authorised = Boolean(controls && withdraw && !over);
  const times = (slots: readonly SlotKind[]) => slots.map(k => v.slots[k]).join(v.slotJoin);
  const sheet = cancelling ? "cancel" : controls?.sheet === "change" ? (answerable ? "change" : changeable ? "answer" : null) : controls?.sheet === "withdraw" && authorised ? "withdraw" : null;
  // A panel covers the page, so what went wrong is said inside it.
  const problem = failed ? v.saveFailed : message, alert = problem ? <p className="b4-note danger" role="alert" data-testid={failed ? "tenant-visit-failed" : "error-banner"}>{problem}</p> : null;
  const hidden = <><input type="hidden" name="ticketId" value={repair.id} /><input type="hidden" name="requestId" value={controls?.requestId ?? ""} /></>;
  const respond = (response: string) => <>{hidden}<input type="hidden" name="appointmentId" value={visit?.appointmentId ?? ""} /><input type="hidden" name="response" value={response} /></>;
  const acts = (label: string) => <div className="b4-acts"><button className="b4-btn pri wide" type="submit">{failed ? v.retry : label}</button><Link className="b4-lk" href={back}>{v.notNow}</Link></div>;
  const panel = (title: string, body: ReactNode, close = back) => <SheetV4 title={title} close={t("i_close")} back={close}>{alert}{body}</SheetV4>;
  const filed = view.comments.find(c => c.status_to && !c.status_from), said = view.comments.filter(c => c.body);
  const fact = (label: string, value: string | null | undefined, testid?: string) => value ? <div data-testid={testid}><dt>{label}</dt><dd>{value}</dd></div> : null;
  const change = <Link className="b4-btn wide" href={open("change")} data-testid="tenant-visit-change">{v.change}</Link>;

  return <Page view="progress" stage={repair.stage} after={<>
    {sheet === "change" ? panel(v.change, <form className="b4-form" action={controls!.respond} data-testid="tenant-visit-change-sheet">{respond("change_requested")}
      <p>{v.changeSheetLine}</p><Times locale={locale} checked={ticked} />{acts(v.send)}</form>) : null}
    {sheet === "answer" ? panel(staff.tenantChange, <form className="b4-form" action={controls!.changeAnswer} data-testid="tenant-visit-answer-sheet">{hidden}
      <input type="hidden" name="reopenId" value={recorded?.reopenId ?? ""} /><Times locale={locale} checked={ticked} />{acts(v.send)}</form>) : null}
    {sheet === "withdraw" ? panel(v.withdrawTitle, <form className="b4-form" action={controls!.withdraw} data-testid="tenant-visit-withdraw-sheet">{hidden}
      {withdraw === "with_times" ? <><p>{v.withdrawLine}</p><Times locale={locale} checked={ticked} /></> : <input type="hidden" name="withoutTimes" value="1" />}{acts(v.withdrawConfirm)}</form>) : null}
    {sheet === "cancel" ? panel(t("i_repair_cancel"), <form className="b4-form" action={cancel} data-testid="repair-cancel-dialog"><input type="hidden" name="ticketId" value={repair.id} />
      <p data-testid="repair-cancel-confirm">{t("i_repair_cancel_confirm")}</p>
      <div className="b4-acts"><button className="b4-btn del wide" type="submit" data-testid="repair-cancel-submit">{t("i_repair_cancel")}</button>
        <Link className="b4-lk" href={page} data-testid="repair-cancel-back">{t("i_repair_cancel_back")}</Link></div></form>, page) : null}
  </>}>
    <Back href={listHref(group)} locale={locale} />
    <h1 className="b4-h1">{repair.title}</h1>
    <RepairStepsV4 steps={repair.steps} locale={locale} />
    <div className="b4-turn">
      <p className="b4-say" data-testid="tenant-repair-lead">{reopened ? copy.reopenedLead.replace("{company}", () => company) : lead ?? repairLead(repair.stage, locale, company)}</p>
      {doneOn ? <p className="b4-m">{copy.stepAt.replace("{step}", copy.steps.done).replace("{date}", day(doneOn))}</p> : null}
      {/* The approved reopen sentence never hides a new proposal's time or the waiting sentence. */}
      {reopened && lead ? <p>{lead}</p> : null}
      {sheet ? null : alert}
      {answerable && visit!.state === "question" ? <>
        {visit!.proposalReason ? <p className="b4-m" data-testid="tenant-visit-proposal-reason">{fill(v.proposalReason, { reason: visit!.proposalReason })}</p> : null}
        <form action={controls!.respond}>{respond("accepted")}<button className="b4-btn pri wide" type="submit" data-testid="tenant-visit-yes">{v.yes}</button></form>
        {change}
      </> : null}
      {answerable && visit!.state === "agreed" ? <>
        {visit!.autoSlot && !recorded ? <p className="b4-m" data-testid="tenant-visit-auto-basis">{fill(v.autoAgreement, { slot: v.slots[visit!.autoSlot] })}</p> : null}
        {visit!.phoneAgreed ? <p className="b4-m" data-testid="tenant-visit-phone-basis">{v.phoneAgreement}</p> : null}
        {change}
      </> : null}
      {/* MGT-205-AC3, AC4: what the company wrote down, said as that; the sentence names only what this page offers. */}
      {recorded ? <><p className="b4-note" data-testid="tenant-visit-recorded">{fill(changeable ? staff.tenantRecorded : answerable ? staff.tenantRecordedAgreed : staff.tenantRecordedOnly, { company, slots: times(recorded.slots) })}</p>
        {changeable ? <Link className="b4-btn wide" href={open("change")} data-testid="tenant-visit-change-answer">{staff.tenantChange}</Link> : null}</> : null}
      {/* TEN-56-AC12, MGT-205-AC10: the earlier answer ended with the reopen, or nobody has answered yet. */}
      {controls && visit?.chooseAgain !== undefined && !over ? <form className="b4-form" action={controls.chooseAgain} data-testid="tenant-visit-again">{hidden}
        <input type="hidden" name="reopenId" value={visit.chooseAgain} />
        <p>{visit.byStaff && !visit.chooseAgain ? fill(staff.tenantAsked, { company }) : v.home}</p>
        <Times locale={locale} checked={ticked} />
        <p className="b4-m">{v.nobodyHome.replace("{company}", () => company)}</p>
        <button className="b4-btn pri wide" type="submit">{v.send}</button>
      </form> : null}
      {authorised ? <p><Link className="b4-lk" href={open("withdraw")} data-testid="tenant-visit-withdraw">{v.withdraw}</Link></p> : null}
    </div>
    <section data-testid="tenant-repair-sent"><h2 className="b4-h2">{copy.sent}</h2>
      {repair.description ? <p className="b4-words">{repair.description}</p> : null}
      <dl className="b4-facts">
        {fact(t("i_repair_reported_at"), filed && day(filed.at))}
        {fact(t("i_repair_type"), t(REPAIR_CAT_KEY[repair.category] ?? "i_cat_other"))}
        {visit?.choice && !recorded ? visit.choice === "home" && visit.currentSlots.length ? fact(copy4.times, times(visit.currentSlots), "tenant-visit-choice")
          : fact(v.visitLabel, visit.choice === "home" ? v.sentHome : v.entry, "tenant-visit-choice") : null}
      </dl></section>
    {view.photos.length ? <section><h2 className="b4-h2">{t("i_repair_photos")}</h2><RepairPhotosV4 photos={view.photos} t={t} /></section> : null}
    {said.length || repair.stage !== "cancelled" ? <section data-testid="tenant-repair-thread"><h2 className="b4-h2">{t("i_repair_comment")}</h2>
      {said.length ? <ul className="b4-list" data-testid="repair-timeline">{said.map(c => <li key={c.id}><div><b>{c.author}</b> <span className="b4-m">{day(c.at)}</span><br /><span className="b4-words">{c.body}</span></div></li>)}</ul> : null}
      {repair.stage === "cancelled" ? null : <details className="b4-say-more" open={Boolean(view.uploadRecovery?.draft?.items.length)}><summary className="b4-btn wide">{copy4.commentOrPhoto}</summary>
        <div className="b4-form"><form className="b4-form" action={actionTicketComment}><input type="hidden" name="ticketId" value={repair.id} /><input type="hidden" name="returnTo" value="tenant" />
          <label className="b4-f">{t("i_repair_comment")}<textarea className="b4-inp" name="body" rows={3} required placeholder={t("i_repair_comment_ph")} data-testid="repair-comment" /></label>
          <button className="b4-btn wide" type="submit" data-testid="repair-comment-send">{t("i_repair_comment_send")}</button></form>
          <RepairUploadV4 ticketId={repair.id} t={t} locale={locale} allowInternal={false} recovery={view.uploadRecovery} /></div></details>}
    </section> : null}
    <div className="b4-row b4-ways">
      {over ? <Link className="b4-lk" href={newHref(group)} data-testid="tenant-repair-new">{copy.newRepair}</Link> : null}
      <Link className="b4-lk" href="/t/messages" data-testid="tenant-repair-message">{copy.message}</Link>
      {repair.status === "open" ? <Link className="b4-lk" href={`${page}&cancel=1`} data-testid="repair-cancel">{t("i_repair_cancel")}</Link> : null}
    </div>
    {repair.status !== "open" && !over ? <p className="b4-m" data-testid="repair-cancel-locked">{t("i_repair_cancel_locked")}</p> : null}
  </Page>;
}

/** The sentence for `?error=`: the refusals that name the company, else the app's own. */
export function repairProblem(locale: Locale, error: string | undefined, refused: Record<string, string>): string | null {
  return error ? refused[error] ?? errorText(makeT(locale), error) : null;
}
