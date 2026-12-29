import type { Locale } from "../index";
import { recordMoneyCopy } from "./brand-v3-record-money";
// B-057 S4 確認已繳款 panel. zh-TW verbatim (P52): R10-PAY-SHOT-PANEL rows 金額 / 繳款日期 (Round 10 Q14) / 帳號末五碼 /
// 備註, **「確認已繳款」** (batch 4 Q54, MGT-114-AC4 amended) and 「取消」; the title 「確認已繳款．{租客姓名}」
// (daily-ops Needs-grill 2 = A); 「已確認繳款」 (existing money lane); MGT-112-AC8 「資料載入失敗」＋「再試一次」;
// R3-LIST 403 title; MGT-126-AC6 empty month (batch 4 Q55) 「{月} 月沒有應繳的帳單。」 with no button.
const copy = {
  "zh-TW": {
    title: "確認已繳款", amount: "金額", date: "繳款日期", last5: "帳號末五碼", note: "備註",
    payee: "收款人", payeeCompany: "公司", payeeOwner: "{owner}（屋主）", payerLast5: "匯款人帳號末五碼",
    confirm: "確認已繳款", cancel: "取消", confirmed: "已確認繳款",
    failed: "資料載入失敗", retry: "再試一次", forbidden: "你沒有查看此頁的權限",
    proxyConfirm: "代為確認", proxyAlready: "此筆已確認，無法重複操作。", proxyAudit: "{角色}{姓名}於 {YYYY-MM-DD HH:mm} 代確認",
    emptyMonth: "{月} 月沒有應繳的帳單。",
    // MGT-120-AC12: MGT-244's sentences 3, 4 and 6; the other three are this dialog's own (a report can't be split, and may pay a part).
    ownerDeposit: recordMoneyCopy.ownerDeposit as string, companyDeposit: recordMoneyCopy.companyDeposit as string, depositByHand: recordMoneyCopy.depositByHand as string,
    ownerDepositLater: "此筆含押金 {amount}。此份帳單繳清後，押金將記為由屋主保管。", companyDepositLater: "此筆含押金 {amount}。此份帳單繳清後，押金將記為由公司保管。",
    depositBack: "押金已隨此筆匯給屋主，請先向屋主收回，再按「代為確認」。",
  },
  en: {
    title: "Confirm payment", amount: "Amount", date: "Payment date", last5: "Last five digits", note: "Note",
    payee: "Paid to", payeeCompany: "The company", payeeOwner: "{owner} (owner)", payerLast5: "Payer's account, last five digits",
    confirm: "Confirm payment", cancel: "Cancel", confirmed: "Payment confirmed",
    failed: "Could not load data", retry: "Try again", forbidden: "You don't have permission to view this page",
    proxyConfirm: "代為確認", proxyAlready: "此筆已確認，無法重複操作。", proxyAudit: "{角色}{姓名}於 {YYYY-MM-DD HH:mm} 代確認",
    emptyMonth: "No bills are due in {月}.",
    ownerDeposit: "This includes a security deposit of {amount}. It will be recorded as held by the owner.",
    companyDeposit: "This includes a security deposit of {amount}. It will be recorded as held by the company.",
    depositByHand: "This includes a security deposit of {amount}, which isn't recorded automatically. When you're done, check the lease's security deposit tab. If the security deposit is missing there, record it.",
    ownerDepositLater: "This includes {amount} of the security deposit. Once the bill is paid in full, the security deposit will be recorded as held by the owner.",
    companyDepositLater: "This includes {amount} of the security deposit. Once the bill is paid in full, the security deposit will be recorded as held by the company.",
    depositBack: "The security deposit went to the owner with this payment. Get it back from them before you confirm.",
  },
};
export const payConfirmCopy = (locale: Locale) => copy[locale];
