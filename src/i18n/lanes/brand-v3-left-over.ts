import type { Locale } from "../index";

// MGT-228 (adopted, CoS 2026-12-23), hub 07-brand/brand-3.0-1113/stories.md: what an owner report couldn't deduct. Only the company's staff read
// this. Amounts come with their currency; {link} is the cost or the fee, which opens its own page.
const zh = {
  sum: "尚有 {left} 未扣",
  cost: "{place}：{link}{total}，這份報表扣了 {deducted}，尚有 {left} 未扣。", costLink: "{what}（{date}）",
  bill: "{place}：{link}{total}，這份報表扣了 {deducted}，尚有 {left} 未扣。", billLink: "台電帳單（{date}）",
  fee: "{link} {total}，這份報表扣了 {deducted}，尚有 {left} 未扣。", feeLink: "管理費",
  whyOne: "公司當月收到的房租不足以扣完。此筆不會自動扣在下個月，請與屋主另行處理。",
  whyOneUtility: "當月收到的房租和水電費不足以扣完。此筆不會自動扣在下個月，請與屋主另行處理。",
  whySeveral: "公司當月收到的房租不足以扣完。未扣的金額不會自動扣在下個月，請與屋主另行處理。",
  whySeveralUtility: "公司當月收到的房租和水電費不足以扣完。未扣的金額不會自動扣在下個月，請與屋主另行處理。",
  unpaid: "尚有 {amount} 房租未繳。如果在 {month}內收到，請先記錄或確認款項，再產生報表，才能用來扣除。",
  onReport: "{link}扣了 {deducted}，尚有 {left} 未扣", onReportLink: "{month}的報表",
  closeOne: "1 位屋主尚有 {total} 未扣，請與屋主另行處理。不影響月結。",
  closeSeveral: "{n} 位屋主共有 {total} 未扣，請與屋主另行處理。不影響月結。", view: "查看",
  closeUnreadable: "目前無法顯示未扣的金額，請到屋主報表查看。不影響月結。",
  unreadable: "目前無法顯示未扣的金額，請稍後再試一次。",
  older: "這份報表是舊版，未保存扣款明細，因此無法顯示未扣的金額。",
};
const en: typeof zh = {
  sum: "{left} still open",
  cost: "{place}: of {total} for {link}, this report deducts {deducted}. {left} is still open.", costLink: "{what} ({date})",
  bill: "{place}: of the {total} {link}, this report deducts {deducted}. {left} is still open.", billLink: "Taipower bill ({date})",
  fee: "Of the {total} {link}, this report deducts {deducted}. {left} is still open.", feeLink: "management fee",
  whyOne: "The rent the company received that month wasn't enough. The rest isn't deducted next month automatically. Please settle it with the owner.",
  whyOneUtility: "That month's rent and utilities weren't enough. The rest isn't deducted next month automatically. Please settle it with the owner.",
  whySeveral: "The rent the company received that month wasn't enough. What is still open isn't deducted next month automatically. Please settle it with the owner.",
  whySeveralUtility: "The rent and utilities the company received that month weren't enough. What is still open isn't deducted next month automatically. Please settle it with the owner.",
  unpaid: "{amount} of rent is unpaid. If it is received in {month}, please record or confirm it before you make the report, so it can cover these costs.",
  onReport: "The {link} deducted {deducted}. {left} is still open", onReportLink: "{month} report",
  closeOne: "{total} is still open for 1 owner. Please settle it with them. You can still close the month.",
  closeSeveral: "{total} is still open for {n} owners. Please settle it with them. You can still close the month.", view: "View",
  closeUnreadable: "Open amounts can't be shown right now. Please check the owner reports. You can still close the month.",
  unreadable: "Open amounts can't be shown right now. Please try again in a moment.",
  older: "This report is an older version without its deductions, so open amounts can't be shown.",
};
export type LeftOverCopy = typeof zh;
export const leftOverCopy = (locale: Locale): LeftOverCopy => locale === "en" ? en : zh;
