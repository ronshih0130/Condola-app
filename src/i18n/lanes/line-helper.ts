/**
 * The LINE group helper (10-product/ai-group-helper-1222, script.md of 2026-12-22, adopted for one staging test).
 * Fixed sentences only; {…} is filled by the server. LINE replies are Chinese only: the script has no English version.
 */
export const helperGroupCopy = {
  // Join message (PLT-60-AC5): two sentences, no button in the test.
  joined: "我是租多啦小幫手。此群組完成設定後，我可協助處理租約、繳款與報修等事項。",
  joinedPrivacy: "我會讀取此群組的訊息，僅保存處理事項所需的內容。",
  // Said before anything is read (Ron 2026-12-22: told, not asked). Until Design's new words come: the approved lines of the PLT-69 card.
  aiNotice: "使用 AI 時，本次提供的訊息、必要的案件摘要或你選擇的轉帳截圖，可能交由第三方 AI 服務處理，以整理欄位或草擬回覆。",
  aiNoticeAbroad: "資料可能傳至美國。供應商保存副本的時間依其政策而定。",
  // Section 0: the reply to the one-time phrase.
  setUpDone: "此群組已完成設定。需要協助時，請 @租多啦小幫手。",
  setUpReadFirst: "租客請先看一次說明，之後直接說哪裡壞了就可以。",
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
  explain: "AI 如何協助你",
  askTime: "收到，{item}{symptom}。你什麼時候在家，方便師傅過去？",
  askTimeAfter: "了解，{item}{symptom}。你什麼時候在家，方便師傅過去？",
  askSymptom: "收到，{item}怎麼了？例如{hints}。",
  hintsAir: "不冷、有怪聲，或是打不開",
  hintsWater: "沒熱水、有怪聲，或是打不開",
  hintsDrain: "不通、塞住，或是有怪聲",
  hintsOther: "不會動、有怪聲，或是打不開",
  weekdayDay: "平日白天", weekdayEvening: "平日晚上", weekend: "週末",
  enterWhileAway: "我不在也可以進來（授權進入）",
  noRepair: "先不用報修",
  noRepairDone: "好，需要時再跟我說。",
  draftTitle: "要為你建立此筆報修嗎？",
  arranged: "（小幫手整理）",
  times: "方便的時段：{slots}",
  check: "AI 僅協助整理，請核對後再確認。",
  confirm: "確認",
  change: "修改",
  sent: "報修已送出，你可以在「報修」查看進度。",
  sentMatter: "{place}・報修：{item}（已回報）",
  view: "查看報修",
  notReporter: "請由報修的租客確認。",
  typeConfirm: "請報修的租客輸入「確認」。",
  already: "此筆已確認，無法重複操作。",
  stale: "狀態已變更，請重新整理。",
  // 「確認」 could not be saved twice in a row: the approved sentence of PLT-66's copy card, item 15 (Ron 2026-12-19).
  saveFailed: "無法儲存，請再試一次。",
  unsent: "訊息已收回，這筆報修沒有建立。需要時再跟我說。",
  offer: "要建立報修嗎？",
  create: "建立報修",
  // Sections 4 and 5.
  need: "需要什麼協助？",
  unclear: "不好意思，我沒有看懂。需要什麼協助？",
  person: "這要由{company}決定。",
} as const;

/**
 * The page behind 「AI 如何協助你」: it only explains (Ron 2026-12-22: no choice, no buttons). Design changes the words here and
 * nothing else; a section without a heading and any number of lines are fine. Until then: the approved lines of the PLT-69 card.
 */
export const helperExplainCopy: { title: string; sections: readonly { heading?: string; lines: readonly string[] }[]; privacy: string } = {
  title: "AI 如何協助你",
  sections: [
    { lines: ["AI 僅協助整理，請核對後再確認。"] },
    { heading: "資料使用說明", lines: ["我會讀取此群組的訊息，僅保存處理事項所需的內容。", "租多啦僅保存處理事項所需的內容。", helperGroupCopy.aiNotice, helperGroupCopy.aiNoticeAbroad] },
  ],
  privacy: "查看隱私權政策",
};

/** PLT-65: the urgent item in the app (今天 and 通知). */
export const helperUrgentCopy = {
  title: "急件待你處理",
  waiting: "等待接手",
  take: "接手急件",
  taken: "已接手",
  open: "查看本案",
} as const;
