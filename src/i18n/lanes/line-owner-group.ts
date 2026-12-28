/**
 * The helper in a LINE group of owners. LINE replies are Chinese only, as in line-helper.ts. A room, a day and how something stands, never a tenant, a vendor,
 * an account or a repair's own words, and never 「未繳」, 「尚未收到」 or 「逾期」: the money may be there already. Sums are those the owner's own pages show, with their own switch (Ron, 2026-12-27).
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
  notice: "我是租多啦小幫手。群組成員都可以 @我，詢問已加入屋主的月報、各房繳款和報修進度，也可以查詢過去的月份。回覆可能包含金額，全群組都看得到，之後加入的人也可以詢問。\n\n只有 @我 的訊息會先遮蔽個資，再交給外部 AI 服務判斷，資料可能傳到美國。租多啦不會保存訊息內容。\n\n群組中請勿加入租客或廠商。屋主可以隨時傳送「停止回覆我的物件」，停止回覆自己的物件。",
  // The whole message has to be this sentence. Drafts, like the two answers to it.
  stopSentence: "停止回覆我的物件",
  stopped: "已停止。小幫手不再回覆你的物件，與其他屋主共有的物件也會停止。如要恢復，請登入租多啦，在「通知」頁開啟。",
  stopAsked: "已暫停。小幫手暫時不回覆由管理公司新增的屋主物件，管理公司與屋主確認後才會恢復。",
  stopUnclear: "無法確認你是哪位屋主，因此尚未停止。請登入租多啦，到「通知」停止回覆，或請管理公司處理。",
  stopFailed: "沒有存成功，請再傳一次「停止回覆我的物件」，或登入租多啦，在「通知」頁停止。",
  // S2: the one reply to a call by @ that has no other answer.
  called: "我可以回覆已加入屋主的月報、各房繳款和報修進度。請寫出房號和月份再問一次，例如「302 的 11 月房租繳了嗎」。其他事項請直接聯絡管理公司。",
  reportMonth: "請登入查看 {month} 月月報的進度。", reportAny: "請登入查看月報。", paid: "請登入查看各房的繳款狀況。", repair: "請登入查看報修進度和待核准的項目。",
  report: "查看月報", homes: "查看我的物件",
  // The answers themselves. Drafts (hub: owner-group-answers-design), for building and staging only. {month} = 「11 月」, {room} = 「302」 or 「範例小屋 302」.
  reportReady: "{month}月報已完成，{day} 提供。", /** What the report's own page leads with. */ reportSum: "應匯 {sum}。",
  reportNotYet: "{month}月報尚未完成。", reportRunning: "{month}尚未結束，目前沒有月報。",
  roomPaid: "{room}：{month}已確認繳款，{day}。", roomReported: "{room}：已回報 {day} 繳款，待確認。",
  roomPartial: "{room}：{month}已確認部分繳款，其餘{due}。", roomPartialSum: "{room}：{month}已確認部分繳款，{rest}。", rest: "還差 {sum}，{due}",
  roomOpen: "{room}：{month}尚未確認繳款，{due}。", due: " {day} 到期", dueToday: "今日到期",
  roomNoBill: "{room}：{month}帳單尚未產生。", roomVacant: "{room} 目前待出租。", roomUnclear: "{room} 的 {month}繳款狀況請登入查看。", roomUnclearOld: "{room} 的 {month}繳款狀況請洽管理公司。", roomNone: "{room}：{month}目前沒有資料。",
  spanRoom: "{room}：{span}，{n} 個月已確認繳款。", spanAll: "{span}，{rooms} 間合計 {n} 個月已確認繳款。", spanBlank: "另有 {n} 個月目前沒有資料。", spanMore: "其餘 {n} 筆，請指定月份再問一次。",
  all: "{month}有帳單的 {n} 間：", allMixed: "{month}繳款狀況：", allPaid: "{n} 間已確認", allPartial: "{n} 間已確認部分", allOpen: "{n} 間尚未確認", allReported: "{n} 間已回報待確認", allNoBill: "{month}帳單尚未產生。",
  allMore: "其他請登入查看。",
  // A repair: its kind and its state in the words of the owner's page, never its title.
  repairOpen: "{room} {what}：{state}，{day} 報修。", repairDone: "{room} {what}：{day} {state}。", repairsNone: "目前沒有進行中的報修。", repairsMore: "其餘 {n} 件請登入查看。",
  repairsLoose: "另有 {n} 件報修無法對應到房號，請洽管理公司。", repairsOnlyLoose: "有 {n} 件報修無法對應到房號，請洽管理公司。", repairNotHere: "查不到符合的報修，請登入查看。", repairNotFound: "找不到符合的報修，請加上房號再問一次。", repairNoneIn: "{month}查不到符合的報修。",
  repairStates: { open: "待派工", triaged: "待派工", assigned: "已派工", in_progress: "處理中", on_hold: "暫停", resolved: "已解決", closed: "已結案" },
  repairKinds: { 漏水: "漏水", 電力: "電力", 冷氣: "冷氣", 熱水器: "熱水器", 門鎖: "門鎖", 其他: "其他報修", plumbing: "給排水", electrical: "電力", appliance: "家電", hvac: "冷氣", structural: "結構", pest: "蟲害", locks_keys: "鎖與鑰匙", internet: "網路", cleaning: "清潔", other: "其他報修" },
  which: "有多間符合，請加上物件名稱和房號再問一次。", nowhere: "在這個群組找不到這一間。",
  none: "{month}目前沒有資料。", whichYear: "請問是 {a}還是 {b}？請加上年份再問一次。", whichMonth: "有多件符合的報修，請加上月份再問一次。",
} as const;

/** 屋主 › 通知: an owner ends the answers about their homes in one LINE group. Drafts until Design's words come. */
export const ownerGroupOwnCopy = {
  "zh-TW": {
    title: "LINE 屋主群組", unnamed: "名稱未顯示的群組", on: "小幫手會在此群組回覆你的物件：{homes}。群組成員都可以詢問，也都看得到回覆。", shared: "停止後，與其他屋主共有的物件也不再回覆。",
    stopped: "已停止。小幫手不再於此群組回覆你的物件。", paused: "小幫手目前暫停在此群組回覆你的物件，待你或管理公司確認。", resumed: "已恢復。請重新整理頁面，查看小幫手會回覆的物件。", stop: "停止回覆我的物件", resume: "恢復回覆", reload: "重新整理",
    failed: "沒有存成功，請再試一次。", changed: "資料剛才已更新，請重新整理頁面，查看目前的狀態。", unsure: "無法確認是否已儲存。請重新整理頁面，查看目前的狀態。",
  },
  en: {
    title: "LINE owner groups", unnamed: "Group without a name", on: "The helper answers questions about your homes in this group: {homes}. Everyone in the group can ask and sees the answers.", shared: "If you stop it, homes you share with other owners are no longer answered either.",
    stopped: "Stopped. The helper no longer answers questions about your homes in this group.", paused: "The helper's answers about your homes are paused in this group until you or the management company confirms.", resumed: "Resumed. Please reload the page to see which homes the helper answers about.", stop: "Stop answering about my homes", resume: "Start answering again", reload: "Reload",
    failed: "This wasn't saved. Please try again.", changed: "This was just updated. Please reload the page to see the current status.", unsure: "We can't tell whether this was saved. Please reload the page to see the current status.",
  },
} as const;
