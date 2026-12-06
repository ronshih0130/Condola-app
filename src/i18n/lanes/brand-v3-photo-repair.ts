// B-074 / MGT-143-AC3: approved R6-PHOTO phone form (zh-TW).
export const photoRepairCopy = {
  title: "拍照建立報修",
  lead: "拍照建立報修：先拍，再補一句話。",
  photo: "照片",
  unit: "單位",
  required: "必填",
  prefill: "從剛剛那一頁帶入，可以改。",
  description: "發生什麼事",
  submit: "建立報修",
  cancel: "取消",
  retry: "再試一次",
  fallback: "沒有存成功，請再試一次。",
  unavailable: "目前無法載入，請再試一次。",
  blocked: {
    vacant: "此單位目前沒有進行中的租約，暫時無法建立報修。",
    multiple: "此單位有多份進行中的租約，請至維修頁選擇租約後建立報修。",
  },
} as const;
