/**
 * The LINE group helper (10-product/ai-group-helper-1222, script.md of 2026-12-22, adopted for one staging test).
 * Fixed sentences only; {…} is filled by the server. LINE replies are Chinese only: the script has no English version.
 */
export const helperGroupCopy = {
  // Join message (PLT-60-AC5): two sentences, no button in the test.
  joined: "我是租多啦小幫手。此群組完成設定後，我可協助處理租約、繳款與報修等事項。",
  joinedPrivacy: "我會讀取此群組的訊息，僅保存處理事項所需的內容。",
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
} as const;

/** PLT-65: the urgent item in the app (今天 and 通知). */
export const helperUrgentCopy = {
  title: "急件待你處理",
  waiting: "等待接手",
  take: "接手急件",
  taken: "已接手",
  open: "查看本案",
} as const;
