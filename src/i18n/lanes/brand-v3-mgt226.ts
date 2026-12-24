import type { Locale } from "../index";

/** MGT-226 (adopted with all strings, CoS 2026-12-23): a report asks whether its payment is already recorded. The numbers are the story's. */
const enMonth = (month: number) => new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2000, month - 1, 1)));
const enList = new Intl.ListFormat("en", { type: "conjunction" });
const zhMonths = (months: number[]) => months.length < 2 ? months.map(n => `${n} 月`).join("")
  : `${months.slice(0, -1).map(n => `${n} 月`).join("、")}和 ${months.at(-1)} 月`;
const zhBills = (months: number[]) => months.length ? `，用於 ${zhMonths(months)}帳單` : "";
const enBills = (months: number[]) => months.length ? `, ${enList.format(months.map(enMonth))} ${months.length === 1 ? "bill" : "bills"}` : "";
const copy = {
  "zh-TW": {
    waitingOne: (tenant: string, amount: string, date: string) => `${tenant}已回報 ${amount}（${date} 匯款），尚未確認。如果是同一筆款項，請直接確認此筆回報，不必再記錄一次。`, // 1
    waitingMany: (n: number) => `這份租約有 ${n} 筆回報尚未確認。如果是同一筆款項，請直接確認該筆回報，不必再記錄一次。`, // 2
    stillWaiting: "租客回報的款項仍待確認，請另外處理。", // 3
    question: "此筆款項可能已經記錄過。請對照銀行明細，確認是同一筆，還是另一筆。", // 4
    questionAmount: "此筆款項可能已經記錄過，但金額不同。請對照銀行明細，確認是同一筆，還是另一筆。", // 4b
    sameTitle: "此筆款項已經記錄過", // 5
    sameNote: (sentence: string) => `此筆回報不會再計入帳單。租客會看到：「${sentence}」`, // 6
    sameDone: "已確認是同一筆款項，此筆回報不計入帳單。", // 7
    tenant: (company: string) => `${company}已記錄此筆付款，不需要重新回報。`, // 8
    tenantAmount: (company: string, amount: string) => `${company}已記錄此筆付款，金額為 ${amount}，不需要重新回報。`, // 8b
    row: "此筆款項可能已經記錄過，請先查看回報。", // 9
    matched: (amount: string, date: string) => `此筆記錄已確認與另一筆回報相同（${amount}，${date} 匯款）。如果租客匯了兩次，請選「是另一筆」。`, // 10
    notAgain: "此筆款項已經記錄過，未重複記錄。", // 11
    typed: "要記錄的款項", confirmedReport: "已確認的回報", changed: "狀態已變更，請重新整理。", again: "再記一筆",
    view: "查看回報", other: "這是另一筆款項", same: "是同一筆", different: "是另一筆", confirmSame: "確認是同一筆", back: "返回",
    report: "租客的回報", recorded: "已記錄的款項", tag: "已記錄",
    transferred: (amount: string, date: string) => `${amount}，${date} 匯款`,
    transferredFor: (amount: string, date: string, months: number[]) => `${amount}，${date} 匯款${zhBills(months)}`,
    received: (amount: string, date: string, months: number[]) => `${amount}，${date} 收到${zhBills(months)}`,
  },
  en: {
    waitingOne: (tenant: string, amount: string, date: string) => `${tenant} reported a payment of ${amount} (transferred ${date}) that isn't confirmed yet. If this is the same payment, confirm that report instead of recording it again.`,
    waitingMany: (n: number) => `${n} reported payments on this lease aren't confirmed yet. If this is one of them, confirm that report instead of recording it again.`,
    stillWaiting: "The tenant's reported payment still needs to be confirmed separately.",
    question: "This payment may already be recorded. Please check the bank statement: is it the same payment or a different one?",
    questionAmount: "This payment may already be recorded, but with a different amount. Please check the bank statement: is it the same payment or a different one?",
    sameTitle: "This payment is already recorded",
    sameNote: (sentence: string) => `This report won't be counted toward a bill. The tenant will see: "${sentence}"`,
    sameDone: "Confirmed as the same payment. The report isn't counted toward a bill.",
    tenant: (company: string) => `${company} has already recorded this payment. You don't need to report it again.`,
    tenantAmount: (company: string, amount: string) => `${company} has already recorded this payment as ${amount}. You don't need to report it again.`,
    row: "This payment may already be recorded. Please view the report first.",
    matched: (amount: string, date: string) => `This recorded payment was already matched with another report (${amount}, transferred ${date}). If the tenant made two transfers, choose "Different payment".`,
    notAgain: "This payment is already recorded. It wasn't recorded again.",
    typed: "Payment to record", confirmedReport: "Confirmed report", changed: "Something changed. Please refresh.", again: "Record another payment",
    view: "View report", other: "This is a different payment", same: "Same payment", different: "Different payment", confirmSame: "Confirm it's the same", back: "Back",
    report: "Tenant's report", recorded: "Recorded payment", tag: "Recorded",
    transferred: (amount: string, date: string) => `${amount}, transferred ${date}`,
    transferredFor: (amount: string, date: string, months: number[]) => `${amount}, transferred ${date}${enBills(months)}`,
    received: (amount: string, date: string, months: number[]) => `${amount}, received ${date}${enBills(months)}`,
  },
};
export const mgt226Copy = (locale: Locale) => copy[locale];
