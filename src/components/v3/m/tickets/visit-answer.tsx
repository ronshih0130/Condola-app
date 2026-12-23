import React from "react";
import Link from "@/components/link";
import { makeT } from "../../../../i18n";
import { staffVisitAnswerCopy } from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import { brandV3TenantVisitCopy, fill } from "../../../../i18n/lanes/brand-v3-tenant-visit";
import { ticketRelayCopy } from "../../../../i18n/lanes/brand-v3-ticket-relay";
import { vendorVisitCopy, visitAgainCopy } from "../../../../i18n/lanes/brand-v3-vendor-visit";
import { visitDisplay, visitSelection } from "../../../../lib/b095-visit-time";
import { displaySampleName } from "../../../../sample-name";
import { SLOT_KINDS } from "../../../../server/b088-visit-rules";
import type { AgreementRefusal, StaffVisit } from "../../../../server/b095-vendor-visit";
import { leaseInviteCardsV3 } from "../../../../server/invite-card";
import { actionRecordStaffAnswer } from "../../../../server/staff-visit-actions";
import { loadStaffAnswer, type StaffAnswer } from "../../../../server/staff-visit-answer";
import type { Session } from "../../../../server/types";
import { PhoneAgreementDialog, type PhoneAgreementAsk } from "../../vendor/vendor-visit-phone";
import { RecordAnswerDialog } from "./record-answer";

type Props = { session: Session; ticketId: string; visit: StaffVisit };

/** What the page asks staff to do for a tenant who gets no notice (AC6). A time agreed by phone needs no line. */
function notJoinedLine(visit: StaffVisit): "agreedNotJoined" | "offeredNotJoined" | null {
  if (visit.state === "question") return "offeredNotJoined";
  return visit.state === "agreed" && !visit.phoneAgreed && visit.autoSlot ? "agreedNotJoined" : null;
}
async function load({ session, ticketId, visit }: Props) {
  const answer = await loadStaffAnswer(session, ticketId), line = notJoinedLine(visit);
  const tenant = answer?.tenants.length === 1 ? answer.tenants[0] : undefined;
  // cards null: this person may not see invitations, so the page can't say who has joined.
  const cards = answer && tenant && line ? await leaseInviteCardsV3(session, answer.leaseId) : null;
  return { answer, notice: tenant && line && cards?.some(c => c.contactId === tenant.contactId) ? { line, name: displaySampleName(tenant.name) } : null };
}
function Unavailable({ ticketId }: { ticketId: string }) {
  return <div role="alert"><p>{vendorVisitCopy.unavailable}</p>
    <Link className="btn" href={`/m/tickets/${ticketId}`}>{vendorVisitCopy.retry}</Link></div>;
}

/** What the company has to know about somebody who has moved out: who agreed to the visit ahead, who took 授權進入 back. */
export function VisitFacts({ answer, visit, session }: { answer: StaffAnswer; visit: StaffVisit; session: Session }) {
  const copy = staffVisitAnswerCopy(session.locale), left = answer.agreedByLeft, nobody = answer.agreedByNobody, back = answer.withdrawn;
  return <>
    {left ? <p role="status" data-testid="visit-agreed-by-left">{fill(left.livedIn ? copy.leftLivedIn : copy.leftEmpty, { name: displaySampleName(left.name) })}</p> : null}
    {nobody ? <p role="status" data-testid="visit-agreed-by-nobody">{nobody.livedIn ? copy.nobodyLivedIn : copy.nobodyEmpty}</p> : null}
    {back ? <p data-testid="visit-withdrawn">{brandV3TenantVisitCopy(session.locale).withdraw} {displaySampleName(back.name)}・{visitDisplay(back.at, visit.timezone)}</p> : null}
  </>;
}

/** The tenant and their times in 「記下電話約好的時間」, and why no time can be agreed: in place of the button, and in the open form when it
 * changed meanwhile (AC13). */
export function agreementAsk(answer: StaffAnswer, vendor: string, locale: Session["locale"]): PhoneAgreementAsk & { refused: Record<AgreementRefusal, string> } {
  const copy = staffVisitAnswerCopy(locale), tenantCopy = brandV3TenantVisitCopy(locale), why = ticketRelayCopy(locale).why;
  const refused = { no_version: vendorVisitCopy.estimateFirst, work_not_allowed: vendorVisitCopy.estimateApproval,
    link: why.blocked_link, unshared: why.blocked_unshared, undecided: fill(copy.vendorUndecided, { name: vendor }), declined: why.blocked_declined };
  return { tenants: answer.tenants.map(t => ({ contactId: t.contactId, name: displaySampleName(t.name) })), kinds: SLOT_KINDS.map(kind => ({ kind, label: tenantCopy.slots[kind] })),
    which: copy.whichAsked, when: copy.slotsLabel, refused, changed: makeT(locale)("i_join_changed"), failed: tenantCopy.saveFailed };
}

