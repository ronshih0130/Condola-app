/**
 * The helper in a LINE group of owners. LINE replies are Chinese only, as in line-helper.ts. The notice is the sentence adopted by the Chief of
 * Staff on 2026-12-26 for groups; Design is writing the one for owners' groups, and it changes here only (with a new OWNER_GROUP_NOTICE_VERSION).
 */
export const ownerGroupCopy = {
  notice: "我是租多啦小幫手。我會讀取此群組的訊息，並交給外部 AI 服務判斷和整理，資料可能傳到美國。僅保存處理事項所需的內容。",
  // Drafts until Design's come. Never an amount, a tenant or a home; `reportMonth` doesn't say whether the report is there.
  reportReady: "{month} 月月報已完成，請登入查看。", reportNotYet: "{month} 月月報尚未完成。", reportMonth: "{month} 月月報是否已完成，請登入查看。", reportAny: "請登入查看月報。",
  paid: "各房繳款狀況請登入查看。", repair: "報修進度與待核准項目請登入查看。",
  report: "查看月報", homes: "查看我的物件",
} as const;
