/** MGT-168 AC2–6 / tone-formal-r16. No speculative copy or unapproved translations. */
export const R3MO_COPY = {
  readFailed: '目前無法載入，請再試一次。',
  saveFailed: '沒有存成功，請再試一次。',
  noPermission: '你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。',
  dateRequired: '請填日期。', dateInvalid: '日期格式不正確，請再檢查一次。',
  categoryRequired: '請填類別。', amountRequired: '請填金額。', amountPositive: '金額要大於 0。',
  noDecimals: '此幣別的金額不可有小數。', decimals: '此幣別的金額最多 {n} 位小數。',
  invalidFields: '還有欄位要修正。', lineFailed: '此項沒有存成功，請再試一次。',
  overRefund: '退回金額不能超過剩餘的 NT${c}。',
  uploadType: '僅能上傳 JPG、PNG、WebP 或 PDF。', uploadSize: '檔案超過 5 MB，請改用較小的檔案。',
  uploadLimit: '每個項目最多附 8 個檔案。', uploading: '仍有檔案上傳中，上傳完成後才能送出。',
  draftSaved: '草稿已儲存', sent: '已送出給租客和屋主', refundSaved: '已記錄退款',
} as const;
export type R3moCopyKey = keyof typeof R3MO_COPY;
export type R3moMessage = { key: R3moCopyKey; params?: Record<string, string | number> };
