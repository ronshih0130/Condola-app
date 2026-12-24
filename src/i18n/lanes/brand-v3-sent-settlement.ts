import type { Locale } from "../index";

// TEN-48 / OWN-22: the sent settlement as the tenant and the owner read it. zh-TW is from the approved drawings ten-moveout,
// ten-moveout-empty and own-moveout (hub moneyflow-followups-1111, Ron 2026-11-12). They say who refunds; who holds a deposit
// isn't shown to tenants and owners yet (TEN-49-AC2, OWN-25-AC1), so the sentences here name nobody. EN is a translation.
const copy = {
  "zh-TW": {
    title: "退租結算", titleWith: (place: string) => `退租結算・${place}`,
    card: (n: number) => `退租結算・版本 ${n}`, same: "三方同一版", version: (n: number) => `版本 ${n}`,
    corrected: "已更正", was: (amount: string) => `原本 ${amount}`, file: (n: number) => `佐證 ${n}`, noFile: "沒有附佐證",
    deposit: "實收押金", total: "扣款合計", refundDue: "應退給租客", topupDue: "租客應補", refunded: "已退",
    allBack: "押金會全額退還", allBackBody: (amount: string) => `管理方沒有列扣款。押金 ${amount} 會退還給你。`,
    noLines: "沒有要扣的款項", nothing: "沒有收到押金，也沒有要扣的款項。",
    ask: "有疑問可以在訊息問管理方。", askButton: "在訊息提問", contact: "有疑問請聯絡管理方。", readOnly: "這份明細不能在這裡改，有疑問請聯絡管理方。",
    history: "更正紀錄", change: (what: string, from: string, to: string) => `「${what}」${from} → ${to}`, removed: (what: string) => `「${what}」已刪除`, view: "查看",
  },
  en: {
    title: "Move-out settlement", titleWith: (place: string) => `Move-out settlement · ${place}`,
    card: (n: number) => `Move-out settlement · Version ${n}`, same: "Same for all three parties", version: (n: number) => `Version ${n}`,
    corrected: "Corrected", was: (amount: string) => `was ${amount}`, file: (n: number) => `Evidence ${n}`, noFile: "No evidence attached",
    deposit: "Deposit received", total: "Total deductions", refundDue: "To be refunded to the tenant", topupDue: "Owed by the tenant", refunded: "Refunded",
    allBack: "The deposit will be refunded in full", allBackBody: (amount: string) => `Your property manager listed no deductions. The deposit of ${amount} will be refunded to you.`,
    noLines: "No deductions", nothing: "No deposit was received and nothing is deducted.",
    ask: "If you have questions, ask your property manager in Messages.", askButton: "Ask in Messages", contact: "If you have questions, contact your property manager.", readOnly: "This can't be changed here. If you have questions, contact your property manager.",
    history: "Corrections", change: (what: string, from: string, to: string) => `“${what}” ${from} → ${to}`, removed: (what: string) => `“${what}” removed`, view: "View",
  },
};
export const sentSettlementCopy = (locale: Locale) => copy[locale];
