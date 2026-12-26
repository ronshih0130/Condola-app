import type { Locale } from "../index";
import { nextMonth } from "../../lib/imported-lease-terms";
import { moneyLabel } from "../../server/format";

/** MGT-201-AC6: the in-app notice of a corrected imported lease (texts adopted by the CoS, 2026-12-22). */
export type CorrectionField = "rent" | "deposit" | "startDate" | "endDate" | "dueDay";
export type CorrectionNotice = {
  persona: "tenant" | "owner"; company: string; place: string; currency: string;
  changes: { field: CorrectionField; from: string | number | null; to: string | number | null }[];
  /** MGT-201-AC10, the tenant only: the bill of this month was issued again. */
  bill?: { month: string; totalMinor: number; dueOn: string } | null;
  applies: "first" | "from" | "none" | null; month: string | null;
};

const copy = {
  "zh-TW": {
    title: "租約內容已更正", first: "{company}更正了{place}的租約：", change: "{item}由 {old} 改為 {new}",
    items: { rent: "月租", deposit: "押金", startDate: "起租日", endDate: "到期日", dueDay: "每月繳租日" }, day: "{n} 日",
    applies: { rent: "新租金", dueDay: "新繳租日", both: "新租金和繳租日" },
    from: "{item}從 {month} 月的帳單開始適用。", firstBill: "{item}從第一張帳單開始適用。", yearMonth: "{y} 年 {m}",
    reissued: "{month} 月的帳單已重新開立，應繳 {amount}，請在 {date} 前繳款。原本的帳單已作廢。",
    tenant: "如與你簽署的租約不同，請聯絡{company}。", owner: "如有疑問，請聯絡{company}。",
  },
  en: {
    title: "Your lease details were corrected", first: "{company} corrected the lease for {place}:", change: "{item}: changed from {old} to {new}",
    items: { rent: "Rent", deposit: "Deposit", startDate: "Start date", endDate: "End date", dueDay: "Due day" }, day: "{n}",
    applies: { rent: "rent", dueDay: "due day", both: "rent and due day" },
    from: "The new {item} applies from the {month} bill.", firstBill: "The new {item} applies from the first bill.", yearMonth: "",
    reissued: "Your {month} bill was issued again: {amount}, due {date}. The earlier bill was voided.",
    tenant: "If this differs from the lease you signed, please contact {company}.", owner: "If you have questions, please contact {company}.",
  },
} as const satisfies Record<Locale, unknown>;
// A function, so a company or property name holding "$&" stays as typed.
const fill = (text: string, vars: Record<string, string>) => text.replace(/\{(\w+)\}/g, (whole, key: string) => vars[key] ?? whole);

/** 「10」, or 「2027 年 1」 for a month of another year; English "October" or "January 2027". */
export function correctionMonth(month: string, thisYear: string, locale: Locale) {
  const [y, m] = month.split("-"), other = y !== thisYear;
  if (locale === "zh-TW") return other ? fill(copy["zh-TW"].yearMonth, { y, m: String(Number(m)) }) : String(Number(m));
  return new Intl.DateTimeFormat("en", { month: "long", ...(other ? { year: "numeric" } : {}), timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));
}

/** thisYear is the year the lease was corrected in, so the sentence reads the same later. */
export function correctionNoticeText(notice: CorrectionNotice, thisYear: string, locale: Locale): { title: string; lines: string[] } {
  const c = copy[locale];
  const value = (field: CorrectionField, raw: string | number | null) => raw === null ? "—"
    : field === "rent" || field === "deposit" ? moneyLabel(Number(raw), notice.currency, locale)
      : field === "dueDay" ? fill(c.day, { n: String(raw) }) : String(raw);
  const has = (field: CorrectionField) => notice.changes.some(change => change.field === field);
  const item = has("rent") ? has("dueDay") ? c.applies.both : c.applies.rent : c.applies.dueDay;
  const bill = notice.persona === "tenant" ? notice.bill : null;
  const from = (item: string, month: string) => fill(c.from, { item, month: correctionMonth(month, thisYear, locale) });
  const applies = notice.persona === "tenant" && !bill && (has("rent") || has("dueDay"))
    ? notice.applies === "first" ? fill(c.firstBill, { item })
      : notice.applies === "from" && notice.month ? from(item, notice.month) : null : null;
  // MGT-201-AC10: the bill made again has its own due date below, so a new due day counts from the month after it.
  const bills = bill ? [...(has("rent") ? [from(c.applies.rent, bill.month)] : []), ...(has("dueDay") ? [from(c.applies.dueDay, nextMonth(bill.month))] : [])]
    : applies ? [applies] : [];
  return { title: c.title, lines: [
    fill(c.first, { company: notice.company, place: notice.place }),
    ...notice.changes.map(({ field, from, to }) => fill(c.change, { item: c.items[field], old: value(field, from), new: value(field, to) })),
    ...bills,
    ...(bill ? [fill(c.reissued, { month: correctionMonth(bill.month, thisYear, locale), amount: moneyLabel(bill.totalMinor, notice.currency, locale), date: bill.dueOn })] : []),
    fill(notice.persona === "tenant" ? c.tenant : c.owner, { company: notice.company }),
  ] };
}
