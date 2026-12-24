import type { Locale } from "../index";

// TEN-48 / OWN-22: the sent settlement as the tenant and the owner read it. zh-TW is from the approved drawings ten-moveout,
// ten-moveout-empty and own-moveout (hub moneyflow-followups-1111) and from the words of 2026-12-24 (hub brand-3.0-1113,
// partner-walk-words-1224.md). The company is named; who keeps the deposit isn't shown here (TEN-49-AC2, OWN-25-AC1).
const copy = {
  "zh-TW": {
    title: "退租結算", titleWith: (place: string) => `退租結算・${place}`,
    card: (n: number) => `退租結算・版本 ${n}`, same: "三方同一版", version: (n: number) => `版本 ${n}`,
    corrected: "已更正", was: (amount: string) => `原本 ${amount}`, file: (n: number) => `佐證 ${n}`, noFile: "沒有附佐證",
    deposit: "實收押金", total: "扣款合計", refundDue: "應退給租客", topupDue: "租客應補", toppedUp: "租客已補", refunded: "已退",
    allBack: "押金會全額退還", allBackBody: (firm: string, amount: string) => `${firm}沒有列扣款，應退押金為 ${amount}。`,
    // Nothing recorded as received and nothing deducted.
    nothingMessage: (firm: string) => `${firm}沒有收到押金的紀錄，也沒有列扣款。如果你付過押金，請傳訊息給${firm}。`,
    nothingContact: (firm: string) => `${firm}沒有收到押金的紀錄，也沒有列扣款。如果你付過押金，請聯絡${firm}。`,
    nothingOwner: (firm: string) => `${firm}沒有收到押金的紀錄，也沒有列扣款。如有疑問，請聯絡${firm}。`,
    noLines: "沒有要扣的款項",
    ask: (firm: string) => `如有疑問，請傳訊息給${firm}。`, askButton: "在訊息提問", contact: (firm: string) => `如有疑問，請聯絡${firm}。`,
    readOnly: (firm: string) => `此份結算僅供查看。如有疑問，請聯絡${firm}。`,
    history: "更正紀錄", change: (what: string, from: string, to: string) => `「${what}」${from} → ${to}`, removed: (what: string) => `「${what}」已刪除`,
    added: (what: string, amount: string) => `「${what}」已新增，${amount}`, edited: (what: string) => `「${what}」的說明或佐證已更正`, renamed: (from: string, to: string) => `「${from}」 → 「${to}」`,
    view: "查看", fold: "收合", left: (date: string) => `${date} 搬離`, more: "看全部",
    none: (firm: string) => `尚無退租結算。${firm}送出結算後，會顯示在此處。`,
  },
  en: {
    title: "Move-out settlement", titleWith: (place: string) => `Move-out settlement · ${place}`,
    card: (n: number) => `Move-out settlement · Version ${n}`, same: "Same for all three parties", version: (n: number) => `Version ${n}`,
    corrected: "Corrected", was: (amount: string) => `was ${amount}`, file: (n: number) => `Evidence ${n}`, noFile: "No evidence attached",
    deposit: "Security deposit received", total: "Total deductions", refundDue: "To be refunded to the tenant", topupDue: "Owed by the tenant", toppedUp: "Paid by tenant", refunded: "Refunded",
    allBack: "The security deposit is refunded in full", allBackBody: (firm: string, amount: string) => `${firm} listed no deductions. The refund due is ${amount}.`,
    nothingMessage: (firm: string) => `${firm} has no record of receiving a security deposit and listed no deductions. If you paid one, please message ${firm}.`,
    nothingContact: (firm: string) => `${firm} has no record of receiving a security deposit and listed no deductions. If you paid one, please contact ${firm}.`,
    nothingOwner: (firm: string) => `${firm} has no record of receiving a security deposit and listed no deductions. If you have questions, please contact ${firm}.`,
    noLines: "No deductions",
    ask: (firm: string) => `If you have questions, please message ${firm}.`, askButton: "Ask in Messages", contact: (firm: string) => `If you have questions, please contact ${firm}.`,
    readOnly: (firm: string) => `This settlement is read-only. If you have questions, please contact ${firm}.`,
    history: "Corrections", change: (what: string, from: string, to: string) => `“${what}” ${from} → ${to}`, removed: (what: string) => `“${what}” removed`,
    added: (what: string, amount: string) => `“${what}” added, ${amount}`, edited: (what: string) => `Description or proof of “${what}” corrected`, renamed: (from: string, to: string) => `“${from}” → “${to}”`,
    view: "View", fold: "Close", left: (date: string) => `Moved out ${date}`, more: "Show all",
    none: (firm: string) => `There is no move-out settlement yet. It appears here once ${firm} sends it.`,
  },
};
export const sentSettlementCopy = (locale: Locale) => copy[locale];
