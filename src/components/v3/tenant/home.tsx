import React, { type ReactNode } from "react";
import Link from "@/components/link";
import type { Locale } from "../../../i18n";
import { brandV3TenantPayCopy } from "../../../i18n/lanes/brand-v3-tenant-pay";
import { signedHomeCopy3, signerCopy3, type SignedWait3 } from "../../../i18n/lanes/brand-v3-signer";
import { paidThrough } from "../../../i18n/lanes/brand-v3-prepaid-rent";
import { brandV3TenantHomeCopy } from "../../../i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantVisitCopy, fill } from "../../../i18n/lanes/brand-v3-tenant-visit";
import { brandV4TenantCopy } from "../../../i18n/lanes/brand-v4-tenant";
import { mgt224Copy } from "../../../i18n/lanes/brand-v3-mgt224";
import { tenantPaymentHistoryCopy } from "../../../i18n/tenant-payment-history";
import { moneyLabel, statementSignedMoney } from "../../../server/format";
import { tenantElectricityText } from "../../../server/utility-post";
import type { TenantBillDetail } from "../../../server/b090-tenant-bill-detail";
import type { TenantHomeView } from "../../../server/b090-tenant-home";
import type { TenantHomeHeadline } from "../../../server/b090-tenant-home-rules";
import { CompletionCheck } from "../completion-check";
import { Illustration } from "../illustrations";
import { WaitMark } from "../wait-mark";
import { TenantHandoverCard } from "./handover-card";

type Ready = Extract<TenantHomeView, { state: "ready" }>;

function billDueText(detail: TenantBillDetail, currency: string, locale: Locale) {
  const copy = brandV3TenantHomeCopy(locale), amount = moneyLabel(detail.balanceMinor, currency, locale);
  return detail.month ? copy.billDue.replace("{month}", copy.month(detail.month)).replace("{amount}", amount)
    : `${tenantPaymentHistoryCopy(locale).dueTotal} ${amount}`;
}

/** TEN-62: when a task is present its own card supplies the next step. */
export function UnsignedLease({ company, signing, signed, locale = "zh-TW" }: { company: string; locale?: Locale; signing?: ReactNode; signed?: SignedWait3 }) {
  // TEN-60-AC3: the tenant has signed, others have not.
  if (signed) return <header className="v3-lead" data-testid="tenant-home-signed"><h1 className="t-home-lead">{signedHomeCopy3(locale)[signed]}</h1><p>{signedHomeCopy3(locale).next}</p></header>;
  return <header className="v3-lead">
    <h1 className="t-home-lead">{signing ? signerCopy3.afterSigning : signerCopy3.preparing(company)}</h1>
    {!signing ? <p>{signerCopy3.afterSigning}</p> : null}
  </header>;
}

