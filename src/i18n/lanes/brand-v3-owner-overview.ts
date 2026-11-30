import type { Locale } from "../index";

// B-062 O-HOME summary row and O-OVW 總覽 (screens.md O-HOME, O-OVW; OWN-27-AC1…AC3, AC6; D15 欠租明細 → 逾期未繳明細;
// 本月實收 → 本月已確認繳款, 欠租 → 逾期未繳 per BUILD-ORDER B-062). zh-TW is the approved frame copy verbatim, with the
// APPROVED round-16 formal-tone replacements where the table lists the string (tone-formal-r16.md 繳款與帳務):
// 「這不是帳單，點一下看總覽」 → 「此列不是帳單，點選查看總覽」; 「這是已記錄的實收，不是稅務證明，也不會幫你算稅。」 →
// 「此為已記錄的實收金額，不是稅務證明，也不代為計稅。」. 「{n} 月」 and 「租客」 reuse the
// RO-UNITS words; read errors reuse O-STATES. EN is a plain-language translation.
const copy = {
  "zh-TW": {
    summary: "本月已確認繳款 {amount}，逾期未繳 {count} 筆。",
    summaryNone: "本月已確認繳款 {amount}，沒有逾期未繳。",
    summaryNote: "此列不是帳單，點選查看總覽",
    vacancy: "空租率",
    vacancyLead: "{total} 戶裡有 {count} 戶空著",
    trend: "收入趨勢",
    trendNote: "此為已記錄的實收金額，不是稅務證明，也不代為計稅。",
    trendEmpty: "紀錄還不夠，暫時畫不出趨勢。",
    overdue: "逾期未繳明細",
    overdueLead: "目前有 {count} 筆逾期未繳",
    report: "看月報",
  },
  en: {
    summary: "Payments confirmed this month: {amount}. {count} overdue.",
    summaryNone: "Payments confirmed this month: {amount}. Nothing overdue.",
    summaryNote: "This is not a bill. Tap to see the overview",
    vacancy: "Vacancy",
    vacancyLead: "{count} of {total} units are vacant",
    trend: "Income trend",
    trendNote: "These are recorded receipts. They are not tax proof, and we do not calculate tax for you.",
    trendEmpty: "Not enough records yet to show a trend.",
    overdue: "Overdue details",
    overdueLead: "{count} overdue right now",
    report: "View monthly report",
  },
};
export type OwnerOverviewCopy = typeof copy["zh-TW"];
export function brandV3OwnerOverviewCopy(locale: Locale): OwnerOverviewCopy { return copy[locale]; }
