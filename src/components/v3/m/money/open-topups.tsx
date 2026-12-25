import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../../i18n";
import { openTopupCopy } from "../../../../i18n/lanes/brand-v3-open-topup";
import { brandV3TodayCopy } from "../../../../i18n/lanes/brand-v3";
import { brandV3TopupCopy } from "../../../../i18n/lanes/brand-v3-topup";
import { centerCopy } from "../../../../i18n/lanes/notification-center";
import { topupMoney } from "../../../../lib/deposit-topup";
import type { OpenTopup, OpenTopups } from "../../../../server/open-topups";
import { displaySampleName } from "../../../../server/sandbox-data";

/** The lease's tab 退租結算; the 3.0 lease page is Chinese only, so English opens the settlement's own page. */
export const settlementHref = (leaseId: string, locale: Locale) => locale === "zh-TW" ? `/m/leases/${leaseId}?tab=settlement` : `/m/settlement-r3mo/${leaseId}`;

/** MGT-151-AC7: beside 「未結餘額」, which doesn't include it. One line for the page, the same in every month. One lease: straight to its
 * settlement. Several: the line opens the list, whose amounts add up to the total. Nothing open: no line. */
export function OpenTopupLine({ open, locale, retryHref, linkClass }: { open: OpenTopups; locale: Locale; retryHref: string; linkClass?: string }) {
  if (open.state === "unavailable") return <p role="status" data-testid="open-topups-unavailable">{brandV3TopupCopy(locale).title}・{centerCopy(locale).unknown}・<Link className={linkClass} href={retryHref}>{brandV3TodayCopy(locale).retry}</Link></p>;
  if (open.state !== "ready" || !open.rows.length) return null;
  const c = openTopupCopy(locale), currencies = [...new Set(open.rows.map(row => row.currency))];
  return <>{currencies.map(currency => {
    const rows = open.rows.filter(row => row.currency === currency), sum = rows.reduce((total, row) => total + BigInt(row.amountMinor), BigInt(0));
    const line = c.line.replace("{total}", topupMoney(sum.toString(), currency, rows[0].minorUnit)).replace("{n}", String(rows.length));
    return rows.length === 1 ? <p className="num" key={currency} data-testid="open-topups"><Link className={linkClass} href={settlementHref(rows[0].leaseId, locale)}>{line}</Link></p>
      : <details key={currency} className="open-topups" data-testid="open-topups"><summary className="num">{line}</summary><h2>{c.list}</h2>
        <ul>{rows.map(row => <OpenTopupRow key={row.leaseId} row={row} locale={locale} linkClass={linkClass} />)}</ul></details>;
  })}</>;
}
function OpenTopupRow({ row, locale, linkClass }: { row: OpenTopup; locale: Locale; linkClass?: string }) {
  const c = openTopupCopy(locale), place = displaySampleName(`${row.propertyName} ${row.spaceLabel}`);
  return <li data-testid="open-topup"><span>{[row.tenant, place].filter(Boolean).join("・")}</span>{" "}
    <span className="num">{c.amount.replace("{amount}", topupMoney(row.amountMinor, row.currency, row.minorUnit))}</span>{" "}
    <Link className={linkClass} href={settlementHref(row.leaseId, locale)} aria-label={[c.go, row.tenant, place].filter(Boolean).join(" ")}>{c.go}</Link></li>;
}
