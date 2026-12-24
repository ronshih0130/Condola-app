import React from "react";
import Link from "@/components/link";
import { dictionary, type Locale } from "../../../i18n";
import { sentSettlementCopy } from "../../../i18n/lanes/brand-v3-sent-settlement";
import { formatDate } from "../../../server/format";
import { displaySampleName } from "../../../server/sandbox-data";
import { ownerSentSettlements, sentSettlement, type OwnerSettlementRow } from "../../../server/sent-settlement";
import type { Session } from "../../../server/types";

/** The way to a sent settlement: a row on the tenant's own lease (running or ended), a card on the owner's 我的物件. */
export const sentSettlementHref = (leaseId: string) => `/t/settlement?lease=${encodeURIComponent(leaseId)}`;
// eslint-disable-next-line @next/next/no-css-tags -- scoped to html[data-brand-v3]
const Styles = () => <link rel="stylesheet" href="/brand/v3/topup.css" />;

export async function TenantSettlementEntry({ session, leaseId, href = sentSettlementHref(leaseId) }: { session: Session; leaseId: string; href?: string }) {
  if ((await sentSettlement(session, leaseId)).state !== "ready") return null;
  return <div className="v3-sent-entry" data-testid="tenant-settlement-entry"><Styles /><Link href={href}>{sentSettlementCopy(session.locale).title}</Link></div>;
}

const taipeiDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date(iso));

export async function OwnerSettlementCard({ session }: { session: Session }) {
  return <OwnerSettlementList rows={await ownerSentSettlements(session)} session={session} />;
}
export function OwnerSettlementList({ rows, session: { locale, calendar } }: { rows: OwnerSettlementRow[]; session: Pick<Session, "locale" | "calendar"> & { locale: Locale } }) {
  const c = sentSettlementCopy(locale);
  return rows.length ? <section className="v3-owner-units owner-units card" data-testid="owner-settlements">
    <h2>{c.title}</h2>
    <ul className="owner-units-lines">{rows.map(row => <li key={row.leaseId} className="owner-units-line owner-units-linked">
      <Link className="owner-units-link" href={`/o/leases/${row.leaseId}/settlement`}>
        <span className="owner-units-place">{displaySampleName(row.place)}</span>
        <span className="owner-units-sub">{c.version(row.versionNo)}・{formatDate(taipeiDay(row.sentAt), locale, calendar, dictionary(locale))}</span>
        <span className="owner-units-status" aria-hidden="true">›</span>
      </Link>
    </li>)}</ul>
  </section> : null;
}
