import type { Locale } from "../index";

// B-066 (VF-2) estimate page and manager compare (m-est). zh-TW is verbatim from approved frames and ACs:
// VF-2 est / est-v2 / est-over / est-ok (vendor-frontend mockup 89d00bf, Ron 2026-11-12 15:21 PT 「核准」),
// R10-EST-HINT / R10-MEST-RO (Round 10 batch, ~18:00 PT), R10-EST-BACK-VEN and MGT-123-AC6 (batch 3, ~19:10 PT),
// and the one shared label set VEN-19-AC12 / MGT-123-AC7 (batch 4, ~19:30 PT, hub e08fd06). No other words.
const copy = {
  "zh-TW": {
    fill: "填估價",
    empty: "本案尚無估價。",
    amount: "金額",
    submittedAt: "送出時間",
    content: "內容",
    hint: "金額超過公司門檻的話，送出後會先給屋主核准。",
    submit: "送出估價",
    submitVersion: "送出第 {n} 版",
    cancel: "取消",
    compareLead: "核准前可以再送一版，兩版都可以對照。",
    version: "第 {n} 版",
    vendorVersion: "{vendor} 第 {n} 版",
    current: "（目前）",
    rowVersion: "版本",
    rowApprovedVersion: "核准版本",
    rowStatus: "狀態",
    approvedRule: "若再改金額，須再送一版並重新確認，不會默默覆蓋已核准的版本。",
    back: "回到本案",
    sendAgain: "再送一版",
    reason: "原因：{reason}",
    versionLine: "第 {n} 版 {amount}・{day}",
    headLine: "{vendor}送了 {n} 版估價。",
    section: "估價",
  },
  en: {
    fill: "Fill in estimate",
    empty: "This work order has no estimate yet.",
    amount: "Amount",
    submittedAt: "Sent",
    content: "Details",
    hint: "If the amount is over the company threshold, the owner approves it first after you send it.",
    submit: "Send estimate",
    submitVersion: "Send version {n}",
    cancel: "Cancel",
    compareLead: "Before approval you can send another version, and both versions can be compared.",
    version: "Version {n}",
    vendorVersion: "{vendor} version {n}",
    current: " (current)",
    rowVersion: "Version",
    rowApprovedVersion: "Approved version",
    rowStatus: "Status",
    approvedRule: "To change the amount, send a new version and have it confirmed again. The approved version is never silently overwritten.",
    back: "Back to this work order",
    sendAgain: "Send another version",
    reason: "Reason: {reason}",
    versionLine: "Version {n} {amount} · {day}",
    headLine: "{vendor} sent {n} estimate versions.",
    section: "Estimate",
  },
} as const;

// VEN-19-AC12 / MGT-123-AC7: one label set, the same words on the vendor and manager sides.
const states = {
  "zh-TW": {
    pending_approval: "待屋主核准",
    pendingLine: "金額超過門檻，要等屋主核准才能開工。",
    approved: "估價已核准",
    rejected: "屋主退回了估價",
    more_information: "屋主要求補充資料",
  },
  en: {
    pending_approval: "Waiting for owner approval",
    pendingLine: "The amount is over the threshold, so work can start only after the owner approves.",
    approved: "Estimate approved",
    rejected: "The owner sent the estimate back",
    more_information: "The owner asked for more information",
  },
} as const;

export type VendorEstimateCopy = (typeof copy)["zh-TW"] | (typeof copy)["en"];
export type EstimateStateCopy = (typeof states)["zh-TW"] | (typeof states)["en"];
export function vendorEstimateCopy(locale: Locale): VendorEstimateCopy {
  return copy[locale];
}
export function estimateStateCopy(locale: Locale): EstimateStateCopy {
  return states[locale];
}