/** TEN-54-AC1: the one sentence for the tenant's current month. */
export function tenantHomeSentence(headline: TenantHomeHeadline, currency: string, locale: Locale, name: string, company: string, detail?: TenantBillDetail): string {
  const copy = brandV3TenantHomeCopy(locale), money = (minor: number) => moneyLabel(minor, currency, locale);
  if (detail?.month && headline.kind === "overdue") {
    return copy.billOverdue.replace("{month}", copy.month(detail.month)).replace("{amount}", money(detail.balanceMinor))
      .replace("{days}", copy.days(headline.days));
  }
  if (detail && (headline.kind === "due" || headline.kind === "overdue")) return billDueText(detail, currency, locale);
  if (detail?.month && headline.kind === "partial" && detail.overdueDays > 0 && detail.pendingMinor === 0) {
    return copy.billLatePartial.replace("{month}", copy.month(detail.month)).replace("{amount}", money(detail.balanceMinor))
      .replace("{days}", copy.days(detail.overdueDays));
  }
  // What is left of several months belongs to none of them alone, so no month is named.
  if (detail && !detail.month && headline.kind === "partial") {
    return (detail.pendingMinor > 0 ? brandV4TenantCopy(locale).reportedRest.replace("{pending}", money(detail.pendingMinor)).replace("{rest}", "{amount}")
      : brandV3TenantPayCopy(locale).badge.partial).replace("{amount}", money(headline.restMinor));
  }
  switch (headline.kind) {
    case "total_due": return `${tenantPaymentHistoryCopy(locale).dueTotal} ${money(headline.amountMinor)}`;
    case "due": return (name.trim() ? copy.due : copy.dueNoName).replace("{name}", name.trim()).replace("{month}", copy.month(headline.month))
      .replace("{amount}", money(headline.amountMinor)).replace("{date}", copy.date(headline.dueOn));
    case "reported": return copy.reported.replace("{amount}", money(headline.amountMinor)).replace("{company}", company);
    case "paid": return headline.ahead ? paidThrough(locale, headline.month) : copy.paid.replace("{month}", copy.month(headline.month));
    case "overdue": return copy.overdue.replace("{month}", copy.month(headline.month)).replace("{days}", copy.days(headline.days));
    case "partial": return copy.partial.replace("{month}", copy.month(headline.month)).replace("{amount}", money(headline.restMinor));
    case "none": {
      const bill = tenantPaymentHistoryCopy(locale);
      return ({ unsigned: bill.unsigned, no_invoice: bill.noInvoice, nonpayable: bill.nonpayable, zero_charge: bill.zeroCharge, credit: bill.credit,
        offset: bill.offset, due: bill.due, partial: bill.partial, paid: bill.paid })[headline.state];
    }
  }
}

// Q6-PAY-390: the charges in frame order for each month. Design 2026-12-24: a charge of NT$0 isn't listed.
function billDisplayRows(rows: TenantBillDetail["rows"]) {
  type Kind = TenantBillDetail["rows"][number]["key"];
  const months = new Map<string, Map<Kind, number>>();
  for (const { month, key, amountMinor, text } of rows) {
    const amounts = months.get(month) ?? new Map<Kind, number>([
      ["rent", 0], ["utility", 0], ["deposit", 0], ["other", 0],
    ]);
    if (!text) amounts.set(key, amountMinor);
    months.set(month, amounts);
  }
  // Electricity for the tenant's own days stands beside the month's other electricity, each with its own text.
  return Array.from(months).flatMap(([month, amounts]) => Array.from(amounts, ([key, amountMinor]) => [{ month, key, amountMinor, text: undefined as string | undefined },
    ...rows.filter(row => row.text && row.month === month && row.key === key)]).flat().filter(row => row.amountMinor !== 0));
}

/**
 * What the charges come to. Once part of it is paid: 帳單金額, 已繳 and 還差, which add up. While a report waits, the sentence above
 * says what is still due after it, so 還差 doesn't stand here with another amount.
 */
export function BillTotalRows({ detail, currency, locale, strong }: { detail: TenantBillDetail; currency: string; locale: Locale; strong?: true }) {
  const copy = brandV3TenantHomeCopy(locale), paid = detail.totalMinor - detail.balanceMinor;
  // Without 還差 the last row isn't the result, so it doesn't look like one.
  const row = (label: string, amount: string) => <div className={paid > 0 && detail.pendingMinor > 0 ? "t-bill-part" : undefined}><dt>{label}</dt><dd className={strong ? "num b4-st" : "num"}>{amount}</dd></div>;
  if (paid <= 0) return row(copy.total, moneyLabel(detail.totalMinor, currency, locale));
  return <>{row(copy.billTotal, moneyLabel(detail.totalMinor, currency, locale))}{row(copy.paidSoFar, statementSignedMoney(-paid, currency, locale))}
    {detail.pendingMinor > 0 ? null : row(copy.stillDue, moneyLabel(detail.balanceMinor, currency, locale))}</>;
}

