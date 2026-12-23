import { randomUUID } from "node:crypto";
import React from "react";
import Link from "@/components/link";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { staffVisitAnswerCopy } from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import { vendorVisitCopy, visitAgainCopy } from "../../../../i18n/lanes/brand-v3-vendor-visit";
import { loadStaffVisitAgain } from "../../../../server/b095-vendor-visit";
import { leaseInviteCardsV3 } from "../../../../server/invite-card";
import { actionRecordStaffAnswer } from "../../../../server/staff-visit-actions";
import { loadStaffAnswer } from "../../../../server/staff-visit-answer";
import { displaySampleName } from "../../../../sample-name";
import type { Session } from "../../../../server/types";
import { InviteCardV3 } from "../invite-card";
import { RecordAnswerDialog } from "./record-answer";

async function load(session: Session, ticketId: string) {
  const again = await loadStaffVisitAgain(session, ticketId);
  if (!again) return null;
  const answer = await loadStaffAnswer(session, ticketId);
  // Somebody answered between the two reads.
  if (!answer?.reopened) return null;
  const { tenants, tenantLeft, reopenId, canRecord } = answer;
  // The one who has joined and is silent; or, with no account on the lease, the first of them, with the invitation.
  const joined = tenants.find(t => answer.joined.includes(t.contactId)), silent = tenantLeft ? undefined : joined ?? tenants[0];
  // cards null: this person may not see invitations.
  const cards = silent && !joined ? await leaseInviteCardsV3(session, again.leaseId) : null;
  return { leaseId: again.leaseId, tenants, tenantLeft, reopenId, canRecord, joined: Boolean(joined), name: silent ? displaySampleName(silent.name) : "",
    invite: cards?.find(c => c.contactId === silent?.contactId) };
}

/**
 * MGT-205-AC8: a reopened repair waits for a new answer. A tenant who has joined can choose on their own page; staff
 * can also call any tenant and write the answer down, joined or not. For one who hasn't joined the invitation (MGT-160) stays
 * beside it. When the repair belongs to somebody who has moved out, staff ask whoever lives there (AC12). The
 * database says which it is, again when the answer is saved. When nobody can answer any more, it says so. Nothing when
 * the repair doesn't wait.
 */
export async function VisitAgainCard({ session, ticketId }: { session: Session; ticketId: string }) {
  const copy = visitAgainCopy(session.locale);
  const read = await load(session, ticketId).then(value => ({ value })).catch(() => null);
  if (!read) return <section className="card pad" role="alert"><p>{vendorVisitCopy.unavailable}</p>
    <Link className="btn" href={`/m/tickets/${ticketId}`}>{vendorVisitCopy.retry}</Link></section>;
  if (!read.value) return null;
  const { leaseId, tenants, tenantLeft, reopenId, canRecord, joined, name, invite } = read.value;
  const lead = !tenants.length ? copy.nobody : tenantLeft ? staffVisitAnswerCopy(session.locale).unknown : (joined ? copy.joined : copy.notJoined).replace("{name}", () => name);
  return <section className="card pad b095-manager-visit" data-testid="b095-manager-visit-again">
    {/* Without vendor_job_v3 the page has no visit block that brings these styles. */}
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/ticket-visit.css" />
    <h2>來訪</h2>
    <p className="b095-visit-lead">{lead}</p>
    {canRecord ? <RecordAnswerDialog ticketId={ticketId} reopenId={reopenId} tenants={tenants} slots={[]} locale={session.locale} action={actionRecordStaffAnswer} /> : null}
    {invite ? <>
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="/brand/v3/invite-card.css" />
      <InviteCardV3 key={invite.contactId} inline kind="tenant" contactId={invite.contactId} leaseId={leaseId} hostTicketId={ticketId}
        title={inviteCardCopy(session.locale).tenantTitle.replace("{name}", () => name)} name={name} data={invite.data}
        requestId={randomUUID()} locale={session.locale} />
    </> : null}
  </section>;
}
