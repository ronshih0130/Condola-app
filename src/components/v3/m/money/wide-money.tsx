import React from "react";
import { brandV3NavigationCopy } from "../../../../i18n/lanes/brand-v3";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { wideListCopy as c } from "../../../../i18n/lanes/brand-v3-wide-lists";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import type { MoneyFilteredTotal, MoneyMonthBill, MoneyMonthReport } from "../../../../server/b3-money-month";
import { moneyReadStatus, moneyHref, type MoneyTab } from "../../../../server/money-page";
import { moneyLabel } from "../../../../server/format";
import { displaySampleName } from "../../../../server/sandbox-data";
import { RoleAvatar } from "../../role-avatar";
import { elapsedDays, listDate } from "../wide-list-format";
import { WideStatus } from "../wide-status";
import { billActionCell } from "./action-cell";
import type { LeaseEndView } from "./lease-end";

/** Never total the rendered page: each bucket was aggregated before the server cursor/limit. */
export function filteredMoneyTotal(totals: MoneyFilteredTotal[] | undefined, tab: MoneyTab) {
  if (!totals) return null;
  const selected = totals.filter(row => !moneyReadStatus(tab) || row.status === moneyReadStatus(tab));
  if (selected.some(row => row.currency !== "TWD")) return null;
  return selected.reduce((sum, row) => ({ count: sum.count + row.count,
    due: sum.due + BigInt(row.totalMinor), paid: sum.paid + BigInt(row.confirmedMinor), remaining: sum.remaining + BigInt(row.remainingMinor),
  }), { count: 0, due: BigInt(0), paid: BigInt(0), remaining: BigInt(0) });
}
export function WideMoneyTable({ rows, totals, month, tab, cursor, close, reportsReady, forBill, action, source, extraReports = [], highlight, linkConfirm, status, billAction, historyAction, below, leaseEnd }: {
  rows: MoneyMonthBill[]; totals?: MoneyFilteredTotal[]; month: string; tab: MoneyTab; cursor?: string; close?: string; reportsReady: boolean;
  forBill: (bill: MoneyMonthBill) => MoneyMonthReport[];
  action: (report: MoneyMonthReport) => React.ReactNode;
  source: (bill: MoneyMonthBill, reports: MoneyMonthReport[]) => React.ReactNode;
  extraReports?: MoneyMonthReport[]; highlight?: string; linkConfirm?: boolean;
  leaseEnd?: LeaseEndView;
  historyAction?: (bill: MoneyMonthBill) => React.ReactNode;
  /** What opened under this bill. It takes the whole width. */ below?: (bill: MoneyMonthBill) => React.ReactNode;
  status: (bill: MoneyMonthBill) => React.ReactNode; billAction: (bill: MoneyMonthBill) => React.ReactNode;
}) {
  const copy = moneyPageCopy("zh-TW"), total = filteredMoneyTotal(totals, tab);
  const amount = (value: string | bigint | undefined, currency = "TWD") => value === undefined ? "—" : moneyLabel(String(value), currency, "zh-TW");
  return <div className="v3-wide-only"><table className="v3-wide-table v3-wide-money" aria-label={brandV3NavigationCopy("zh-TW").money} data-testid="money-wide">
    <colgroup>{[18, 11, 11, 11, 8, 8, 12, 11, 10].map((width, index) => <col key={index} style={{ width: `${width}%` }} />)}</colgroup>
    <thead><tr>{c.money.map((label, index) => <th key={label} scope="col" className={index > 0 && index < 6 && index !== 4 ? "v3-wide-number" : undefined}>{label}</th>)}</tr></thead>
    <LinkedRows>{rows.map(bill => {
      const items = forBill(bill), first = items[0];
      const historyLink = historyAction?.(bill), opened = below?.(bill);
      const cell = billActionCell(bill, !!first, reportsReady, leaseEnd, !!historyLink);
      const days = bill.remainingMinor !== undefined && BigInt(bill.remainingMinor) > BigInt(0) ? elapsedDays(bill.dueDate, bill.propertyToday) : null;
      const name = <><strong>{displaySampleName(bill.place)}</strong><small>{displaySampleName(bill.tenantName ?? "")}</small></>;
      return <React.Fragment key={bill.leaseId}><tr data-clickable={first && linkConfirm ? "" : undefined} id={`bill-${bill.leaseId}`} aria-current={highlight === bill.leaseId ? "true" : undefined} className={highlight === bill.leaseId ? "noti-highlight" : undefined}>
        <td>{name}</td>
        <td className="v3-wide-number">{bill.status === "stopped" ? "—" : amount(bill.totalMinor, bill.currency)}</td>
        <td className="v3-wide-number">{amount(bill.status === "stopped" ? leaseEnd?.ui.received(bill) : bill.confirmedMinor, bill.currency)}</td>
        <td className="v3-wide-number">{bill.status === "stopped" ? "—" : amount(bill.remainingMinor, bill.currency)}</td>
        <td>{listDate(bill.dueDate, bill.propertyToday)}</td>
        <td className={`v3-wide-number${bill.status === "overdue" ? " v3-wide-overdue-days" : ""}`}>{days !== null && days > 0 ? c.days.replace("{n}", String(days)) : "—"}</td>
        <td>{status(bill) ?? (bill.status === "reported" && !reportsReady ? "—" : bill.status === "stopped" ? "—" : <WideStatus status={bill.status}>{copy[bill.status]}</WideStatus>)}</td>
        <td className="v3-wide-source">{source(bill, items)}</td>
        <td className="v3-wide-action">{cell.wide === "report" ? linkConfirm
          ? <Link data-row-link="" aria-label={`${copy.confirm} ${displaySampleName(bill.place)} ${displaySampleName(bill.tenantName ?? "")}`.trim()} data-focus-key={`${first.id}:confirm`} className="btn o" scroll={false} href={`${moneyHref(month, tab, cursor, close)}&confirm=${encodeURIComponent(first.id)}`}>{copy.confirm}</Link>
          : action(first) : cell.wide === "lease" ? billAction(bill) ?? "—" : cell.wide === "waiting"
          ? <span className="v3-money-turn"><RoleAvatar role="t" locale="zh-TW" decorative />{copy.waiting}</span> : cell.wide === "history" ? historyLink : "—"}</td>
      </tr>{opened ? <tr data-testid="money-wide-below"><td colSpan={9}>{opened}</td></tr> : null}</React.Fragment>;
    })}{extraReports.map(report => <tr key={report.id}>
      <td><strong>{displaySampleName(report.place)}</strong><small>{displaySampleName(report.tenantName ?? "")}</small></td>
      {[0,1,2,3,4].map(n => <td key={n} className={n === 3 ? undefined : "v3-wide-number"}>—</td>)}
      <td><WideStatus status="reported">{copy.reported}</WideStatus></td><td>{copy.tenantReport}</td><td className="v3-wide-action">{action(report)}</td>
    </tr>)}</LinkedRows>
    {total && total.count > 0 && rows.length > 0 && <tfoot><tr><td>{c.total.replace("{n}", String(total.count))}</td>
      <td className="v3-wide-number">{amount(total.due)}</td><td className="v3-wide-number">{amount(total.paid)}</td>
      <td className="v3-wide-number">{amount(total.remaining)}</td><td colSpan={5} /></tr></tfoot>}
  </table></div>;
}
