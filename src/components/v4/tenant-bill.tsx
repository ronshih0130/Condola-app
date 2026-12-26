import type { ReactNode } from "react";
import type { Locale } from "@/i18n";
import { brandV3TenantHomeCopy } from "@/i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantPayCopy } from "@/i18n/lanes/brand-v3-tenant-pay";
import { signerCopy3 } from "@/i18n/lanes/brand-v3-signer";
import { brandV4TenantCopy } from "@/i18n/lanes/brand-v4-tenant";
import { moneyLabel, signedMoneyLabel, statementSignedMoney } from "@/server/format";
import { tenantElectricityText } from "@/server/utility-post";
import type { TenantBillDetail } from "@/server/b090-tenant-bill-detail";
import type { TenantHomeHeadline } from "@/server/b090-tenant-home-rules";
import { BillTotalRows, DepositRestLine, NamedBillRow, saysDate, signerBillLine, tenantHomeSentence } from "../v3/tenant/home";

const lateDays = (month: string, days: number, locale: Locale) => {
  const copy = brandV3TenantHomeCopy(locale);
  return brandV4TenantCopy(locale).lateDays.replace("{month}", copy.month(month)).replace("{days}", copy.days(days));
};

/** How much of a total is late, above the days. Only where the server says so. */
const LateAmount = ({ detail, currency, locale }: { detail: TenantBillDetail | undefined; currency: string; locale: Locale }) => detail?.lateMinor
  ? <p className="b4-st danger" data-testid="tenant-late-amount">{brandV4TenantCopy(locale).lateAmount.replace("{amount}", moneyLabel(detail.lateMinor, currency, locale))}</p> : null;

/**
 * When the rest is due, or how late it is, under a heading that does not say so. Fully reported and not late: nothing more
 * to do. The late month is named only where it is known: with several months all reported, no fact says which one it is.
 */
function BillWhen({ headline, detail, open, saidLate, locale }: { headline: TenantHomeHeadline; detail: TenantBillDetail | undefined; open: boolean; saidLate: boolean; locale: Locale }) {
  if (!detail) return null;
  const copy = brandV3TenantHomeCopy(locale);
  // MGT-204-AC7a: somebody else has reported all of it: that, then the date, never that it is late. Several months have no name.
  if (detail.othersReport) return <>{detail.month ? <p className="b4-m" data-testid="tenant-bill-reported">{brandV4TenantCopy(locale).monthReported.replace("{month}", copy.month(detail.month))}</p> : null}
    <p className="b4-m" data-testid="tenant-bill-when">{copy.dueBy.replace("{date}", copy.date(detail.dueOn))}</p></>;
  if (saysDate(detail) || (!open && detail.overdueDays <= 0)) return null;
  const month = detail.month ?? (headline.kind === "partial" ? headline.month : null);
  return detail.overdueDays > 0 && !saidLate
    ? <p className="b4-st danger" data-testid="tenant-bill-when">{month ? lateDays(month, detail.overdueDays, locale) : brandV3TenantPayCopy(locale).billOverdue}</p>
    : <p className="b4-m" data-testid="tenant-bill-when">{copy.dueBy.replace("{date}", copy.date(detail.dueOn))}</p>;
}

/** 「1 月帳單已回報」 or 「已回報…，還差…」, with when the rest is due. `saidLate`: the words already count the late days. */
export function ReportedLead({ words, rest, headline, detail, saidLate = false, locale, children }: { words: string; rest: boolean; headline: TenantHomeHeadline; detail: TenantBillDetail | undefined; saidLate?: boolean; locale: Locale; children?: ReactNode }) {
  return <header><h1 className="b4-h1">{words}</h1>{children}<BillWhen headline={headline} detail={detail} open={rest} saidLate={saidLate} locale={locale} /></header>;
}

export function reportedRest(pendingMinor: number, restMinor: number, currency: string, locale: Locale) {
  return brandV4TenantCopy(locale).reportedRest.replace("{pending}", moneyLabel(pendingMinor, currency, locale)).replace("{rest}", moneyLabel(restMinor, currency, locale));
}

