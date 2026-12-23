/** What goes to the AI service, in every notice and on the page (Ron, 2026-12-22, 23:45 PT). Once a group has been told, a change here needs a new HELPER_NOTICE_VERSION. */
const TO_AI = "看起來像報修的訊息";

/**
 * The LINE group helper (10-product/ai-group-helper-1222, script.md of 2026-12-22, adopted for one staging test).
 * Fixed sentences only; {…} is filled by the server. LINE replies are Chinese only: the script has no English version.
 */
export const helperGroupCopy = {
  // PLT-78 (approved by Ron, 2026-12-22). Joining: joined + aiNotice; set-up: with aiNotice again.
  joined: "我是租多啦小幫手。此群組完成設定後，在這裡說哪裡壞了，我會幫你整理成報修單。",
  // Said before anything is read (Ron 2026-12-22: told, not asked).
  aiNotice: `我會讀取此群組的訊息，並把${TO_AI}和後續回覆交給外部 AI 服務整理，資料可能傳到美國。僅保存處理事項所需的內容。`,
  // In a group that is already set up: hello + aiNotice + setUpVisible.
  hello: "我是租多啦小幫手。在這裡說哪裡壞了，我會幫你整理成報修單。",
  // A person joined a group that is set up: welcome + aiNotice + setUpVisible, every time.
  welcome: "歡迎加入。我是租多啦小幫手，在這裡說哪裡壞了，我會幫你整理成報修單。",
  // Section 0: the reply to the one-time phrase.
  setUpDone: "此群組已完成設定。需要協助時，請 @租多啦小幫手。",
  setUpExample: "東西壞了，直接在這裡說就可以。例如：「冷氣不冷，平日晚上在家」。",
  setUpVisible: "報修內容和你方便的時段，群組裡的人都看得到。",
  // Section 3: danger.
  dangerGas: "請勿開關任何電器，先到戶外，再撥打 119。",
  dangerInjury: "請立即撥打 119。如果是觸電，請先切斷電源，請勿直接碰觸傷者。",
  dangerLeakage: "請勿觸碰漏電的地方。能安全操作時，請關閉電源總開關。有人觸電或起火，請立即撥打 119。",
  dangerOther: "如有立即危險，請先撥打 119。",
  dangerContact: "可能有危險，請立即聯絡管理方。",
  urgentSaved: "急件已建立，等待管理方接手。",
  urgentFailed: "尚未通知管理方，請直接聯絡。",
  // Sections 1 and 2: reporting a repair. {symptomHints} are the approved starter words that fit the item.
  explain: "小幫手可以幫你做什麼",
  askTime: "收到，{item}{symptom}。你什麼時候在家，方便師傅過去？",
  askTimeAfter: "了解，{item}{symptom}。你什麼時候在家，方便師傅過去？",
  askSymptom: "收到，{item}怎麼了？例如{hints}。",
  hintsAir: "不冷、有怪聲，或是打不開",
  hintsWater: "沒熱水、有怪聲，或是打不開",
  hintsDrain: "不通、塞住，或是有怪聲",
  hintsOther: "不會動、有怪聲，或是打不開",
  weekdayDay: "平日白天", weekdayEvening: "平日晚上", weekend: "週末",
  noRepair: "先不用報修",
  noRepairDone: "好，需要時再跟我說。",
  draftTitle: "要為你建立此筆報修嗎？",
  arranged: "（小幫手整理）",
  times: "方便的時段：{slots}",
  check: "AI 僅協助整理，請核對後再送出。",
  send: "送出報修",
  change: "修改或加照片",
  replaced: "上一筆報修尚未送出，已由這一筆取代。",
  // What a button posts in the tenant's name: always which repair it is about. saySlot and sayNoRepair: adopted by the Chief of Staff, 2026-12-22.
  saySend: "{slots}，送出報修：{matter}",
  saySlot: "{slot}：{matter}",
  sayNoRepair: "先不用報修：{matter}",
  sent: "報修已送出，你可以在「報修」查看進度。",
  sentMatter: "{place}・報修：{item}（已回報）",
  view: "查看報修",
  notReporter: "請由報修的租客送出。",
  already: "此筆已送出，無法重複操作。",
  lost: "這張卡片已失效，請再說一次哪裡壞了。",
  // Adopted by the Chief of Staff, 2026-12-22: somebody else chose a time; an older card of the same repair.
  notChooser: "請由報修的租客選擇時段。",
  newer: "這張卡片已失效，請使用最新的卡片。",
  // 「送出報修」 could not be saved twice in a row: the approved sentence of PLT-66's copy card, item 15 (Ron 2026-12-19).
  saveFailed: "無法儲存，請再試一次。",
  offer: "要建立報修嗎？",
  create: "建立報修",
  // Sections 4 and 5.
  need: "需要什麼協助？",
  unclear: "不好意思，我沒有看懂。需要什麼協助？",
  person: "這要由{company}決定。",
} as const;

