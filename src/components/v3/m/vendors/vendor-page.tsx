import React from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../../i18n";
import { brandV3NavigationCopy } from "../../../../i18n/lanes/brand-v3";
import { repairsOpsCopy } from "../../../../i18n/lanes/brand-v3-repairs-ops";
import { vendorLineConnectCopy } from "../../../../i18n/lanes/brand-v3-vendor-line-connect";
import type { VendorPage } from "../../../../server/line/vendor-staff";
import { statusKey } from "../../../ui";
import { displaySampleName } from "../../../../server/sandbox-data";
import { CancelVendorLine } from "./cancel-line";

/** VEN-33-AC7, picture 10: who the vendor is, whether their LINE is connected, and since when. `ticketId`: the repair this was opened from. */
export function VendorPageV3({ locale, contactId, page, ticketId }: { locale: Locale; contactId: string; page: VendorPage; ticketId: string | null }) {
  const t = makeT(locale), copy = vendorLineConnectCopy(locale), name = displaySampleName(page.name);
  const area = brandV3NavigationCopy(locale).maintenance;
  return <div className="v3-invite-page" data-testid="vendor-page">
    <nav className="v3-ticket-crumb" aria-label={area}>
      <Link href={ticketId ? `/m/tickets/${encodeURIComponent(ticketId)}` : "/m/tickets"}>‹ {area}</Link>
    </nav>
    <section className="v3-invite">
      <h1>{name}</h1>
      <dl className="v3-invite-kv">
        {page.phone ? <div><dt>{t("i_vendor_phone")}</dt><dd className="num">{page.phone}</dd></div> : null}
        {page.line ? <div><dt>{copy.line}</dt><dd>{copy.connected.replace("{date}", page.line.connectedOn)}</dd></div> : null}
      </dl>
      {page.line ? <p>{copy.check}</p> : null}
      {page.line?.cancel ? <div className="v3-invite-actions">
        <CancelVendorLine locale={locale} contactId={contactId} linkId={page.line.cancel} name={name} /></div> : null}
    </section>
    {page.repairs.length ? <section className="v3-invite" data-testid="vendor-page-repairs" aria-labelledby="vendor-page-repairs">
      <h2 id="vendor-page-repairs">{repairsOpsCopy(locale).ticket}</h2>
      <ul className="v3-join-visits">{page.repairs.map(repair => <li key={repair.id}>
        <Link href={`/m/tickets/${encodeURIComponent(repair.id)}`}>#{repair.number} {displaySampleName(repair.title)}</Link>
        <span>{t(statusKey(repair.status))}</span></li>)}</ul>
    </section> : null}
  </div>;
}
