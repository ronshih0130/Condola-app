import type { Locale } from "../index";

// MO-TOPUP (MF-3 / MGT-151-AC1…AC5; 租約 › {租客} › 退租結算). zh-TW is verbatim from the approved frames
// in brand-3.0.html 「第七輪・第二批」 (Ron's standing delegation 2026-11-16, screens.md § "Round 7 batch 2").
// New words (P52, approved with the batch): 記錄已收, 應補…・已補…, 扣款比押金多，租客要補…。, 比應補多收…，確定嗎？
// MGT-236-AC14 (void*, seeEntries), zh and en by Design 2026-12-24, picture x-settle-topvoid.
// Save failure and read error are the GS-02 pattern. MO-TOPUP-DUP (Round 7 batch 4, OQ-081, P52 approved by the
// standing delegation): 這筆已經記錄過了，剛剛的修改沒有存。 EN is a translation.
const copy = {
  "zh-TW": {
    title: "退租結算",
    titleWith: "退租結算・{tenant}",
    lead: "扣款比押金多，租客要補 {amount}。",
    card: "結算（三方同一版）",
    deposit: "押金實收",
    deductions: "扣款合計",
    line: "應補 {owed}・已補 {paid}",
    entries: "收到的補款",
    record: "記錄已收",
    seeEntries: "查看收到的補款",
    amount: "金額（必填）",
    date: "日期（必填）",
    note: "備註（選填）",
    over: "比應補多收 {amount}，確定嗎？",
    confirm: "確定",
    cancel: "取消",
    close: "關閉",
    saveFailed: "沒有存成功，請再試一次。",
    readFailed: "目前無法載入，請再試一次。",
    retry: "再試一次",
    dup: "此筆已記錄，剛才的修改未儲存。",
    voidIt: "作廢", voidAsk: "作廢此筆補款紀錄？", voidWhich: "{date}，{amount}",
    voidEffect: "作廢後此筆不計入「租客已補」，原始紀錄與原因會保留。租客和屋主會看到此筆已作廢，但看不到原因。",
    voidCounted: "此筆已計入屋主報表，之後的報表會自動調整。",
    voidRefunded: "作廢後，已退給租客的金額會超過應退金額，超過的 {amount} 會列入「租客應補」。",
    voidReason: "作廢原因（必填）", voidReasonMissing: "請填作廢原因。",
    voidDone: "已作廢此筆補款紀錄。如需更正，請重新記錄。",
    voided: "已作廢", voidedWhy: "原因：{reason}，{name} {date} 作廢",
    voidByOthers: "如需更正，請由管理員或會計作廢後，再重新記錄。",
  },
  en: {
    title: "Move-out settlement",
    titleWith: "Move-out settlement · {tenant}",
    lead: "Deductions exceed the deposit. The tenant owes {amount}.",
    card: "Settlement (one version for all three parties)",
    deposit: "Deposit received",
    deductions: "Total deductions",
    line: "Owed {owed} · Paid {paid}",
    entries: "Top-ups received",
    record: "Record received",
    seeEntries: "View top-ups received",
    amount: "Amount (required)",
    date: "Date (required)",
    note: "Note (optional)",
    over: "That's {amount} more than owed. Are you sure?",
    confirm: "Confirm",
    cancel: "Cancel",
    close: "Close",
    saveFailed: "Could not save. Please try again.",
    readFailed: "This is temporarily unavailable. Please try again.",
    retry: "Try again",
    dup: "This was already recorded. Your latest changes were not saved.",
    voidIt: "Void", voidAsk: "Void this top-up record?", voidWhich: "{date}, {amount}",
    voidEffect: "It will no longer count under \"Paid by tenant\". The original record and the reason are kept. The tenant and the owner will see that it was voided, but not why.",
    voidCounted: "It has counted in the owner's report. Later reports are adjusted automatically.",
    voidRefunded: "After this, the tenant will have been refunded more than was due. The extra {amount} will be added to \"Owed by the tenant\".",
    voidReason: "Reason for voiding (required)", voidReasonMissing: "Enter a reason for voiding.",
    voidDone: "Top-up record voided. To correct it, record it again.",
    voided: "Voided", voidedWhy: "Reason: {reason}, voided by {name} on {date}",
    voidByOthers: "To correct an entry, ask an administrator or accountant to void it, then record it again.",
  },
};
export type TopupCopy = (typeof copy)["zh-TW"];
export function brandV3TopupCopy(locale: Locale): TopupCopy { return copy[locale]; }
