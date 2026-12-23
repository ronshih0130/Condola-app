import type { ReactNode } from "react";
import type { Locale } from "@/i18n";
import { brandV3TenantHomeCopy } from "@/i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantPayCopy } from "@/i18n/lanes/brand-v3-tenant-pay";
import { moneyLabel, signedMoneyLabel } from "@/server/format";
import type { TenantBillDetail } from "@/server/b090-tenant-bill-detail";
import type { TenantHomeHeadline } from "@/server/b090-tenant-home-rules";
import { tenantHomeSentence } from "../v3/tenant/home";

/**
 * One bill that is due, late, part-paid or reported. A rent-only bill has no breakdown (b090-tenant-bill-detail.ts), so
 * a missing one is fine; a breakdown without a month spans several bills. Those, and every other state, stay in 3.0.
 */
export function oneBill(headline: TenantHomeHeadline, detail: TenantBillDetail | undefined): boolean {
  return detail?.month !== null && ["due", "overdue", "partial", "reported"].includes(headline.kind);
}

/** How much, by when. The words are the approved 3.0 ones; the amount is set apart in size only. */
export function BillLead({ headline, detail, currency, locale, company }: {
  headline: TenantHomeHeadline; detail: TenantBillDetail | undefined; currency: string; locale: Locale;
  /** Who confirms a report; left out on the home page, which cannot know the payee. */
  company?: string;
}) {
  const copy = brandV3TenantHomeCopy(locale), money = (minor: number) => moneyLabel(minor, currency, locale), late = headline.kind === "overdue";
  if (headline.kind === "reported") {
    return <h1 className="b4-h1">{(company ? copy.reported.replace("{company}", company) : copy.reportedHome).replace("{amount}", money(headline.amountMinor))}</h1>;
  }
  if (detail?.month && (headline.kind === "due" || late)) {
    const by = copy.date(detail.dueOn);
    return <Lead late={late} amount={money(detail.balanceMinor)} note={late ? `${brandV3TenantPayCopy(locale).billOverdue} · ${by}` : copy.dueBy.replace("{date}", by)}
      words={(late ? copy.billOverdue : copy.billDue).replace("{month}", copy.month(detail.month)).replace("{days}", copy.days(late ? headline.days : 0))} />;
  }
  if (headline.kind === "due") return <Lead amount={money(headline.amountMinor)} words={copy.dueNoName.replace("{month}", copy.month(headline.month)).replace("{date}", copy.date(headline.dueOn))} />;
  return <h1 className={`b4-h1${late ? " b4-st danger" : ""}`}>{tenantHomeSentence(headline, currency, locale, "", "", detail)}</h1>;
}

/** An approved sentence around {amount}, read as one heading. */
function Lead({ words, amount, note, late = false }: { words: string; amount: string; note?: string; late?: boolean }) {
  const [before, after = ""] = words.split("{amount}"), rest = after.replace(/^[，,\s]+/, "");
  return <header>
    <h1><span className={`b4-say${late ? " b4-st danger" : ""}`}>{before.trim().replace(/[，,]$/, "")}</span> <span className="b4-amt num">{amount}</span>{rest ? <span className="b4-bill-by"> {rest}</span> : null}</h1>
    {note ? <p className="b4-m">{note}</p> : null}
  </header>;
}

/** What the bill is made of. The total shows only when it differs from the amount above (part of it is paid). */
export function BillFacts({ detail, currency, locale }: { detail: TenantBillDetail; currency: string; locale: Locale }): ReactNode {
  const copy = brandV3TenantHomeCopy(locale);
  return <dl className="b4-facts" data-testid="tenant-bill-facts">
    {detail.rows.filter(row => row.amountMinor !== 0).map((row, i) => <div key={`${row.month}-${row.key}-${i}`}><dt>{copy.charges[row.key]}</dt><dd className="num">{signedMoneyLabel(row.amountMinor, currency, locale)}</dd></div>)}
    {detail.totalMinor !== detail.balanceMinor ? <div><dt>{copy.total}</dt><dd className="num b4-st">{moneyLabel(detail.totalMinor, currency, locale)}</dd></div> : null}
  </dl>;
}
