import React, { Suspense } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { brandV3OwnerUnitsCopy } from "@/i18n/lanes/brand-v3-owner-units";
import { brandV4OwnerCopy } from "@/i18n/lanes/brand-v4-owner";
import type { OwnerUnitRow, OwnerUnits } from "@/server/b092-owner-units";
import { moneyLabel } from "@/server/format";
import { selectReportMonth } from "@/server/owner-report-v3";
import { listStatements, ownerStatementPropertyNames } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { isS3Statement, ownerSettlementBig, statementPeriodNetBig, statementSignedMoney } from "@/server/statement-format";
import type { CalendarMode, Session } from "@/server/types";
import { ownerUnitHref, shownNext } from "../v3/owner/units";
import { rowWords } from "./owner-words";

const Go = () => <svg className="go" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;

/** Brand 4.0 我的物件: the rows and the words of OwnerUnitsView. A home that needs a look stands by itself; the paid ones fold into one row. */
export function OwnerUnitsV4({ result, locale, calendar, anchorProperty, summary }: { result: OwnerUnits; locale: Locale; calendar?: CalendarMode; anchorProperty?: string;
  /** 本月已確認繳款…, the way to 總覽. */ summary?: React.ReactNode }) {
  const c = brandV3OwnerUnitsCopy(locale), state = brandV3OwnerStateCopy(locale);
  if (result.state === "off" || result.state === "forbidden" || (result.state === "ready" && !result.rows.length)) return null;
  if (result.state !== "ready") return <section data-testid="owner-units-error"><h2 className="b4-h2">{c.title}</h2>
    <div role="alert" className="b4-note danger"><p>{state.error}</p><a className="b4-btn" href="/o">{state.retry}</a></div></section>;
  const first = anchorProperty ? result.rows.find(row => row.propertyId === anchorProperty) : undefined;
  const paid = result.rows.filter(row => row.status === "paid"), folded = paid.length > 1 ? paid : [], open = result.rows.filter(row => !folded.includes(row));
  const line = (row: OwnerUnitRow) => {
    const next = shownNext(row), lease = row.status === "vacant" ? next : row, status = rowWords(row, locale, calendar);
    const tone = row.payment?.state === "reported" ? " mute" : row.status === "overdue" ? " danger" : row.status === "partial" ? " warn" : " mute";
    const body = <><span><b>{displaySampleName(`${row.property} ${row.space}`)}</b>
      {lease ? <span className="b4-m">{lease.tenant === null ? c.tenantHidden : displaySampleName(lease.tenant)}</span> : null}
      {status ? <span className={`b4-st${tone}`}>{status}</span> : null}</span>
      {/* The rent says that it is the rent: beside 「逾期未繳」 it would read as the sum owed. */}
      {lease?.rentMinor && lease.currency ? <b className="num">{`${makeT(locale)("i_rent_label")}\u00a0${moneyLabel(lease.rentMinor, lease.currency, locale)}`}</b> : null}</>;
    // PLT-43-AC8: a notification's property stands at that property's first line.
    return <li key={`${row.unitId}:${row.roomId ?? ""}`} id={row === first ? `owner-property-${anchorProperty}` : undefined}>{lease ? <Link className="b4-lease" href={ownerUnitHref(row)}>{body}</Link> : <div className="b4-lease">{body}</div>}</li>;
  };
  return <section data-testid="owner-units-v4"><h2 className="b4-h2">{c.title}</h2><ul className="b4-list">
    {summary ? <li className="b4-owner-sum">{summary}</li> : null}
    {open.map(line)}
    {folded.length ? <li><details className="b4-owner-paid" open={Boolean(first && folded.includes(first)) || undefined}><summary><span><b>{c.paid}</b><span className="b4-m">{brandV4OwnerCopy(locale).rooms(folded.length)}</span></span><Go /></summary>
      <ul className="b4-list">{folded.map(line)}</ul></details></li> : null}
  </ul></section>;
}

/** The newest report's amount: the reports, the month and the amount that the owner's list of reports shows. Without a report, or when they
 * can't be read, the home stands without this row; 月報 itself says why. */
export function OwnerReportRowV4({ session }: { session: Session }) {
  return <Suspense fallback={null}><ReportRow session={session} /></Suspense>;
}
async function ReportRow({ session }: { session: Session }) {
  const newest = await listStatements(session).then(rows => selectReportMonth(rows, undefined)).then(async found => {
    if (found.rows.length < 2) return found;
    // Several reports for one month: each says which homes it is about, with the names and in the order of 月報.
    const names = new Map((await ownerStatementPropertyNames(session, found.rows.filter(row => !row.unavailable).map(row => row.id))).map(row => [row.id, row.properties]));
    return selectReportMonth(found.rows.map(row => ({ ...row, properties: names.get(row.id) ?? "" })), found.month);
  }).catch(() => null);
  return newest?.month ? <OwnerReportRows rows={newest.rows} month={newest.month} locale={session.locale} /> : null;
}
type Listed = Awaited<ReturnType<typeof listStatements>>[number] & { properties?: string };
/** What the owner is to be sent: 應匯（期末）, or by the older calculation the month's own result. */
function reportPayable(row: Extract<Listed, { closing: string }>) {
  return isS3Statement(row.calculationPolicy) ? BigInt(row.closing) : statementPeriodNetBig(ownerSettlementBig(row));
}
export function OwnerReportRows({ rows, month, locale }: { rows: Listed[]; month: string; locale: Locale }) {
  const c = brandV4OwnerCopy(locale), t = makeT(locale), comma = locale === "zh-TW" ? "，" : ", ";
  const says = (row: Listed, currency?: boolean) => [[row.properties, currency ? row.currency : ""].filter(Boolean).join("・"), t(isS3Statement(row.calculationPolicy) ? "i_stmt_payable_closing" : "i_net_owner")].filter(Boolean).join(comma);
  // The currency stands there only where two rows would otherwise read the same.
  const label = (row: Listed) => says(row, rows.some(other => other !== row && !other.unavailable && says(other) === says(row)));
  return <section data-testid="owner-report-row"><h2 className="b4-h2">{c.report}</h2><ul className="b4-list">{rows.map(row => <li key={row.id}><Link className="b4-lease" href={`/o/statements?month=${month}`}>
    <span><b>{c.reportRow(Number(month.slice(5)))}</b>{row.unavailable ? null : <span className="b4-m">{label(row)}</span>}</span>
    <span className="b4-owner-go">{row.unavailable ? null : <b className="num">{statementSignedMoney(reportPayable(row), row.currency, locale)}</b>}<Go /></span></Link></li>)}</ul></section>;
}
