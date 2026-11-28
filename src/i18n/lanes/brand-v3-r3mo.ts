/** MGT-168 AC2–6 / tone-formal-r16. No speculative copy or unapproved translations. */
export const R3MO_COPY = {
  lease: '租約', title: '退租結算', deductions: '扣款明細',
  guidance: '一般來說，正常使用的耗損不建議扣；常見可扣的是損壞、逾期未繳的租金、沒繳的費用等。系統不會幫你判斷，但會留下你填的明細。',
  category: '類別', amount: '金額', required: '必填', add: '＋ 新增扣款',
  settlement: '結算', deposit: '實收押金', total: '扣款合計', refundDue: '應退給租客', topupDue: '租客應補',
  refundHint: '退款由屋主直接匯給租客，不會從屋主預付扣。實際退了多少，送出後另外記。',
  sharedVersion: '三方看到的版本', tenant: '租客', owner: '屋主', version: '版本', unpublished: '尚未送出',
  sharedHint: '送出後租客、屋主和你看到的是同一份。',
  draft: '先存草稿', saving: '儲存中…', retry: '再試一次', latest: '查看最新內容',
  conflict: '{名字}剛才修改了此份結算。請先查看最新內容，你尚未儲存的修改會保留。',
  sendAction: '送出給租客和屋主', sendTitle: '送出給租客和屋主？',
  sendBody: '送出後，租客和屋主會看到此版本。之後如需修改，請按「更正」，系統會產生新版本並保留紀錄。',
  send: '送出', cancel: '取消', home: '回到首頁',
  empty: '沒有收到押金，也沒有要扣的款項。', evidence: '佐證',
  readFailed: '目前無法載入，請再試一次。',
  saveFailed: '沒有存成功，請再試一次。',
  noPermission: '你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。',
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
