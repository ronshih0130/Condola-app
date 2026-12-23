import { randomUUID } from "node:crypto";
import React from "react";
import Link from "@/components/link";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { vendorVisitCopy, visitAgainCopy } from "../../../../i18n/lanes/brand-v3-vendor-visit";
import { loadStaffVisitAgain } from "../../../../server/b095-vendor-visit";
import { leaseInviteCardsV3 } from "../../../../server/invite-card";
import { displaySampleName } from "../../../../sample-name";
import type { Session } from "../../../../server/types";
import { InviteCardV3 } from "../invite-card";

async function load(session: Session, ticketId: string) {
  const again = await loadStaffVisitAgain(session, ticketId);
  // cards null: this person may not see invitations, so the page can't say who has joined.
  return { again, cards: again ? await leaseInviteCardsV3(session, again.leaseId) : null };
}

/**
 * MGT-205-AC8: a reopened repair waits for the tenant to choose the times again, and staff have no control for it here.
 * When none of the tenants who can choose has joined, the main one's invitation (MGT-160) is right there. Rendered only
 * for a repair without an answer; nothing when it was not reopened.
 */
export async function VisitAgainCard({ session, ticketId }: { session: Session; ticketId: string }) {
  const copy = visitAgainCopy(session.locale);
  const read = await load(session, ticketId).catch(() => null);
  if (!read) return <section className="card pad" role="alert"><p>{vendorVisitCopy.unavailable}</p>
    <Link className="btn" href={`/m/tickets/${ticketId}`}>{vendorVisitCopy.retry}</Link></section>;
  const { again, cards } = read;
  if (!again) return null;
  const waiting = again.tenants.map(t => cards?.find(c => c.contactId === t.contactId));
  const first = waiting.every(Boolean) ? waiting[0] : undefined;
  const name = first ? displaySampleName(first.name) : "";
  return <section className="card pad b095-manager-visit" data-testid="b095-manager-visit-again">
    <h2>來訪</h2>
    <p className="b095-visit-lead">{first ? copy.notJoined.replace("{name}", () => name) : copy.joined}</p>
    {first ? <>
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="/brand/v3/invite-card.css" />
      <InviteCardV3 key={first.contactId} inline kind="tenant" contactId={first.contactId} leaseId={again.leaseId} hostTicketId={ticketId}
        title={inviteCardCopy(session.locale).tenantTitle.replace("{name}", () => name)} name={name} data={first.data}
        requestId={randomUUID()} locale={session.locale} />
    </> : null}
  </section>;
}
