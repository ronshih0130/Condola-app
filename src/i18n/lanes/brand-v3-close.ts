import type { Locale } from "../index";

const zh = {
  lead: "{month} 月月結：還有 {n} 件事沒處理完。", leadDone: "{month} 月月結：都已處理完成，可以月結。",
  hint: "全部處理完才能月結。月結後，{month} 月的金額就固定了；要改只能更正並重新交付。",
  submit: "完成 {month} 月月結",
  bank: "銀行明細有 {n} 筆待你查看", bankDone: "銀行明細都已核對", bankNote: "有對不上的明細，月報可能不完整", review: "去對帳",
  statements: "{n} 份屋主報表尚未製作", statementsDone: "屋主報表都已製作", prepare: "去做",
  changed: "{month} 月月報的期初已變動，請更正並重新交付。", correct: "去更正",
  expenses: "{n} 筆支出尚未確認", expensesDone: "支出都已確認", expenseNote: "尚未確認的不會算進月報", confirm: "去確認",
  balanced: "應繳和已確認繳款對得起來", explained: "差額 {amount} 都有對應的未繳帳單",
  future: "{month} 月尚未開始，無法月結。", off: "未啟用", readFailed: "暫時無法讀取，請稍後再試一次。", closed: "這個月已結束", closedAt: "結束於 {time}",
};

const en: typeof zh = {
  lead: "Close {month} · {n} checks remaining", leadDone: "Close {month} · all checks are clear",
  hint: "Complete all checks before closing. After close, changes require a corrected statement and a new delivery.",
  submit: "Close {month}",
  bank: "Bank transactions to review · {n}", bankDone: "All bank transactions are reviewed", bankNote: "Unmatched transactions can leave statements incomplete.", review: "Reconcile",
  statements: "Owner statements pending · {n}", statementsDone: "All owner statements are prepared", prepare: "Review statements",
  changed: "The opening balance for {month} changed. Correct and redeliver the statement.", correct: "Correct",
  expenses: "Unconfirmed expenses · {n}", expensesDone: "All expenses are confirmed", expenseNote: "Unconfirmed expenses are excluded from statements.", confirm: "Review expenses",
  balanced: "Billed amounts and confirmed payments reconcile", explained: "Unpaid bills account for the {amount} difference.",
  future: "{month} has not started yet, so it cannot be closed.", off: "Not enabled", readFailed: "This can't be loaded right now. Please try again in a moment.", closed: "This month is closed", closedAt: "Closed at {time}",
};

export const monthCloseCopy = (locale: Locale) => locale === "en" ? en : zh;
