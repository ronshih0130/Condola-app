import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { PdfDownloadButton } from "@/components/pdf-download-button";
import { StatementDocument } from "@/components/statement-document";
import { makeT, translate, type Locale } from "@/i18n";
import { brandV3OwnerReportCopy, brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { lateMoneyText } from "@/i18n/lanes/brand-v3-late-payment";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { feeReturnedName, settledNotes, type SettledNotes } from "@/i18n/lanes/brand-v3-settled-report";
import { brandV4OwnerCopy } from "@/i18n/lanes/brand-v4-owner";
import { reportRepliesCopy } from "@/i18n/owner-finance-replies";
import { ownerNetLedgerCopy } from "@/i18n/owner-net-ledger";
import type { LedgerPanelView } from "@/server/owner-net-ledger-presentation";
import { loadOwnerReport, type OwnerReportData } from "@/server/owner-report-v3";
import { statementGroups, type StatementRow, type StatementTerms } from "@/server/statement-groups";
import { isS3Statement, moneyLabel, s3StatementRows, shownMinor, statementSignedMoney } from "@/server/statement-format";
import type { Session } from "@/server/types";
import { ConfirmScreenshot } from "../v3/m/money/screenshot";
import { listDate } from "../v3/m/wide-list-format";
import type { RepliesPanelView } from "../owner-report-replies";
import { OwnerRepliesV4 } from "./owner-replies";

export type Report = Extract<OwnerReportData["reports"][number], { row: { status: string } }>;
const opened = (report: OwnerReportData["reports"][number]): report is Report => !("unavailable" in report);
const Frame = ({ children, ...rest }: { children: ReactNode } & React.HTMLAttributes<HTMLDivElement>) => <div className="b4"><div className="b4-region b4-owner b4-owner-report" {...rest}>{children}</div></div>;
const Arrow = ({ back }: { back?: boolean }) => <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={back ? "M15 6l-6 6 6 6" : "M9 6l6 6-6 6"} /></svg>;
export const whole = (iso: string) => `${iso.slice(0, 4)}/${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;

export const OwnerReportLoadingV4 = ({ locale }: { locale: Locale }) => <Frame aria-busy="true" data-testid="owner-report-loading"><h1 className="b4-h1">{brandV4OwnerCopy(locale).report}</h1>
  <div className="b4-sk" aria-hidden="true"><i /><i /><i /><i /></div></Frame>;

export async function OwnerReportPageV4({ session, month }: { session: Session; month: unknown }) {
  let data: OwnerReportData | null = null;
  try { data = await loadOwnerReport(session, month); } catch { /* the sentence below says so */ }
  return data ? <OwnerReportViewV4 data={data} locale={session.locale} /> : <OwnerReportErrorV4 locale={session.locale} month={typeof month === "string" ? month : undefined} />;
}
export function OwnerReportErrorV4({ locale, month }: { locale: Locale; month?: string }) {
  const copy = brandV3OwnerStateCopy(locale);
  return <Frame data-testid="owner-report-error"><h1 className="b4-h1">{brandV4OwnerCopy(locale).report}</h1><div role="alert" className="b4-note danger"><p>{copy.error}</p>
    <a className="b4-btn" href={month ? `/o/statements?month=${encodeURIComponent(month)}` : "/o/statements"}>{copy.retry}</a></div></Frame>;
}

/** Brand 4.0 屋主的月報 (hub wave5 `o-report`, `o-next`, `o-corrected`, `o-two`, `o-negative`, `o-none`): one amount, then the lines that add up to it.
 * What is read, which version stands here, the signs and the masking are those of the 3.0 page; an older calculation keeps its own table. */
export function OwnerReportViewV4({ data, locale }: { data: OwnerReportData; locale: Locale }) {
  const copy = brandV3OwnerReportCopy(locale), t = makeT(locale);
  if (!data.month) return <Frame data-testid="owner-report-empty"><h1 className="b4-h1">{copy.empty}</h1><p>{copy.emptyNote}</p></Frame>;
  const name = (month: string) => translate(moneyPageCopy(locale), "month", { month: Number(month.slice(5)) });
  const step = (month: string | undefined, back?: boolean) => month ? <Link className="b4-owner-step" href={`/o/statements?month=${month}`} aria-label={month} data-testid={back ? "report-previous" : "report-next"}><Arrow back={back} /></Link> : null;
  return <Frame data-testid="owner-report" data-month={data.month}>
    {data.previous || data.next ? <nav className="b4-owner-month" aria-label={brandV4OwnerCopy(locale).report}>{step(data.previous, true)}<b>{name(data.month)}</b>{step(data.next)}</nav> : null}
    {data.reports.map((report, index) => !opened(report) ? <article key={report.id} data-testid="owner-report-item">
      <Lead title={brandV4OwnerCopy(locale).reportRow(Number(data.month!.slice(5)))} first={!index} /><div role="alert" className="b4-note danger"><p>{brandV3OwnerStateCopy(locale).error}</p><a className="b4-btn" href={`/o/statements?month=${encodeURIComponent(data.month!)}`}>{brandV3OwnerStateCopy(locale).retry}</a></div></article>
      : <One key={report.id} report={report} month={data.month!} first={!index} locale={locale} />)}
    <p className="b4-m">{t("i_actor")}{copy.note}</p>
  </Frame>;
}
const Lead = ({ title, first }: { title: string; first: boolean }) => first ? <h1 className="b4-say">{title}</h1> : <h2 className="b4-say">{title}</h2>;

/** 管理公司轉帳紀錄 of this report's period. */
export function Transfers({ transfers, locale, children }: { transfers: NonNullable<RepliesPanelView["transfers"]>; locale: Locale; children?: ReactNode }) {
  const r = reportRepliesCopy(locale);
  return <section data-testid="owner-transfer-history"><h2 className="b4-h2">{r.transfersTitle}</h2>{transfers.length ? <><ul className="b4-list">{transfers.map(x => <li key={x.id}>
    <div><b>{x.kind === "reversal" ? r.reversal : r.payout}</b><span className="b4-m">{whole(x.effectiveDate)}</span></div><b className="num">{x.amount}</b></li>)}</ul><p className="b4-m">{r.transfersNote}</p></> : <p>{r.noTransfers}</p>}{children}</section>;
}

function One({ report, month, first, locale }: { report: Report; month: string; first: boolean; locale: Locale }) {
  const t = makeT(locale), c = brandV4OwnerCopy(locale), copy = brandV3OwnerReportCopy(locale), book = ownerNetLedgerCopy(locale), r = reportRepliesCopy(locale), { row, ledger, replies } = report;
  const s3 = isS3Statement(row.calculationPolicy), n = Number(month.slice(5)), signed = (minor: bigint | string) => statementSignedMoney(minor, row.currency, locale);
  const lines: StatementRow[] = report.lines.map(line => line.beforeFirst ? { ...line, under: lateMoneyText(locale, "owner", { day: row.period_start, month: row.period_start, start: row.period_start }) } : line);
  // Corrected since the first issue: the newest reason stands above the amounts.
  const newest = ledger && ledger.versions.length > 1 ? ledger.versions.at(-1) : undefined;
  const again = replies?.replies?.hadEarlierConfirm && !replies.replies.confirmedCurrent;
  const source = report.source ? <details className="b4-owner-source" data-testid="report-rent-source"><summary>{c.source}</summary>
    <div><p>{copy.sourceLine.replace("{n}", String(report.source.count)).replace("{date}", report.source.date)}</p>
      <ul className="b4-list">{report.rentPayments.map(payment => <li key={payment.paymentId} data-testid="report-rent-payment"><div><b>{listDate(payment.date, row.period_start)}</b>
        {payment.fromTenantReport ? <span className="b4-m">{moneyPageCopy(locale).tenantReport}</span> : null}
        {payment.date < row.period_start ? <span className="b4-m" data-testid="report-late-payment">{lateMoneyText(locale, "owner", { day: payment.date, month: row.period_start.slice(0, 7), start: payment.beforeFirst ? row.period_start.slice(0, 7) : null })}</span> : null}
        {payment.hasScreenshot ? <ConfirmScreenshot paymentId={payment.paymentId} view="owner" statementId={report.id} /> : null}</div>
        <b className="num">{moneyLabel(payment.amountMinor, payment.currency, locale)}</b></li>)}</ul></div></details> : null;
  const pdf = <PdfDownloadButton href={`/api/pdf/statements/${report.id}?version=${row.versionId ?? "base"}`} label={t("s_874a842")} failed={t("pdf_failed")} fontFailed={t("pdf_font_missing")} testId="download-statement-pdf" />;
  return <article data-testid="owner-report-item" data-statement-id={report.id}>
    <header><Lead title={s3 ? c.reportLead(n) : c.reportRow(n)} first={first} />
      {s3 ? <p className="b4-amt" data-testid="report-amount">{signed(row.closing)}</p> : null}
      <p className="b4-m">{[report.properties, row.currency === "TWD" ? "" : row.currency].filter(Boolean).join("・")}</p></header>
    {again || newest?.reason ? <div className="b4-note warn" data-testid="report-corrected">{again ? <b>{r.reconfirm}</b> : null}{newest?.reason ? <p>{book.reason}{locale === "zh-TW" ? "：" : ": "}{newest.reason}</p> : null}</div> : null}
    {ledger?.latest?.negative ? <p className="b4-note" data-testid="owner-net-negative-note">{book.negativeNote}</p> : null}
    <div className="b4-owner-cols"><div>
      {s3 ? <Sum row={row} lines={lines} opening={report.openingMonth ? c.opening(Number(report.openingMonth.slice(5))) : null} locale={locale} />
        : <StatementDocument v2 headings t={t} locale={locale} row={row} lines={lines} />}
      <div className="b4-owner-links">{source}{pdf}</div>
      {s3 ? <Below row={row} lines={lines} locale={locale} /> : null}
    </div><div>
      {replies?.transfers ? <Transfers transfers={replies.transfers} locale={locale} /> : null}
      {replies?.replies ? <OwnerRepliesV4 view={replies} locale={locale} /> : null}
      {ledger ? <Versions ledger={ledger} locale={locale} /> : null}
    </div></div>
  </article>;
}

/** The lines that add up to 應匯, each with its sign. What is zero and changes nothing (期初, 公司已匯) is left out; 屋主直收 stands apart, below. */
/** What `Sum` and `Below` need of a report; a preview has it too. */
export type ReportFigures = Parameters<typeof s3StatementRows>[0] & StatementTerms & SettledNotes & { versionId?: string | null; versionNo?: number; deposit?: string | null };
export function Sum({ row, lines, opening, locale, open }: { row: ReportFigures; lines: StatementRow[]; opening: string | null; locale: Locale; /** A preview whose sum isn't final. `fee`: none is set and it was calculated with zero; `earlier`: a month before it has no report, so the balance brought forward lacks it. */ open?: { fee: boolean; earlier: boolean } | null }) {
  const fees = statementGroups(lines, { ...row }, locale).find(group => group.key === "management_fee")?.rows ?? [];
  const under = (key: string): string[] => key === "opening" ? opening ? [opening] : [] : key === "management_fee" ? fees.flatMap(line => [fees.length > 1 ? `${line.label}，${statementSignedMoney(shownMinor("management_fee", line.amount), row.currency, locale)}` : line.label,
    ...(line.under ?? "").split("\n"), ...(line.notes ?? [])]).filter(text => text && text !== makeT(locale)("i_fee") && text !== feeReturnedName(locale)) : [];
  const shown = s3StatementRows(row, locale).filter(line => line.affectsBalance && !(line.key === "opening" && BigInt(row.opening) === BigInt(0)) && !(line.key === "payouts" && BigInt(row.payouts) === BigInt(0))
    && !(open && (line.key === "closing" || (open.earlier && line.key === "opening") || (open.fee && line.key === "management_fee" && BigInt(row.fee) === BigInt(0)))));
  return <dl className="b4-facts b4-owner-lines" data-testid="statement-document" data-version-id={row.versionId ?? (row.versionNo === 1 ? "base" : undefined)} data-version-no={row.versionNo}>
    {shown.map(line => <div key={line.key} className={line.key === "closing" ? "tot" : undefined}><dt>{line.label}{under(line.key).map(text => <small key={text}>{text}</small>)}</dt><dd className="num">{line.amount}</dd></div>)}</dl>;
}
/** What a line above is made of. A single rent row only repeats it, unless it comes from a move-out settlement (MGT-236-AC7). */
export function Below({ row, lines, locale }: { row: ReportFigures; lines: StatementRow[]; locale: Locale }) {
  const t = makeT(locale), signed = (minor: bigint | string) => statementSignedMoney(minor, row.currency, locale);
  const apart = s3StatementRows(row, locale).filter(line => !line.affectsBalance);
  const groups = statementGroups(lines, { ...row }, locale).filter(group => group.key !== "management_fee" && !(group.key === "rent" && group.rows.length === 1 && !lines.some(line => line.line_type === "rent" && line.settled) && !group.rows[0].under && !group.rows[0].notes?.length));
  const section = (key: string, heading: string, rows: ReactNode) => <section key={key} data-testid="statement-group" data-group={key}><h2 className="b4-h2">{heading}</h2><ul className="b4-list">{rows}</ul></section>;
  return <>
    {apart.map(line => section(line.key, line.label, <li><div><span className="b4-m">{brandV4OwnerCopy(locale).direct}</span></div><b className="num">{line.amount}</b></li>))}
    {groups.map(group => section(group.key, group.heading, group.rows.map((line, index) => <li key={index}><div data-testid="statement-line"><b>{line.label}</b>{line.date ? <span className="b4-m">{whole(line.date)}</span> : null}
      {line.under ? <span className="b4-m">{line.under}</span> : null}{line.notes?.map((note, at) => <span className="b4-m" data-testid="statement-correction" key={at}>{note}</span>)}</div>
      <b className="num" data-testid="statement-line-amount">{signed(shownMinor(group.key, line.amount))}</b></li>)))}
    {row.deposit && BigInt(row.deposit) !== BigInt(0) ? <p className="b4-m">{t("i_deposit_separate", { amount: signed(row.deposit) })}</p> : null}
    {settledNotes(row, signed, locale).map((text, index) => <p key={index} data-testid="statement-settled-note">{text}</p>)}
  </>;
}

/** 報表版本 (MGT-213-AC3): closed while there is only the first version; else every version is a block, the newest first. */
export function Versions({ ledger, locale, action }: { ledger: LedgerPanelView; locale: Locale; /** Staff: 「產生新版本」 beside the heading; then the list is always open. */ action?: ReactNode }) {
  const t = ownerNetLedgerCopy(locale), c = brandV4OwnerCopy(locale), all = [...ledger.versions].reverse(), only = all.length === 1 ? all[0] : null, colon = locale === "zh-TW" ? "：" : ": ";
  const rows = all.map((version, index) => <li key={version.versionNo}><div><b>{t.version(version.versionNo)}</b><span className="b4-m">{c.made(version.createdAt)}</span><span className="b4-m">{version.actor ?? t.staffActor}</span>
    {version.reason ? <span className="b4-m">{t.reason}{colon}{version.reason}</span> : null}
    {version.breakdown && (index || only) ? <details><summary className="b4-lk">{t.breakdown}</summary><ul>{version.breakdown.lines.map(line => <li key={line.key}>{line.label ?? t.lines[line.key] ?? line.key}{colon}{line.amount}</li>)}
      {version.deposit ? <li>{version.deposit}</li> : null}{version.items?.map((item, at) => <li key={at}>{item.label}{colon}{item.amount}</li>)}
      {version.breakdown.net === null ? null : <li>{version.breakdown.negative ? makeT(locale)("owner_owes") : t.net}{colon}{version.breakdown.net}</li>}</ul></details> : null}</div>
    <b className="num">{version.breakdown?.lines.find(line => line.key === "closing")?.amount ?? ""}</b></li>);
  if (only && !action) return <details className="b4-fold b4-owner-versions" data-testid="owner-net-ledger"><summary>{c.versions}<span className="b4-m">{c.firstMade(t.version(1), only.createdAt)}</span></summary><ul className="b4-list">{rows}</ul></details>;
  return <section className="b4-owner-versions" data-testid="owner-net-ledger">{action ? <div className="b4-report-head"><h2 className="b4-h2">{c.versions}</h2>{action}</div> : <h2 className="b4-h2">{c.versions}</h2>}<ul className="b4-list">{rows}</ul></section>;
}
