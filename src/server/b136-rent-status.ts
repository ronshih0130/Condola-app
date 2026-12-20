import { reminderEvidenceCopy } from "../i18n/lanes/notification-center";
import type { Client } from "pg";

/** Only provider acceptance is sent. Contact availability and pending state
 * are separate so an opt-out, failure or unconfirmed attempt is not "unbound". */
export type B136RentStatusEvidence = {
  line_sent: boolean;
  email_sent: boolean;
  line_bound: boolean;
  email_present: boolean;
  pending: boolean;
};
type B136RentDatedEvidence = B136RentStatusEvidence & {
  outcome: "sent" | "no_channel" | "suppressed_preference" | "pending" | "not_sent";
  accepted_at: Date | null;
  scheduled_at: Date;
  scheduled_date: string;
};

export function b136RentStatus(evidence: B136RentStatusEvidence | null | undefined, outcome?: B136RentDatedEvidence["outcome"]) {
  if (!evidence) return null;
  const channels = [...(evidence.line_sent ? ["LINE"] : []), ...(evidence.email_sent ? ["Email"] : [])];
  const status = outcome ?? (channels.length ? "sent"
    : !evidence.line_bound && !evidence.email_present ? "no_channel"
    : evidence.pending ? "pending" : "not_sent");
  if (status === "sent") return { status, channels, label: `已發送提醒（${channels.join("、")}）` };
  if (status === "no_channel") return {
    status, channels, label: "無法發送提醒：租客未綁定 LINE，也沒有 Email。",
  };
  if (status === "suppressed_preference") return { status, channels, label: reminderEvidenceCopy["zh-TW"].suppressed_preference };
  return { status, channels, label: "" };
}

/** The caller owns an authorized manager invoice transaction with a pinned org.
 * The versioned SQL read returns evidence for exactly that invoice/contact/kind. */
export async function readB136RentStatusOn(c: Pick<Client,"query">, orgId: string, invoiceId: string, contactId: string, kind: "rent_due" | "rent_overdue") {
  const result = await c.query<B136RentDatedEvidence>(
    `SELECT line_sent,email_sent,line_bound,email_present,pending,outcome,accepted_at,scheduled_at,
       scheduled_date::text AS scheduled_date FROM app.b136_status($1,$2,$3,$4,2)`,
    [orgId, invoiceId, contactId, kind],
  );
  const evidence = result.rows[0];
  if (!evidence) return null;
  const display = b136RentStatus(evidence, evidence.outcome);
  if (!display) return null;
  return {
    ...display,
    acceptedAt: evidence.accepted_at,
    scheduledAt: evidence.scheduled_at,
    scheduledDate: evidence.scheduled_date,
  };
}
