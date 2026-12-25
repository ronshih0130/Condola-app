import type { Locale } from "../../../i18n";
// Verbatim approved Brand 3.0 HTML, R14/15/22/25; GS-02 supplies generic failures.
export const paperCopy = {
  title: "簽約", method: "方式", signed: "已簽約（紙本）", done: "租約已完成簽署。",
  entry: "改用紙本：上傳已簽署的租約", uploadTitle: "上傳已簽署的紙本租約",
  choose: "點此上傳 PDF 或照片", limits: "可上傳 PDF、JPG、PNG、WebP，最多 20 個。每個檔案 8 MB 以內，合計 10 MB 以內。照片會自動縮小。",
  // MGT-158-AC13a. The two short words are in the app already (b086, idv_retake).
  tooLarge: "檔案合計 {n} MB，超過 10 MB 的上限。請改為逐頁拍照上傳，或改用較小的掃描檔。",
  enlarge: "點圖可以放大", retake: "重拍", enlargeFile: "放大{file}",
  refused: "此檔案沒有存成功。請移除後改選其他檔案。",
  date: "簽約日", dateHint: "不能晚於今天。", visibility: "租客可以查看及下載這份租約。屋主在租約開始後也可以。",
  upload: "上傳", remove: "移除", cancel: "取消", download: "下載", missing: "未填",
  old: "（舊資料）", blocked: "線上簽署尚在進行中，須先作廢該份簽署，才能改用紙本。",
  onlineVoid: "作廢線上簽署", onlineManager: "請由管理員作廢線上簽署。",
  halted: "此份簽署已暫停，須先作廢，才能改用紙本或重新送出。", haltVoid: "作廢並改用紙本",
  onlineVoidTitle: "確定作廢此份簽署？", onlineVoidBody: "作廢後，此份簽署即失效，已完成的簽名亦不生效。如需重新簽署，請重新送出。",
  haltReason: "租客不同意以電子方式簽署",
  voidEntry: "作廢此份紙本租約", manager: "如需更正，請由管理員作廢此份紙本租約。",
  voidTitle: "確定作廢此份紙本租約？", voidBody: "作廢後，租客與屋主將無法再查看此份租約，檔案仍保留於作廢紀錄中。如需更正，請重新上傳。",
  reason: "原因", reasonHint: "必填，最多 2000 字。", void: "作廢", history: "作廢紀錄",
  historyEntry: "查看作廢紀錄", voidedAt: "作廢時間", voidedBy: "作廢人", close: "關閉",
  failed: "沒有存成功，請再試一次。", readFailed: "目前無法載入，請再試一次。", retry: "再試一次",
  uploadedOn: "上傳於", admin: "管理員", pdf: "PDF", photoDetail: "{n} 張",
  ownerTitle: "租約與合約", current: "目前租約", tenant: "租客", period: "期間", signing: "簽署",
  // Round 25 frame R25-LEASE-IMPORTED text button, verbatim (MGT-158-AC26); it opens the MGT-158-AC5 upload dialog.
  importedEntry: "上傳已簽署的紙本租約",
} as const;
/** MGT-158-AC13a was approved in both languages; the rest of the dialog has no English yet. */
const en = {
  limits: "PDF, JPG, PNG or WebP, up to 20 files. Up to 8 MB each and 10 MB in all. Photos are made smaller automatically.",
  tooLarge: "The files add up to {n} MB, over the limit of 10 MB. Please upload a photo of each page instead, or use smaller scans.",
  retake: "Retake", enlarge: "Select a photo to enlarge it", enlargeFile: "Enlarge {file}",
  refused: "This file wasn't saved. Please remove it and choose another one.",
} as const;
export const paperFileCopy = (locale: Locale) => ({ ...paperCopy, ...(locale === "en" ? en : {}) });
