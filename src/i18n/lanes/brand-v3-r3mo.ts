/** MGT-168 AC2–6 / tone-formal-r16. No speculative copy or unapproved translations. */
export const R3MO_COPY = {
  // MGT-170 / Round 37 (Ron 2026-12-06)
  postLeaseElectricity: '尚未列入帳單的電費', electricityUnbilled: '未列帳', electricityPeriod: '電費・{起}–{迄}',
  electricityCalculation: 'NT${金額}・{n} 度 × NT${單價}', electricityShared: '分攤', electricityCategory: '電費',
  electricityNote: '{起}–{迄}，{n} 度', electricitySharedNote: '{起}–{迄}，分攤',
  electricitySentLocked: '結算已送出，請按「更正」加入扣款。', electricityAdd: '從押金扣', electricityAdded: '已加入扣款', electricityDeducted: '已用押金扣抵',
  // MGT-157-AC9: the card's other words are those of the electricity card above.
  unpaidBills: '尚未繳清的帳單',
  // MGT-170-AC8 (adopted 2026-12-24): the next lease starts inside the period, so staff enter this tenant's part.
  electricityWhole: '整段期間 {金額}',
  electricityByMeter: '下一份租約在這段期間內開始，因此無法自動帶入。請依搬離日的電表度數，新增這位租客的電費扣款。',
  electricityByDays: '下一份租約在這段期間內開始，因此無法自動帶入。請依這位租客的入住天數，新增電費扣款。',
  electricityAddByHand: '新增電費扣款', electricityByHandAdded: '已新增電費扣款，金額為人工填寫。',
  electricityOnlyPart: '整段期間的電費為 {金額}，請只填寫這位租客的部分。',
  electricityAbove: '此金額高於整段期間的電費 {金額}，請確認是否正確。', electricityChecked: '我已確認電費扣款金額',
  electricityUnspecified: '另有未指定期間的電費扣款，請確認是否已包含上列期間。',
  electricityPart: '已用押金扣抵 {金額}',
  upload: '上傳照片或檔案', uploadingFile: '上傳中…', removeFile: '移除此檔案', removedFile: '已移除檔案', undo: '復原',
  pick: '從點交照片選取', pickTitle: '選取點交照片', pickAdd: '加入 {n} 張', pickEmpty: '本次退租點交沒有照片。',
  correct: '更正', cancelCorrection: '取消更正', history: '更正紀錄', deleted: '已刪除',
  correcting: '正在更正版本 {N}。送出後將成為版本 {N+1}，版本 {N} 會保留在更正紀錄。',
  refund: '記錄已退', date: '日期', method: '方式', proof: '證明（選填）', transfer: '轉帳', cash: '現金', other: '其他',
  refundPosition: '應退 {a}・已退 {b}', duplicate: '此筆已記錄，剛才的修改未儲存。',
  lease: '租約', title: '退租結算', deductions: '扣款明細',
  guidance: '一般來說，正常使用的耗損不建議扣；常見可扣的是損壞、逾期未繳的租金、沒繳的費用等。系統不會幫你判斷，但會留下你填的明細。',
  description: '說明', removeItem: '移除項目', // MGT-107: Design Session 2026-12-07, reused vendor-documents label
  category: '類別', amount: '金額', required: '必填', add: '＋ 新增扣款',
  settlement: '結算', deposit: '實收押金', total: '扣款合計', refundDue: '應退給租客', topupDue: '租客應補', toppedUp: '租客已補',
  // MGT-168-AC12: by the keeper that was chosen when the deposit was recorded; the last one when nobody chose, or when it differs between receipts.
  refundHint: '退款由屋主直接匯給租客，不會從屋主預付扣。實際退了多少，送出後另外記。',
  refundHintCompany: '押金由公司保管，退款由公司匯給租客。實際退了多少，送出後另外記。', refundHintUnknown: '實際退了多少，送出後另外記。',
  sharedVersion: '三方看到的版本', tenant: '租客', owner: '屋主', version: '版本', unpublished: '尚未送出',
  sharedHint: '送出後租客、屋主和你看到的是同一份。',
  draft: '先存草稿', saving: '儲存中…', retry: '再試一次', latest: '查看最新內容',
  conflict: '{名字}剛才修改了此份結算。請先查看最新內容，你尚未儲存的修改會保留。',
  sendAction: '送出給租客和屋主', sendTitle: '送出給租客和屋主？',
  sendBody: '送出後，租客和屋主會看到此版本。之後如需修改，請按「更正」，系統會產生新版本並保留紀錄。',
  send: '送出', cancel: '取消', home: '回到首頁',
  empty: '沒有收到押金，也沒有要扣的款項。', evidence: '佐證',
  // MGT-168-AC11: an agreed deposit that nobody recorded as received, answered before sending.
  unrecorded: '約定押金 {金額}，尚未記錄收到。如果已經收到，請先記錄，再送出結算。', unrecordedLink: '記錄收到押金',
  unrecordedNone: '我確認沒有收到此租約的押金。', unrecordedAsk: '請先勾選，或先記錄收到的押金。',
  unrecordedSend: '尚未記錄收到押金。送出後，實收押金會是 {零}。',
  // MGT-193-AC4 (adopted 2026-12-22)
  noNotice: '尚未有退租通知。', start: '開始退租結算', recordNotice: '記下退租通知',
  readFailed: '目前無法載入，請再試一次。',
  saveFailed: '沒有存成功，請再試一次。',
  // B-135(b) PR 3 (MGT-83-AC6; CoS 2026-12-05): a new deposit needs a custodian once the setting is on.
  custodianMissingAdmin: '本物件尚未設定押金保管方，設定後才能記錄押金。',
  custodianMissingStaff: '本物件尚未設定押金保管方，請管理員設定後再記錄押金。',
  custodianSettings: '前往金流設定',
  noPermission: '你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。',
  dateRequired: '請填日期。', dateInvalid: '日期格式不正確，請再檢查一次。',
  categoryRequired: '請填類別。', amountRequired: '請填金額。', amountPositive: '金額要大於 0。',
  noDecimals: '此幣別的金額不可有小數。', decimals: '此幣別的金額最多 {n} 位小數。',
  invalidFields: '還有欄位要修正。', lineFailed: '此項沒有存成功，請再試一次。',
  overRefund: '退回金額不能超過剩餘的 NT${c}。',
  uploadType: '僅能上傳 JPG、PNG、WebP 或 PDF。', uploadSize: '檔案超過 5 MB，請改用較小的檔案。',
  uploadLimit: '每個項目最多附 8 個檔案。', uploading: '仍有檔案上傳中，上傳完成後才能送出。',
  draftSaved: '草稿已儲存', sent: '已送出給租客和屋主', sentTell: '系統不會另外通知，請自行告知租客和屋主。', refundSaved: '已記錄退款',
} as const;
export type R3moCopyKey = keyof typeof R3MO_COPY;
export type R3moMessage = { key: R3moCopyKey; params?: Record<string, string | number> };

/** MGT-107 approved removal copy (Design 2026-12-07). */
export const R3MO_ELECTRICITY_EN = { removeItem: 'Remove item',
  electricityWhole: '{金額} for the whole period',
  electricityByMeter: "The next lease starts during this period, so it can't be filled in automatically. Please add this tenant's electricity from the meter reading on the move-out day.",
  electricityByDays: "The next lease starts during this period, so it can't be filled in automatically. Please add this tenant's electricity for the days they lived here.",
  electricityAddByHand: 'Add electricity deduction', electricityByHandAdded: 'Electricity deduction added, with an amount entered by hand.',
  electricityOnlyPart: "Electricity for the whole period is {金額}. Please enter only this tenant's part.",
  electricityAbove: 'This is more than the {金額} registered for the whole period. Please check it.', electricityChecked: "I've checked the electricity deduction",
  electricityUnspecified: 'There is also an electricity deduction without a period. Please check whether it already covers the periods above.',
  electricityPart: '{金額} taken from the security deposit',
} as const;
