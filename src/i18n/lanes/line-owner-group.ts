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
  // R1, with the last paragraph as Ron approved it on 2026-12-28.
  notice: "我是租多啦小幫手。群組成員都可以 @我，詢問已加入的屋主的月報、各房繳款和報修進度，也可以詢問過去的月份。回覆可能包含金額，全群組都看得到，之後加入的人也可以詢問。\n\n我只會把 @我 的訊息交給外部 AI 服務判斷，資料可能傳到美國。租多啦不會保存訊息內容。\n\n群組中請勿加入租客或廠商。\n\n屋主如不希望我回覆自己的物件，可以隨時傳送「停止回覆我的物件」。收到「已停止」才算完成，沒有收到時請聯絡管理公司。",
  // The whole message has to be this sentence. Drafts, like the two answers to it.
  stopSentence: "停止回覆我的物件",
  stopped: "已停止。我不會再於此群組回覆你的物件，包括你與其他屋主共有的物件。如要恢復，請登入租多啦，到「通知」按「恢復回覆」。",
  stopAsked: "已暫停回覆由管理公司新增的屋主物件，屋主同意後才會恢復。",
  stopUnclear: "無法確認你是哪位屋主，因此尚未停止。請登入租多啦，到「通知」按「停止回覆我的物件」，或聯絡管理公司。",
  stopFailed: "無法確認是否已停止。請再傳一次「停止回覆我的物件」，或登入租多啦，到「通知」停止。",
  // S2: a call by @ in which nothing was understood, with the three buttons.
  called: "我可以回覆已加入的屋主的月報、各房繳款和報修進度，請選擇要查詢的項目。其他事項請直接聯絡管理公司。",
  // What was understood, and the choice (PLT-84-AC4c, AC4d). No card says anything about how something stands, nor whether there is anything.
  askThis: "你要問的是{what}嗎？", /** A report is its owner's, also when one room was named. */ ownerOf: "{room} 屋主", yes: "是", other: "選其他", choose: "請選擇要查詢的項目。", kinds: { report: "月報", paid: "繳款", repair: "報修" },
  chooseHome: "請選擇要查詢{what}的物件。", chooseRoom: "{home}，請選擇房號。", chooseMonth: "{where}，請選擇月份。", pickHome: "{what}，請選擇物件。", pickRoom: "{what}，請選擇房號。", pickMonth: "{what}，請選擇月份。",
  allHomes: "全部物件", allRooms: "全部房間", more: "顯示更多", older: "更早的月份", expired: "此卡片已失效，請再次 @我 詢問。",
  reportMonth: "請登入查看 {month} 月月報的進度。", reportAny: "請登入查看月報。", paid: "請登入查看各房的繳款狀況。", repair: "請登入查看報修進度和待核准的項目。",
  report: "查看月報", homes: "查看我的物件",
  // The answers themselves. Drafts (hub: owner-group-answers-design), for building and staging only. {month} = 「11 月」, {room} = 「範例小屋 302」, always with its home. Whatever names no room begins with its homes, {where}.
  placed: "{where}：{text}", placesMore: "{names} 等 {n} 處", roomsMore: "{names} 等 {n} 間",
  reportReady: "{month}月報已完成，{day} 提供。", /** What the report's own page leads with. */ reportSum: "應匯 {sum}。",
  reportNotYet: "{month}月報尚未完成。", reportRunning: "{month}尚未結束，目前沒有月報。",
  roomPaid: "{room}：{month}已確認繳款，{day}。", roomReported: "{room}：{month}已回報 {day} 繳款，待確認。",
  roomPartial: "{room}：{month}已確認部分繳款，其餘{due}。", roomPartialSum: "{room}：{month}已確認部分繳款，{rest}。", rest: "還差 {sum}，{due}",
  roomOpen: "{room}：{month}尚未確認繳款，{due}。", due: " {day} 到期", dueToday: "今日到期",
  roomNoBill: "{room}：{month}帳單尚未產生。", roomVacant: "{room}：{month}待出租。", roomUnclear: "{room} 的 {month}繳款狀況請登入查看。", roomUnclearOld: "{room} 的 {month}繳款狀況請聯絡管理公司。", roomNone: "{room}：{month}目前沒有資料。",
  spanRoom: "{room}：{span}，{n} 個月已確認繳款。", spanAll: "{span}，{rooms} 間都已確認繳款。", spanSome: "{span}，{text}", spanRest: "其餘有帳單的月份都已確認繳款。", spanBlank: "另有 {n} 個月目前沒有資料。", spanBlanks: "部分月份目前沒有資料。", spanMore: "其餘 {n} 筆，請再次 @我，並指定月份。",
  all: "{where} {month}繳款，有帳單的共 {n} 間：", allMixed: "{where} {month}繳款：", allPaid: "{n} 間已確認", allPartial: "{n} 間已確認部分", allOpen: "{n} 間尚未確認", allReported: "{n} 間已回報待確認", allNoBill: "{month}帳單尚未產生。",
  allMore: "其餘請登入查看。",
  // A repair: its kind and its state in the words of the owner's page, never its title.
  repairOpen: "{room} {what}：{state}，{day} 報修。", repairDone: "{room} {what}：{day} {state}。", repairsNone: "目前沒有進行中的報修。", repairsMore: "其餘 {n} 件請登入查看。",
  repairsLoose: "另有 {n} 件未指定房號的報修，請聯絡管理公司。", repairsOnlyLoose: "有 {n} 件未指定房號的報修，請聯絡管理公司。", repairNotHere: "查不到符合的報修，請登入查看。", repairNoneIn: "{month}查不到符合的報修。", repairsIn: "{month}的報修：",
  repairStates: { open: "待派工", triaged: "待派工", assigned: "已派工", in_progress: "處理中", on_hold: "暫停", resolved: "已解決", closed: "已結案" },
  repairKinds: { 漏水: "漏水", 電力: "電力", 冷氣: "冷氣", 熱水器: "熱水器", 門鎖: "門鎖", 其他: "其他報修", plumbing: "給排水", electrical: "電力", appliance: "家電", hvac: "冷氣", structural: "結構", pest: "蟲害", locks_keys: "鎖與鑰匙", internet: "網路", cleaning: "清潔", other: "其他報修" },
  which: "有多間符合。請再次 @我，並加上物件名稱和房號。", /** Several owners' reports, where the home's name tells them apart. */ whichReport: "有多份月報符合。請再次 @我，並加上物件名稱。", whichHome: "有多個物件符合。請再次 @我，並加上物件名稱。",
  nowhere: "在此群組查不到這一間，請確認物件名稱和房號。", nowhereHome: "在此群組查不到這一間，請選擇物件。", /** Asked about all homes, and nothing fits. */ noRepairHome: "找不到符合的報修，請選擇物件。", /** No owner is known here, or all have stopped, and that is certain. Ron's yes: 2026-12-28. */ noHome: "此群組目前沒有可以查詢的物件，請直接聯絡管理公司。",
  none: "{month}目前沒有資料。", whichMonth: "有多件符合的報修。請再次 @我，並加上月份。",
} as const;