/** How much, by when, or where it stands. The amount is set apart in size only. */
export function BillLead({ headline, detail, currency, locale, company, preparing }: {
  headline: TenantHomeHeadline; detail: TenantBillDetail | undefined; currency: string; locale: Locale;
  /** Who confirms a report; left out on the home page, which cannot know the payee. */
  company?: string;
  /** The company that prepares the lease, for a tenant whose lease is not signed yet. */
  preparing: string;
}) {
  const copy = brandV3TenantHomeCopy(locale), copy4 = brandV4TenantCopy(locale), money = (minor: number) => moneyLabel(minor, currency, locale), late = headline.kind === "overdue";
  if (headline.kind === "reported") {
    return <ReportedLead rest={false} headline={headline} detail={detail} locale={locale} words={(company ? copy.reported.replace("{company}", company) : copy.reportedHome).replace("{amount}", money(headline.amountMinor))} />;
  }
  if (headline.kind === "partial" && detail) {
    return <ReportedLead rest headline={headline} detail={detail} saidLate={Boolean(detail.month) && detail.pendingMinor === 0} locale={locale} words={detail.pendingMinor > 0 ? reportedRest(detail.pendingMinor, headline.restMinor, currency, locale)
      : tenantHomeSentence(headline, currency, locale, "", "", detail)}><LateAmount detail={detail} currency={currency} locale={locale} /></ReportedLead>;
  }
  if (headline.kind === "paid") {
    return <h1 className="b4-done b4-h1"><svg viewBox="0 0 100 100" aria-hidden="true"><path className="h" d="M12 50 L50 18 L88 50 V84 H12 Z" /><path className="k" pathLength="1" d="M34 56 L46 68 L68 44" /></svg><span>{copy.paid.replace("{month}", copy.month(headline.month))}</span></h1>;
  }
  if (headline.kind === "none" && headline.state === "unsigned" && locale === "zh-TW") {
    return <header><h1 className="b4-h1">{signerCopy3.preparing(preparing)}</h1><p>{signerCopy3.afterSigning}</p></header>;
  }
  if (headline.kind === "total_due") return <Lead words={`${copy4.total} {amount}`} amount={money(headline.amountMinor)}
    note={!detail || saysDate(detail) ? undefined : detail.overdueDays > 0 ? <span className="b4-st danger">{brandV3TenantPayCopy(locale).billOverdue}</span> : copy.dueBy.replace("{date}", copy.date(detail.dueOn))} />;
  if (detail && !detail.month && (headline.kind === "due" || late)) {
    return <Lead words={`${copy4.total} {amount}`} amount={money(detail.balanceMinor)} first={<LateAmount detail={detail} currency={currency} locale={locale} />}
      note={late ? <span className="b4-st danger">{lateDays(headline.month, headline.days, locale)}</span> : copy.dueBy.replace("{date}", copy.date(detail.dueOn))} />;
  }
  if (detail?.month && (headline.kind === "due" || late)) {
    return <Lead late={late} amount={money(detail.balanceMinor)} note={copy.dueBy.replace("{date}", copy.date(detail.dueOn))}
      words={(late ? copy.billOverdue : copy.billDue).replace("{month}", copy.month(detail.month)).replace("{days}", copy.days(late ? headline.days : 0))} />;
  }
  if (headline.kind === "due") return <Lead amount={money(headline.amountMinor)} words={copy.dueNoName.replace("{month}", copy.month(headline.month)).replace("{date}", copy.date(headline.dueOn))} />;
  if (headline.kind === "overdue") return <h1 className="b4-h1 b4-st danger">{copy4.overdue.replace("{month}", copy.month(headline.month)).replace("{days}", copy.days(headline.days))}</h1>;
  return <h1 className="b4-h1">{tenantHomeSentence(headline, currency, locale, "", "", detail)}</h1>;
}

