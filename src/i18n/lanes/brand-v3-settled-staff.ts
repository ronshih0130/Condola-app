import type { Locale } from "../index";
import { monthName } from "./brand-v3-taipower";

// MGT-236 (adopted, CoS 2026-12-24), hub 07-brand/brand-3.0-1113/stories.md. What the company's staff read on 退租結算: where a deduction
// belongs (AC3, AC3a), who holds the deposit (AC11), where it counts (AC8), and what a correction still has to take back (AC12). The tenant and the owner see none of it (OWN-25-AC1).
const zh = {
  belongs: "此筆扣款屬於", rent: "租金", rentHint: "計入屋主報表，並計算管理費。",
  owner: "屋主負擔的費用", ownerHint: "例如屋主付的修繕費，或自行輸入的電費。計入屋主報表，不計算管理費。",
  company: "公司負擔的費用", companyHint: "例如公司付的修繕費。不計入屋主報表。",
  choosePart: "請選擇此筆扣款屬於哪一種。",
  openBill: "此份租約有尚未繳清的帳單。帳單上的租金和電費，請在「尚未繳清的帳單」按「從押金扣」，以免重複計入。",
  holder: "此筆押金目前由誰保管？", missing: "記錄押金時尚未選擇保管方。", different: "此份租約的押金記錄有不同的保管方。",
  holderHint: "由公司保管時，扣款會計入屋主報表。", chooseHolder: "請選擇押金目前由誰保管。", byCompany: "公司保管", byOwner: "屋主自行保管",
  counts: "計入 {month}屋主報表", countsNot: "不計入屋主報表", waiting: "{amount} 尚未收到，收到後才計入", direct: "屋主直收",
  unread: "目前無法確認這些扣款要如何計入屋主報表，請稍後再試一次。",
  noOwner: "此物件尚未記錄屋主，扣款不會計入任何屋主的報表。如需計入，請先記錄屋主，再送出結算。",
  open: "{property}的退租結算更正後，尚有租金 {rent} 待從{owner}扣回，減去管理費後為 {net}。此處之後有租金時，會在屋主報表自動扣除。",
  openNoFee: "{property}的退租結算更正後，尚有租金 {rent} 待從{owner}扣回。此處之後有租金時，會在屋主報表自動扣除。",
  collect: "如此處不會再有租金，請自行向屋主收取 {net}，再按「記錄已收取」。",
};
const en: typeof zh = {
  belongs: "This deduction is for", rent: "Rent", rentHint: "Counts in the owner's report, and the management fee applies.",
  owner: "A cost the owner bore", ownerHint: "For example a repair the owner paid, or electricity you typed in. Counts in the owner's report, without a management fee.",
  company: "A cost the company bore", companyHint: "For example a repair the company paid. Doesn't count in the owner's report.",
  choosePart: "Choose what this deduction is for.",
  openBill: "This lease has an unpaid bill. For rent and electricity on it, use \"Deduct from security deposit\" under \"Unpaid bills\", so nothing counts twice.",
  holder: "Who holds this security deposit now?", missing: "No holder was chosen when the security deposit was recorded.", different: "This lease's security deposit records have different holders.",
  holderHint: "If the company holds it, deductions count in the owner's report.", chooseHolder: "Choose who holds the security deposit now.",
  byCompany: "Company holds the security deposit", byOwner: "Owner holds the security deposit",
  counts: "Counts in the owner's {month} report", countsNot: "Doesn't count in the owner's report", waiting: "{amount} not received yet. It counts once it is received.",
  direct: "Rent paid directly to the owner",
  unread: "We can't confirm how these deductions count in the owner's report right now. Please try again later.",
  noOwner: "This property has no recorded owner, so the deductions won't count in any owner's report. To count them, record the owner first, then send the settlement.",
  open: "After the move-out settlement for {property} was corrected, {rent} of rent is still to be taken back from {owner}, which is {net} after the management fee. It's deducted automatically in the owner's report when this home has rent again.",
  openNoFee: "After the move-out settlement for {property} was corrected, {rent} of rent is still to be taken back from {owner}. It's deducted automatically in the owner's report when this home has rent again.",
  collect: " If it won't, collect {net} from the owner yourself, then choose \"Record as collected\".",
};
export const settledStaffCopy = (locale: Locale) => locale === "en" ? en : zh;

/** AC8: where one deduction counts, a line for each. `waiting` is written already, null when nothing waits for money. */
export function countLines(line: { months: string[]; direct: boolean }, waiting: string | null, locale: Locale): string[] {
  const c = settledStaffCopy(locale);
  const lines = [...line.months.map(month => c.counts.replace("{month}", () => monthName(month, locale))), ...(line.direct ? [c.direct] : []),
    ...(waiting === null ? [] : [c.waiting.replace("{amount}", () => waiting)])];
  return lines.length ? lines : [c.countsNot];
}

/** AC12: rent that a correction still has to take back. The amounts are written already. `collect`: this person can press 「記錄已收取」 here. */
export const openRentText = (open: { property: string; owner: string; fee: boolean; rent: string; net: string; collect?: boolean }, locale: Locale) =>
  (settledStaffCopy(locale)[open.fee ? "open" : "openNoFee"] + (open.collect ? settledStaffCopy(locale).collect : "")).replace(/\{(property|owner|rent|net)\}/g, (_, key: "property" | "owner" | "rent" | "net") => open[key]);
