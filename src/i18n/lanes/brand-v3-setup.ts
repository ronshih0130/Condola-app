import type { Locale } from "..";

// MGT-54-AC9 (Round 19 Q3, R19-SETUP-0 and R19-SETUP-0-PH). zh-TW as approved. No English is adopted yet: the button keeps
// the English it has today, and the phone line is left out.
export const setupCopy: Record<Locale, { importAll: string; phoneImport: string | null }> = {
  "zh-TW": { importAll: "匯入物件與租約", phoneImport: "匯入多筆請用電腦開啟租多啦。" },
  en: { importAll: "Import properties", phoneImport: null },
};
