import React from "react";
import type { OverviewMonth, tenantReminderEvidence } from "../../../../server/b3-tenant-one";
import type { Locale } from "../../../../i18n";
import { centerCopy, reminderEvidenceCopy } from "../../../../i18n/lanes/notification-center";
import { ManagerStatusTag } from "../status-tag";

export type ReminderEvidence = Awaited<ReturnType<typeof tenantReminderEvidence>>[number] & { acceptedDate: string | null };
type ReminderOutcome = ReminderEvidence["outcome"];

const kinds = ["rent_due", "rent_overdue"] as const;
// MGT-181 AC3 / G4. No-channel wins, then preference suppression; pending or not-sent hides sent evidence.
const outcomeRank: Record<ReminderOutcome, number> = {
  no_channel: 4,
  suppressed_preference: 3,
  pending: 2,
  not_sent: 2,
  sent: 1,
};

const statusText: Record<ReminderOutcome, (channels: string[], locale: Locale) => string | null> = {
  sent: (channels, locale) => {
    const copy = reminderEvidenceCopy[locale];
    return channels.length ? copy.sent.replace("{channels}", channels.join(copy.channelSeparator)) : null;
  },
  no_channel: (_, locale) => reminderEvidenceCopy[locale].no_channel,
  suppressed_preference: (_, locale) => reminderEvidenceCopy[locale].suppressed_preference,
  pending: () => null,
  not_sent: () => null,
};

function evidenceTimestamp(item: ReminderEvidence): number {
  return item.outcome === "sent" ? item.acceptedAt?.getTime() ?? 0 : Date.parse(item.scheduledDate);
}

function compareEvidence(a: ReminderEvidence, b: ReminderEvidence): number {
  // Worst status first; within that status use the latest evidence, then invoice ID.
  return outcomeRank[b.outcome] - outcomeRank[a.outcome]
    || evidenceTimestamp(b) - evidenceTimestamp(a)
    || a.invoiceId.localeCompare(b.invoiceId);
}

export function isUnpaidMonth(month: OverviewMonth): boolean {
  return month.status !== "paid" && month.status !== "stopped" && BigInt(month.remainingMinor) > BigInt(0);
}

export function ReminderEvidenceLines({ month, evidence, locale = "zh-TW", day = value => value }: { month: OverviewMonth; evidence: ReminderEvidence[]; locale?: Locale; /** how the date is written */ day?: (value: string) => string }) {
  if (!isUnpaidMonth(month)) return null;
  const matching = evidence.filter(item => item.leaseId === month.leaseId && item.month === month.month);
  const labels = centerCopy(locale).kinds;
  const lines = kinds.flatMap(kind => {
    const item = matching.filter(entry => entry.kind === kind).sort(compareEvidence)[0];
    if (!item) return [];
    const label = statusText[item.outcome](item.channels, locale);
    const date = item.outcome === "sent"
      ? item.acceptedDate
      : item.scheduledDate;
    const status = item.outcome === "no_channel" ? reminderEvidenceCopy["zh-TW"].no_channel : label;
    return label && date && status ? [{ kind, label, date, status }] : [];
  });
  if (!lines.length) return null;
  return <div className="v3-tenant-reminders">
    {lines.map(({ kind, label, date, status }) => <div className="v3-tenant-reminder" key={kind}>
      <span>{labels[kind]}</span>
      <span className="v3-tenant-reminder-value"><ManagerStatusTag status={status}>{label}</ManagerStatusTag></span>
      <time className="num" dateTime={date}>{day(date)}</time>
    </div>)}
  </div>;
}