/**
 * The page 「小幫手可以幫你做什麼」 (PLT-78-AC6): it only explains (Ron 2026-12-22: no choice, no buttons). Design changes the words
 * here and nothing else. zh approved by Ron, en adopted by the Chief of Staff, 2026-12-22. `small` names the only provider the code allows (ai.ts).
 */
export const helperExplainCopy = {
  "zh-TW": {
    title: helperGroupCopy.explain,
    say: ["在群組直接說就可以，例如「冷氣不冷，平日晚上在家」。"],
    steps: ["小幫手幫你整理成報修單", "你看過、按送出，才會建立報修", "之後在「報修」查看進度"],
    danger: ["聞到瓦斯味，請勿開關任何電器，先到戶外，再撥打 119。", "有人受傷，請立即撥打 119。如果是觸電，請先切斷電源，請勿直接碰觸傷者。"],
    small: [`小幫手會讀取這個群組的訊息，並把${TO_AI}和後續回覆交給外部 AI 服務（目前為 Anthropic）整理，資料可能傳到美國。供應商保存副本的時間依其政策而定。租多啦只保存處理事項需要的內容。報修內容和你方便的時段，群組裡的人都看得到。`],
    privacy: "隱私權政策",
  },
  en: {
    title: "What the helper can do for you",
    say: ["Just say it in the group, in Chinese for now. For example: 「冷氣不冷，平日晚上在家」 (the air conditioner isn't cooling, home on weekday evenings)."],
    steps: ["The helper drafts a maintenance request", "You check it and tap 「送出報修」 (submit). Only then is the request created", "Follow the progress under \"Maintenance requests\""],
    danger: ["If you smell gas, don't switch anything electrical on or off. Go outside first, then call 119.", "If someone is injured, call 119 right away. If it was an electric shock, cut the power first and don't touch the person directly."],
    small: ["The helper reads the messages in this group. It passes messages that look like maintenance requests, and the replies that follow, to an outside AI service (currently Anthropic), and the data may go to the United States. How long the provider keeps copies depends on its own policy. Condola keeps only what is needed to handle the matter. Everyone in the group can see what you report and the times that suit you."],
    privacy: "Privacy Policy",
  },
} as const;

/** The sheet behind 「修改或加照片」 and 「建立報修」 (PLT-78-AC4). zh approved by Ron, en adopted by the Chief of Staff, 2026-12-22. */
export const helperSheetCopy = {
  "zh-TW": {
    title: "報修", what: "哪裡壞了", arranged: "小幫手整理", example: "例如：冷氣有風但不涼", times: "方便的時段（可以多選）",
    slots: { weekday_day: "平日白天", weekday_evening: "平日晚上", weekend: "週末" },
    away: "如到訪時無人在家，請聯絡{company}安排。", photos: "新增照片（選填）", send: "送出報修",
    sent: "報修已送出", progress: "你可以在「報修」查看進度。", back: "回到群組", view: "查看報修",
  },
  en: {
    title: "Maintenance request", what: "What's broken", arranged: "Arranged by the helper", example: "For example: the air conditioner blows but isn't cold",
    times: "Times that suit you (choose any)",
    slots: { weekday_day: "Weekday daytime", weekday_evening: "Weekday evening", weekend: "Weekend" },
    away: "If nobody will be home for the visit, please contact {company} to arrange it.", photos: "Add photos (optional)", send: "Submit maintenance request",
    sent: "Maintenance request sent", progress: "You can follow the progress under \"Maintenance requests\".", back: "Back to the group", view: "View maintenance request",
  },
} as const;

/** PLT-65: the urgent item in the app (今天 and 通知). */
export const helperUrgentCopy = {
  title: "急件待你處理",
  waiting: "等待接手",
  take: "接手急件",
  taken: "已接手",
  open: "查看本案",
} as const;
