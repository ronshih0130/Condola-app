import { randomUUID } from "node:crypto";
import React from "react";
import Link from "@/components/link";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { staffVisitAnswerCopy } from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import { vendorVisitCopy, visitAgainCopy } from "../../../../i18n/lanes/brand-v3-vendor-visit";
import { loadStaffVisitAgain } from "../../../../server/b095-vendor-visit";
import { leaseInviteCardsV3 } from "../../../../server/invite-card";
import { actionRecordStaffAnswer } from "../../../../server/staff-visit-actions";
import { askable, loadStaffAnswer } from "../../../../server/staff-visit-answer";
import { displaySampleName } from "../../../../sample-name";
import type { Session } from "../../../../server/types";
import { InviteCardV3 } from "../invite-card";
import { RecordAnswerDialog } from "./record-answer";

async function load(session: Session, ticketId: string) {
  const again = await loadStaffVisitAgain(session, ticketId);
  if (!again) return null;
  const answer = await loadStaffAnswer(session, ticketId), waits = answer?.canRecord === true && answer.reopened;
  const tenants = answer ? askable(answer) : [], tenant = waits ? tenants[0] : undefined;
  // cards null: this person may not see invitations.
  const cards = tenant && !answer?.tenantLeft ? await leaseInviteCardsV3(session, again.leaseId) : null;
  return { leaseId: again.leaseId, nobody: !again.tenants.length && !tenant, left: answer?.tenantLeft === true, reopenId: answer?.reopenId ?? null, tenants, tenant,
    invite: cards?.find(c => c.contactId === tenant?.contactId) };
}

/**
 * MGT-205-AC8: a reopened repair waits for a new answer. A tenant who has joined chooses on their own page and staff have no
 * control here. For one who hasn't, staff call and write the answer down; the invitation (MGT-160) stays beside it. When the
 * repair belongs to somebody who has moved out, staff ask whoever lives there (AC12). The
 * database says which it is, again when the answer is saved. When nobody can answer any more, it says so. Nothing when
 * the repair doesn't wait.
 */
export async function VisitAgainCard({ session, ticketId }: { session: Session; ticketId: string }) {
  const copy = visitAgainCopy(session.locale);
  const read = await load(session, ticketId).then(value => ({ value })).catch(() => null);
  if (!read) return <section className="card pad" role="alert"><p>{vendorVisitCopy.unavailable}</p>
    <Link className="btn" href={`/m/tickets/${ticketId}`}>{vendorVisitCopy.retry}</Link></section>;
  if (!read.value) return null;
  const { leaseId, nobody, left, reopenId, tenants, tenant, invite } = read.value, name = tenant ? displaySampleName(tenant.name) : "";
  return <section className="card pad b095-manager-visit" data-testid="b095-manager-visit-again">
    {/* Without vendor_job_v3 the page has no visit block that brings these styles. */}
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/ticket-visit.css" />
    <h2>來訪</h2>
    <p className="b095-visit-lead">{nobody ? copy.nobody : tenant && left ? staffVisitAnswerCopy(session.locale).unknown : tenant ? copy.notJoined.replace("{name}", () => name) : copy.joined}</p>
    {tenant ? <RecordAnswerDialog ticketId={ticketId} reopenId={reopenId} tenants={tenants} slots={[]} locale={session.locale} action={actionRecordStaffAnswer} /> : null}
    {invite ? <>
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="/brand/v3/invite-card.css" />
      <InviteCardV3 key={invite.contactId} inline kind="tenant" contactId={invite.contactId} leaseId={leaseId} hostTicketId={ticketId}
        title={inviteCardCopy(session.locale).tenantTitle.replace("{name}", () => name)} name={name} data={invite.data}
        requestId={randomUUID()} locale={session.locale} />
    </> : null}
  </section>;
}
