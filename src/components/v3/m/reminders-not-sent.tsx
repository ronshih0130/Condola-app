import React from "react";
import Link from "@/components/link";
import { dictionary, translate, type Locale } from "@/i18n";
import { brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { remindersNotSentCopy } from "@/i18n/lanes/reminders-not-sent";
import { displaySampleName } from "@/sample-name";
import { formatDate, moneyLabel } from "@/server/format";
import type { ReminderNotSentRow } from "@/server/reminders-not-sent";
import type { Session } from "@/server/types";

/** MGT-229-AC3. `rows` null: they couldn't be read, which is never "nobody". */
export function RemindersNotSentList({ rows, locale, calendar }: { rows: ReminderNotSentRow[] | null; locale: Locale; calendar: Session["calendar"] }) {
  const copy = remindersNotSentCopy(locale), today = brandV3TodayCopy(locale), money = moneyPageCopy(locale);
  if (!rows) return <div className="card v3-today-missing" role="alert" data-testid="reminders-not-sent-failed">
    <form action="/m/payments/reminders" method="get"><p>{today.setupFailed}</p><button className="btn o" type="submit">{today.retry}</button></form></div>;
  if (!rows.length) return <div className="card v3-today-message" data-testid="reminders-not-sent-empty"><p>{copy.empty}</p></div>;
  return <>
    <p>{copy.note}</p>
    <section className="card v3-today-group"><ul data-testid="reminders-not-sent">{rows.map(row =>
      <li key={`${row.leaseId}:${row.month}:${row.dueDate}:${row.tenant}`} data-testid="reminder-not-sent">
        {/* The 繳款 tab has every bill of the lease (as in money-page.ts). */}
        <Link className="v3-today-row" href={`/m/leases/${encodeURIComponent(row.leaseId)}?tab=ledger#bill-${row.month}`}>
          <span className="v3-today-row-main"><strong>{displaySampleName(row.tenant)}</strong><span>{displaySampleName(row.place)}</span></span>
          <span>{[translate(money, "dueDate", { date: formatDate(row.dueDate, locale, calendar, dictionary(locale)) }),
            row.daysLate > 0 ? translate(today, "overdue", { days: row.daysLate }) : ""].filter(Boolean).join(today.separatorDot)}</span>
          <span className="num">{moneyLabel(row.balance, row.currency, locale)}</span>
        </Link>
      </li>)}</ul></section>
  </>;
}
