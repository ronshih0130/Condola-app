import { dictionary, type Locale } from "../../../../i18n";
import { mgt226Copy } from "../../../../i18n/lanes/brand-v3-mgt226";
import { formatDate, moneyLabel } from "../../../../server/format";
import type { RecordedQuestion } from "../../../../server/one-transfer";
import type { Session } from "../../../../server/types";
import type { RecordedTexts } from "./recorded-rows";

export function recordedTexts(question: RecordedQuestion, report: { amountMinor: string; currency: string; paidOn: string }, session: Pick<Session, "locale" | "calendar">): RecordedTexts {
  const locale: Locale = session.locale, c = mgt226Copy(locale);
  const money = (minor: string) => moneyLabel(minor, report.currency, locale), date = (day: string) => formatDate(day, locale, session.calendar, dictionary(locale));
  return {
    shown: question.shown,
    ask: question.payments.some(payment => payment.amountMinor === report.amountMinor) ? c.question : c.questionAmount,
    report: c.transferred(money(report.amountMinor), date(report.paidOn)),
    recorded: question.payments.map(payment => ({ id: payment.id, text: c.received(money(payment.amountMinor), date(payment.paidOn), payment.months.map(month => Number(month.slice(5)))),
      ...(payment.matched && { matched: c.matched(money(payment.matched.amountMinor), date(payment.matched.paidOn)) }) })),
    note: c.sameNote(question.tenantAmount === null ? c.tenant(question.company) : c.tenantAmount(question.company, money(question.tenantAmount))),
  };
}
