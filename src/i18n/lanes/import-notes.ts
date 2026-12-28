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
    ? "1 lease has already started. Its security deposit is to be confirmed. The deposit won't be billed; rent is billed as usual. Before you generate bills, please check this lease in the bill preview."
    : `${leases} leases have already started. Their security deposits are to be confirmed. The deposits won't be billed; rent is billed as usual. Before you generate bills, please check each of these leases in the bill preview.`;
}

/** MGT-222-AC7: leases in the file without a deposit, said before the import only. An empty field counts as none, and nothing asks for it later. */
export function noDepositNote(locale: Locale, rows: number[]): string {
  if (!rows.length) return "";
  const n = rows.length, more = n > 10, zh = locale !== "en", list = rows.slice(0, 10).join(zh ? "、" : ", ");
  if (zh) return `${n} 份租約的押金是空白或 0（檔案第 ${list} ${more ? "等" : ""}列），匯入後會視為沒有押金。如有押金，請先在檔案填上金額，再重新上傳。`;
  return `${n === 1 ? `1 lease has no security deposit or a deposit of 0 (row ${list} of the file). It`
    : `${n} leases have no security deposit or a deposit of 0 (rows ${list}${more ? " and others" : ""} of the file). They`} will be imported without a deposit. If there is one, please enter the amount in the file first, then upload it again.`;
}

/** MGT-185a-AC5: leases whose first month isn't whole. The import bills it in full; only a lease made by hand has the choice. */
export function firstMonthNote(locale: Locale, rows: number[], done: boolean): string {
  if (!rows.length) return "";
  const n = rows.length, more = n > 10, zh = locale !== "en", list = rows.slice(0, 10).join(zh ? "、" : ", ");
  if (zh) return `${n} 份租約不是從 1 日起租，第一個月會收整月租金。${done ? "匯入後無法改為按天數計算。"
    : `在檔案的第 ${list} ${more ? "等" : ""}列。如要按天數計算，請先清空該列的租客資料、起租日、到期日與押金，只匯入空房，再用「新增租約」建立，並確認已勾選「首月未滿月時按日計算租金」。匯入後無法更改。`}`;
  return `${n === 1 ? "1 lease doesn't start on the 1st. Its first month is billed as a full month." : `${n} leases don't start on the 1st. Their first month is billed as a full month.`} ${done ? "This can't be changed to charging by day after the import."
    : `${n === 1 ? "Row" : "Rows"} ${list}${more ? " and others" : ""} of the file. To charge by day, please clear the tenant's details, start date, end date and security deposit in that row so that only the vacant room is imported. Then create the lease with "New lease" and make sure "Calculate partial first-month rent by day" is ticked. This can't be changed after the import.`}`;
}

/** Leases imported although their end date has passed: the tenant still lives there, and no reminder comes later. */
export function stayNote(locale: Locale, rows: number[], done: boolean): string {
  if (!rows.length) return "";
  const n = rows.length, more = n > 10, zh = locale !== "en", list = rows.slice(0, 10).join(zh ? "、" : ", ");
  if (zh) return `${n} 份租約的到期日已過，租客仍住在這裡（在檔案的第 ${list} ${more ? "等" : ""}列）。${done ? "已依檔案中的到期日匯入，會" : "會依檔案中的到期日匯入，並"}繼續產生房租帳單，直到登記搬離日。`;
  return `${n === 1 ? `1 lease has passed its end date and its tenant still lives there (row ${list} of the file). It ${done ? "was" : "will be"}`
    : `${n} leases have passed their end date and their tenants still live there (rows ${list}${more ? " and others" : ""} of the file). They ${done ? "were" : "will be"}`} imported with the end date in the file, and rent is billed until you record a move-out date.`;
}

/** Rows left out because the tenant has moved out. Their rooms aren't made either, which is easily found too late. */
export function goneNote(locale: Locale, rows: number[], done: boolean): string {
  if (!rows.length) return "";
  const n = rows.length, more = n > 10, zh = locale !== "en", list = rows.slice(0, 10).join(zh ? "、" : ", ");
  if (zh) return `${n} 列的租客已搬離（在檔案的第 ${list} ${more ? "等" : ""}列），${done ? "沒有" : "不會"}匯入，也${done ? "沒有" : "不會"}新增房間。`;
  return `In ${n === 1 ? "1 row" : `${n} rows`} the tenant has moved out (${n === 1 ? "row" : "rows"} ${list}${more ? " and others" : ""} of the file). ${n === 1 ? "It" : "They"} ${done ? (n === 1 ? "wasn't" : "weren't") : "won't be"} imported, and no room ${done ? "was" : "is"} added for ${n === 1 ? "it" : "them"}.`;
}