/** 屋主 › 通知: an owner ends the answers about their homes in one LINE group. Drafts until Design's words come. */
export const ownerGroupOwnCopy = {
  "zh-TW": {
    title: "LINE 屋主群組", unnamed: "無法顯示名稱的群組", on: "小幫手會在此群組回覆這些物件的月報、繳款和報修：{homes}。群組成員都可以詢問，也都看得到回覆，內容可能包含金額。", shared: "如有與其他屋主共有的物件，停止後小幫手也不再回覆。",
    stopped: "已停止。小幫手不再於此群組回覆你的物件。", paused: "小幫手目前暫停在此群組回覆你的物件。你可以恢復回覆，或停止回覆。", resumed: "已恢復。請重新整理頁面，查看小幫手會回覆的物件。", stop: "停止回覆我的物件", resume: "恢復回覆", reload: "重新整理",
    failed: "沒有存成功，請再試一次。", changed: "資料剛才已更新，請重新整理頁面，查看目前的狀態。", unsure: "無法確認是否已儲存。請重新整理頁面，查看目前的狀態。",
  },
  en: {
    title: "LINE owner groups", unnamed: "Group whose name can't be shown", on: "In this group the helper answers questions about statements, payments and repairs for: {homes}. Everyone in the group can ask and sees the answers, which may include amounts.", shared: "If you stop it, the helper also stops answering about any homes you share with other owners.",
    stopped: "Stopped. The helper no longer answers questions about your homes in this group.", paused: "The helper's answers about your homes are paused in this group. You can start them again or stop them.", resumed: "Resumed. Please reload the page to see which homes the helper answers about.", stop: "Stop answering about my homes", resume: "Start answering again", reload: "Reload",
    failed: "This wasn't saved. Please try again.", changed: "This was just updated. Please reload the page to see the current status.", unsure: "We can't tell whether this was saved. Please reload the page to see the current status.",
  },
} as const;
