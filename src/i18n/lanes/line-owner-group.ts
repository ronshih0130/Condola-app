/**
 * The helper in a LINE group of owners. LINE replies are Chinese only, as in line-helper.ts. Never a state, an amount, a tenant or a home.
 * A change in the notice needs a new OWNER_GROUP_NOTICE_VERSION, and Ron reads it before any group does.
 */
export const ownerGroupCopy = {
  // PLT-82, S1.
  start: "我是租多啦小幫手。如果這是屋主群組，請由管理公司的管理員或經理啟用。啟用前，我不會讀取此群組的訊息。", startButton: "啟用屋主群組",
  // A draft until Design's words come. The same for whoever tapped and isn't recognised.
  signIn: "請管理公司的管理員或經理登入後啟用。", signInButton: "登入並啟用",
  // R1: a draft until Ron has read it.
  notice: "我是租多啦小幫手。屋主可以在這裡詢問月報、繳款狀況和報修進度，我會提供登入查看的按鈕。\n\n我只會把已連結 LINE 的屋主在此群組傳的訊息，交給外部 AI 服務判斷，資料可能傳到美國。租多啦不會保存訊息內容。\n\n尚未連結 LINE 的屋主，請向管理公司索取邀請連結。",
  // S2: the one reply to a call by @ that has no other answer.
  called: "我可以回覆屋主詢問的月報、繳款狀況和報修進度，並提供登入查看的按鈕。尚未連結 LINE 的屋主，請向管理公司索取邀請連結。其他事項請直接聯絡管理公司。",
  reportMonth: "請登入查看 {month} 月月報的進度。", reportAny: "請登入查看月報。", paid: "請登入查看各房的繳款狀況。", repair: "請登入查看報修進度和待核准的項目。",
  report: "查看月報", homes: "查看我的物件",
} as const;
