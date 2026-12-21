import type { Locale } from "../index";
import en from "../en.json";
// B-057 S2 slim 維修 list and drawers. Sources (P52, zh-TW verbatim):
// daily-ops fix-list / fix-dispatch / fix-progress / fix-maint (mockup 69248d3, Ron 2026-11-12 11:01 PT) and the lead
// 「{n} 件報修還沒結案。」 (MGT-127); MGT-116-AC4 notice; GS-23 delta frame (screens.md fix-dispatch); Round 10 batch 4
// (Ron ~19:30 PT 「All A」): Q58 「已取消」 chip, Q59 R10-PROGRESS-REASSIGN, Q60 the P-ACC hint, Q62 R10-DISPATCH-VEN /
// R10-DISPATCH-LINK; Round 23 R23-PANEL-SAVEFAIL 「儲存未完成，請再試一次。」; MGT-112-AC8 「資料載入失敗」＋「再試一次」; R3-LIST 403 title; 「載入中」 (existing lanes).
const copy = {
  "zh-TW": {
    // MGT-167 / Round 29 (Ron A).
    filteredEmptyTitle: "找不到符合的報修", filteredEmptyReason: "點「全部」看所有報修。",
    lead: "{n} 件報修尚未結案。",
    dispatch: "待派工", progress: "處理中", done: "已完成", cancelled: "已取消", assigned: "已派工",
    actDispatch: "派工", actProgress: "更新進度", view: "查看",
    notice: "維修人員只會看到分派給自己單位的工單。",
    dispatchTitle: "派工", progressTitle: "維修進度", ticket: "報修", assign: "指定處理", internal: "內部維修", vendor: "廠商",
    window: "聯絡時段", note: "備註", optional: "選填", confirmDispatch: "確認派工", close: "關閉",
    current: "目前處理人", reassignHint: "單張工單仍可再指定處理人", progressLabel: "進度", saveProgress: "儲存進度",
    dispatchedTitle: "已派給{廠商}", linkHint: "系統不會代你寄出連結。請分享或複製後，自行傳給廠商。",
    shareLink: "分享連結", copyLink: "複製連結", copied: "已複製連結", copyFailed: "複製未完成，已選取內容，請自行複製。",
    failed: "資料載入失敗", retry: "再試一次", loading: "載入中", saveFailed: "儲存未完成，請再試一次。",
    // Round 23 R23-REPAIR-MNT-EMPTY (MGT-116-AC7, MGT-118-AC3), verbatim.
    maintenanceEmptyTitle: "尚無分派給你的工單。", maintenanceEmptyReason: "管理員將單位分派給你之後，該單位的報修會出現在此處。",
    noPerm: "你沒有查看此頁的權限", noPermHint: "此頁僅限管理員、經理和維修人員查看。", noPermDispatch: "此頁僅限管理員和經理查看。",
  },
  en: {
    // MGT-167 English, approved by Ron 2026-11-25 (hub #150).
    filteredEmptyTitle: "No matching maintenance requests", filteredEmptyReason: 'Select “All” to see all maintenance requests.',
    lead: "{n} maintenance requests are not closed yet.",
    dispatch: "To dispatch", progress: "In progress", done: "Done", cancelled: "Canceled", assigned: "Dispatched",
    actDispatch: "Dispatch", actProgress: "Update progress", view: "View",
    notice: "Maintenance staff only see maintenance requests for the units assigned to them.",
    dispatchTitle: "Dispatch", progressTitle: "Maintenance request progress", ticket: "Maintenance request", assign: "Assign to", internal: "In-house", vendor: "Vendor",
    window: "Contact hours", note: "Note", optional: "Optional", confirmDispatch: "Confirm dispatch", close: "Close",
    current: "Current handler", reassignHint: "A single maintenance request can still be reassigned", progressLabel: "Progress", saveProgress: "Save progress",
    dispatchedTitle: "Sent to {廠商}", linkHint: "The system does not send the link for you. Share or copy it and send it to the vendor yourself.",
    shareLink: "Share link", copyLink: "Copy link", copied: "Link copied", copyFailed: "The link could not be copied. Copy the selected text manually.",
    failed: "Could not load data", retry: "Try again", loading: "Loading", saveFailed: "That didn't save. Please try again.",
    // No new English translation approved; retain the existing English empty-state copy.
    maintenanceEmptyTitle: en.es_TIX_title, maintenanceEmptyReason: en.es_TIX_reason,
    noPerm: "You don't have permission to view this page", noPermHint: "Only admins, property managers and maintenance staff can see this page.", noPermDispatch: "Only admins and property managers can see this page.",
  },
};
export const repairsOpsCopy = (locale: Locale) => copy[locale];
