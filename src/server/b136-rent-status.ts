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
export function b136RentStatus(evidence: B136RentStatusEvidence | null | undefined) {
  if (!evidence) return null;
  const channels = [...(evidence.line_sent ? ["LINE"] : []), ...(evidence.email_sent ? ["Email"] : [])];
  if (channels.length) return { status: "sent" as const, channels, label: `已發送提醒（${channels.join("、")}）` };
  if (!evidence.line_bound && !evidence.email_present) return {
    status: "no_channel" as const, channels, label: "無法發送提醒：租客未綁定 LINE，也沒有 Email。",
  };
  return { status: evidence.pending ? "pending" as const : "not_sent" as const, channels, label: "" };
}

/** The caller owns an authorized manager invoice transaction with a pinned org.
 * The SQL discloses only these five facts for exactly that invoice/contact/kind. */
export async function readB136RentStatusOn(c: Pick<Client,"query">, orgId: string, invoiceId: string, contactId: string, kind: "rent_due" | "rent_overdue") {
  const result = await c.query<B136RentStatusEvidence>("SELECT * FROM app.b136_status($1,$2,$3,$4)", [orgId, invoiceId, contactId, kind]);
  return b136RentStatus(result.rows[0]);
}
