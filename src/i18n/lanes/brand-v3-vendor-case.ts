import type { Locale } from "../index";

// B-105 Round 7 batch 3 vendor case (screens.md § "Round 7 batch 3"; P52 new words approved by the
// standing delegation, 2026-11-16 ~11:00 PT). zh-TW strings are verbatim from the approved frames.
const copy = {
  "zh-TW": {
    // RV-REOPENED, screens row 990 (VEN-29-AC5).
    leadReopened: "{company}已於 {date} 重開本案：{原因}",
    badgeReopened: "待約時間",
    leadAccept: "{company}已將此案派給你，下一步：決定是否接單。",
    badgeAccept: "待接單",
    status: "狀態",
    // VEN-01 / J5.2: existing i_vlink_issue wording.
    workDescription: "工作說明",
    // MGT-184-AC2: the words of the older vendor page (i_vlink_photos, i_repair_photo_alt).
    sharedPhotos: "工作照片",
    sharedPhoto: "照片 {n}",
    dueLabel: "約定完工日",
    duePreset: "管理員已填寫約定完工日，接單時看得到、不會被清掉。",
    dueHelp: "超過此日期仍未完工，管理方會看到逾期。未填寫也可以接單。",
    accept: "接受工單",
    decline: "不接受",
    other: "其他",
    declineTitle: "確定不接此案？",
    declineReason: "原因（選填）",
    declineConfirm: "確定不接",
    cancel: "取消",
    declined: "你未接此案，{company}將另行安排。",
    proxyRecorded: "{company}已記錄你接下此案（{date}）。",
    leadWait: "在等屋主核准估價，核准後就可以約時間。",
    badgeWait: "待屋主核准",
    viewEstimate: "看估價（第 {n} 版，待屋主核准）",
    photos: "處理前／後照片",
    photosCrumb: "{job} › 照片",
    before: "處理前",
    after: "處理後",
    uploadBefore: "上傳處理前照片",
    uploadAfter: "上傳處理後照片",
    closedInfo: "本案已結案，照片無法修改。如需補照片，請{company}重開本案。",
    readError: "目前無法載入，請再試一次。",
    saveError: "沒有存成功，請再試一次。",
    retry: "再試一次",
    // B-066: R10-RVJOB-EST (VEN-19-AC8), GS-52 approved lead (VEN-19-AC1), VEN-20-AC3 empty group.
    leadFill: "已接案。先填估價，或直接處理。",
    beforePhoto: "拍處理前照片",
    leadApproved: "估價已核准，下一步：跟租客約時間。",
    photosEmpty: "此組尚無照片。",
    // VEN-29-AC4a: beside each photo of the finished work that no report has sent.
    removePhoto: "移除",
    // VEN-29-AC4a: instead of the upload, on a page that was open while the report was sent.
    photosOver: "此工單已回報，無法再新增照片。如需補照片，請聯絡{company}。",
  },
  en: {
    leadReopened: "{company} reopened this work order on {date}: {原因}",
    badgeReopened: "Waiting to schedule",
    leadAccept: "{company} sent you this work order. Next: decide whether to take it.",
    badgeAccept: "Waiting for you to accept",
    status: "Status",
    workDescription: "Work description",
    sharedPhotos: "Work photos",
    sharedPhoto: "Photo {n}",
    dueLabel: "Agreed completion date",
    duePreset: "The company admin set an agreed completion date. You can see it when you accept, and it will not be cleared.",
    dueHelp: "If the work order is not finished by this date, the property management company will see it as overdue. You can accept without a date.",
    accept: "Accept work order",
    decline: "Decline",
    other: "More",
    declineTitle: "Decline this work order?",
    declineReason: "Reason (optional)",
    declineConfirm: "Decline work order",
    cancel: "Cancel",
    declined: "You declined this work order. {company} will arrange someone else.",
    proxyRecorded: "{company} recorded that you took this work order ({date}).",
    leadWait: "Waiting for the owner to approve the estimate. You can schedule the visit after approval.",
    badgeWait: "Waiting for owner approval",
    viewEstimate: "View estimate (version {n}, waiting for owner approval)",
    photos: "Before and after photos",
    photosCrumb: "{job} › Photos",
    before: "Before",
    after: "After",
    uploadBefore: "Upload before photo",
    uploadAfter: "Upload after photo",
    closedInfo: "This work order is closed, so its photos can no longer change. To add photos, ask {company} to reopen this work order.",
    readError: "This can't be loaded right now. Please try again.",
    saveError: "This wasn't saved. Please try again.",
    retry: "Try again",
    leadFill: "Work order accepted. Fill in the estimate first, or go straight to the work.",
    beforePhoto: "Take before photos",
    leadApproved: "Estimate approved. Next: arrange a time with the tenant.",
    photosEmpty: "This group has no photos yet.",
    removePhoto: "Remove",
    photosOver: "This work order has been reported, so no more photos can be added. To add photos, please contact {company}.",
  },
} as const;

export type VendorCaseCopy = (typeof copy)["zh-TW"] | (typeof copy)["en"];
export function vendorCaseCopy(locale: Locale): VendorCaseCopy {
  return copy[locale];
}
