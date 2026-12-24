import type { Locale } from "../index";

/** The import page (Design's words of 2026-12-24): rows with a problem are all shown, and where the management fee is set (MGT-197-AC9, companies on brand 3.0). */
export const importPageCopy = (locale: Locale) => locale === "zh-TW" ? {
  // The second half of im_preview_help, where more than the first 5 rows are shown.
  problemRows: "紅框儲存格需修正後重新上傳，或先匯入可匯入的資料。",
  nextFee: "下一步：請到每位屋主的「帳務設定」設定管理費。設定後，才能產生屋主報表。",
  ignored: (columns: string[]) => `檔案裡有 ${columns.length} 個欄位不會匯入：${columns.join("、")}。`,
} : {
  problemRows: "Fix the red cells and upload again, or import the rows that are ready.",
  nextFee: "Next: please set the management fee in each owner's billing settings. Owner reports can't be generated until it's set.",
  ignored: (columns: string[]) => `${columns.length} ${columns.length === 1 ? "column" : "columns"} in your file won't be imported: ${columns.join(", ")}.`,
};
