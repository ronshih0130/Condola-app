import type { Locale } from "../index";

/** MGT-185a-AC5 (adopted, CoS 2026-12-23): what an import leaves out, before it runs and once it is done. */
export function openingNote(locale: Locale, rows: number, done: boolean): string {
  if (!rows) return "";
  if (locale !== "en") return `${rows} 列的「期初欠款」${done ? "未" : "不會"}匯入。欠款不會出現在租多啦，請另外追蹤。`;
  return rows === 1
    ? `The opening balance in 1 row ${done ? "wasn't" : "won't be"} imported. This debt won't appear in Condola, so please track it separately.`
    : `Opening balances in ${rows} rows ${done ? "weren't" : "won't be"} imported. These debts won't appear in Condola, so please track them separately.`;
}

/** MGT-186-AC8: leases that began before the import. Their deposit is on no bill, their rent is. */
export function depositNote(locale: Locale, leases: number): string {
  if (!leases) return "";
  if (locale !== "en") return `${leases} 份已經開始的租約，押金待確認。押金不會列入帳單，租金照常出帳。產生帳單前，請在帳單預覽逐份核對。`;
  return leases === 1
    ? "1 lease has already started. Its security deposit is to be confirmed. The deposit won't be billed; rent is billed as usual. Before you generate bills, check this lease in the bill preview."
    : `${leases} leases have already started. Their security deposits are to be confirmed. The deposits won't be billed; rent is billed as usual. Before you generate bills, check each of these leases in the bill preview.`;
}
