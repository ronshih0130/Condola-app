import type { Locale } from "../index";

// B-097 RV-DONE and B-098 RV-TIME 「打電話給租客」 (vendor round, Ron 2026-11-15 「全部核准」). zh-TW strings are verbatim
// from the approved frames 「回報完工・附照片就結案」 and 「約時間・從租客的時段挑」; the 回報完工 button on RV-JOB is the
// stage primary's approved label (VEN-26-AC1).
const copy = {
  "zh-TW": {
    report: "回報完工",
    doneTitle: "回報完工",
    afterPhotos: "處理後照片",
    atLeastOne: "至少一張",
    beforeOptional: "處理前照片（選填）",
    note: "說明（選填）",
    closeLine: "送出就結案，租客會看到「已完成」。{company} 7 天內可以重開。",
    submit: "送出完工",
    // MGT-206-AC6: on the job page, once this vendor's own report has closed it.
    closedByReport: "已回報完工，本案已結案。",
    cancel: "取消",
    timeTitle: "約時間",
    callTenant: "打電話給租客",
  },
  en: {
    report: "Report completion",
    doneTitle: "Report completion",
    afterPhotos: "After photos",
    atLeastOne: "At least one",
    beforeOptional: "Before photos (optional)",
    note: "Notes (optional)",
    closeLine: "Sending closes the work order and the tenant sees \"Completed\". {company} can reopen it within 7 days.",
    submit: "Send completion",
    closedByReport: "You reported this work order as done. It is now closed.",
    cancel: "Cancel",
    timeTitle: "Set a time",
    callTenant: "Call the tenant",
  },
} as const;
export type VendorCloseCopy = (typeof copy)["zh-TW"] | (typeof copy)["en"];
export function vendorCloseCopy(locale: Locale): VendorCloseCopy { return copy[locale]; }

// MGT-206-AC1 (adopted 2026-12-22): the server refused because an estimate, maybe from another vendor's job, doesn't allow the work.
const estimateHolds = {
  "zh-TW": "本案的估價尚未核准，因此無法回報完工。照片與說明都已保留。請聯絡{company}。",
  en: "The estimate for this work order isn't approved yet, so you can't report completion. Your photos and notes are kept. Please contact {company}.",
} as const;
export const completionHeldText = (locale: Locale, company: string) => estimateHolds[locale].replace("{company}", () => company);

// RM-REOPEN (screens row 989); separate from the existing RV-DONE/RV-TIME keys.
const reopenCopy = {
  "zh-TW": {
    // RM-REOPEN, screens row 989 (MGT-146-AC5).
    reopen: "重開",
    reopenDays: "還有 {n} 天可以重開",
    reopenTitle: "重開本案",
    reopenReason: "原因",
    reopenPrivacy: "師傅看得到原因，租客看不到。",
    reopenConfirm: "確定重開",
    reopenExpired: "結案超過 7 天，要再修請新增報修。",
  },
  en: {
    reopen: "Reopen",
    reopenDays: "{n} days left to reopen",
    reopenTitle: "Reopen this work order",
    reopenReason: "Reason",
    reopenPrivacy: "The technician can see the reason; the tenant cannot.",
    reopenConfirm: "Confirm reopening",
    reopenExpired: "This work order closed more than 7 days ago. Create a new maintenance request if more work is needed.",
  },
} as const;
export function staffReopenCopy(locale: Locale) { return reopenCopy[locale]; }
