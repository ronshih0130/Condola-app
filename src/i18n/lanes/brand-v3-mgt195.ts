import type { Locale } from "../index";

/** MGT-195 (adopted with all strings, CoS 2026-12-22): the bills in the 確認已繳款 panel, and the lines after confirming.
 * The deposit lines name the bill, not the payment (Design, 2026-12-22). A bill without a month is named without one. */
const enMonth = (month: number) => new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2000, month - 1, 1)));
const copy = {
  "zh-TW": {
    bill: "帳單", includes: "包含", due: "應繳", month: (n: number) => `${n} 月`, comma: "，", list: "、", space: " ",
    confirmedOne: (tenant: string, month: number, amount: string) => `已確認${tenant} ${month} 月的繳款，${amount}。`,
    confirmed: (tenant: string, amount: string) => `已確認${tenant}的繳款，${amount}。`,
    deposit: (amount: string) => `這張帳單包含押金 ${amount}，尚未記錄收到押金。`,
    depositPart: (amount: string, recorded: string) => `這張帳單包含押金 ${amount}，目前只記錄收到 ${recorded}。`,
    record: "記錄收到押金",
    depositTab: (month: number | null, amount: string) => `${month === null ? "" : `${month} 月`}帳單包含押金 ${amount}，已確認繳款。請記錄收到押金。`,
  },
  en: {
    bill: "Bill", includes: "Includes", due: "Due", month: enMonth, comma: ", ", list: ", ", space: " ",
    confirmedOne: (tenant: string, month: number, amount: string) => `${tenant}'s payment for ${enMonth(month)} is confirmed: ${amount}.`,
    confirmed: (tenant: string, amount: string) => `${tenant}'s payment is confirmed: ${amount}.`,
    deposit: (amount: string) => `This bill includes a security deposit of ${amount} that hasn't been recorded as received.`,
    depositPart: (amount: string, recorded: string) => `This bill includes a security deposit of ${amount}; only ${recorded} is recorded as received.`,
    record: "Record security deposit",
    depositTab: (month: number | null, amount: string) => `The ${month === null ? "" : `${enMonth(month)} `}bill included a security deposit of ${amount} and its payment is confirmed. Please record the security deposit as received.`,
  },
};
export const mgt195Copy = (locale: Locale) => copy[locale];