/** Below what is still to be done, for 7 days: a repair was finished. A roommate's one opens the list, not the repair. */
export function FinishedRepairs({ finished, locale, className, linkClass }: { finished: NonNullable<Ready["finished"]> | undefined; locale: Locale; className?: string; linkClass: string }) {
  const copy = brandV3TenantHomeCopy(locale);
  return <>{finished?.map((repair, i) => <div key={repair.id ?? `shared-${i}`} className={className} data-testid="tenant-home-repair-done">
    <p>{copy.repairDone.replace("{repair}", () => repair.name)}</p>
    <Link className={linkClass} href={repair.id ? `/t/repair?id=${encodeURIComponent(repair.id)}` : "/t/repair"}>{copy.viewRepair}</Link>
  </div>)}</>;
}

/** MGT-224-AC2: how the deposit on this bill is worked out, when part of it was paid before the signing. */
export function DepositRestLine({ detail, currency, locale }: { detail: TenantBillDetail; currency: string; locale: Locale }) {
  const rest = detail.depositRest, money = (minor: number) => moneyLabel(minor, currency, locale);
  return rest ? <p data-testid="tenant-deposit-rest">{mgt224Copy(locale).rest(money(rest.paidMinor + rest.restMinor), money(rest.paidMinor), money(rest.restMinor))}</p> : null;
}

/** TEN-68-AC1: the amount the reminder said for that month, where no single charge above says it. */
export function NamedBillRow({ named, month, currency, locale }: { named: NonNullable<TenantBillDetail["named"]>; month: string; currency: string; locale: Locale }) {
  if (named.rest !== undefined) return <div data-testid="tenant-named-bill"><dt>{month}</dt><dd className="num">{brandV3TenantPayCopy(locale).badge.partial.replace("{amount}", moneyLabel(named.rest, currency, locale))}</dd></div>;
  if (named.total !== undefined) return <div data-testid="tenant-named-bill"><dt>{month} · {brandV3TenantHomeCopy(locale).total}</dt><dd className="num">{moneyLabel(named.total, currency, locale)}</dd></div>;
  return null;
}

/**
 * TEN-68-AC1 for a signer whose bill is addressed to another one: what the reminder said, in the sentences one bill has. It takes
 * the place of the page's line about the earliest due date when that is this bill's (`saysDate`), so nothing stands there twice.
 */
export const saysDate = (detail: TenantBillDetail) => detail.signerNamed?.dueOn === detail.dueOn;
export function signerBillLine(named: NonNullable<TenantBillDetail["signerNamed"]>, currency: string, locale: Locale): string {
  const copy = brandV3TenantHomeCopy(locale), partial = named.state === "partial";
  const words = named.state === "paid" ? copy.paid : named.overdueDays > 0 ? (partial ? copy.billLatePartial : copy.billOverdue)
    : `${partial ? copy.partial : copy.billDue}${!partial ? " · " : locale === "en" ? " " : ""}${copy.dueBy.replace("{date}", copy.date(named.dueOn))}`;
  return words.replace("{month}", copy.month(named.month)).replace("{amount}", moneyLabel(named.balanceMinor, currency, locale)).replace("{days}", copy.days(named.overdueDays));
}

