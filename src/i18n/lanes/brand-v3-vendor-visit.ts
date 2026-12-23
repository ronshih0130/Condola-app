import type { Locale } from "../index";

// Round 13 (hub #69; Ron D1–D6 = A), VEN-27-AC7…AC10.
// New copy remains the approved zh-TW text until its EN review.
export const vendorVisitCopy = {
  title:"約時間", tenantSlots:"租客方便的時段", day:"選日期", time:"選時間", other:"其他時間",
  weekday:["日","一","二","三","四","五","六"],
  slot:{weekday_day:"平日白天",weekday_evening:"平日晚上",weekend:"週末"},
  inside:"這個時間在租客方便的時段內，送出就約好。",
  outside:"這個時間不在租客方便的時段，要等租客按「可以」才算約好。",
  reason:"原因（選填）", reasonHelp:"租客和管理方都看得到。",
  submit:"送出時間", sent:"已送出時間", retry:"再試一次",
  // MGT-146-AC11 (adopted, CoS 2026-12-22): the company's card while the vendor's estimate is missing.
  estimateFirst:"等師傅送出估價，之後才能約到場時間。",
  // MGT-146-AC11: the estimate is there and not approved.
  estimateApproval:"估價核准後才能約到場時間。",
  waiting:"已送出 {when}，待租客確認。", waitingBadge:"等租客確認",
  changed:"租客希望更換時間，方便的時段為 {slots}，請重新挑選。",
  agreed:"{when} 到場。", agreedBadge:"時間已確認", arrival:"到場時間", beforePhoto:"拍處理前照片",
  sentTime:"你送出的",
  phoneTitle:"記下電話約好的時間", phoneConfirm:"確認已經跟租客電話約好這個時間。",
  phoneSave:"記下這個時間", cancel:"取消",
  unavailable:"目前無法載入，請再試一次。", invalid:"請再確認日期和時間。",
} as const;

// MGT-205-AC8 (adopted, CoS 2026-12-22): the company's card while a reopened repair waits for the tenant's new times.
// vendor: the same wait on the vendor's page (VEN-29-AC6).
const again = {
  "zh-TW": {
    joined: "本案已重開，先前的時段不再適用。{name}尚未重新選擇方便的時段。你也可以打電話詢問，再記下對方的回覆。",
    notJoined: "本案已重開，先前的時段不再適用。{name}尚未加入租多啦，請打電話詢問，再記下對方的回覆。",
    nobody: "目前沒有可以回覆的租客，請確認本案的租客資料。",
    vendor: "本案已重開。租客確認方便的時段後，即可再約時間。",
  },
  en: {
    joined: "This repair was reopened, so the earlier times no longer count. {name} hasn't chosen times again yet. You can also call them, then record their answer.",
    notJoined: "This repair was reopened, so the earlier times no longer count. {name} hasn't joined Condola. Call them, then record their answer.",
    nobody: "No tenant can answer right now. Please check the tenant on this repair.",
    vendor: "This repair was reopened. You can offer a time once the tenant has confirmed new times.",
  },
};
export function visitAgainCopy(locale: Locale) { return again[locale]; }
