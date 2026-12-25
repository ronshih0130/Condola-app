import { tenantPaymentHistoryCopy } from "../tenant-payment-history";
import type { Locale } from "../index";

// screens.md: money month page A/B (PR-011), B3A-PAY / B3A-PAY-ROW;
// brand-3.0.html: manager money frame.
// MGT-141 / R6-PARTIAL supersedes B.2's no-new-wording rule for partial payments.
// partial / partialAmounts below: approved by Ron 2026-11-15 11:42 PT (PENDING-RON PR-018).
const zh = {
  headline: "{month} 月 {total} 筆應繳，{paid} 筆已確認繳款。", month: "{month} 月",
  all: "全部", yours: "待你處理", overdue: "逾期未繳", future: "未到期", paid: "已繳",
  // MGT-157-AC9: a bill a sent 退租結算 took from the deposit. The words of the electricity card and the tenant's bill.
  settled: "已用押金扣抵",
  reported: "已回報・待確認", due_today: "待繳", other: "其他回報",
  partial: "部分已繳", partialAmounts: "已繳 {paid}・還差 {balance}",
  property: "物件・租客", due: "應繳", status: "狀態", source: "來源", turn: "輪到誰",
  pending: "{count} 筆待你核對", confirm: "確認已繳款", confirmed: "已確認繳款",
  // P52 approved by Ron 2026-11-15 20:44 PT (PENDING-RON PR-023); #181 already-confirmed copy removed by revert.
  tenantReport: "租客回報", bank: "銀行明細", waiting: "等租客繳款", dueDate: "{date} 到期",
  // B-117: TEN-53-AC9b (R10-PAY-WD-ROW; Ron 2026-11-21 ~17:32 PT 「Approve」) and Round 10 batch 2 Q35 (R10-PAY-EDITED;
  // Ron 2026-11-21 ~18:45 PT 「all choose A」).
  withdrawnLine: "租客撤回了回報・{date} {time}", editedLine: "租客修改了回報・{date} {time}",
  // MGT-200-AC6: back to the 月結 month that sent staff here (the MGT-182-AC2 text).
  toClose: "前往月結",
};
// English translation; partial / partialAmounts were approved with them (PR-018, 2026-11-15 11:42 PT).
const en: typeof zh = {
  headline: "{month}: {total} bills due, {paid} confirmed paid.", month: "{month}",
  all: "All", yours: "Your turn", overdue: "Overdue", future: "Not due", paid: "Paid",
  settled: "Deducted from security deposit",
  reported: "Payment details submitted · awaiting confirmation", due_today: "Due", other: "Payment details not linked to this month",
  partial: "Partially paid", partialAmounts: "Paid {paid} · Remaining {balance}",
  property: "Property · tenant", due: "Due", status: "Status", source: "Source", turn: "Whose turn",
  pending: "{count} awaiting your confirmation", confirm: "Confirm payment", confirmed: "Payment confirmed",
  // P52 approved by Ron 2026-11-15 20:44 PT (PENDING-RON PR-023); #181 already-confirmed copy removed by revert.
  tenantReport: "Tenant payment details", bank: "Bank statement", waiting: "Waiting for tenant payment", dueDate: "Due {date}",
  withdrawnLine: "Tenant withdrew their payment details · {date} {time}", editedLine: "Tenant edited their payment details · {date} {time}",
  toClose: "Go to Month-close",
};
export const moneyPageCopy = (locale: Locale) => ({
  ...(locale === "en" ? en : zh),
  next: tenantPaymentHistoryCopy(locale).next, first: tenantPaymentHistoryCopy(locale).first,
});

// MGT-127-AC2 (Design, 2026-12-24): the open balance counts every month and the number beside it counts leases. The reports
// before it don't: those of the shown month, and those that fit no open bill.
export const allMonthsBalance = (locale: Locale, amount: string, leases: number) => locale === "en"
  ? `Outstanding, all months: ${amount} (${leases} ${leases === 1 ? "lease" : "leases"})` : `所有月份未結餘額 ${amount}（${leases} 份租約）`;
export const moneyLeadSeparator = (locale: Locale) => locale === "en" ? " · " : "・";

// MGT-165 / R25-PAY-SUMMARY, R25-PAY-FILTERED: approved zh-TW frame text only.
// Empty sentence reuses MGT-126-AC6 (Round 10 batch 4 Q55), also used by brand-v3-pay-confirm.
// English summary copy has not been approved in Round 25; omit rather than invent a translation.
export const moneySummaryCopy = (locale: Locale) => locale === "zh-TW" ? {
  group: "需要處理", overdue: "逾期未繳 {amount}・{count} 筆", reported: "已回報・待確認 {count} 筆",
  due_today: "待繳 {count} 筆", emptyMonth: "{month} 月沒有應繳的帳單。",
} : null;
