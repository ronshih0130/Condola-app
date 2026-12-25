import type { Locale } from "../index";

/** Brand 4.0 屋主的首頁和月報 (hub wave5 `o-*`). Everything else on these pages keeps the words of 3.0. English is a draft. */
const copy = {
  "zh-TW": {
    report: "月報", reportLead: (month: number) => `${month} 月月報，應匯`, reportRow: (month: number) => `${month} 月月報`,
    reported: (day: string) => `租客回報 ${day} 已繳`, payment: "待確認繳款", refresh: "重新整理", rooms: (n: number) => `${n} 間`,
    source: "查看租金來源", opening: (month: number) => `${month} 月應匯`, direct: "不計入應匯",
    versions: "報表版本", made: (time: string) => `${time} 產生`, firstMade: (version: string, time: string) => `${version}・${time} 產生`,
  },
  en: {
    report: "Owner statement", reportLead: (month: number) => `Statement for month ${month}, amount to transfer`, reportRow: (month: number) => `Statement for month ${month}`,
    reported: (day: string) => `The tenant reports paying on ${day}`, payment: "Payment to confirm", refresh: "Refresh", rooms: (n: number) => `${n} ${n === 1 ? "space" : "spaces"}`,
    source: "See where the rent comes from", opening: (month: number) => `Amount to transfer for month ${month}`, direct: "Not part of the amount to transfer",
    versions: "Statement versions", made: (time: string) => `Issued ${time}`, firstMade: (version: string, time: string) => `${version} · issued ${time}`,
  },
};
export const brandV4OwnerCopy = (locale: Locale) => copy[locale];
