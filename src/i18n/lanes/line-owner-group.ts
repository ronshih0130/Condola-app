/**
 * The helper in a LINE group of owners. LINE replies are Chinese only, as in line-helper.ts. Never a state, an amount, a tenant or a home.
 * A change in the notice needs a new OWNER_GROUP_NOTICE_VERSION, and Ron reads it before any group does.
 */
export const ownerGroupCopy = {
  // PLT-82, S1.
  start: "我是租多啦小幫手。如果這是屋主群組，請由管理公司的管理員或經理啟用。啟用前，我不會讀取此群組的訊息。", startButton: "啟用屋主群組",
  // S1 of a card whose button posts its own sentence, so messages are compared with that one sentence. Never the one without the other.
  // Adopted 2026-12-27; Ron reads it before any real group does.
  startTap: "我是租多啦小幫手。如果這是屋主群組，請由管理公司的管理員或經理啟用。啟用前，我只會辨認啟用按鈕送出的訊息，不會使用或保存其他訊息。",
  // S3: before R1 in the same answer, only when a tap started it. S4: the same for whoever tapped and isn't recognised.
  started: "屋主群組已啟用。", signIn: "請由管理公司的管理員或經理登入後啟用。", signInButton: "前往啟用",
  // R1: a draft until Design and Ron have read it.
  notice: "我是租多啦小幫手。群組成員都可以 @我，詢問已加入屋主的月報、各房繳款和報修進度，全群組都看得到回覆。\n\n只有 @我 的訊息會先遮蔽個資，再交給外部 AI 服務判斷，資料可能傳到美國。租多啦不會保存訊息內容。\n\n群組中請勿加入租客或廠商。屋主可以隨時傳送「停止回覆我的物件」，停止回覆自己的物件。",
  // The whole message has to be this sentence. Drafts, like the two answers to it.
  stopSentence: "停止回覆我的物件",
  stopped: "已停止。小幫手不再回覆你的物件，與其他屋主共有的物件也會停止。如要恢復，請登入租多啦，在「通知」頁開啟。",
  stopFailed: "沒有存成功，請再傳一次「停止回覆我的物件」，或登入租多啦，在「通知」頁停止。",
  // S2: the one reply to a call by @ that has no other answer.
  called: "我可以回覆屋主詢問的月報、繳款狀況和報修進度，並提供登入查看的按鈕。尚未連結 LINE 的屋主，請向管理公司索取邀請連結。其他事項請直接聯絡管理公司。",
  reportMonth: "請登入查看 {month} 月月報的進度。", reportAny: "請登入查看月報。", paid: "請登入查看各房的繳款狀況。", repair: "請登入查看報修進度和待核准的項目。",
  report: "查看月報", homes: "查看我的物件",
} as const;

/** 屋主 › 通知: an owner ends the answers about their homes in one LINE group. Drafts until Design's words come. */
export const ownerGroupOwnCopy = {
  "zh-TW": {
    title: "LINE 屋主群組", unnamed: "名稱未顯示的群組", on: "小幫手會在此群組回覆你的物件：{homes}。群組成員都可以詢問，也都看得到回覆。", shared: "停止後，與其他屋主共有的物件也不再回覆。",
    stopped: "已停止。小幫手不再於此群組回覆你的物件。", stop: "停止回覆我的物件", resume: "恢復回覆", reload: "重新整理",
    failed: "沒有存成功，請再試一次。", changed: "資料剛才已更新，請重新整理頁面，查看目前的狀態。", unsure: "無法確認是否已儲存。請重新整理頁面，查看目前的狀態。",
  },
  en: {
    title: "LINE owner groups", unnamed: "Group without a name", on: "The helper answers questions about your homes in this group: {homes}. Everyone in the group can ask and sees the answers.", shared: "If you stop it, homes you share with other owners are no longer answered either.",
    stopped: "Stopped. The helper no longer answers questions about your homes in this group.", stop: "Stop answering about my homes", resume: "Start answering again", reload: "Reload",
    failed: "This wasn't saved. Please try again.", changed: "This was just updated. Please reload the page to see the current status.", unsure: "We can't tell whether this was saved. Please reload the page to see the current status.",
  },
} as const;
