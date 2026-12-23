import type { Locale } from "../index";

/** MGT-185a-AC5 (adopted, CoS 2026-12-23): what an import leaves out, before it runs and once it is done. */
export function openingNote(locale: Locale, rows: number, done: boolean): string {
  if (!rows) return "";
  if (locale !== "en") return `${rows} 列的「期初欠款」${done ? "未" : "不會"}匯入。欠款不會出現在租多啦，請另外追蹤。`;
  return rows === 1
    ? `The opening balance in 1 row ${done ? "wasn't" : "won't be"} imported. This debt won't appear in Condola, so please track it separately.`
    : `Opening balances in ${rows} rows ${done ? "weren't" : "won't be"} imported. These debts won't appear in Condola, so please track them separately.`;
}
