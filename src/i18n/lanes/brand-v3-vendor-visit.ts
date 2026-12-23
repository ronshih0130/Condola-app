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
  waiting:"已送出 {when}，待租客確認。", waitingBadge:"等租客確認",
  changed:"租客希望更換時間，方便的時段為 {slots}，請重新挑選。",
  agreed:"{when} 到場。", agreedBadge:"時間已確認", arrival:"到場時間", beforePhoto:"拍處理前照片",
  sentTime:"你送出的",
  phoneTitle:"記下電話約好的時間", phoneConfirm:"確認已經跟租客電話約好這個時間。",
  phoneSave:"記下這個時間", cancel:"取消",
  unavailable:"目前無法載入，請再試一次。", invalid:"請再確認日期和時間。",
} as const;
