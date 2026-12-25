import type { Locale } from "../index";

/** Brand 4.0 屋主報表 of the staff (hub wave5 `o-staff-*`, `o-desktop-*`). Every other word is 3.0's. English is a draft. */
const copy = {
  "zh-TW": {
    lead: (owner: string, month: number) => `${owner}，${month} 月應匯`, plain: (owner: string, month: number) => `${owner}，${month} 月月報`,
    period: (from: string, to: string) => `${from} 至 ${to}`, correct: "更正報表", reasonHint: "500 字以內，屋主會看到。",
    says: (next: number | null) => next === null ? "依目前的繳款和支出產生新版本，先前的版本保留。" : next === 2 ? "依目前的繳款和支出產生第 2 版，第 1 版保留。" : `依目前的繳款和支出產生第 ${next} 版，先前的版本保留。`,
    // The list and the preview: MGT-182's adopted strings 2 and 15, then the drawing's.
    month: (name: string) => `${name} 月`, some: (name: string, all: number, made: number, missing: number) => `${name} 月屋主報表：${all} 份，${made} 份已產生，${missing} 份尚未製作。`, all: (name: string, all: number) => `${name} 月屋主報表已產生：${all} 份。`,
    filters: { all: "全部", missing: "尚未製作", made: "已產生" }, notYet: "預覽，尚未產生", term: "期間", staffOnly: "核對資料，屋主不會看到", after: "產生後，有查看權限的屋主可在 App 看到報表。系統不會寄送 Email 或 LINE。",
  },
  en: {
    lead: (owner: string, month: number) => `${owner}, amount to transfer for month ${month}`, plain: (owner: string, month: number) => `${owner}, statement for month ${month}`,
    period: (from: string, to: string) => `${from} to ${to}`, correct: "Correct the statement", reasonHint: "Up to 500 characters. The owner will see it.",
    says: (next: number | null) => next === null ? "Creates a new version from the current payments and expenses. Earlier versions are kept." : `Creates version ${next} from the current payments and expenses. ${next === 2 ? "Version 1 is" : "Earlier versions are"} kept.`,
    month: (name: string) => name, some: (name: string, all: number, made: number, missing: number) => `Owner reports for ${name}: ${all}. ${made} made, ${missing} not made yet.`, all: (name: string, all: number) => `Owner reports for ${name}: all ${all} made.`,
    filters: { all: "All", missing: "Not made yet", made: "Made" }, notYet: "Preview, not made yet", term: "Period", staffOnly: "To check, not shown to the owner", after: "Once made, owners who may view it can see the report in the app. No email or LINE message is sent.",
  },
};
export const brandV4StaffReportsCopy = (locale: Locale) => copy[locale];
