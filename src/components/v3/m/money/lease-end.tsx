import { ManagerStatusTag } from "../status-tag";
import React from "react";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import Link from "@/components/link";
import type { Locale } from "../../../../i18n";
import { leaseEndCopy } from "../../../../i18n/lanes/b124-lease-end";
import { moneyStopPresentation, type StopCharge, type StopHistory, type StopKind } from "../../../../server/b124-lease-end";
import type { MoneyMonthBill } from "../../../../server/b3-money-month";
import { moneyLabel } from "../../../../server/format";
import { StopBillButton } from "./stop-dialog";

/**
 * B-124 S2a, the money page's lease-end pieces (R11-PAY-LEASEEND, R11-STOP-COLLECT, R11-STOPPED-ROW; MGT-157-AC7/AC8).
 * Rendered only while lease_end_invoices is ON (a row then carries `leaseEnd`); OFF rows have none, so nothing here shows.
 * Owners never reach this page; accountants see the labels and 看紀錄 without actions.
 */
export type LeaseEndView = {
  /** The render helpers, handed in by the page so money.tsx needs only type imports from this file. */
  ui: LeaseEndUi;
  /** Native admin / manager with effective leases.edit (canStopBills). */
  canStop: boolean;
  /** 看紀錄 readers: admin, manager, accountant (canReadStops). */
  canRead: boolean;
  /** The existing manual-reminder gate (manualRemindersEnabled). */
  remind: boolean;
  /** The selected row's 看紀錄, read by the page (?log=<leaseId>). */
  history: { leaseId: string; data: StopHistory } | null;
};

export const stopLabel = (kind: StopKind, locale: Locale) => {
  const c = leaseEndCopy(locale);
  return kind === "void" ? c.voided : c.writtenOff;
};

