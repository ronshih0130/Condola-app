import type { Locale } from "../index";

const zh = {
  lead: "{month} 月月結：還有 {n} 件事尚未處理完。", leadDone: "{month} 月月結：所有項目皆已處理完。",
  hint: "全部處理完才能月結。月結後，{month} 月的金額就固定了；要改只能更正並重新交付。",
  submit: "完成 {month} 月月結",
  bank: "銀行明細有 {n} 筆待你查看", bankDone: "銀行明細都已核對", bankNote: "有對不上的明細，月報可能不完整", review: "去對帳",
  statements: "{n} 份屋主報表尚未做", statementsDone: "屋主報表都已完成", prepare: "去做",
  changed: "{month} 月月報的期初已變動，請更正並重新交付。", correct: "去更正",
  expenses: "{n} 筆支出尚未確認", expensesDone: "支出都已確認", expenseNote: "尚未確認的不會算進月報", confirm: "去確認",
  reports: "租客回報的繳款有 {n} 筆待你確認", reportsDone: "租客回報的繳款都已處理", reportsNote: "尚未確認的不會算進月報。未收到款項時，請選「不通過」。", reportsTitle: "租客回報的繳款", reviewReports: "去確認",
  balanced: "應繳和已確認繳款對得起來", unbalanced: "應繳和已確認繳款對不起來", unexplained: "尚未解釋的差額 {amount}", explained: "差額 {amount} 都有對應的未繳帳單",
  notEnded: "{month} 月尚未結束，月底後才能月結。", earlier: "請先完成 {month} 月月結。", goEarlier: "前往 {month} 月月結", optional: "（選填）", off: "未啟用", readFailed: "暫時無法讀取，請稍後再試一次。", closed: "{month} 月已月結。", closedHint: "{month} 月的金額已固定；要修改只能更正並重新交付。",
  // MGT-203-AC3: asked once before anything is saved.
  confirmTitle: "完成 {year} 年 {month} 月月結？", confirmText: "月結後無法重新開啟。這個月和更早月份的金額都會固定，要修改只能更正並重新交付。",
  confirmClose: "完成月結", cancel: "取消",
};

const en: typeof zh = {
  lead: "Close {month} · {n} checks remaining", leadDone: "Close {month} · all items are done",
  hint: "Complete all checks before closing. After close, changes require a corrected statement and a new delivery.",
  submit: "Close {month}",
  bank: "Bank transactions to review · {n}", bankDone: "All bank transactions are reviewed", bankNote: "Unmatched transactions can leave statements incomplete.", review: "Reconcile",
  statements: "Owner statements pending · {n}", statementsDone: "All owner statements are done", prepare: "Review statements",
  changed: "The opening balance for {month} changed. Correct and redeliver the statement.", correct: "Correct",
  expenses: "Unconfirmed expenses · {n}", expensesDone: "All expenses are confirmed", expenseNote: "Unconfirmed expenses are excluded from statements.", confirm: "Review expenses",
  reports: "Tenant-reported payments to confirm · {n}", reportsDone: "All tenant-reported payments are handled", reportsNote: "Unconfirmed payments are excluded from statements. If the money hasn't arrived, reject the report.", reportsTitle: "Tenant-reported payments", reviewReports: "Review payments",
  balanced: "Billed amounts and confirmed payments reconcile", unbalanced: "Billed amounts and confirmed payments do not reconcile", unexplained: "Unexplained difference {amount}", explained: "Unpaid bills account for the {amount} difference.",
  notEnded: "{month} isn't over yet. You can close it after the last day.", earlier: "Close {month} first.", goEarlier: "Go to {month}", optional: " (optional)", off: "Not enabled", readFailed: "This can't be loaded right now. Please try again in a moment.", closed: "{month} is closed.", closedHint: "Amounts for {month} are fixed; changes require a corrected statement and a new delivery.",
  confirmTitle: "Close {month} {year}?", confirmText: "A closed month can't be opened again. Amounts for this month and all earlier months are fixed; changes need a correction and a new report.",
  confirmClose: "Close month", cancel: "Cancel",
};

export const monthCloseCopy = (locale: Locale) => locale === "en" ? en : zh;
