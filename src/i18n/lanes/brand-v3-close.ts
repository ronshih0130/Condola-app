import type { Locale } from "../index";

const zh = {
  lead: "{month} 月月結：還有 {n} 件事尚未處理完。", leadDone: "{month} 月月結：所有項目皆已處理完。",
  leadWarnings: "{month} 月可月結，仍有報表提醒。", warningHint: "月結後，{month} 月的金額即固定。",
  hint: "全部處理完才能月結。月結後，{month} 月的金額就固定了；要改只能更正並重新交付。",
  submit: "完成 {month} 月月結",
  bank: "銀行明細有 {n} 筆待你查看", bankDone: "銀行明細都已核對", bankNote: "有對不上的明細，月報可能不完整", review: "去對帳",
  statements: "{n} 份屋主報表尚未做", statementsDone: "屋主報表都已完成", prepare: "去做",
  changed: "{month} 月月報的期初已變動，請更正並重新交付。", correct: "去更正",
  expenses: "{n} 筆支出尚未確認", expensesDone: "支出都已確認", expenseNote: "尚未確認的不會算進月報", confirm: "去確認",
  balanced: "應繳和已確認繳款對得起來", unbalanced: "應繳和已確認繳款對不起來", unexplained: "尚未解釋的差額 {amount}", explained: "差額 {amount} 都有對應的未繳帳單",
  future: "{month} 月尚未開始，無法月結。", optional: "（選填）", off: "未啟用", readFailed: "暫時無法讀取，請稍後再試一次。", closed: "{month} 月已月結。", closedHint: "{month} 月的金額已固定；要修改只能更正並重新交付。",
};

const en: typeof zh = {
  lead: "Close {month} · {n} checks remaining", leadDone: "Close {month} · all items are done",
  leadWarnings: "You can close {month} with statement warnings.", warningHint: "Amounts for {month} are fixed after close.",
  hint: "Complete all checks before closing. After close, changes require a corrected statement and a new delivery.",
  submit: "Close {month}",
  bank: "Bank transactions to review · {n}", bankDone: "All bank transactions are reviewed", bankNote: "Unmatched transactions can leave statements incomplete.", review: "Reconcile",
  statements: "Owner statements pending · {n}", statementsDone: "All owner statements are done", prepare: "Review statements",
  changed: "The opening balance for {month} changed. Correct and redeliver the statement.", correct: "Correct",
  expenses: "Unconfirmed expenses · {n}", expensesDone: "All expenses are confirmed", expenseNote: "Unconfirmed expenses are excluded from statements.", confirm: "Review expenses",
  balanced: "Billed amounts and confirmed payments reconcile", unbalanced: "Billed amounts and confirmed payments do not reconcile", unexplained: "Unexplained difference {amount}", explained: "Unpaid bills account for the {amount} difference.",
  future: "{month} has not started yet, so it cannot be closed.", optional: " (optional)", off: "Not enabled", readFailed: "This can't be loaded right now. Please try again in a moment.", closed: "{month} is closed.", closedHint: "Amounts for {month} are fixed; changes require a corrected statement and a new delivery.",
};

export const monthCloseCopy = (locale: Locale) => locale === "en" ? en : zh;

// MGT-182-AC6/7/8/9, Round 55 strings 5, 6, 17, 20–22.
export function statementIssueCopy(month: string, selected: string, locale: Locale = "zh-TW", writer = true, redeliver = false) {
  if (locale === "en") return {
    gap: writer ? `The statement for ${month} is missing. Generate it first.` : `The statement for ${month} is missing.`,
    go: `Go to ${month}`, changed: writer ? "Statement inputs changed. Correct the statement." : "Statement inputs changed.",
    correct: en.correct, currency: "Properties have different currencies. A statement cannot be generated.",
    unavailable: writer ? "This can't be loaded right now. Please try again." : "This statement is currently unavailable.",
    ownership: "The calculation includes money outside the ownership period.",
    opening: !writer ? "The opening balance changed." : redeliver ? en.changed.replace("{month}",month)
      : "The opening balance changed. Correct the statement.",
    prepare: "Statement not prepared", make: "Prepare", deliver: "Statement not delivered", view: "View",
  };
  const n = Number(month.slice(5));
  const period = month.slice(0, 4) === selected.slice(0, 4) ? String(n) : `${month.slice(0, 4)} 年 ${n}`;
  return {
    gap: writer ? `${period} 月報表尚未製作，請先產生 ${period} 月的報表。` : `${period} 月報表尚未製作。`, go: `前往 ${period} 月`,
    changed: writer ? "報表金額資料已變動，請更正報表。" : "報表金額資料已變動。", correct: zh.correct,
    currency: "物件幣別不同，目前無法產生報表。", unavailable: writer ? "目前無法載入，請再試一次。" : "目前無法載入報表。",
    ownership: "報表計算包含持有期間以外的款項。",
    opening: !writer ? "期初餘額已變動。" : redeliver ? zh.changed.replace("{month}", period) : "期初餘額已變動，請更正報表。",
    prepare: "尚未製作", make: zh.prepare,
    deliver: "1 份屋主報表尚未交付", view: "查看",
  };
}
