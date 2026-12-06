// B-074 / MGT-143-AC3: approved R6-PHOTO phone form (zh-TW); lead, prefill and failure lines per CoS 2026-12-06 (tone r16).
export const photoRepairCopy = {
  title: "拍照建立報修",
  lead: "拍照建立報修：先上傳照片，再補充說明。",
  photo: "照片",
  unit: "單位",
  required: "必填",
  prefill: "已依前一頁帶入，可修改。",
  description: "發生什麼事",
  submit: "建立報修",
  cancel: "取消",
  fallback: "尚未儲存成功，請再試一次。",
  unavailable: "目前無法載入，請再試一次。",
  blocked: {
    vacant: "此單位目前沒有進行中的租約，暫時無法建立報修。",
    multiple: "此單位有多份進行中的租約，請至維修頁選擇租約後建立報修。",
  },
} as const;
