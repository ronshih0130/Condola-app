import type { Locale } from "../index";

/** Brand 4.0 屋主報表 of the staff (hub wave5 `o-staff-*`, `o-desktop-*`). Every other word is 3.0's. English is a draft. */
const copy = {
  "zh-TW": {
    lead: (owner: string, month: number) => `${owner}，${month} 月應匯`, plain: (owner: string, month: number) => `${owner}，${month} 月月報`,
    period: (from: string, to: string) => `${from} 至 ${to}`, correct: "更正報表", reasonHint: "500 字以內，屋主會看到。",
    says: (next: number | null) => next === null ? "依目前的繳款和支出產生新版本，先前的版本保留。" : next === 2 ? "依目前的繳款和支出產生第 2 版，第 1 版保留。" : `依目前的繳款和支出產生第 ${next} 版，先前的版本保留。`,
  },
  en: {
    lead: (owner: string, month: number) => `${owner}, amount to transfer for month ${month}`, plain: (owner: string, month: number) => `${owner}, statement for month ${month}`,
    period: (from: string, to: string) => `${from} to ${to}`, correct: "Correct the statement", reasonHint: "Up to 500 characters. The owner will see it.",
    says: (next: number | null) => next === null ? "Creates a new version from the current payments and expenses. Earlier versions are kept." : `Creates version ${next} from the current payments and expenses. ${next === 2 ? "Version 1 is" : "Earlier versions are"} kept.`,
  },
};
export const brandV4StaffReportsCopy = (locale: Locale) => copy[locale];