/** M/D of an ISO date: the sub-line 「{M/D} 已搬出」. */
export function monthDay(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

export function billName(charge: StopCharge, month: string, locale: Locale): string {
  const c = leaseEndCopy(locale), m = String(Number(month.slice(5, 7)));
  return (charge === "rent" ? c.billRent : charge === "utility" ? c.billUtility : c.billOther).replace("{month}", m);
}

/** The status cell's text when B-124 owns it, else null (today's text renders). */
export function leaseEndStatus(bill: MoneyMonthBill, locale: Locale): React.ReactNode | null {
  const view = moneyStopPresentation(bill.status, bill.leaseEnd);
  if (view.status === "stop" && bill.leaseEnd?.stop) {
    return <ManagerStatusTag status={stopLabel(bill.leaseEnd.stop.kind, "zh-TW")} data-testid="money-stopped">{stopLabel(bill.leaseEnd.stop.kind, locale)}</ManagerStatusTag>;
  }
  if (view.status === "leaseEnd") return <ManagerStatusTag status={bill.status === "overdue" ? "逾期未繳" : "已退租・待收"} data-testid="money-lease-end">
    {bill.status === "overdue" ? moneyPageCopy(locale).overdue : leaseEndCopy(locale).leaseEnded}</ManagerStatusTag>;
  return null;
}

/** The stop label beside a paid or collectible status (OQ-26 default). */
/** R11-ROW-MIXED (MGT-157-AC12): beside a paid or collectible status, one small 「{帳單} 已作廢／已轉呆帳」 per stopped bill. */
export function LeaseEndChip({ bill, locale }: { bill: MoneyMonthBill; locale: Locale }) {
  const chip = moneyStopPresentation(bill.status, bill.leaseEnd).chip;
  if (!chip) return null;
  const c = leaseEndCopy(locale);
  const items = bill.leaseEnd?.stop?.items ?? [];
  return <>{items.map((item, n) => <ManagerStatusTag key={n} status={stopLabel(item.kind, "zh-TW")} data-testid="money-stop-chip">
    {c.stoppedBill.replace("{bill}", billName(item.charge, bill.month, locale)).replace("{label}", stopLabel(item.kind, locale))}</ManagerStatusTag>)}</>;
}

/** 「{M/D} 已搬出」 for a lease-ended row, appended to 「{租客}・{到期}」. */
export function leaseEndSubline(bill: MoneyMonthBill, locale: Locale): string | null {
  const end = bill.leaseEnd;
  return end?.ended && end.endDate ? leaseEndCopy(locale).movedOut.replace("{date}", monthDay(end.endDate)) : null;
}

/** The 應繳 column of a month whose every bill was stopped: the stopped amount. */
export function leaseEndAmount(bill: MoneyMonthBill): string | null {
  return bill.leaseEnd && !bill.leaseEnd.counted && bill.leaseEnd.stop ? bill.leaseEnd.stop.amountMinor : null;
}

/** MGT-157-AC15: 已繳 of such a month, when a part had been received before the bill was written off. */
export function leaseEndReceived(bill: MoneyMonthBill): string | undefined {
  return bill.status === "stopped" && BigInt(bill.confirmedMinor) > BigInt(0) ? bill.confirmedMinor : undefined;
}

export function LeaseEndActions({ bill, month, locale, view, logHref, tenant, oneAction = false }: {
  bill: MoneyMonthBill; month: string; locale: Locale; view: LeaseEndView; logHref: string; tenant: string; oneAction?: boolean;
}) {
  const end = bill.leaseEnd;
  if (!end) return null;
  const c = leaseEndCopy(locale);
  const presentation = moneyStopPresentation(bill.status, end);
  const collectible = end.counted && bill.status !== "paid" && bill.status !== "settled";
  const history = view.history?.leaseId === bill.leaseId ? view.history.data : null;
  const remaining = moneyLabel(bill.remainingMinor, bill.currency, locale);
  const stop = view.canStop && end.canStop && collectible;
  const historyAction = view.canRead && presentation.history;
  return <span className="v3-money-lease-actions" data-testid="money-lease-actions">
    {view.remind && end.ended && collectible && (!oneAction || (!stop && !historyAction)) ? <Link className="btn txt" href={`/m/rent/remind/${bill.leaseId}`} data-focus-key={`${bill.leaseId}:remind`} data-testid="money-remind">{c.remind}</Link> : null}
    {view.canStop && end.canStop && collectible ? <StopBillButton locale={locale} leaseId={bill.leaseId} month={month}
      bills={end.bills.map(b => ({ id: b.id, paid: b.paid, label: `${billName(b.charge, month, locale)}・${moneyLabel(b.amountMinor, bill.currency, locale)}` }))}
      line={[bill.place, tenant, end.bills.length === 1 ? "" : remaining].filter(Boolean).join("・")} /> : null}
    {historyAction && (!oneAction || !stop) ? <Link className="btn txt" href={logHref} data-focus-key={`${bill.leaseId}:history`} data-testid="money-history">{c.history}</Link> : null}
    {history ? <LeaseEndHistory data={history} locale={locale} /> : null}
  </span>;
}

export function LeaseEndHistory({ data, locale }: { data: StopHistory; locale: Locale }) {
  const c = leaseEndCopy(locale);
  if (data.state !== "ready") return <p className="v3-money-notice" role="status" data-testid="money-history-unavailable">{c.saveFailed}</p>;
  return <ul className="v3-money-history" data-testid="money-history-lines">{data.lines.map((line, n) =>
    <li key={`${line.at}-${n}`}>{c.historyLine.replace("{actor}", line.actor).replace("{bill}", billName(line.charge, line.month, locale))
      .replace("{action}", line.kind === "void" ? c.actionVoid : c.actionWriteOff).replace("{reason}", line.reason)
      .replace("{time}", `${line.at.slice(5, 7)}/${line.at.slice(8, 10)} ${line.at.slice(11, 16)}`)}</li>)}</ul>;
}

export const leaseEndUi = { status: leaseEndStatus, Chip: LeaseEndChip, subline: leaseEndSubline, amount: leaseEndAmount, received: leaseEndReceived, Actions: LeaseEndActions };
export type LeaseEndUi = typeof leaseEndUi;