export function TenantBillDetails({ detail, currency, locale }: { detail: TenantBillDetail; currency: string; locale: Locale }) {
  const copy = brandV3TenantHomeCopy(locale);
  const date = copy.date(detail.dueOn);
  const pay = brandV3TenantPayCopy(locale);
  // All of it is reported and in time: asking for it again could make the tenant pay twice. A late bill still says so (TEN-54-AC6).
  const asked = detail.pendingMinor < detail.balanceMinor || detail.overdueDays > 0;
  // MGT-204-AC7a: somebody else has reported all of it: that, then the date, never that it is late. Several months have no name.
  const reported = detail.othersReport && detail.month ? brandV4TenantCopy(locale).monthReported.replace("{month}", copy.month(detail.month)) : null;
  const { named } = detail, monthOf = (ym: string) => pay.monthWithYear.replace("{year}", ym.slice(0, 4)).replace("{month}", copy.month(ym));
  // TEN-68-AC1: the month a reminder's link names comes first.
  const charges = (first: boolean) => billDisplayRows(detail.rows).filter(row => (row.month === named?.month) === first).map(row => <div key={`${row.month}-${row.key}-${row.text ?? ""}`}>
    <dt>{detail.month ? null : `${monthOf(row.month)} · `}{row.text ? tenantElectricityText(row.text, locale) : copy.charges[row.key]}</dt>
    <dd className="num">{statementSignedMoney(row.amountMinor, currency, locale)}</dd>
  </div>);
  const when = detail.othersReport ? <>{reported ? <div>{reported}</div> : null}<div>{copy.dueBy.replace("{date}", date)}</div></> : asked && !saysDate(detail) ? <div>{detail.pendingMinor > 0 ? `${billDueText(detail, currency, locale)} · ` : null}
      {/* With several months, which one is late: the total above holds months that are not due yet. */}
      {detail.overdueDays && detail.lateMonth ? brandV4TenantCopy(locale).lateDays.replace("{month}", copy.month(detail.lateMonth)).replace("{days}", copy.days(detail.overdueDays))
        : detail.overdueDays ? `${pay.billOverdue} · ${date}` : copy.dueBy.replace("{date}", date)}
    </div> : null;
  // The earliest date names no month. When it is another bill's, it stands below on its own, so it never reads as this bill's.
  if (detail.signerNamed) return <>
    <div className="t-bill-detail"><div data-testid="tenant-named-bill">{signerBillLine(detail.signerNamed, currency, locale)}</div></div>
    {when ? <div className="t-bill-detail" data-testid="tenant-other-bill-when">{when}</div> : null}
  </>;
  return <div className="t-bill-detail">
    {when}
    {detail.rows.length ? <details open={Boolean(named)}><summary>{copy.details}</summary>
      <dl>
        {named ? <>{charges(true)}<NamedBillRow named={named} month={monthOf(named.month)} currency={currency} locale={locale} /></> : null}
        {charges(false)}
        <BillTotalRows detail={detail} currency={currency} locale={locale} />
      </dl>
      <DepositRestLine detail={detail} currency={currency} locale={locale} />
    </details> : null}
  </div>;
}

/**
 * RT-HOME. No solid button on this page: cards carry text links only. The tick shows only for 已繳清, which the
 * bill reaches only through staff-confirmed payments (PLT-51); the clock shows beside the waiting line.
 */