/** An approved sentence around {amount}, read as one heading. */
function Lead({ words, amount, first, note, late = false }: { words: string; amount: string; first?: ReactNode; note?: ReactNode; late?: boolean }) {
  const [before, after = ""] = words.split("{amount}"), rest = after.replace(/^[，,\s]+/, "");
  return <header>
    <h1><span className={`b4-say${late ? " b4-st danger" : ""}`}>{before.trim().replace(/[，,]$/, "")}</span> <span className="b4-amt num">{amount}</span>{rest ? <span className="b4-bill-by"> {rest}</span> : null}</h1>
    {first}{note ? <p className="b4-m">{note}</p> : null}
  </header>;
}

/** 「12 月」; with its year only when the same month of another year is on the bill. */
function monthName(ym: string, all: readonly string[], locale: Locale): string {
  const month = brandV3TenantHomeCopy(locale).month(ym);
  return all.some(other => other !== ym && other.slice(5) === ym.slice(5))
    ? brandV3TenantPayCopy(locale).monthWithYear.replace("{year}", ym.slice(0, 4)).replace("{month}", month)
    : brandV4TenantCopy(locale).month.replace("{month}", month);
}

/** Several unpaid months, oldest first. Only while nothing is paid: after that the months no longer add up to the amount above. */
export const listsMonths = (detail: TenantBillDetail) => detail.rows.length > 0 && !detail.month && detail.totalMinor === detail.balanceMinor && detail.pendingMinor === 0;
export function BillMonths({ detail, currency, locale }: { detail: TenantBillDetail | undefined; currency: string; locale: Locale }): ReactNode {
  if (!detail || !listsMonths(detail)) return null;
  const months = [...new Set(detail.rows.map(row => row.month))].sort();
  return <dl className="b4-facts" data-testid="tenant-bill-months">
    {months.map(ym => <div key={ym}><dt>{monthName(ym, months, locale)}{detail.lateMonths?.includes(ym) ? <> <span className="b4-st danger">{brandV3TenantPayCopy(locale).billOverdue}</span></> : null}</dt>
      <dd className="num">{signedMoneyLabel(detail.rows.reduce((sum, row) => row.month === ym ? sum + row.amountMinor : sum, 0), currency, locale)}</dd></div>)}
  </dl>;
}

/** TEN-68-AC1 for a signer whose bill is addressed to another one: the bill that the reminder's link names, in one sentence. */
export function SignerNamedBill({ detail, currency, locale }: { detail: TenantBillDetail | undefined; currency: string; locale: Locale }): ReactNode {
  const named = detail?.signerNamed;
  return named ? <p className={named.overdueDays > 0 ? "b4-st danger" : "b4-m"} data-testid="tenant-named-bill">{signerBillLine(named, currency, locale)}</p> : null;
}

/** What the bill is made of. The total shows only when it differs from the amount above (part of it is paid or reported). */
export function BillFacts({ detail, currency, locale }: { detail: TenantBillDetail; currency: string; locale: Locale }): ReactNode {
  const copy = brandV3TenantHomeCopy(locale), months = detail.rows.map(row => row.month);
  // TEN-68-AC1: the month a reminder's link names comes first. Nothing changes where the months stand above with their sums.
  const named = listsMonths(detail) ? undefined : detail.named;
  const charges = (first: boolean) => detail.rows.filter(row => row.amountMinor !== 0 && (row.month === named?.month) === first).map((row, i) => <div key={`${row.month}-${row.key}-${i}`}><dt>{detail.month ? null : `${monthName(row.month, months, locale)} · `}{row.text ? tenantElectricityText(row.text, locale) : copy.charges[row.key]}</dt><dd className="num">{statementSignedMoney(row.amountMinor, currency, locale)}</dd></div>);
  return <><dl className="b4-facts" data-testid="tenant-bill-facts">
    {named ? <>{charges(true)}<NamedBillRow named={named} month={monthName(named.month, months, locale)} currency={currency} locale={locale} /></> : null}
    {charges(false)}
    {detail.totalMinor !== detail.balanceMinor || detail.pendingMinor > 0 ? <BillTotalRows detail={detail} currency={currency} locale={locale} strong /> : null}
  </dl><DepositRestLine detail={detail} currency={currency} locale={locale} /></>;
}