/** Inside 「來訪」 (AC3, AC4, AC6): the times, and by whom and when they were written down. */
export async function VisitAnswer(props: Props & {
  /** For a time agreed by phone; vendor null: nobody could come. */
  phone?: { subject: string; vendor: string | null; nowIso: string };
}) {
  const { session, ticketId, visit, phone } = props;
  const read = await load(props).catch(() => null);
  // Never the plain line on a failed read: it would show a recorded answer as the tenant's own.
  if (!read) return <Unavailable ticketId={ticketId} />;
  const { answer, notice } = read, copy = staffVisitAnswerCopy(session.locale), tenantCopy = brandV3TenantVisitCopy(session.locale);
  const recorded = answer?.recorded, nobody = answer?.agreedByNobody;
  // A visit is ahead that nobody living there agreed to (AC13). Staff call the tenant and save the time; with it whom they called and when
  // that tenant is home, unless the tenant has answered in the app. The visit stands until it is saved.
  const ask = answer && nobody && phone?.vendor && (nobody.canRecord || (visit.choice === "home" && visit.state === "agreed")) ? agreementAsk(answer, phone.vendor, session.locale) : null;
  return <>
    {answer ? <VisitFacts answer={answer} visit={visit} session={session} /> : null}
    {recorded ? <p data-testid="visit-answer-recorded">{fill(copy.recorded, { name: displaySampleName(recorded.name), slots: recorded.slots.map(s => tenantCopy.slots[s]).join(tenantCopy.slotJoin),
      staff: recorded.by ?? "管理方", date: visitDisplay(recorded.at, visit.timezone)?.split(" ")[0] ?? "" })}</p>
      : visit.choice === "home" && visit.currentSlots.length ? <p>{vendorVisitCopy.tenantSlots}：{visit.currentSlots.map(s => vendorVisitCopy.slot[s]).join("、")}</p> : null}
    {/* While a time can still be agreed. Somebody who hasn't joined has the line below, which says what to do. */}
    {recorded && answer?.recordedForOther && visit.blocker !== "closed" && !notice ? <p data-testid="visit-answer-other">{fill(copy.recordedForOther, { name: displaySampleName(recorded.name) })}</p> : null}
    {notice ? <p data-testid="visit-not-joined">{fill(copy[notice.line], { name: notice.name })}</p> : null}
    {/* Also after a cancelled join, which left no answer (PLT-77-AC11): the card says so itself. Without any answer the card below asks. */}
    {answer?.canRecord && visit.choice === "home" ? <RecordAnswerDialog key={recorded?.at ?? ""} ticketId={ticketId} reopenId={answer.reopenId} tenants={answer.tenants} slots={recorded?.slots ?? []}
      locale={session.locale} action={actionRecordStaffAnswer} /> : null}
    {!ask || !nobody || !phone ? null : nobody.refusal ? <p data-testid="visit-agreement-refusal">{ask.refused[nobody.refusal]}</p>
      : nobody.canRecord || visit.blocker === null ? <PhoneAgreementDialog scope={{ type: "staff", ticketId, reopenId: visit.reopenId }} timezone={visit.timezone} slots={nobody.canRecord ? [] : visit.currentSlots}
        nowIso={phone.nowIso} subject={`${phone.subject}・${phone.vendor}`} prefill={visitSelection(visit.start, visit.timezone)} ask={nobody.canRecord ? ask : undefined} /> : null}
  </>;
}

/** Why no time can be set yet, and what helps (AC2, AC11). */
export function noAnswerLead(answer: StaffAnswer, locale: Session["locale"]): string {
  const copy = staffVisitAnswerCopy(locale), { tenants } = answer;
  if (!tenants.length) return visitAgainCopy(locale).nobody;
  if (answer.tenantLeft) return copy.unknown;
  const joined = tenants.find(t => answer.joined.includes(t.contactId)), of = (t: { name: string }) => ({ name: displaySampleName(t.name) });
  return joined ? fill(copy.joinedSilent, of(joined)) : tenants.length === 1 ? fill(copy.notJoined, of(tenants[0])) : copy.noneJoined;
}
/** 「來訪」 while no answer counts (AC2, AC11). Nothing on an ended repair; VisitAgainCard has a reopened one (AC8). */
export async function VisitAnswerCard(props: Props) {
  const read = await load(props).catch(() => null);
  if (read && (!read.answer?.waits || read.answer.reopened)) return null;
  return <section className="card pad b095-manager-visit" data-testid="b095-manager-visit-unknown">
    <h2>來訪</h2>
    {read?.answer ? <><p className="b095-visit-lead">{noAnswerLead(read.answer, props.session.locale)}</p>
      {/* The visit that is over, if any, has its own card, which already says who took 授權進入 back. */}
      {props.visit.state === "none" ? <VisitFacts answer={read.answer} visit={props.visit} session={props.session} /> : null}
      {read.answer.canRecord ? <RecordAnswerDialog ticketId={props.ticketId} reopenId={read.answer.reopenId} tenants={read.answer.tenants} slots={[]} locale={props.session.locale} action={actionRecordStaffAnswer} /> : null}</>
      : <Unavailable ticketId={props.ticketId} />}
  </section>;
}