export function TenantHomeV3({ view, locale, name, company, handover = [], leaseId = "", signing, signed, intent }: {
  view: Ready; locale: Locale; name: string; company: string;
  /** B-114 TEN-58-AC1 (amends TEN-54-AC2): the phases with a handover record waiting for this tenant. */
  handover?: readonly ("move_in" | "move_out")[]; leaseId?: string; signing?: ReactNode; signed?: SignedWait3; intent?: ReactNode;
}) {
  const copy = brandV3TenantHomeCopy(locale), visit = brandV3TenantVisitCopy(locale);
  const { headline } = view, unsigned = headline.kind === "none" && headline.state === "unsigned";
  // TEN-54-AC3: drawing 07 only when nothing is due AND no card applies (an open repair's card replaces it).
  const nothingToDo = (headline.kind === "paid" || headline.kind === "none") && view.repairs.length === 0 && !view.finished?.length && handover.length === 0 && !signing && !intent && !view.redo;
  return <section className="v3-tenant-home" data-testid="tenant-home-v3" data-headline={headline.kind}>
    {unsigned ? <UnsignedLease company={company} signing={signing} signed={signed} locale={locale} /> :
    <header className="v3-lead"><h1 className="t-home-lead">{headline.kind === "reported"
      ? copy.reportedHome.replace("{amount}", moneyLabel(headline.amountMinor, view.currency, locale))
      : tenantHomeSentence(headline, view.currency, locale, name, company, view.detail)}
      {headline.kind === "paid" ? <> <span className="t-home-ok" data-testid="tenant-home-tick"><CompletionCheck />{tenantPaymentHistoryCopy(locale).confirmed}</span></> : null}
    </h1></header>}
    {view.detail ? <TenantBillDetails detail={view.detail} currency={view.currency} locale={locale} /> : null}
    {view.lateDay ? <p className="t-bill-detail" data-testid="tenant-bill-late">{copy.lateBill(view.lateDay)}</p> : null}
    {unsigned && signed ? null : signing}
    {intent}
    {view.waiting ? <p className="t-home-wait" data-testid="tenant-home-wait"><WaitMark />{copy.waiting}</p> : null}
    {view.redo ? <div className="t-home-card" data-testid="tenant-home-redo">
      <Link className="t-home-text" href="/t/pay">{brandV3TenantPayCopy(locale).redo}</Link>
    </div> : null}
    {view.repairs.map(repair => {
      const href = `/t/repair?id=${encodeURIComponent(repair.id)}`, time = repair.time;
      // B-088 (TEN-56-AC3): a time question is a card with 「去確認」 (text), never a solid button (RT-HOME).
      const line = !time ? null : time.state === "question" ? fill(visit.question, time) : time.state === "agreed" ? fill(visit.homeAgreed, time) : fill(visit.informed, time);
      return <div key={repair.id} className="t-home-card" data-testid="tenant-home-repair">
        <div className="t-home-row"><h2>{copy.repairTitle.replace("{title}", repair.title)}</h2><span className="t-home-badge">{time && time.state !== "question" ? visit.scheduled : copy.steps[repair.step]}</span></div>
        {line ? <p data-testid="tenant-home-repair-time">{line}</p> : null}
        <Link className="t-home-text" href={href}>{time?.state === "question" ? visit.confirm : copy.viewProgress}</Link>
      </div>;
    })}
    {handover.map(phase => <TenantHandoverCard key={phase} phase={phase} company={company} locale={locale} leaseId={leaseId} />)}
    <FinishedRepairs finished={view.finished} locale={locale} className="t-home-card" linkClass="t-home-text" />
    {nothingToDo ? <div className="t-home-card t-home-empty" data-testid="tenant-home-empty"><Illustration name="07" /></div> : null}
  </section>;
}

/** TEN-54-AC4: the headline area is a skeleton; nothing (no amount, no NT$0) is shown while loading. */
export function TenantHomeLoading() {
  return <section className="v3-tenant-home" data-testid="tenant-home-loading" aria-busy="true">
    <div className="t-home-skel t-home-skel-lead" aria-hidden="true" />
    <div className="t-home-skel t-home-skel-card" aria-hidden="true" />
  </section>;
}

/** TEN-54-AC4: a failed read shows the approved line and 「再試一次」 (an outline link back to 首頁). */
export function TenantHomeError({ locale }: { locale: Locale }) {
  const copy = brandV3TenantHomeCopy(locale);
  return <section className="v3-tenant-home" data-testid="tenant-home-error">
    <header className="v3-lead"><h1 className="t-home-lead">{copy.tabs.home}</h1></header>
    <div className="t-home-card" role="alert"><p>{copy.readFailed}</p><Link className="t-home-outline" href="/t">{copy.retry}</Link></div>
  </section>;
}

export function TenantHomeState({ view, locale, name, company, legacy, handover, leaseId, signing, signed, intent }: {
  view: TenantHomeView; locale: Locale; name: string; company: string; legacy: ReactNode;
  handover?: readonly ("move_in" | "move_out")[]; leaseId?: string; signing?: ReactNode; signed?: SignedWait3; intent?: ReactNode;
}) {
  if (view.state === "off") return <>{legacy}{intent}</>;
  if (view.state === "error") return <TenantHomeError locale={locale} />;
  return <TenantHomeV3 view={view} locale={locale} name={name} company={company} handover={handover} leaseId={leaseId} signing={signing} signed={signed} intent={intent} />;
}
