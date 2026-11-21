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
    note: "說明（選填）",
    closeLine: "送出就結案，租客會看到「已完成」。{company} 7 天內可以重開。",
    submit: "送出完工",
    cancel: "取消",
    timeTitle: "約時間",
    callTenant: "打電話給租客",
    // VEN-27-AC6 (OQ-118, Ron 2026-11-21 「A」, story 「核准」): verbatim from frame 「廠商・約時間：租客沒有留手機」.
    noPhone: "租客沒有留手機，請從他方便的時段挑一個時間送出。",
  },
  en: {
    report: "Report completion",
    doneTitle: "Report completion",
    afterPhotos: "After photos",
    atLeastOne: "At least one",
    note: "Notes (optional)",
    closeLine: "Sending closes the job and the tenant sees \"Completed\". {company} can reopen it within 7 days.",
    submit: "Send completion",
    cancel: "Cancel",
    timeTitle: "Set a time",
    callTenant: "Call the tenant",
    noPhone: "The tenant has not left a mobile number. Pick a time from their available slots and send it.",
  },
} as const;
export type VendorCloseCopy = (typeof copy)["zh-TW"] | (typeof copy)["en"];
export function vendorCloseCopy(locale: Locale): VendorCloseCopy { return copy[locale]; }
