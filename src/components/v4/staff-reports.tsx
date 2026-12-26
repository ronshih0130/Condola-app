import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, translate } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { brandV3NavigationCopy, brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { leftOverCopy } from "@/i18n/lanes/brand-v3-left-over";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";
import { fill } from "@/i18n/lanes/brand-v3-taipower";
import { unreportedCopy } from "@/i18n/lanes/brand-v3-unreported";
import { brandV4StaffReportsCopy } from "@/i18n/lanes/brand-v4-staff-reports";
import { ownerTransferCopy } from "@/i18n/owner-transfer";
import type { EmptyCta } from "@/lib/empty-cta";
import { adjacentMoneyMonth } from "@/server/money-page";
import { tabsFor } from "@/server/nav-v3";
import type { blockedReports } from "@/server/owner-report-check";
import { can } from "@/server/perms";
import type { RosterRow } from "@/server/queries";
import type { readMonthLeft } from "@/server/report-left-over";
import { monthMark } from "@/server/report-left-over-rules";
import { displaySampleName } from "@/server/sandbox-data";
import type { ownerReportMarks } from "@/server/statement-corrections";
import { moneyLabel, ownerSettlementBig, statementSignedMoney } from "@/server/statement-format";
import type { Session } from "@/server/types";
import { settlementHref } from "../v3/m/money/open-topups";
import { monthLabel } from "../v3/m/month-close";
import { ResponsiveList } from "../v3/m/responsive-list";

const LIST = "/m/statements", BACK = "M15 6l-6 6 6 6", NEXT = "M9 6l6 6-6 6";
export const REPORT_FILTERS_V4 = ["all", "missing", "made"] as const;
export type ReportFilterV4 = (typeof REPORT_FILTERS_V4)[number];
const Arrow = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const Frame = ({ session, children }: { session: Session; children: ReactNode }) => <div className="b4"><div className="b4-region"><section className="b4-reports" data-testid="staff-reports">
  {tabsFor(session).some(area => area.id === "money") ? null : <Link className="b4-back b4-phone" href="/m/more"><Arrow d={BACK} />{brandV3NavigationCopy(session.locale).more}</Link>}{children}</section></div></div>;
const hrefOf = (month: string, show: ReportFilterV4) => `${LIST}?month=${month}${show === "all" ? "" : `&show=${show}`}`;

/** The list can't be read: nothing is claimed about any report. */
export function StaffReportsFailedV4({ session, month }: { session: Session; month: string }) {
  const c = brandV3OwnerStateCopy(session.locale);
  return <Frame session={session}><h1 className="b4-h1">{makeT(session.locale)("i_nav_stmt")}</h1><div className="b4-empty" role="alert"><p className="b4-say">{c.error}</p><a className="b4-btn" href={hrefOf(month, "all")}>{c.retry}</a></div></Frame>;
}

/** 屋主報表 of the staff (hub wave5 `o-staff-list`, `o-desktop-list`): how many are made, then one row per owner, the missing ones first.
 * The rows, amounts and warnings are those of the 3.0 list. Expenses and the form for one report have their own places. */
export function StaffReportsV4({ session, month, today, show, rows, blocked, left, marks, unreported, transfers, empty, error }: {
  session: Session; month: string; today: string; show: ReportFilterV4; rows: readonly RosterRow[]; blocked: Awaited<ReturnType<typeof blockedReports>>; left: Awaited<ReturnType<typeof readMonthLeft>>;
  marks: Awaited<ReturnType<typeof ownerReportMarks>> | "unreadable" | null; unreported: number; /** May open 屋主轉帳紀錄. */ transfers: boolean; empty?: EmptyCta; error?: string;
}) {
  const locale = session.locale, t = makeT(locale), c = brandV4StaffReportsCopy(locale), failed = brandV3OwnerStateCopy(locale), marked = expenseCorrectStaffCopy(locale), fee = ownerFeeCopy(locale), other = unreportedCopy(locale);
  const name = monthLabel(month, today, locale), made = rows.filter(row => row.id).length, count = { all: rows.length, missing: rows.length - made, made };
  const sorted = [...rows].sort((a, b) => Number(Boolean(a.id)) - Number(Boolean(b.id))), shown = sorted.filter(row => show === "all" || (show === "made") === Boolean(row.id));
  const facts = (row: RosterRow) => {
    const at = row.period_start.slice(0, 7), figures = !row.unavailable && row.generated ? ownerSettlementBig({ opening: row.opening ?? "0", rent: row.rent ?? "0", other: row.other ?? "0", fee: row.fee ?? "0", expenses: row.expenses ?? "0", payouts: row.payouts ?? "0", closing: row.closing ?? "0" }) : null;
    const stopped = row.id ? undefined : blocked.find(item => item.ownerId === row.owner_id && item.currency === row.currency);
    return { at, figures, stopped, owner: displaySampleName(row.owner_name), homes: row.unavailable ? "" : displaySampleName(row.properties || ""), negative: Boolean(figures && figures.closing < 0),
      closing: figures ? statementSignedMoney(figures.closing, row.currency, locale) : "—", rent: figures ? moneyLabel(figures.rent, row.currency, locale) : "—",
      mark: row.unavailable || !row.id ? null : left === "unreadable" ? leftOverCopy(locale).unreadable : monthMark(left.find(item => item.statementId === row.id), locale) };
  };
  const status = (row: RosterRow, f: ReturnType<typeof facts>) => row.unavailable ? <span className="b4-st danger" role="alert">{failed.error}</span> : <>
    <span className={`b4-st ${row.id ? "mute" : "warn"}`}>{row.id ? c.filters.made : c.filters.missing}</span>
    {row.id && (row.versionNo ?? 0) > 1 ? <span className="b4-m b4-line" data-testid="statement-changed">{t("i_stmt_changed")}</span> : null}
    {f.stopped ? <span className="b4-st danger b4-line" data-testid="report-blocked">{translate(monthCloseCopy(locale), "blocked", { before: monthLabel(f.stopped.before, today, locale), month: monthLabel(f.at, today, locale) })}</span> : null}
    {f.mark ? <span className="b4-st warn b4-line" data-testid="statement-open">{f.mark}</span> : null}</>;
  const act = (row: RosterRow, f: ReturnType<typeof facts>) => f.stopped ? null : <Link className="b4-btn" aria-label={`${row.id ? other.view : t("i_preview")} ${f.owner}`} href={row.id ? `${LIST}/${row.id}` : `${LIST}/preview?owner=${encodeURIComponent(row.owner_id)}&month=${f.at}`}>{row.id ? other.view : t("i_preview")}</Link>;
  const key = (row: RosterRow) => `${row.owner_id}-${row.currency}-${row.id ?? ""}`, money = (f: ReturnType<typeof facts>) => <><b className="num">{f.closing}</b>{f.negative ? <span className="b4-m b4-line" data-testid="owner-owes">{t("owner_owes")}</span> : null}</>;
  const data = (row: RosterRow) => ({ "data-testid": "report-row", "data-owner": row.owner_id, "data-version-no": row.versionNo, "data-version-id": row.id ? row.versionId ?? "base" : undefined });
  const settle = marks && marks !== "unreadable" ? [
    ...marks.settle.map(mark => { const back = mark.amount.startsWith("-"); return { key: `${mark.expenseId}-${mark.owner}`, test: "statement-settle-cost", owner: mark.owner, home: mark.property, says: fill(back ? marked.toReturn : marked.toCollect, { amount: moneyLabel(BigInt(back ? mark.amount.slice(1) : mark.amount), mark.currency, locale) }),
      href: can(session, "exp.add") ? `/m/expenses/${mark.expenseId}` : null }; }),
    ...(marks.rent ?? []).map(mark => ({ key: `${mark.settlementId}-${mark.ownerId}`, test: "statement-settle-rent", owner: mark.owner, home: mark.property, says: fill(marked.toCollect, { amount: moneyLabel(BigInt(mark.netMinor), mark.currency, locale) }), href: can(session, "pay.record") ? settlementHref(mark.leaseId, locale) : null }))] : [];
  return <Frame session={session}>
    {error ? <div className="b4-note danger" role="alert"><p>{errorText(t, error)}</p></div> : null}
    <nav className="b4-mth" aria-label={month}>{month === "0001-01" ? null : <Link href={hrefOf(adjacentMoneyMonth(month, -1), show)} aria-label={adjacentMoneyMonth(month, -1)}><Arrow d={BACK} /></Link>}<b className="num">{c.month(name)}</b>
      {month < today.slice(0, 7) ? <Link href={hrefOf(adjacentMoneyMonth(month, 1), show)} aria-label={adjacentMoneyMonth(month, 1)}><Arrow d={NEXT} /></Link> : null}</nav>
    {rows.length ? <h1 className="b4-h1" data-testid="reports-lead">{count.missing ? c.some(name, count.all, count.made, count.missing) : c.all(name, count.all)}</h1>
      : <div className="b4-empty" role="status"><h1 className="b4-h1">{t("es_STMT_title")}</h1><p className="b4-m">{t("es_STMT_reason")}</p>{empty?.showAdminHint ? <p>{t("es_common_admin_hint")}</p> : null}
        {empty?.primary ? <Link className="b4-btn" href={empty.primary.href}>{t(empty.primary.key)}</Link> : null}{empty?.links.map(link => <Link key={link.key} className="b4-lk" href={link.href}>{t(link.key)}</Link>)}</div>}
    {marks === "unreadable" ? <p className="b4-note danger" role="alert">{failed.error}</p> : settle.length ? <ul className="b4-list" data-testid="statement-settle">{settle.map(item => <li key={item.key} data-testid={item.test}><div><b>{displaySampleName(item.owner)}</b><span className="b4-m b4-line">{displaySampleName(item.home)}</span></div>
      {item.href ? <Link className="b4-lk num" href={item.href}>{item.says}</Link> : <span className="b4-st warn num">{item.says}</span>}</li>)}</ul> : null}
    {unreported > 0 ? <p data-testid="unreported-line">{other.line.replace("{n}", String(unreported))} <Link className="b4-lk" href={`${LIST}/unreported`} data-testid="unreported-open">{other.view}</Link></p> : null}
    {rows.length ? <><nav className="b4-flt" aria-label={t("i_status")}>{REPORT_FILTERS_V4.map(item => <Link key={item} href={hrefOf(month, item)} aria-current={item === show ? "page" : undefined} data-testid={`reports-${item}`}>{c.filters[item]} <span className="num">{count[item]}</span></Link>)}</nav>
      {shown.length ? <ResponsiveList className="b4-leases-list" enabled wide={<div className="v3-wide-only"><table className="b4-tb b4-reports-tb" aria-label={t("i_nav_stmt")} data-testid="statement-list">
        <thead><tr><th scope="col">{t("i_owner")}</th><th scope="col">{t("i_col_property")}</th><th scope="col">{fee.title}</th><th scope="col" className="r">{t("i_rent_this_month")}</th><th scope="col" className="r">{t("i_stmt_payable_closing")}</th><th scope="col">{t("i_status")}</th><th /></tr></thead>
        <tbody>{shown.map(row => { const f = facts(row); return <tr key={key(row)} {...data(row)}><td><b>{f.owner}</b></td><td>{f.homes || "—"}</td><td>{row.unavailable ? "—" : row.fee_rule || (row.id ? "—" : fee.listUnset)}</td><td className="r num">{f.rent}</td><td className="r">{money(f)}</td><td>{status(row, f)}</td><td className="r">{act(row, f)}</td></tr>; })}</tbody></table></div>}>
        <ul className="b4-list v3-narrow-only">{shown.map(row => { const f = facts(row); return <li key={key(row)} {...data(row)}><div><b>{f.owner}</b>{f.homes ? <span className="b4-m b4-line">{f.homes}</span> : null}{status(row, f)}{!row.unavailable && row.fee_rule ? <span className="b4-m b4-line" data-testid="report-fee-rule">{fee.title}{locale === "zh-TW" ? "：" : ": "}{row.fee_rule}</span> : null}{row.unavailable || row.id || row.fee_rule ? null : <span className="b4-st warn b4-line" data-testid="report-fee-unset">{fee.title}{locale === "zh-TW" ? "" : ": "}{fee.listUnset}</span>}</div><div className="b4-due">{money(f)}{act(row, f)}</div></li>; })}</ul></ResponsiveList>
        : <p role="status" data-testid="reports-none">{t("i_empty")}</p>}</> : null}
    {transfers || can(session, "exp.add") ? <p className="b4-reports-end">{transfers ? <Link className="b4-lk" href={`${LIST}/transfers`}>{ownerTransferCopy(locale).entry}</Link> : null}{can(session, "exp.add") ? <Link className="b4-lk" href="/m/expenses" data-testid="open-expenses">{t("i_nav_expenses")}</Link> : null}</p> : null}
  </Frame>;
}
