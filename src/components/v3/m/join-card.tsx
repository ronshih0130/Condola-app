import React from "react";
import { randomUUID } from "node:crypto";
import Link from "@/components/link";
import { plt77 as copy } from "../../../i18n/lanes/brand-v3-plt77";
import { actionCancelJoin } from "../../../server/join-cancel-action";
import type { JoinCard } from "../../../server/join-card";
import { displaySampleName } from "../../../server/sandbox-data";
import { CancelJoin, JoinInviteArea } from "./join-cancel";

function Records({ card }: { card: JoinCard }) {
  return card.records.length > 0 && <ul className="v3-join-records" data-testid="join-records">
    {card.records.map(x => <li key={x.id}>{copy.record(x.by, x.at, x.reason)}</li>)}
  </ul>;
}

/** PLT-74-AC7 and PLT-77-AC1. Only an administrator gets the link; the server refuses everyone else too. */
function JoinedCard({ card, kind, contactId, name }: { card: JoinCard; kind: "tenant" | "owner"; contactId: string; name: string }) {
  const { method, at, offer, practice } = card.joined!;
  return <section className="v3-invite" data-testid="join-card" aria-labelledby={`join-card-${contactId}`}>
    <h2 id={`join-card-${contactId}`}>{copy.joined}</h2>
    <dl className="v3-invite-kv">
      <div><dt>{copy.method}</dt><dd>{method ? copy[method] : copy.none}</dd></div>
      <div><dt>{copy.joinedAt}</dt><dd className="num">{at ?? copy.none}</dd></div>
    </dl>
    <p>{copy.check[kind]}</p>
    {offer ? <div className="v3-invite-actions"><CancelJoin contactId={contactId} name={name} offer={offer}
      idempotencyKey={randomUUID()} action={actionCancelJoin} /></div> : !practice && <p>{copy.askAdmin}</p>}
    <Records card={card} />
  </section>;
}

/** Everything PLT-77 adds beside the contact card. `children` is the page's existing invitation card, if it has one. */
export function JoinCardV3({ card, kind, contactId, name, live = false, edit, children }: {
  card: JoinCard; kind: "tenant" | "owner"; contactId: string; name: string; live?: boolean; edit?: React.ReactNode; children?: React.ReactNode;
}) {
  const shown = displaySampleName(name);
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/invite-card.css" />
    {!card.joined && !live && <p className="v3-join-notice" role="status" data-testid="join-cancelled">
      {copy.cancelled}{card.promise && copy.again}</p>}
    {!card.joined && !live && card.promise && card.emailTaken && <p className="v3-join-notice" data-testid="join-email-taken">{copy.emailTaken[kind]}</p>}
    {card.payees.length > 0 && <section className="v3-invite" data-testid="join-payees">
      <p>{copy.payee}</p>
      <ul className="v3-join-visits">{card.payees.map(x => <li key={x.propertyId}>
        <Link className="v3-invite-text" href={`/m/properties/${encodeURIComponent(x.propertyId)}/financial`}>{displaySampleName(x.name)}</Link></li>)}</ul>
    </section>}
    {card.visits.length > 0 && <section className="v3-invite" data-testid="join-visits" aria-labelledby={`join-visits-${contactId}`}>
      <h2 id={`join-visits-${contactId}`}>{copy.visits}</h2>
      <ul className="v3-join-visits">{card.visits.map(x => <li key={x.ticketId}><span>{displaySampleName(x.title)}</span>
        <Link className="v3-invite-text" href={`/m/tickets/${encodeURIComponent(x.ticketId)}`}>{copy.openVisit}</Link></li>)}</ul>
    </section>}
    {card.joined ? <JoinedCard card={card} kind={kind} contactId={contactId} name={shown} />
      : <JoinInviteArea kind={kind} live={live} closed={card.closed} edit={edit} records={<Records card={card} />}>{children}</JoinInviteArea>}
  </>;
}
