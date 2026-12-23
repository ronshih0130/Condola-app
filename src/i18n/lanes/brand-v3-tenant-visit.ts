import type { Locale } from "../index";

// B-088 TEN-VISIT (TEN-56-AC1…AC4, TEN-56-AC9), Brand 3.0 tenant round. zh-TW is verbatim (P52) from:
// - the approved frames 「報修・新增（師傅怎麼來）」 and 「報修・進度（師傅想約時間）」 (hub 07-brand/brand-3.0-1113/brand-3.0.html)
//   and 「首頁・已回報，還有兩件事」; screens RT-REPAIR-NEW (SC:452), RT-REPAIR (SC:453), RT-HOME (SC:450);
// - stories TEN-56-AC1…AC4 (Ron 2026-11-15 「7a 兩個,照這樣核准」);
// - TEN-56-AC9 (Round 10 batch, Ron 2026-11-21 ~18:00 PT 「Approve, all A」; hub 6d2e469 stories.md:1498): the
//   「換個時間」 and 「取消授權進入？」 sheets, the agreed lead (as RT-REP-AUTO, SC:966) and the waiting lead.
// - nobodyHome: MGT-205-AC9 (adopted, CoS 2026-12-22), while the 授權進入 option (entry, entryNote) is not offered.
// - movedOut: a new repair by somebody who has moved out (adopted, CoS 2026-12-22); the English without "new", a replaced glossary term.
// - notLiving: the same place, somebody who never lived there, such as a guarantor (adopted, Design 2026-12-23).
// The save-error pair is GS-02 = A (SC:749). EN is a draft translation.
const copy = {
  "zh-TW": {
    visitLabel: "師傅來的時候",
    home: "我會在家，請先與我約定時間",
    entry: "我不在也可以進來（授權進入）",
    entryNote: "僅限此件報修，可隨時取消。",
    nobodyHome: "如到訪時無人在家，請聯絡{company}安排。",
    movedOut: "依{company}的紀錄，你已搬離此處，因此無法新增報修。如有需要，請聯絡{company}。先前的報修和訊息仍可查看。",
    notLiving: "只有目前住在此處的租客可以新增報修。如有需要，請聯絡{company}。",
    slotsLabel: "方便的時段（可以多選）",
    slots: { weekday_day: "平日白天", weekday_evening: "平日晚上", weekend: "週末" },
    sentHome: "我會在家，請先與我約定時間",
    question: "師傅想 {date} {time} 到，可以嗎？",
    yes: "可以",
    change: "換個時間",
    changeHint: "「換個時間」會從你勾的時段（{slots}）再挑一個。",
    slotJoin: "、",
    changeSheetLine: "請從你方便的時段挑選，師傅會再提出時間。",
    send: "送出",
    notNow: "先不要",
    agreed: "師傅將於 {date} {time} 到場。",
    autoAgreement: "此時間在你勾選的時段（{slot}）內，已直接約定。如不方便，可以更換。",
    phoneAgreement: "此為電話約定的時間。",
    proposalReason: "師傅說明：{reason}",
    waiting: "已請師傅換個時間，等他提新的時間。",
    informed: "師傅 {date} {time} 會進屋",
    withdraw: "取消授權進入",
    withdrawTitle: "取消授權進入？",
    withdrawLine: "取消後，師傅需先與你約定時間。請勾選你方便的時段。",
    withdrawConfirm: "確定取消授權",
    scheduled: "約好時間",
    scheduledAsk: "約時間・等你確認",
    confirm: "去確認",
    homeAgreed: "師傅將於 {date} {time} 到場。",
    saveFailed: "沒有存成功，請再試一次。",
    retry: "再試一次",
  },
  en: {
    visitLabel: "When the technician comes",
    home: "I'll be home — please arrange a time with me first",
    entry: "You may come in while I'm out (authorized entry)",
    entryNote: "This maintenance request only. You can cancel it at any time.",
    nobodyHome: "If nobody will be home for the visit, contact {company} to arrange it.",
    movedOut: "{company}'s records show that you've moved out, so you can't report a repair here. If you need help, contact {company}. You can still read your earlier repairs and messages.",
    notLiving: "Only tenants who currently live here can report a repair. If you need help, please contact {company}.",
    slotsLabel: "Times that suit you (choose any)",
    slots: { weekday_day: "Weekday daytime", weekday_evening: "Weekday evening", weekend: "Weekend" },
    sentHome: "I'll be home — arrange a time first",
    question: "The technician would like to come {date} at {time}. Is that OK?",
    yes: "OK",
    change: "Change time",
    changeHint: "\"Change time\" picks again from the times you ticked ({slots}).",
    slotJoin: ", ",
    changeSheetLine: "Pick times that suit you; the technician will suggest another time.",
    send: "Send",
    notNow: "Not now",
    agreed: "The technician will come {date} at {time}.",
    autoAgreement: "This time is within a slot you selected ({slot}), so it was agreed automatically. You can change it if needed.",
    phoneAgreement: "This time was agreed by phone.",
    proposalReason: "The technician says: {reason}",
    waiting: "We've asked the technician for another time. Waiting for a new one.",
    informed: "The technician will enter {date} at {time}",
    withdraw: "Cancel authorized entry",
    withdrawTitle: "Cancel authorized entry?",
    withdrawLine: "After canceling, the technician must arrange a time with you first. Tick the times that suit you.",
    withdrawConfirm: "Cancel authorization",
    scheduled: "Time agreed",
    scheduledAsk: "Time · waiting for you",
    confirm: "Confirm",
    homeAgreed: "The technician will come {date} at {time}.",
    saveFailed: "That wasn't saved. Please try again.",
    retry: "Try again",
  },
};
export type TenantVisitCopy = typeof copy["zh-TW"];
export function brandV3TenantVisitCopy(locale: Locale): TenantVisitCopy { return copy[locale]; }
export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => vars[key] ?? match);
}
