import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../i18n";
import { brandV3TenantHomeCopy } from "../../../i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantPayCopy } from "../../../i18n/lanes/brand-v3-tenant-pay";
import { tenantEndedBillsCopy } from "../../../i18n/lanes/tenant-ended-bills";
import { tenantLeaseHistoryCopy } from "../../../i18n/tenant-lease-history";
import { ENDED_BILLS_PATH, endedLeaseHome } from "../../../lib/tenant-pay-home";
import { endedBillRow, endedBillsToPay, type EndedLeaseBill, type EndedLeaseBills } from "../../../server/ended-lease-bills-rules";
import { moneyLabel } from "../../../server/format";
import { displaySampleName } from "../../../server/sandbox-data";
import { WaitMark } from "../wait-mark";

/** TEN-64: the open bills of leases that have ended, for a Brand 3.0 company. Every row and line opens the lease's own page. */

/** What a row says, for both looks; 4.0 has a comma where 3.0 has a dot. */
export function endedBillText(bill: EndedLeaseBill, locale: Locale, comma = false): string {
  const own = tenantEndedBillsCopy(locale), pay = brandV3TenantPayCopy(locale), row = endedBillRow(bill);
  const money = (minor: number) => moneyLabel(minor, bill.currency, locale), party = bill.confirmer === "owner" ? pay.payeeOwner : bill.company;
  switch (row.kind) {
    case "due": return own.due.replace("{amount}", () => money(row.amountMinor));
    case "reported": return (row.restMinor > 0 ? pay.waitingRest : pay.waiting).replace(/・| · /, dot => !comma ? dot : dot === "・" ? "，" : ", ").replace("{pending}", () => money(row.pendingMinor)).replace("{company}", () => party).replace("{rest}", () => money(row.restMinor));
  }
}

/** AC2, AC5: one row per lease. */
export function EndedBillList({ bills, locale }: { bills: EndedLeaseBill[]; locale: Locale }) {
  return <section className="v3-tenant-pay" data-testid="ended-bills">
    <h1 className="t-pay-lead">{tenantEndedBillsCopy(locale).title}</h1>
    {bills.map(bill => <Link key={bill.leaseId} className="t-pay-card t-pay-ended" href={endedLeaseHome(bill.leaseId)} data-testid="ended-bill">
      <b>{displaySampleName(bill.place)}</b>
      <span className="t-pay-ended-state">{endedBillRow(bill).kind === "due" ? null : <WaitMark />}<span>{endedBillText(bill, locale)}</span></span>
    </Link>)}
  </section>;
}

/** AC6: never the empty page when the ended leases can't be read. */
export function EndedBillsFailed({ locale, href }: { locale: Locale; href: string }) {
  const home = brandV3TenantHomeCopy(locale);
  return <div className="v3-tenant-pay" data-testid="ended-bills-failed">
    <div className="t-pay-card t-pay-alert" role="alert"><p>{home.readFailed}</p><Link className="t-pay-outline" href={href}>{home.retry}</Link></div>
  </div>;
}

/** AC2, AC5, AC6: the list; above it, when one of the leases can't be read, that sentence with "try again". */
export function EndedBills({ result, locale, href }: { result: EndedLeaseBills; locale: Locale; href: string }) {
  if (result.state !== "ready") return <EndedBillsFailed locale={locale} href={href} />;
  const list = <EndedBillList bills={result.bills} locale={locale} />;
  return result.unreadable ? <div className="v3-tenant-pay"><EndedBillsFailed locale={locale} href={href} />{list}</div> : list;
}

/** AC4: one line under a running lease's bill, while something of an ended one is left to pay. */
export function EndedBillsLine({ result, locale }: { result: EndedLeaseBills; locale: Locale }) {
  if (result.state !== "ready") return <EndedBillsFailed locale={locale} href="/t/pay" />;
  const open = endedBillsToPay(result.bills), copy = tenantEndedBillsCopy(locale);
  const failed = result.unreadable ? <EndedBillsFailed locale={locale} href="/t/pay" /> : null;
  if (!open.length) return failed;
  const text = open.length > 1 ? copy.several.replace("{n}", String(open.length))
    : copy.one.replace("{place}", () => displaySampleName(open[0].place)).replace("{amount}", () => moneyLabel(open[0].amountMinor, open[0].currency, locale));
  return <div className="v3-tenant-pay">{failed}<Link className="t-pay-card t-pay-ended" href={open.length > 1 ? ENDED_BILLS_PATH : endedLeaseHome(open[0].leaseId)} data-testid="ended-bills-line">{text}</Link></div>;
}

/** AC3: under the empty page, the way to the leases that have ended. */
export function EndedLeasesLink({ locale }: { locale: Locale }) {
  return <p><Link href="/t/history" data-testid="ended-leases-link">{tenantLeaseHistoryCopy(locale).link}</Link></p>;
}
