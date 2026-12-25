import type { Locale } from "../index";

/** Brand 4.0 import (hub wave6 `s-imp-*`, NOTES-setup.md 新字; adopted with wave6/DECISIONS.md §4). The rest are the words of today's page. */
const zh = {
  counts: (n: number, k: number) => k ? `可匯入 ${n} 筆，${k} 筆有問題。` : `可匯入 ${n} 筆。`,
  imported: (n: number, k: number) => k ? `已匯入 ${n} 筆，${k} 筆有問題，尚未匯入。` : `已匯入 ${n} 筆。`,
  missing: (names: string[]) => `還有 ${names.length} 個必填欄位未對應：${names.join("、")}。`,
  answer: (n: number) => `請先回答 ${n} 個問題，再匯入。`,
  importing: (n: number) => `正在匯入 ${n} 筆`, row: (n: number) => `第 ${n} 列`,
  take: "填寫時請注意", whole: "整份檔案都成功才會儲存。", owners: "前往屋主", comma: "，",
  preview: "預覽前 5 列和所有有問題的列。有問題的列需修正後重新上傳，或先匯入可匯入的資料。", first: "預覽前 5 列。",
};
const rows = (n: number) => `${n} ${n === 1 ? "row" : "rows"}`;
const en: typeof zh = {
  counts: (n, k) => k ? `${rows(n)} can be imported, ${k} ${k === 1 ? "has a problem" : "have problems"}.` : `${rows(n)} can be imported.`,
  imported: (n, k) => k ? `${rows(n)} imported. ${rows(k)} had problems and ${k === 1 ? "wasn't" : "weren't"} imported.` : `${rows(n)} imported.`,
  missing: (names) => `${names.length} required ${names.length === 1 ? "column is" : "columns are"} missing: ${names.join(", ")}.`,
  answer: (n) => `Answer ${n} ${n === 1 ? "question" : "questions"} before you import.`,
  importing: (n) => `Importing ${rows(n)}`, row: (n) => `Row ${n}`,
  take: "Before you fill it in", whole: "The file is saved only if every row succeeds.", owners: "Go to owners", comma: ", ",
  preview: "Preview of the first 5 rows and every row with a problem. Fix the rows with a problem and upload again, or import the rows that are ready.", first: "Preview of the first 5 rows.",
};
export const brandV4ImportCopy = (locale: Locale) => locale === "zh-TW" ? zh : en;
