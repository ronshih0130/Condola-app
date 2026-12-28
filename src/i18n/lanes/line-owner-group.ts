/**
 * The helper in a LINE group of owners. LINE replies are Chinese only, as in line-helper.ts. Never a state, an amount, a tenant or a home.
 * A change in the notice needs a new OWNER_GROUP_NOTICE_VERSION, and Ron reads it before any group does.
 */
export const ownerGroupCopy = {
  // Drafts until Design's come.
  start: "如要在此屋主群組使用小幫手，請由管理方按下方按鈕啟用。", startBefore: "啟用之前，小幫手不會讀取群組訊息。", startButton: "啟用屋主群組",
  notice: "我是租多啦小幫手。屋主可以在這裡詢問月報、繳款狀況和報修進度，我會提供登入查看的按鈕。\n\n我只會把已連結 LINE 的屋主在此群組傳的訊息，交給外部 AI 服務判斷，資料可能傳到美國。租多啦不會保存訊息內容。",
  reportMonth: "請登入查看 {month} 月月報的進度。", reportAny: "請登入查看月報。", paid: "請登入查看各房的繳款狀況。", repair: "請登入查看報修進度和待核准的項目。",
  report: "查看月報", homes: "查看我的物件",
} as const;
