import { dueTenantMail, dueTenantMailEn, overdueTenantMail, overdueTenantMailEn } from "./b129-reminder-copy";
import { contactMethod, formatMailAmount, formatMailDate, spaceLabel } from "./mail-copy";
import { replyToAddress } from "./mail";
import { rentReminderPath } from "@/lib/pay-link";

/** Current context returned only by the scoped, provider-start-fenced B136 SQL. */
export type B136MailContext = {
  kind: string;
  email: string | null;
  locale: string | null;
  name: string | null;
  company: string;
  companyEmail: string | null;
  companyPhone: string | null;
  dueDate: string;
  periodStart: string | null;
  balanceMinor: string;
  currency: string;
  address: string;
  unitLabel: string | null;
  roomLabel: string | null;
  /** TEN-64-AC7: the lease of the bill; the mail's link names it. */
  leaseId?: string | null;
  /** TEN-68-AC1: the bill, which the link opens where the lease has several open. */
  invoiceId?: string | null;
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthEn = (iso: string) => MONTHS[Number(iso.slice(5, 7)) - 1];
const dateEn = (iso: string) => `${monthEn(iso)} ${Number(iso.slice(8, 10))}, ${iso.slice(0, 4)}`;

/** The bill's month and day as the approved sentences write them, in the mails and in LINE. */
export function rentReminderDates(locale: "zh-TW" | "en", periodStart: string | null, dueDate: string) {
  const month = periodStart || dueDate;
  return locale === "en" ? { month: monthEn(month), due: dateEn(dueDate) }
    : { month: String(Number(month.slice(5, 7))), due: formatMailDate(dueDate) };
}

/** The languages with an approved text. A contact in any other language gets no mail. */
export const rentMailHasText = (locale: string | null) => locale === "zh-TW" || locale === "en";

/** Approved Chinese and English reminder copy only. No message is produced for missing/unknown
 * facts; callers must never substitute another channel or a generic template. */
export function renderB136RentMail(ctx: B136MailContext | null | undefined, origin: string) {
  if (!ctx || !rentMailHasText(ctx.locale) || ctx.currency !== "TWD"
    || !ctx.email?.trim() || !ctx.company?.trim()
    || !["rent_due", "rent_overdue"].includes(ctx.kind)
    || !/^\d{1,15}$/.test(ctx.balanceMinor) || BigInt(ctx.balanceMinor) <= BigInt(0)
    || !/^\d{4}-\d{2}-\d{2}$/.test(ctx.dueDate)
    || (ctx.periodStart !== null && !/^\d{4}-\d{2}-\d{2}$/.test(ctx.periodStart))) return null;
  try {
    // `via=n`, as in the notification center: the page opens this lease, also when the tenant has several or it has ended.
    const path = rentReminderPath(ctx.leaseId, ctx.invoiceId) ?? "/t/pay", dates = rentReminderDates(ctx.locale === "en" ? "en" : "zh-TW", ctx.periodStart, ctx.dueDate);
    const vars = {
      address: ctx.address, space: spaceLabel(ctx.unitLabel, ctx.roomLabel), amount: formatMailAmount(ctx.balanceMinor),
      company: ctx.company, url: new URL(path, origin).href, ...dates,
    };
    const mail = ctx.locale === "en"
      ? (ctx.kind === "rent_due" ? dueTenantMailEn : overdueTenantMailEn)({ ...vars, name: ctx.name?.trim() ?? "",
        contact: [ctx.companyPhone, ctx.companyEmail].map(part => part?.trim()).filter(Boolean).join(", ") })
      : (ctx.kind === "rent_due" ? dueTenantMail : overdueTenantMail)({ ...vars, name: ctx.name?.trim() || "租客",
        contact: contactMethod(ctx.companyEmail, ctx.companyPhone) });
    return { to: ctx.email.trim(), ...mail, path, replyTo: replyToAddress(ctx.companyEmail) };
  } catch { return null; }
}
