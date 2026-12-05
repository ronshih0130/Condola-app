import { dueTenantMail, overdueTenantMail } from "./b129-reminder-copy";
import { contactMethod, formatMailAmount, formatMailDate, spaceLabel } from "./mail-copy";
import { replyToAddress } from "./mail";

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
};

/** Approved TW reminder copy only. No message is produced for missing/unknown
 * facts; callers must never substitute another channel or a generic template. */
export function renderB136RentMail(ctx: B136MailContext | null | undefined, origin: string) {
  if (!ctx || ctx.locale !== "zh-TW" || ctx.currency !== "TWD"
    || !ctx.email?.trim() || !ctx.company?.trim()
    || !["rent_due", "rent_overdue"].includes(ctx.kind)
    || !/^\d{1,15}$/.test(ctx.balanceMinor) || BigInt(ctx.balanceMinor) <= BigInt(0)
    || !/^\d{4}-\d{2}-\d{2}$/.test(ctx.dueDate)
    || (ctx.periodStart !== null && !/^\d{4}-\d{2}-\d{2}$/.test(ctx.periodStart))) return null;
  try {
    const path = "/t/pay";
    const mail = (ctx.kind === "rent_due" ? dueTenantMail : overdueTenantMail)({
      name: ctx.name?.trim() || "租客", address: ctx.address,
      space: spaceLabel(ctx.unitLabel, ctx.roomLabel), month: String(Number((ctx.periodStart || ctx.dueDate).slice(5, 7))),
      due: formatMailDate(ctx.dueDate), amount: formatMailAmount(ctx.balanceMinor),
      company: ctx.company, contact: contactMethod(ctx.companyEmail, ctx.companyPhone),
      url: new URL(path, origin).href,
    });
    return { to: ctx.email.trim(), ...mail, path, replyTo: replyToAddress(ctx.companyEmail) };
  } catch { return null; }
}
