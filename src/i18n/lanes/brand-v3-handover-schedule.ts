/** Round 34 / MGT-131-AC9: approved stories, screens and r16 copy. */
export const HANDOVER_SCHEDULE_COPY = {
  noteTooLong: '備註最多 2000 字。',
  date_required: '請填日期。',
  date_invalid: '日期格式不正確，請再檢查一次。',
  stale: '{名字}剛才修改了點交時間。請先查看最新內容，你尚未儲存的修改會保留。',
  staleGeneric: '狀態已變更，請重新整理。',
  handoverScheduled: '已排定點交時間',
} as const;
export const SCHEDULE_UI_COPY = {
  schedule: '排定點交時間', date: '點交日期', time: '時間', note: '備註',
  optional: '（選填）', // R34-HO-SHEET #r36-sec, exact suffix.
  save: '儲存', evidenceSave: '儲存點交紀錄', cancel: '取消', edit: '修改', scheduled: '點交時間：',
} as const;
