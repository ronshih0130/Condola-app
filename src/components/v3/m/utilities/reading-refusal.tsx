import React from "react";
import Link from "../../../link";
import { readingCopy } from "../../../../i18n/lanes/brand-v3-reading";
import type { Locale } from "../../../../i18n";
import type { BilledHelp } from "../../../../server/utility-last-reading";

/** The refusals this notice explains in full, in place of the general sentence. */
export const readingRefusal = (error: string | undefined) => error === "errors.utilityBilled" || error === "errors.utilityLower";

/** Why a reading was refused on 電費登記, and the way on that ends at the right amount. */
export function ReadingRefusal({ locale, error, billed, unitId }: { locale: Locale; error: string | undefined; billed: BilledHelp | null; unitId: string }) {
  const c = readingCopy(locale);
  const contact = <a href="mailto:service@condola.app">{c.contact}</a>;
  if (error === "errors.capReason") return <div className="alert warn" data-testid="reading-price">{c.price}</div>;
  if (error === "errors.utilityLower") return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-lower"><p>{c.lower}</p><p>{c.lowerContact} {contact}</p></div>;
  if (error !== "errors.utilityBilled") return null;
  if (billed?.kind !== "next") return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-billed-contact"><p>{c.billedContact}</p><p>{contact}</p></div>;
  const query = new URLSearchParams({ unit: unitId, month: billed.month, ...(billed.runId ? { run: billed.runId } : {}) });
  return <div className="alert bad v3-reading-refusal" role="alert" data-testid="reading-billed"><p>{c.billed}</p><p><Link href={`/m/rent/utilities?${query}`}>{c.next}</Link></p></div>;
}
