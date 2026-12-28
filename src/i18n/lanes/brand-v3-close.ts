import type { Locale } from "../index";

export const monthCloseContactHref = "mailto:service@condola.app";

const zh = {
  lead: "{month} 月月結：還有 {n} 件事尚未處理完。", leadDone: "{month} 月月結：所有項目皆已處理完。",
  hintFirst: "全部處理完才能月結。", hint: "月結後，{month} 月的金額就固定了；要改只能更正並重新交付。",
  submit: "完成 {month} 月月結",
  bank: "銀行明細有 {n} 筆待你查看", bankDone: "銀行明細都已核對", bankNote: "有對不上的明細，月報可能不完整", review: "去對帳",
  statements: "{n} 份屋主報表尚未製作", statementsDone: "屋主報表都已完成", statementsTitle: "屋主報表", prepare: "去做",
  changed: "{month} 月月報的期初已變動，請更正並重新交付。", correct: "去更正",
  expenses: "{n} 筆支出尚未確認", expensesDone: "支出都已確認", expenseNote: "尚未確認的不會算進月報", confirm: "去確認",
  reports: "租客回報的繳款有 {n} 筆待你確認", reportsDone: "租客回報的繳款都已處理", reportsNote: "尚未確認的不會算進月報。未收到款項時，請選「不通過」。", reportsTitle: "租客回報的繳款", reviewReports: "去確認",
  balanced: "應繳和已確認繳款對得起來", unbalanced: "應繳和已確認繳款對不起來", unexplained: "尚未解釋的差額 {amount}", explained: "差額 {amount} 都有對應的未繳帳單",
  // MGT-218-AC4.
  unbooked: "有 {n} 筆修繕費用尚未記帳。", unbookedOne: "有 1 筆修繕費用尚未記帳。",
  notEnded: "{month} 月尚未結束，月底後才能月結。", earlier: "請先完成 {month} 月月結。", goEarlier: "前往 {month} 月月結", optional: "（選填）", off: "未啟用", readFailed: "暫時無法讀取，請稍後再試一次。", closed: "{month} 月已月結。", closedHint: "{month} 月的金額已固定；要修改只能更正並重新交付。",
  // MGT-203-AC3: asked once before anything is saved.
  confirmTitle: "完成 {year} 年 {month} 月月結？", confirmText: "月結後無法重新開啟。這個月和更早月份的金額都會固定，要修改只能更正並重新交付。",
  // MGT-203-AC3a, 4.0 only: whoever closes November does it in December, so the panel names the month. Its button is `submit`.
  confirmOnceV4: "月結後無法重新開啟。", confirmFixedV4: "{month} 月和更早月份的金額都會固定，要修改只能更正並重新交付。",
  confirmClose: "完成月結", cancel: "取消",
  // MGT-182, Design 2026-12-23 (word for word) and its approved strings 5, 6, 17, 20, 21 and 22. {month} is the report's month.
  undelivered: "{n} 份屋主報表尚未交付",
  earlierReport: "{month} 月報表尚未製作，請先產生 {month} 月的報表。", goReport: "前往 {month} 月",
  changedReport: "{month} 月報表產生後，資料已有變動。請先更正 {month} 月的報表，再產生此份報表。",
  changedReportBlocked: "{month} 月報表產生後，資料已有變動，但目前無法在租多啦更正。請聯絡租多啦。",
  mixed: "物件幣別不同，目前無法產生報表。",
  payment: "繳款或支出已變動，請更正報表。", transfer: "匯給屋主的款項紀錄已變動，請更正報表。", opening: "報表製作後，資料已有變動，請更正報表。",
  askColleague: "{month} 月報表尚未處理完成，請由管理員，或可以製作屋主報表的同事處理。",
  correctOff: "報表製作後，資料已有變動，但目前無法在租多啦更正。請聯絡租多啦。",
  correctAmounts: "報表製作後，資料已有變動，但系統無法算出更正後的金額。請聯絡租多啦。", contact: "聯絡租多啦",
  unread: "目前無法讀取{owner}的 {month} 月報表，因此無法確認是否需要更正。請再試一次。", retry: "再試一次",
  unreadCorrect: "目前無法讀取{owner}的 {month} 月報表，請更正報表。", unreadThenMissing: "在更正之前，{month} 月報表也無法製作。",
  // On 屋主報表 and the preview: the later month's row.
  blocked: "{before} 月報表目前無法更正，因此 {month} 月報表也無法製作。請聯絡租多啦。",
  confirmMissing: "我知道{owner}的 {month} 月報表尚未製作，仍要月結。", confirmMissingAll: "我知道以上 {n} 位屋主的 {month} 月報表尚未製作，仍要月結。",
  confirmUnread: "我知道{owner}的報表尚未確認，仍要月結。", confirmUnreadAll: "我知道以上 {n} 位屋主的報表尚未確認，仍要月結。", tickFirst: "請先勾選，再月結。",
  leadWarnings: "可以月結，但還有 {n} 項請先查看",
};

