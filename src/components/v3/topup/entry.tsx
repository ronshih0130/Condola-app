import React, { Suspense } from "react";
import Link from "@/components/link";
import { dictionary, type Locale } from "../../../i18n";
import { sentSettlementCopy } from "../../../i18n/lanes/brand-v3-sent-settlement";
import { formatDate } from "../../../server/format";
import { displaySampleName } from "../../../server/sandbox-data";
import { ownerSentSettlements, sentSettlement, type OwnerSettlementRow } from "../../../server/sent-settlement";
import type { Session } from "../../../server/types";
import { pageBrandV4 } from "../../../server/brand-v4";
import { OwnerSettlementsV4 } from "../../v4/sent-settlement";

/** The way to a sent settlement: a row on the tenant's own lease (running or ended), a card on the owner's 我的物件. */
export const sentSettlementHref = (leaseId: string) => `/t/settlement?lease=${encodeURIComponent(leaseId)}`;
// eslint-disable-next-line @next/next/no-css-tags -- scoped to html[data-brand-v3]
const Styles = () => <link rel="stylesheet" href="/brand/v3/topup.css" />;

const SHOWN = 5;

export async function TenantSettlementEntry({ session, leaseId }: { session: Session; leaseId: string }) {
  if ((await sentSettlement(session, leaseId)).state !== "ready") return null;
  const c = sentSettlementCopy(session.locale);
  return <div className="v3-sent-entry" data-testid="tenant-settlement-entry"><Styles /><Link href={sentSettlementHref(leaseId)}><span>{c.title}</span><span aria-hidden="true">{c.view}</span></Link></div>;
}

/** The rest of 首頁 doesn't wait for it. 總覽 is still 3.0's page, whatever the company's look is, and asks for 3.0's card. */
export function OwnerSettlementCard({ session, only3 = false }: { session: Session; only3?: boolean }) {
  return <Suspense fallback={null}><OwnerSettlementRead session={session} only3={only3} /></Suspense>;
}
export async function OwnerSettlementRead({ session, only3 }: { session: Session; only3: boolean }) {
  const rows = await ownerSentSettlements(session);
  if (rows.length && !only3 && await pageBrandV4(session.orgId)) return <OwnerSettlementsV4 rows={rows} locale={session.locale} calendar={session.calendar} />;
  return <OwnerSettlementList rows={rows} session={session} />;
}
export function OwnerSettlementList({ rows, session: { locale, calendar } }: { rows: OwnerSettlementRow[]; session: Pick<Session, "locale" | "calendar"> & { locale: Locale } }) {
  const c = sentSettlementCopy(locale);
  const line = (row: OwnerSettlementRow) => <li key={row.leaseId} className="owner-units-line owner-units-linked">
      <Link className="owner-units-link" href={`/o/leases/${row.leaseId}/settlement`}>
        <span className="owner-units-place">{displaySampleName(row.place)}</span>
        <span className="owner-units-sub">{c.left(formatDate(row.leftOn, locale, calendar, dictionary(locale)))}</span>
        <span className="owner-units-status" aria-hidden="true">›</span>
      </Link>
    </li>;
  return rows.length ? <section className="v3-owner-units owner-units card" data-testid="owner-settlements">
    <h2>{c.title}</h2>
    <ul className="owner-units-lines">{rows.slice(0, SHOWN).map(line)}</ul>
    {rows.length > SHOWN ? <details className="v3-sent-more"><summary>{c.more}</summary><ul className="owner-units-lines">{rows.slice(SHOWN).map(line)}</ul></details> : null}
  </section> : null;
}
