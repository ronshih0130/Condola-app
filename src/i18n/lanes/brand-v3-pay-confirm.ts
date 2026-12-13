import type { Locale } from "../index";
// B-057 S4 確認已繳款 panel. zh-TW verbatim (P52): R10-PAY-SHOT-PANEL rows 金額 / 繳款日期 (Round 10 Q14) / 帳號末五碼 /
// 備註, **「確認已繳款」** (batch 4 Q54, MGT-114-AC4 amended) and 「取消」; the title 「確認已繳款．{租客姓名}」
// (daily-ops Needs-grill 2 = A); 「已確認繳款」 (existing money lane); MGT-112-AC8 「資料載入失敗」＋「再試一次」;
// R3-LIST 403 title; MGT-126-AC6 empty month (batch 4 Q55) 「{月} 月沒有應繳的帳單。」 with no button.
const copy = {
  "zh-TW": {
    title: "確認已繳款", amount: "金額", date: "繳款日期", last5: "帳號末五碼", note: "備註",
    confirm: "確認已繳款", cancel: "取消", confirmed: "已確認繳款",
    failed: "資料載入失敗", retry: "再試一次", forbidden: "你沒有查看此頁的權限",
    proxyConfirm: "代為確認", proxyAlready: "此筆已確認，無法重複操作。", proxyAudit: "{角色}{姓名}於 {YYYY-MM-DD HH:mm} 代確認",
    emptyMonth: "{月} 月沒有應繳的帳單。",
  },
  en: {
    title: "Confirm payment", amount: "Amount", date: "Payment date", last5: "Last five digits", note: "Note",
    confirm: "Confirm payment", cancel: "Cancel", confirmed: "Payment confirmed",
    failed: "Could not load data", retry: "Try again", forbidden: "You don't have permission to view this page",
    proxyConfirm: "代為確認", proxyAlready: "此筆已確認，無法重複操作。", proxyAudit: "{角色}{姓名}於 {YYYY-MM-DD HH:mm} 代確認",
    emptyMonth: "No bills are due in {月}.",
  },
};
export const payConfirmCopy = (locale: Locale) => copy[locale];
