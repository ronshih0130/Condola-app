import React from "react";
import type { OverviewMonth, tenantReminderEvidence } from "../../../../server/b3-tenant-one";
import { taipeiDate } from "../../../../lib/b071-renewal-ui";
import { centerCopy } from "../../../../i18n/lanes/notification-center";
import { ManagerStatusTag } from "../status-tag";

export type ReminderEvidence = Awaited<ReturnType<typeof tenantReminderEvidence>>[number];
type ReminderOutcome = ReminderEvidence["outcome"];

const kinds = ["rent_due", "rent_overdue"] as const;
const labels = centerCopy("zh-TW").kinds;

// MGT-181 AC3 / G4. The backend's accepted-only outcomes control visibility.
const statusText: Record<ReminderOutcome, (channels: string[]) => string | null> = {
  sent: channels => channels.length ? `已發送提醒（${channels.join("、")}）` : null,
  no_channel: () => "無法發送提醒：租客未綁定 LINE，也沒有 Email。",
  pending: () => null,
  not_sent: () => null,
};

export function isUnpaidMonth(month: OverviewMonth): boolean {
  return month.status !== "paid" && month.status !== "stopped" && BigInt(month.remainingMinor) > BigInt(0);
}

export function ReminderEvidenceLines({ month, evidence }: { month: OverviewMonth; evidence: ReminderEvidence[] }) {
  if (!isUnpaidMonth(month)) return null;
  const matching = evidence.filter(item => item.leaseId === month.leaseId && item.month === month.month);
  const lines = kinds.flatMap(kind => {
    const item = matching.find(entry => entry.kind === kind);
    if (!item) return [];
    const label = statusText[item.outcome](item.channels);
    const date = item.outcome === "sent"
      ? item.acceptedAt && taipeiDate(item.acceptedAt)
      : item.scheduledDate;
    return label && date ? [{ kind, label, date }] : [];
  });
  if (!lines.length) return null;
  return <div className="v3-tenant-reminders">
    {lines.map(({ kind, label, date }) => <div className="v3-tenant-reminder" key={kind}>
      <span>{labels[kind]}</span>
      <span className="v3-tenant-reminder-value"><ManagerStatusTag status={label}>{label}</ManagerStatusTag></span>
      <time className="num" dateTime={date}>{date}</time>
    </div>)}
  </div>;
}
