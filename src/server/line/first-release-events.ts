import type { Client } from "pg";

/** F14 (Round 53 AC14), RD-08 and PLT-55-AC1. Exact kind AND recipient persona.
 * A new producer or copy key does not extend the first-release scope. */
export const FIRST_RELEASE_LINE_EVENTS = Object.freeze({
  rent_due: "tenant", // B-037 TEN-09 / PLT-05, B-136 G4
  rent_overdue: "tenant", // B-037 TEN-09 / PLT-05, B-136 G4
  payment_confirmed: "tenant", // B-037, PLT-55-AC1 / TEN-53, RD-08 #461
  payment_rejected: "tenant", // B-037, PLT-55-AC1 / TEN-53, RD-08 #461
  ticket_status: "tenant", // B-038 TEN-09 / PLT-05, RD-08
  visit_proposed: "tenant", // PLT-55-AC1 / TEN-56-AC8
  visit_agreed_in_slots: "tenant", // PLT-55-AC1 / TEN-56-AC8
  visit_agreed: "tenant", // PLT-55-AC1 / TEN-56-AC8
  dispatch_assigned: "vendor", // B-039 VEN-10 / PLT-05, PLT-55-AC1
  dispatch_rescheduled: "vendor", // B-039 VEN-10 / PLT-05, RD-08
  dispatch_cancelled: "vendor", // B-039 VEN-10 / PLT-05, RD-08
  vendor_time_confirmed: "vendor", // B-120 PLT-55-AC1 / VEN-30
  vendor_acceptance_recorded: "vendor", // B-120 PLT-55-AC1 / MGT-152-AC4
  vendor_case_reopened: "vendor", // B-120 PLT-55-AC1 / VEN-29-AC5
} as const);

/** Provisional RD-08 #458/#461, MGT-120-AC9 identifiers; disabled until
 * the canonical producer and reminder schedule are confirmed. Never sent to SQL. */
export const DISABLED_FIRST_RELEASE_LINE_EVENTS = Object.freeze({
  owner_receipt_confirmation_requested: "owner",
  owner_receipt_confirmation_reminder: "owner",
} as const);

export const FIRST_RELEASE_LINE_DENIED = "first_release_event_denied";

export function isFirstReleaseLineEvent(kind: unknown, persona: unknown): boolean {
  return typeof kind === "string" && typeof persona === "string" && Object.prototype.hasOwnProperty.call(FIRST_RELEASE_LINE_EVENTS, kind)
    && FIRST_RELEASE_LINE_EVENTS[kind as keyof typeof FIRST_RELEASE_LINE_EVENTS] === persona;
}

/** Commit a terminal decision in the owning outbox. The SQL gateway verifies scope,
 * retains any prior provider evidence, and deduplicates the suppression on replay. */
export async function suppressFirstReleaseLineClaim(client: Pick<Client, "query">, orgId: string, claimId: string,
  notificationId: string | null = null): Promise<void> {
  await client.query("SELECT app.f14_suppress_line_claim($1,$2,$3)", [orgId, claimId, notificationId]);
}

/** Legacy SQL claim/expiry calls use the same mapping in their transaction.
 * Without a bound policy, the legacy candidate selection fails closed. */
export async function bindFirstReleaseLinePolicy(client: Pick<Client, "query">): Promise<void> {
  await client.query("SELECT set_config('app.f14_line_events',$1,true)", [JSON.stringify(FIRST_RELEASE_LINE_EVENTS)]);
}

/** B-033 expiry may enqueue Email before another source worker sees the row. */
export async function suppressFirstReleaseLineExpiry(client: Pick<Client, "query">, orgId: string): Promise<void> {
  await client.query("SELECT app.f14_suppress_expiring_pushes($1,$2::jsonb)", [orgId, JSON.stringify(FIRST_RELEASE_LINE_EVENTS)]);
}
