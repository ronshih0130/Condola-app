import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, translate, type Locale, type T } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { brandV3NavigationCopy, brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { plt77 } from "@/i18n/lanes/brand-v3-plt77";
import { repairsOpsCopy } from "@/i18n/lanes/brand-v3-repairs-ops";
import { staffVisitAnswerCopy } from "@/i18n/lanes/brand-v3-staff-visit-answer";
import { ticketRelayCopy } from "@/i18n/lanes/brand-v3-ticket-relay";
import { vendorVisitCopy } from "@/i18n/lanes/brand-v3-vendor-visit";
import { brandV4RepairsCopy, repairTypeV4 } from "@/i18n/lanes/brand-v4-repairs";
import { brandV4TodayCopy } from "@/i18n/lanes/brand-v4-today";
import { contactNotificationCopy } from "@/i18n/lanes/notification-center";
import { vendorLinkCopy, vendorUnreachable } from "@/i18n/lanes/vendor-link";
import { MAINTENANCE_STATUS_WORD } from "@/lib/b3-ticket-relay";
import { visitDisplay, visitSelection } from "@/lib/b095-visit-time";
import { COST_BEARER_KEY, REPAIR_STATUSES } from "@/lib/repair-labels";
import { actionAddVendor, actionConfirmVendor, actionDispatchVendor, actionRevokeVendor, actionSaveRepair, actionTicketComment } from "@/server/actions";
import type { TicketRelay } from "@/server/b3-ticket-relay";
import { repairStage, repairSteps } from "@/server/b090-tenant-lease-repair";
import type { StaffVisit } from "@/server/b095-vendor-visit";
import { moneyLabel } from "@/server/format";
import type { ticketDetail } from "@/server/queries";
import { minorToInput } from "@/server/repair-rules";
import { displaySampleName } from "@/server/sandbox-data";
import type { CalendarMode } from "@/server/types";
import type { UploadRecoveryView } from "@/lib/upload-recovery-types";
import type { VendorChoice, VendorDispatchView } from "@/server/vendor-repair";
import { VENDOR_CATEGORIES, VENDOR_CATEGORY_KEY, VENDOR_LINK_DAYS } from "@/server/vendor-repair-rules";
import { actionApproveVendorSharing } from "@/server/vendor-link-actions";
import { RepairCostBooked, type BookedRepairCost } from "../repair-cost-booked";
import { RepairCostCheck } from "../repair-cost-check";
import { RepairPayerNote, RepairPostExpense } from "../repair-post-expense";
import { RepairSeen } from "../repair-seen";
import { statusKey } from "../ui";
import { vendorLine } from "../../server/vendor-line";
import { DispatchLink } from "../v3/m/ops-drawer";
import { agreementStop, agreementWords, stopLine, visitStop } from "../v3/m/tickets/agreement-words";
import { repairLead } from "../v3/tenant/repair";
import { VendorLineMessageLines } from "../v3/m/vendor-line-message";
import { PhoneAgreementDialog } from "../v3/vendor/vendor-visit-phone";
import { RepairPhotosV4, RepairUploadV4 } from "./repair-photos";
import { dayV4 } from "./day";
import { SheetV4 } from "./sheet";
import { repairStepWords } from "./staff-repairs-rules";
import { RepairStepsV4 } from "./tenant-repair";

type Detail = NonNullable<Awaited<ReturnType<typeof ticketDetail>>>;
export type StaffRepairPropsV4 = {
  detail: Detail; relay: TicketRelay | null; dispatch: { job: VendorDispatchView | null; vendors: VendorChoice[] } | null;
  visit: StaffVisit | null; visitFailed: boolean; /** PLT-77-AC11 */ visitNotice: "vendor" | "none" | null; lineNote?: string; reopenedNotes: readonly string[];
  /** MGT-205: the tenant's times with who wrote them down, inside the visit. */ answer: ReactNode;
  /** The 3.0 cards that ask the tenant for times (MGT-205), 重開, and what only some repairs have: documents, estimates, approvals. */
  asks: ReactNode; reopen: ReactNode; more: ReactNode;
  can: { write: boolean; post: boolean; photos: boolean; /** 更新進度 is on for this company. */ progress: boolean; /** false: the home's own page isn't for this person. */ home?: boolean };
  uploadRecovery: UploadRecoveryView; savedExpense: string | null; /** MGT-218-AC5 */ booked: BookedRepairCost | null; query: { error?: string; vendor?: string; saved?: string; voided?: string; sheet?: string };
  /** 更新進度, already opened. */ progress: ReactNode; nowIso: string; locale: Locale; calendar: CalendarMode;
};
/** The look of the two cards that 3.0 and 4.0 share for a repair's cost. */
const CHECK = { form: "b4-form", field: "b4-f", label: "", input: "b4-inp", button: "b4-btn pri wide", note: "b4-help", wrong: "b4-err" };
const BOOKED = { box: "b4-turn", note: "b4-m", label: "b4-m", link: "b4-lk" };
const Hidden = ({ ticket, job }: { ticket: string; job?: string }) => <><input type="hidden" name="ticketId" value={ticket} />{job ? <input type="hidden" name="jobId" value={job} /> : null}</>;
// eslint-disable-next-line @next/next/no-css-tags -- the styles of the 3.0 visit forms
const Styles = () => <link rel="stylesheet" href="/brand/v3/ticket-visit.css" />;

/** The visit's own sentence, for staff (the 3.0 card's rules; 「廠商」 for 「師傅」). null: nothing to say. */
export function staffVisitLead(visit: StaffVisit, vendor: string | null, locale: Locale): string | null {
  const words = brandV4RepairsCopy(locale), when = visitDisplay(visit.start, visit.timezone), by = visit.recordedByName ?? (visit.recordedBy === "vendor" ? "廠商" : visit.recordedBy === "staff" ? "管理方" : null);
  if (visit.state === "question") return "等租客確認";
  if (visit.state === "agreed" && when) return visit.phoneAgreed && by ? `${when} 到場・電話約定（${by}記下）` : `${when} 到場・已確認`;
  if (visit.state === "informed" && when) return `${when} 進屋・授權進入`;
  if (visit.blocker === "closed" || visit.blocker === "no_choice") return null;
  if (visit.blocker === "authorised_entry") return staffVisitAnswerCopy(locale).authorisedEntry;
  if (!vendor) return null;
  return visit.blocker === "work_not_allowed" ? vendorVisitCopy.estimateApproval : visit.blocker === "no_version" ? words.estimateFirst : words.waitTime;
}

/** What one repair says first and the one solid button it may have. Pure: the page's own rules, tested on their own. */
export function staffRepairTurn({ detail, relay, dispatch, visit, visitNotice, can, locale, nowIso }: Pick<StaffRepairPropsV4, "detail" | "relay" | "dispatch" | "visit" | "visitNotice" | "can" | "locale" | "nowIso">) {
  const c = ticketRelayCopy(locale), old = brandV3TodayCopy(locale), { status } = detail.ticket, job = dispatch?.job ?? null, steps = repairStepWords(locale);
  const plan = relay?.state === "ready" && relay.view === "estimate" ? relay.relay : null, now = plan?.now ?? null, why = plan?.why ?? null, declined = why === "blocked_declined";
  // MGT-218-AC4: a reported cost waits until it is booked, whoever pays; again once that expense is voided.
  const hasExpense = !!detail.ticket.expense_id && detail.ticket.expense_status !== "void", checks = !!job && !job.revoked && !hasExpense && job.cost === "check";
  const awaiting = checks || !!job && job.reported && !job.confirmed && !job.revoked, stage = repairStage(status);
  // As in 3.0: a new dispatch only without a job, or with one that is over.
  const canDispatch = !!dispatch && can.write && (!job || job.revoked || (!job.linkOpen && !awaiting && !job.confirmed));
  const hidden = !!job && !job.revoked && !!job.sharing && !job.sharing.approved && !job.reported, unshared = hidden && stage !== "done" && can.write && job.linkOpen && !job.unreachable;
  // Finished without the vendor: the cost is booked (not only a draft), the link was never sent, or nobody has the job any more. The turn still names
  // somebody, but nobody is waited for; the gateway lets no one act on it (can_act of R6 and R8-blocked). An owner who still has to approve is
  // waited for, and so is an estimate that staff can still send again (R5), until the cost is booked.
  const booked = !!detail.ticket.expense_id && ["approved", "posted"].includes(detail.ticket.expense_status ?? "");
  const alone = stage === "done" && !awaiting && now?.party !== "o" && (booked || !now?.you && (hidden || now?.party === "m" && now.step === "dispatch"));
  const ended = stage === "cancelled" || (stage === "done" && (!now || alone) && !checks);
  // The vendor's link ran out or staff stopped it: that is what is said first, and the job goes out again. Where it can't, but a link still stands, what is shared with it can be looked at.
  const dead = !!now?.you && (now.step === "dispatch" && why === "blocked_link" || plan?.stopped === true && canDispatch), shareable = can.write && !!job?.linkOpen && !job.unreachable && !!job.sharing;
  const primary = ended ? null : checks && can.write && can.post ? Number(job.savedCost ?? job.reportedCost) ? "confirm" as const : "record" as const : unshared ? "sharing" as const : dead && (canDispatch || shareable) ? canDispatch ? "dispatch" as const : "sharing" as const : now?.you && now.step === "dispatch" ? canDispatch ? "dispatch" as const : declined || can.progress ? "panel" as const : null
    : can.progress && (now?.you && now.step === "in_progress" || relay?.state === "ready" && relay.view === "maintenance" && stage !== "reported") ? "progress" as const
    // Whose turn it is could not be read: a repair nobody has yet can still be dispatched.
    : !now && stage === "reported" && canDispatch ? "dispatch" as const : null;
  const vendor = job && !job.revoked ? job.vendorName : detail.ticket.assigned_vendor_name ?? null, stop = visitStop(agreementStop(dispatch, relay, nowIso), visit),
    // Nobody waits for the vendor to offer a time when no time can be agreed. One that was offered can still be accepted.
    // A vendor who hasn't accepted the job is what everybody waits for, as in the 3.0 card.
    visitLine = !visit || visitNotice ? null : !stop || !["none", "waiting"].includes(visit.state) || visit.blocker ? staffVisitLead(visit, vendor, locale)
      : stop.reason === "undecided" && vendor ? stopLine(stop, displaySampleName(vendor), locale) : null;
  const colon = locale === "en" ? ": " : "：", upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  const word = c.statusLine.replace("{status}", c.mntStatus[MAINTENANCE_STATUS_WORD[status as keyof typeof MAINTENANCE_STATUS_WORD]] ?? "");
  const say = ended ? repairLead(stage!, locale, "")
    : unshared ? c.why.blocked_unshared
    : dead ? c.why.blocked_link
    // A closed repair is nobody's turn, but its cost can still wait.
    : !now && (primary === "confirm" || primary === "record") ? `${moneyPageCopy(locale).yours}${colon}${steps.confirm_cost}`
    : plan?.lead ? c.lead[plan.lead.kind].replace("{name}", () => plan.lead!.name)
    : now?.you ? `${moneyPageCopy(locale).yours}${colon}${now.step === "in_progress" ? repairsOpsCopy(locale).actProgress : upper(steps[now.step as "dispatch"])}`
    : now?.party === "v" && now.step === "do_repair" && visitLine ? visitLine
    : now ? translate(old, now.party === "o" ? "waitOwner" : now.party === "v" ? "waitVendor" : "waitManager", { step: steps[now.step as "dispatch"] })
    : word;
  // The line steps back when the vendor declined, and is not over while the cost still has to be checked.
  const at = declined && now?.step === "dispatch" && !ended ? "reported" as const : stage === "done" && !ended ? "working" as const : stage;
  return { say, why: why && !alone && c.why[why] !== say && !(declined && plan?.lead) ? c.why[why] : null, primary, awaiting, checks, hasExpense, ended, canDispatch, declined, vendor, visitLine: visitLine === say || awaiting || ended || declined || hidden ? null : visitLine,
    // The vendor can't act on this link: declined, or its content isn't approved yet. No time can be agreed then (app.b095_staff_record_phone refuses it).
    idle: declined || hidden || stop?.reason === "unshared", stop,
    steps: at ? repairSteps(at, detail.ticket.completed_on, visit?.state) : [] };
}

/** Brand 4.0, one repair for staff (wave3 `m-new` … `m-done`): title, the line, whose turn, at most one solid button, the vendor and the visit, the request, the messages. Long forms open in a panel with an address (`?sheet=`). */
export function StaffRepairV4(props: StaffRepairPropsV4) {
  const { detail, relay, dispatch, visit, visitNotice, can, query, booked, locale, calendar } = props, { ticket } = detail, t = makeT(locale), copy = brandV4RepairsCopy(locale), ops = repairsOpsCopy(locale), share = vendorLinkCopy(locale);
  const turn = staffRepairTurn(props), job = dispatch?.job ?? null, vendors = dispatch?.vendors ?? [], currency = ticket.currency || ticket.property_currency, money = (minor: string) => moneyLabel(minor, currency, locale);
  const room = displaySampleName(ticket.place.replace(ticket.property_name, "")), running = !turn.ended && !turn.awaiting;
  const page = `/m/tickets/${ticket.id}`, open = (sheet: string) => `${page}?sheet=${sheet}`, day = (at: string) => dayV4(at, locale, calendar);
  const name = (text: string | null | undefined) => text ? displaySampleName(text) : "", vendor = name(turn.vendor);
  const linked = !!job?.linkOpen && !!job.link && (!job.sharing || job.sharing.approved);
  // As in the 3.0 card: a visit block only with an answer from the tenant, a visit that stands, or a cancelled join.
  const visiting = !!visitNotice || !!visit && (!!visit.choice || visit.state === "agreed" || visit.state === "informed"), when = visit && visitDisplay(visit.start, visit.timezone);
  const arrival = turn.declined ? null : visitNotice ? plt77.noTime : !visit || turn.ended && !when ? null : (visit.state === "agreed" || visit.state === "informed") && when ? when : visit.state === "question" && when ? translate(copy, "proposed", { when }) : vendor ? copy.noTime : null;
  const words = agreementWords(vendor, locale), { stop } = turn, stopped = stop && stop.reason !== "no_job" ? stopLine(stop, vendor, locale) : null;
  const mayPhone = !!visit && visit.choice === "home" && visit.blocker === null && !!vendor && (!!visitNotice || ["none", "question", "waiting"].includes(visit.state)), canPhone = mayPhone && !turn.idle && !stop;
  const recorder = visit?.recordedByName ?? (visit?.recordedBy === "vendor" ? "廠商" : visit?.recordedBy === "staff" ? "管理方" : null);
  const fact = (label: string, value: ReactNode, testid?: string) => value ? <div data-testid={testid}><dt>{label}</dt><dd>{value}</dd></div> : null;
  const said = detail.comments.filter(entry => entry.body), filed = detail.comments.find(entry => entry.status_to && !entry.status_from), writes = can.write;
  const sheet = query.sheet ?? (query.vendor ? "dispatch" : undefined), sheetProps = { close: t("i_close"), back: page };
  const asked = ticket.final_cost ?? job?.reportedCost;
  const problem = query.error ? <p className="b4-note danger" role="alert" data-testid="error-banner">{query.error === "errors.ownerPart" && asked ? t("i_cost_part_wrong", { cost: money(asked) }) : errorText(t, query.error)}</p> : null;
  const jobLine = !job || booked ? null : job.revoked ? t("i_vendor_status_revoked") : job.unreachable ? vendorUnreachable(locale, job.vendorName) : job.linkOpen ? turn.idle ? null : t("i_vendor_status_open", { when: day(job.expiresAt) }) : t("i_vendor_status_expired");
  const check = turn.primary === "confirm" || turn.primary === "record" ? <RepairCostCheck action={actionConfirmVendor} ticketId={ticket.id} jobId={job!.jobId} savedPayer={job!.savedPayer} savedCost={job!.savedCost}
    reportedCost={job!.reportedCost!} currency={currency} locale={locale} look={CHECK} /> : null;
  const draft = turn.hasExpense && !booked && can.post ? <Link className="b4-lk" href={`/m/expenses/${ticket.expense_id}`} data-testid="repair-expense-view">{t("i_repair_saved_view")}</Link> : null;
  const bookedCost = booked ? <RepairCostBooked booked={booked} canOpen={can.post} currency={currency} t={t} locale={locale} look={BOOKED} /> : null;
  const primary = turn.primary === "confirm" ? check
    // 0 is saved: the card says why nothing can be booked, and the amount is changed in 修繕紀錄.
    : turn.primary === "record" ? <>{check}<Link className="b4-btn pri wide" href={open("record")} scroll={false}>{t("i_repair_history")}</Link></>
    : turn.primary === "sharing" ? <Link className="b4-btn pri wide" href={open("sharing")} scroll={false}>{share.review}</Link>
    : turn.primary === "dispatch" ? <Link className="b4-btn pri wide" href={open("dispatch")} scroll={false}>{ops.actDispatch}</Link>
    // A declined job is still open: the list's panel is the one that replaces it.
    : turn.primary === "panel" ? <Link className="b4-btn pri wide" href={`/m/tickets?panel=dispatch&ticket=${ticket.id}`}>{turn.declined ? brandV4TodayCopy(locale).again : ops.actDispatch}</Link>
    : turn.primary === "progress" ? <Link className="b4-btn pri wide" href={open("progress")} scroll={false}>{ops.actProgress}</Link> : null;

  return <div className="b4"><div className="b4-region"><section className="b4-repair b4-one-repair" data-testid="staff-repair-v4"><div className="b4-do">
    <Link className="b4-back" href="/m/tickets"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{brandV3NavigationCopy(locale).maintenance}</Link>
    <header><h1 className="b4-h1">{ticket.title}</h1><p className="b4-m">{can.home === false ? name(ticket.property_name) : <Link href={`/m/properties/${ticket.property_id}`} data-testid="repair-property">{name(ticket.property_name)}</Link>}{room ? ` ${room}` : ""}</p></header>
    {sheet ? null : problem}
    {query.saved ? <p className="b4-note" role="status" data-testid="repair-saved">{props.savedExpense ? <>{t("i_repair_saved_expense", { amount: money(ticket.final_cost!) })} <Link className="b4-lk" href={`/m/expenses/${props.savedExpense}`} data-testid="repair-saved-expense">{t("i_repair_saved_view")}</Link></> : t("i_saved")}</p> : null}
    {query.voided === "1" ? <p className="b4-note" role="status" data-testid="expense-voided">{t("i_expense_voided")}</p> : null}
    <RepairStepsV4 steps={turn.steps} locale={locale} />
    <div className="b4-turn"><p className="b4-say" data-testid="ticket-relay-lead">{turn.say}</p>
      {turn.why ? <p data-testid="ticket-relay-why">{turn.why}</p> : null}{primary}
      {job?.reported && draft ? <p data-testid="vendor-draft">{t("i_repair_expense_linked")} {draft}</p> : null}
      {sheet === "record" || !(relay?.state === "ready" && relay.view === "estimate") ? null : bookedCost}</div>
    {vendor || job || visiting || props.visitFailed ? <section className="b4-turn" aria-label={ops.vendor} data-testid="vendor-dispatch">
      {visitNotice ? <p role="status" data-testid="join-visit-ended">{visitNotice === "vendor" ? plt77.visitVendor : plt77.visitNone}</p> : visiting && turn.visitLine ? <p>{turn.visitLine}</p> : null}
      <dl className="b4-facts">{fact(ops.vendor, vendor ? job && !job.revoked && job.vendorHref ? <Link className="b4-lk" href={job.vendorHref} data-testid="vendor-page">{vendor}</Link> : vendor : visitNotice ? plt77.noVendor : "")}{fact(plt77.arrival, arrival)}
        {fact(copy.cost, job?.reported && job.reportedCost && !turn.ended ? money(job.reportedCost) : null, "vendor-reported")}
        {turn.ended && ticket.completed_on ? fact(t("i_repair_completed"), day(ticket.completed_on)) : null}
        {/* The vendor reported another amount than the one booked, or than staff closed the repair with: it is still said. */}
        {turn.ended && job?.reported && job.reportedCost && job.reportedCost !== (booked ? booked.cost : ticket.final_cost) ? fact(copy.cost, money(job.reportedCost), "vendor-reported") : null}
        {turn.ended && !booked && relay?.state === "ready" && relay.view === "estimate" && ticket.final_cost ? <>{fact(t("i_repair_final"), money(ticket.final_cost))}{fact(t("i_repair_bearer"), t(COST_BEARER_KEY[ticket.cost_bearer as keyof typeof COST_BEARER_KEY]))}</> : null}
        {job && !job.revoked ? <>{fact(t("i_vendor_phone"), job.phone)}{fact(ops.window, job.window)}</> : null}</dl>
      {jobLine && running ? <p className="b4-m" data-testid="vendor-job-status">{jobLine}</p> : null}
      {linked && !turn.declined && job?.lineMessage ? <VendorLineMessageLines locale={locale} message={job.lineMessage} vendor={vendor} /> : null}
      {job?.notificationOff && contactNotificationCopy[locale].off ? <p className="b4-m">{contactNotificationCopy[locale].off}</p> : null}
      {props.reopenedNotes.map(note => <p key={note} className="b4-note" data-testid="reopened-line-note">{note}</p>)}
      {props.visitFailed ? <div role="alert"><p>{vendorVisitCopy.unavailable}</p><Link className="b4-btn" href={page}>{vendorVisitCopy.retry}</Link></div> : null}
      {visiting && visit ? <div className="b4-keep b095-manager-visit" data-testid="b095-manager-visit"><Styles />
        {props.lineNote && (visit.state === "agreed" || visit.state === "question" && when) ? <p className="b095-line-note" data-testid="visit-line-note">{props.lineNote}</p> : null}
        {visitNotice ? null : <>{visit.state === "waiting" && visit.priorStart ? <p><s>{translate(copy, "proposed", { when: visitDisplay(visit.priorStart, visit.timezone) ?? "" })}</s></p> : null}
          {visit.proposalReason && (visit.state === "question" || visit.state === "waiting") ? <p>{translate(copy, "reason", { reason: visit.proposalReason })}</p> : null}
          {visit.phoneAgreed && recorder && visit.recordedAt ? <p className="b4-m">記下 {recorder}・{visitDisplay(visit.recordedAt, visit.timezone)}</p> : null}
          {visit.choice === "authorised_entry" && visit.chosenBy && visit.chosenAt ? <p className="b4-m">授權 {name(visit.chosenBy)}・{visitDisplay(visit.chosenAt, visit.timezone)}</p> : null}</>}
        {!running ? null : visit.choice === "home" || !visitNotice && visit.choice !== "authorised_entry" ? props.answer : null}
        {mayPhone && running && stopped && ![turn.say, turn.why, turn.visitLine].includes(stopped) ? <p data-testid="visit-agreement-refusal">{stopped}</p> : null}
        {canPhone ? <PhoneAgreementDialog words={words} scope={{ type: "staff", ticketId: ticket.id, reopenId: visit.reopenId }} timezone={visit.timezone} slots={visit.currentSlots} nowIso={props.nowIso}
          subject={`${ticket.title}・${vendor}`} prefill={visitNotice ? null : visitSelection(visit.start ?? visit.priorStart, visit.timezone)} /> : null}
      </div> : null}
      {/* A closed repair's link can still be open: then it can be withdrawn, and nothing else. */}
      {job && (!turn.ended && linked || job.linkOpen && writes) ? <div className="b4-row b4-ways">
        {linked && !turn.ended && !turn.declined ? <Link className="b4-lk" href={open("link")} scroll={false}>{ops.shareLink}</Link> : null}
        {writes && !turn.ended && job.linkOpen && !job.unreachable && job.sharing?.approved && !turn.declined ? <Link className="b4-lk" href={open("sharing")} scroll={false}>{share.review}</Link> : null}
        {writes && job.linkOpen && !job.confirmed ? <form action={actionRevokeVendor}><Hidden ticket={ticket.id} job={job.jobId} /><button className="b4-lk" type="submit" data-testid="vendor-revoke">{t("i_vendor_revoke")}</button></form> : null}
      </div> : null}
    </section> : null}
    <div className="b4-keep b4-asks">{props.asks}{props.reopen}</div>
    <div className="b4-keep b4-asks">{props.more}</div></div>
    <div className="b4-told"><section><h2 className="b4-h2">{copy.content}</h2>{ticket.description ? <p className="b4-words">{ticket.description}</p> : null}
      <dl className="b4-facts">{fact(t("i_repair_col_number"), `#${ticket.number}`)}{fact(t("i_repair_type"), repairTypeV4(ticket.category, locale))}{fact(t("i_repair_reported_at"), filed && day(filed.at))}</dl></section>
    {can.photos ? detail.photos.length ? <section><h2 className="b4-h2">{t("i_repair_photos")}</h2><RepairPhotosV4 photos={detail.photos} t={t} /></section> : null
      : detail.hiddenPhotoCount ? <section><h2 className="b4-h2">{t("i_repair_photos")}</h2><p className="b4-m">{t("i_repair_photo_noperm")}</p></section> : null}
    <section data-testid="staff-repair-thread"><h2 className="b4-h2">{t("i_repair_comment")}</h2>
      {said.length ? <ul className="b4-list" data-testid="repair-timeline">{said.map(entry => <li key={entry.id}><div><b>{entry.author}</b> <span className="b4-m">{day(entry.at)}{entry.internal ? `${locale === "en" ? ", " : "，"}${t("i_repair_internal")}` : ""}</span><br /><span className="b4-words">{entry.body}</span></div></li>)}</ul> : <p className="b4-m">{copy.noMessages}</p>}
      {writes || can.photos ? <details className="b4-say-more" open={Boolean(props.uploadRecovery?.draft?.items.length)}><summary className="b4-btn wide">{writes ? t("i_repair_comment") : t("i_repair_photo_add")}</summary><div className="b4-form">
        {writes ? <form className="b4-form" action={actionTicketComment}><Hidden ticket={ticket.id} /><input type="hidden" name="returnTo" value="staff" />
          <label className="b4-f">{t("i_repair_comment")}<textarea className="b4-inp" name="body" rows={3} required placeholder={t("i_repair_comment_ph")} data-testid="repair-comment" /></label>
          <Internal t={t} /><button className="b4-btn wide" type="submit" data-testid="repair-comment-send">{t("i_repair_comment_send")}</button></form> : null}
        {can.photos ? <RepairUploadV4 ticketId={ticket.id} t={t} locale={locale} allowInternal={writes} recovery={props.uploadRecovery} /> : null}</div></details> : null}</section></div>
    <div className="b4-after"><div className="b4-row b4-ways">
      {turn.canDispatch && turn.primary !== "dispatch" && !turn.ended ? <Link className="b4-lk" href={open("dispatch")} scroll={false}>{ops.actDispatch}</Link> : null}
      {writes && can.progress && turn.primary !== "progress" && !turn.ended ? <Link className="b4-lk" href={open("progress")} scroll={false}>{ops.actProgress}</Link> : null}
      {turn.primary === "record" ? null : <Link className="b4-lk" href={open("record")} scroll={false}>{t("i_repair_history")}</Link>}
      <Link className="b4-lk" href={open("history")} scroll={false}>{t("i_repair_timeline")}</Link></div>
    {writes ? null : <p className="b4-m">{t("i_repair_readonly_role")}</p>}</div>
  </section>
  {sheet === "dispatch" && turn.canDispatch ? <SheetV4 title={job ? brandV4TodayCopy(locale).again : ops.dispatchTitle} {...sheetProps}>{problem}<VendorForms ticket={ticket.id} vendors={vendors} picked={query.vendor} window={job?.window ?? ""} t={t} /></SheetV4>
    : sheet === "sharing" && writes && job?.linkOpen && !job.unreachable && job.sharing ? <SheetV4 title={share.review} {...sheetProps}>{problem}<form action={actionApproveVendorSharing} className="b4-form" data-testid="vendor-sharing-form"><Hidden ticket={ticket.id} job={job.jobId} />
      <p>{share.guidance}</p>{job.sharing.approved ? <p>{share.approved}</p> : null}
      <label className="b4-f">{share.description}<textarea className="b4-inp" name="description" rows={5} defaultValue={job.sharing.description ?? ""} maxLength={10000} /></label>
      {job.sharing.photos.length ? <fieldset className="b4-photo-pick"><legend className="b4-legend">{share.photos}</legend>{job.sharing.photos.map((photo, index) => <div key={photo.id}><label className="b4-ck"><input type="checkbox" name="attachmentIds" value={photo.id} />
        {/* eslint-disable-next-line @next/next/no-img-element -- a short-lived signed URL */}
        <img src={`/api/tickets/photos/${photo.id}`} alt="" /><span>{t("i_repair_photo_alt", { n: index + 1 })}</span></label><a className="b4-lk" href={`/api/tickets/photos/${photo.id}`} target="_blank" rel="noreferrer" aria-label={`${ops.view} ${t("i_repair_photo_alt", { n: index + 1 })}`}>{ops.view}</a></div>)}</fieldset> : null}
      <button className="b4-btn pri wide" type="submit">{share.approve}</button></form></SheetV4>
    : sheet === "link" && linked ? <SheetV4 title={ops.shareLink} {...sheetProps}><div className="b4-share"><p>{translate(copy, "linkHint", { days: VENDOR_LINK_DAYS })}</p><DispatchLink quiet={job!.lineMessage === "sent" || job!.lineMessage === "sentFirst"} link={job!.link} shareLabel={ops.shareLink} copyLabel={ops.copyLink} copied={ops.copied} failed={ops.copyFailed} /></div></SheetV4>
    : sheet === "record" ? <SheetV4 title={t("i_repair_history")} {...sheetProps}>{problem}<RecordForm ticket={ticket} currency={currency} canWrite={writes} canPost={can.post} hasExpense={turn.hasExpense} t={t} locale={locale}
      booked={bookedCost} draft={draft} waitingCost={turn.checks ? Number(job!.reportedCost) : 0} /></SheetV4>
    : sheet === "history" ? <SheetV4 title={t("i_repair_timeline")} {...sheetProps}><ul className="b4-list">{detail.comments.filter(entry => entry.status_to).map(entry => <li key={entry.id}><div><b>{entry.author}</b> <span className="b4-m">{day(entry.at)}</span><br />{entry.status_from ? `${t(statusKey(entry.status_from))} → ${t(statusKey(entry.status_to!))}` : t("i_repair_filed")}</div></li>)}</ul></SheetV4>
    : sheet === "progress" ? props.progress : null}
  </div></div>;
}

const Internal = ({ t }: { t: T }) => <label className="b4-ck"><input type="checkbox" name="internal" /><span>{t("i_repair_internal")}<br /><span className="b4-m">{t("i_repair_internal_hint")}</span></span></label>;

/** 派工 to a vendor, and a new vendor in the same panel (`m-dispatch`, `m-novendor`): the two forms of the 3.0 page. */
function VendorForms({ ticket, vendors, picked, window, t }: { ticket: string; vendors: VendorChoice[]; picked?: string; window: string; t: T }) {
  const add = <form action={actionAddVendor} className="b4-form" data-testid="vendor-add-form"><Hidden ticket={ticket} />
    <label className="b4-f">{t("i_vendor_name")}<input className="b4-inp" name="vendorName" required defaultValue="" /></label>
    <label className="b4-f">{t("i_vendor_trade")}<select className="b4-inp" name="vendorTrade" required defaultValue=""><option value="">{t("i_choose")}</option>{VENDOR_CATEGORIES.map(category => <option key={category} value={category}>{t(VENDOR_CATEGORY_KEY[category])}</option>)}</select></label>
    <label className="b4-f">{t("i_vendor_phone")}<input className="b4-inp" name="vendorPhone" type="tel" required defaultValue="" /></label>
    <button className={vendors.length ? "b4-btn wide" : "b4-btn pri wide"} type="submit">{t("i_vendor_add_title")}</button></form>;
  if (!vendors.length) return <div className="b4-form" data-testid="vendor-empty"><p>{t("i_vendor_none")}<br /><span className="b4-m">{t("i_vendor_none_hint")}</span></p>{add}</div>;
  return <div className="b4-form"><form action={actionDispatchVendor} className="b4-form" data-testid="vendor-dispatch-form"><Hidden ticket={ticket} />
    <label className="b4-f">{t("i_vendor_pick")}<select className="b4-inp" name="vendorId" required defaultValue={vendors.some(v => v.id === picked) ? picked : ""}><option value="">{t("i_vendor_choose")}</option>{vendors.map(v => <option key={v.id} value={v.id}>{vendorLine(v, t)}</option>)}</select></label>
    <label className="b4-f">{t("i_vendor_contact_hours")}<input className="b4-inp" name="contactWindow" required data-required-message={t("i_vendor_contact_hours_empty")} defaultValue={window} /></label>
    <p className="b4-m">{t("i_vendor_record_only")}<br />{t("i_vendor_notify_tenant")}<br />{t("i_vendor_notify_tenant_hint")}</p>
    <button className="b4-btn pri wide" type="submit">{t("i_vendor_dispatch_send")}</button></form>
    <details><summary className="b4-lk">{t("i_vendor_add")}</summary>{add}</details></div>;
}

/** 修繕紀錄 (`m-record`): the 3.0 form field by field. */
function RecordForm({ ticket, currency, canWrite, canPost, hasExpense, booked, draft, t, locale, waitingCost }: { ticket: Detail["ticket"]; currency: string; canWrite: boolean; canPost: boolean; hasExpense: boolean; /** What stands for cost and payer once they are booked, and the way to a draft. */ booked: ReactNode; draft: ReactNode; t: T; locale: Locale; waitingCost: number }) {
  const field = (label: string, name: string, value: string, extra: object = {}) => <label className="b4-f">{label}<input className="b4-inp" name={name} defaultValue={value} {...extra} /></label>;
  return <form action={canWrite ? actionSaveRepair : undefined} autoComplete="off" data-testid="repair-record"><fieldset className="b4-form b4-plain" disabled={!canWrite}><Hidden ticket={ticket.id} />
    <RepairSeen ticket={ticket} booked={Boolean(booked)} />
    <label className="b4-f">{t("i_status")}<select className="b4-inp" name="status" defaultValue={ticket.status}>{REPAIR_STATUSES.map(status => <option key={status} value={status}>{t(statusKey(status))}</option>)}</select></label>
    {field(`${t("i_repair_estimate")} (${currency})`, "estimated", minorToInput(ticket.estimated_cost), { inputMode: "decimal" })}
    {booked ?? <>{field(`${t("i_repair_final")} (${currency})`, "finalCost", minorToInput(ticket.final_cost), { inputMode: "decimal" })}
    <div><label className="b4-f">{t("i_repair_bearer")}<select className="b4-inp" name="costBearer" defaultValue={ticket.cost_bearer} aria-describedby="repair-payer-note">{Object.entries(COST_BEARER_KEY).map(([value, key]) => <option key={value} value={value}>{t(key)}</option>)}</select></label><RepairPayerNote message={t("i_expense_payer")} /></div></>}
    {field(t("i_repair_scheduled"), "scheduledOn", ticket.scheduled_on ?? "", { type: "date" })}
    {field(t("i_repair_completed"), "completedOn", ticket.completed_on ?? "", { type: "date" })}
    <label className="b4-f">{t("i_note")}<textarea className="b4-inp" name="note" rows={3} defaultValue="" /></label>
    {canWrite ? <Internal t={t} /> : null}
    {booked ? null : hasExpense ? <p data-testid="repair-expense-linked">{t("i_repair_expense_linked")} {draft}</p>
      : canPost && canWrite ? <div className="b4-post"><RepairPostExpense label={t("i_repair_post_expense")} hint={t("i_repair_expense_hint")} currency={currency} locale={locale} waitingCost={waitingCost} /></div> : null}
    {canWrite ? <button className="b4-btn pri wide" type="submit" data-testid="repair-save">{t("i_repair_save")}</button> : null}</fieldset></form>;
}