const en: typeof zh = {
  lead: "Close {month} · {n} checks remaining", leadDone: "Close {month} · all items are done",
  hintFirst: "Complete all checks before closing.", hint: "After close, changes require a corrected report and a new delivery.",
  submit: "Close {month}",
  bank: "Bank transactions to review · {n}", bankDone: "All bank transactions are reviewed", bankNote: "Unmatched transactions can leave reports incomplete.", review: "Reconcile",
  statements: "Owner reports not made yet · {n}", statementsDone: "All owner reports are done", statementsTitle: "Owner reports", prepare: "Review reports",
  changed: "The opening balance for {month} changed. Correct and redeliver the report.", correct: "Correct",
  expenses: "Unconfirmed expenses · {n}", expensesDone: "All expenses are confirmed", expenseNote: "Unconfirmed expenses are excluded from reports.", confirm: "Review expenses",
  reports: "Tenant-reported payments to confirm · {n}", reportsDone: "All tenant-reported payments are handled", reportsNote: "Unconfirmed payments are excluded from owner reports. If the money hasn't arrived, reject the report.", reportsTitle: "Tenant-reported payments", reviewReports: "Review payments",
  balanced: "Billed amounts and confirmed payments reconcile", unbalanced: "Billed amounts and confirmed payments do not reconcile", unexplained: "Unexplained difference {amount}", explained: "Unpaid bills account for the {amount} difference.",
  unbooked: "{n} maintenance costs aren't booked yet.", unbookedOne: "1 maintenance cost isn't booked yet.",
  notEnded: "{month} isn't over yet. You can close it after the last day.", earlier: "Close {month} first.", goEarlier: "Go to {month}", optional: " (optional)", off: "Not enabled", readFailed: "This can't be loaded right now. Please try again in a moment.", closed: "{month} is closed.", closedHint: "Amounts for {month} are fixed; changes require a corrected report and a new delivery.",
  confirmTitle: "Close {month} {year}?", confirmText: "A closed month can't be opened again. Amounts for this month and all earlier months are fixed; changes need a correction and a new report.",
  confirmOnceV4: "A closed month can't be opened again.", confirmFixedV4: "Amounts for {month} and all earlier months are fixed; changes need a correction and a new report.",
  confirmClose: "Close month", cancel: "Cancel",
  undelivered: "Owner reports not delivered yet · {n}",
  earlierReport: "The {month} report hasn't been made yet. Please make the {month} report first.", goReport: "Go to {month}",
  changedReport: "Something changed after the {month} report was made. Please correct the {month} report before making this one.",
  changedReportBlocked: "Something changed after the {month} report was made, but it can't be corrected in Condola right now. Please contact Condola support.",
  mixed: "These properties use different currencies, so the report can't be made right now.",
  payment: "Payments or expenses have changed. Please correct the report.", transfer: "The record of transfers to the owner has changed. Please correct the report.", opening: "Something changed after this report was made. Please correct the report.",
  askColleague: "The {month} report still needs work. Please ask an administrator, or a colleague who can prepare owner reports.",
  correctOff: "Something changed after this report was made, but it can't be corrected in Condola right now. Please contact Condola support.",
  correctAmounts: "Something changed after this report was made, but Condola can't work out the corrected amounts. Please contact Condola support.", contact: "Contact Condola support",
  unread: "{owner}'s {month} report can't be read right now, so it isn't known whether it needs a correction. Please try again.", retry: "Try again",
  unreadCorrect: "{owner}'s {month} report can't be read right now. Please correct the report.", unreadThenMissing: "Until it is corrected, the {month} report can't be made either.",
  blocked: "The {before} report can't be corrected right now, so the {month} report can't be made either. Please contact Condola support.",
  confirmMissing: "I understand that {owner}'s {month} report hasn't been made, and I still want to close the month.",
  confirmMissingAll: "I understand that the {month} reports of the {n} owners above haven't been made, and I still want to close the month.",
  confirmUnread: "I understand that {owner}'s report hasn't been checked, and I still want to close the month.",
  confirmUnreadAll: "I understand that the reports of the {n} owners above haven't been checked, and I still want to close the month.", tickFirst: "Please tick the box before closing the month.",
  leadWarnings: "You can close this month, but please look at {n} more item(s) first",
};

export const monthCloseCopy = (locale: Locale) => locale === "en" ? en : zh;
