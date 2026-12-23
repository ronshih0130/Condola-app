import React from "react";
import Link from "../../../link";
import { fill, readingCopy, readingMonth } from "../../../../i18n/lanes/brand-v3-reading";
import type { Locale } from "../../../../i18n";
import type { BilledHelp, OrderHelp } from "../../../../server/utility-last-reading";

/** The refusals this notice explains in full, in place of the general sentence. */
export const readingRefusal = (error: string | undefined) => error === "errors.utilityBilled" || error === "errors.utilityLower" || error === "errors.utilityOrder";

/** Why a reading was refused on 電費登記, and the way on that ends at the right amount. */
export function ReadingRefusal({ locale, error, billed, order = null, rooms = [], unit }: { locale: Locale; error: string | undefined; billed: BilledHelp | null; order?: OrderHelp | null;
  /** The labels of the rooms `order` is about; none for a whole unit. */ rooms?: string[]; unit: { id: string; label: string } | null }) {
  const c = readingCopy(locale);
  const contact = <a href="mailto:service@condola.app">{c.contact}</a>;
  if (error === "errors.capReason") return <div className="alert warn" data-testid="reading-price">{c.price}</div>;
  const name = unit ? <p><b>{unit.label}</b></p> : null;
  if (error === "errors.utilityLower") return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-lower">{name}<p>{c.lower}</p><p>{c.lowerContact} {contact}</p></div>;
  if (error === "errors.utilityOrder") {
    if (!order || !unit) return null;
    const month = { month: readingMonth(order.month, locale) }, query = new URLSearchParams({ unit: unit.id, month: order.month, run: order.runId });
    return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-order"><p><b>{[unit.label, ...rooms].join(" · ")}</b></p>
      {order.earlier ? <p>{fill(c.orderEarlier, month)}</p> : order.billed ? <><p>{fill(c.orderBilled, month)}</p><p>{c.orderContact} {contact}</p></>
        : <><p>{fill(c.order, month)}</p><p><Link href={`/m/rent/utilities?${query}`}>{fill(c.orderNext, month)}</Link></p></>}</div>;
  }
  if (error !== "errors.utilityBilled") return null;
  if (billed?.kind !== "next" || !unit) return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-billed-contact">{name}<p>{c.billedContact}</p><p>{contact}</p></div>;
  const query = new URLSearchParams({ unit: unit.id, month: billed.month, ...(billed.runId ? { run: billed.runId } : {}) });
  return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-billed">{name}<p>{c.billed}</p><p><Link href={`/m/rent/utilities?${query}`}>{c.next}</Link></p></div>;
}
