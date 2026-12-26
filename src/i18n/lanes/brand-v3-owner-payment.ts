import { makeT, type Locale } from "../index";
import { displaySampleName } from "../../sample-name";
import { mgt169Copy } from "./brand-v3-mgt169";
import { centerCopy } from "./notification-center";
import { moneyLabel } from "../../server/format";
import { onlyRentLines } from "../../server/tenant-monthly-due-rules";

const roles: Record<string, string> = {
  owner: "i_role_owner", admin: "i_role_admin", manager: "i_role_manager",
  accountant: "i_role_accountant", maintenance: "i_role_maintenance",
};

export function ownerActorLabel(role: string | null, name: string | null, locale: Locale) {
  const key = roles[role ?? ""];
  const label = key ? makeT(locale)(key) : "—";
  return locale === "en" ? `${label} ${name ?? "—"}` : `${label}${name ?? "—"}`;
}

/** 「4F 401」 and 「12 月租金」 stay on one line. A long name may still break at its spaces. */
const together = (text: string) => text.length > 12 ? text : text.replaceAll(" ", "\u00a0");
/** OWN-38-AC11: 「{物件} {單位}」, as 我的物件 writes it. Not for LINE, whose sentences name the property alone. */
export const ownerPaymentPlace = (row: { property: string; space?: string }) => row.space ? displaySampleName(`${row.property} ${together(displaySampleName(row.space))}`) : row.property;
/** One payment in 3.0's 待你處理 and in 款項紀錄. After a unit stands a comma, so that its number and the month don't read as one. */
export function ownerPaymentLine(row: { property: string; space?: string; moreThanRent?: unknown }, months: string, amount: string, locale: Locale) {
  const words = ownerPaymentWords(locale, Boolean(row.moreThanRent)), place = ownerPaymentPlace(row);
  return row.space && locale !== "en" ? `${place}，${together(words.monthRent(months))} ${amount}` : words.row(place, months, amount);
}

// OWN-38 — PROPOSED hub #507 (EN); approved zh-TW.
export function ownerPaymentCopy(locale: Locale) {
  const en = locale === "en";
  const t = makeT(locale);
  return {
    ...mgt169Copy(locale),
    confirm: en ? t("i_confirm_received") : "確認已收到",
    pending: t("i_nav_inbox"),
    title: en ? "Confirm you received this rent" : "確認已收到此筆租金",
    row: (property: string, month: string, amount: string) => en ? `${property} · ${month} rent · ${amount}` : `${property} ${month} 月租金 ${amount}`,
    lead: (month: string, amount: string) => en ? `${month} rent of ${amount}. Tap once you've received it.` : `${month} 月租金 ${amount}，收到款項後請點選確認。`,
    monthRent: (month: string) => en ? `${month} rent` : `${month} 月租金`,
    property: en ? "Property" : "物件",
    tenant: en ? "Tenant" : "租客",
    amount: en ? "Amount" : "金額",
    paidOn: en ? "Payment date" : "繳款日期",
    last5: en ? "Last five digits" : "帳號末五碼",
    allocation: en ? "This payment will settle" : "此筆會沖抵",
    paid: en ? "Paid" : "已繳",
    partial: en ? "Partially paid" : "部分已繳",
    remaining: (amount: string) => en ? `Remaining ${amount}` : `還差 ${amount}`,
    changed: en ? "This item has changed. Please refresh to see it." : "此筆已有變動，請重新整理後查看。",
    confirmed: en ? "Recorded: you've confirmed you received this rent." : "已記錄你確認收到此筆租金。",
    viewRecords: en ? "View payment records" : "看款項紀錄",
    duplicate: en ? "This item is already confirmed and can't be confirmed again." : "此筆已確認，無法重複操作。",
    records: en ? "Payment records" : "款項紀錄",
    // Hub #508: the confirmation month is already in the org's local time.
    recordMonth: (year: string, month: number) => en ? `${ownerPaymentMonth(month, locale)} ${year}` : `${year} 年 ${month} 月`,
    attribution: (role: string | null, name: string | null, date: string) => {
      const actor = ownerActorLabel(role, name, locale);
      return en ? `Confirmed received by ${actor} on ${date}` : `${actor}於 ${date} 確認收到`;
    },
    empty: en ? "No payment records yet." : "尚無款項紀錄。",
    saveFailed: en ? "That didn't save. Please try again." : "沒有存成功，請再試一次。",
  };
}

/** For a payment that also pays more than rent (onlyRentLines) the same places say 「{month} 月帳單」. */
export function ownerPaymentWords(locale: Locale, moreThanRent: boolean) {
  const copy = ownerPaymentCopy(locale), en = locale === "en";
  return !moreThanRent ? copy : {
    ...copy,
    title: en ? "Confirm you received this payment" : "確認已收到此筆款項",
    row: (property: string, month: string, amount: string) => en ? `${property} · ${month} bill · ${amount}` : `${property} ${month} 月帳單 ${amount}`,
    lead: (month: string, amount: string) => en ? `The tenant reports paying ${amount} on the ${month} bill. Tap once you've received it.` : `${month} 月帳單，租客回報已繳 ${amount}，收到款項後請點選確認。`,
    monthRent: (month: string) => en ? `${month} bill` : `${month} 月帳單`,
    confirmed: en ? "Recorded: you've confirmed you received this payment." : "已記錄你確認收到此筆款項。",
  };
}

/** What stands before 「 月租金」 or 「 月帳單」 for these months (YYYY-MM…): "12", "11–12", and across a year
 * "2026 年 12 月–2027 年 1". The page, the records and the LINE message all use this. */
export function ownerPaymentPeriod(months: readonly string[], locale: Locale): string {
  if (!months.length) return "—";
  const sorted = months.map(month => month.slice(0, 7)).sort();
  const [from, to] = [sorted[0], sorted[sorted.length - 1]].map(month => ({ year: month.slice(0, 4), month: ownerPaymentMonth(Number(month.slice(5)), locale) }));
  if (from.year !== to.year) return locale === "en" ? `${from.month} ${from.year}–${to.month} ${to.year}` : `${from.year} 年 ${from.month} 月–${to.year} 年 ${to.month}`;
  return from.month === to.month ? from.month : `${from.month}–${to.month}`;
}

/** A tenant's report in the owner's bell: each bill it pays with its month (YYYY-MM) and its lines. */
export type OwnerReport = { waiting: boolean; amountMinor: string; currency: string; bills: { month: string; lines: { chargeType: string; amountMinor: string }[] }[] };
/** 「{month} 月帳單，NT$…」 or, for rent alone, 「{month} 月租金，NT$…」 (Design 12/23; EN is a draft). Finished, the title asks for nothing. */
export function ownerReportLine(report: OwnerReport, locale: Locale): { title: string; lines: string[] } {
  const en = locale === "en", { monthRent } = ownerPaymentWords(locale, report.bills.some(bill => !onlyRentLines(bill.lines)));
  return {
    title: report.waiting ? centerCopy(locale).kinds.owner_payment_reported : en ? "These payment details no longer need confirming" : "此筆繳款回報已無需確認",
    // Which bills it pays can't always be told; then only the title stands.
    lines: report.bills.length ? [`${monthRent(ownerPaymentPeriod(report.bills.map(bill => bill.month), locale))}${en ? ", " : "，"}${moneyLabel(report.amountMinor, report.currency, locale)}`] : [],
  };
}

export function ownerPaymentMonth(month: number, locale: Locale) {
  return locale === "en" ? new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2000, month - 1, 1))) : String(month);
}
