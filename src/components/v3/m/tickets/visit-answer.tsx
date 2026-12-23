import React from "react";
import Link from "@/components/link";
import { staffVisitAnswerCopy } from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import { brandV3TenantVisitCopy, fill } from "../../../../i18n/lanes/brand-v3-tenant-visit";
import { vendorVisitCopy } from "../../../../i18n/lanes/brand-v3-vendor-visit";
import { visitDisplay } from "../../../../lib/b095-visit-time";
import { displaySampleName } from "../../../../sample-name";
import type { StaffVisit } from "../../../../server/b095-vendor-visit";
import { leaseInviteCardsV3 } from "../../../../server/invite-card";
import { actionRecordStaffAnswer } from "../../../../server/staff-visit-actions";
import { loadStaffAnswer } from "../../../../server/staff-visit-answer";
import type { Session } from "../../../../server/types";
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

/** Inside 「來訪」 when the tenant is home (AC3, AC4, AC6): the times, and by whom and when they were written down. */
export async function VisitAnswer(props: Props) {
  const { session, ticketId, visit } = props;
  const read = await load(props).catch(() => null);
  // Never the plain line on a failed read: it would show a recorded answer as the tenant's own.
  if (!read) return <Unavailable ticketId={ticketId} />;
  const { answer, notice } = read, copy = staffVisitAnswerCopy(session.locale), tenantCopy = brandV3TenantVisitCopy(session.locale);
  const recorded = answer?.recorded;
  return <>
    {recorded ? <p data-testid="visit-answer-recorded">{fill(copy.recorded, { slots: recorded.slots.map(s => tenantCopy.slots[s]).join(tenantCopy.slotJoin),
      staff: recorded.by ?? "管理方", date: visitDisplay(recorded.at, visit.timezone)?.split(" ")[0] ?? "" })}</p>
      : visit.currentSlots.length ? <p>{vendorVisitCopy.tenantSlots}：{visit.currentSlots.map(s => vendorVisitCopy.slot[s]).join("、")}</p> : null}
    {notice ? <p data-testid="visit-not-joined">{fill(copy[notice.line], { name: notice.name })}</p> : null}
    {/* Also after a cancelled join, which left no answer (PLT-77-AC11): the card says so itself. */}
    {answer?.canRecord && !answer.reopened ? <RecordAnswerDialog key={recorded?.at ?? ""} ticketId={ticketId} reopenId={answer.reopenId} tenants={answer.tenants} slots={recorded?.slots ?? []}
      locale={session.locale} action={actionRecordStaffAnswer} /> : null}
  </>;
}

/** 「來訪」 while nobody knows when the tenant is home (AC2). Nothing on an ended repair; VisitAgainCard has a reopened one (AC8). */
export async function VisitAnswerCard(props: Props) {
  const read = await load(props).catch(() => null), copy = staffVisitAnswerCopy(props.session.locale);
  if (read && (!read.answer?.canRecord || read.answer.reopened)) return null;
  return <section className="card pad b095-manager-visit" data-testid="b095-manager-visit-unknown">
    <h2>來訪</h2>
    {read?.answer ? <><p className="b095-visit-lead">{copy.unknown}</p>
      <RecordAnswerDialog ticketId={props.ticketId} reopenId={read.answer.reopenId} tenants={read.answer.tenants} slots={[]} locale={props.session.locale} action={actionRecordStaffAnswer} /></>
      : <Unavailable ticketId={props.ticketId} />}
  </section>;
}
