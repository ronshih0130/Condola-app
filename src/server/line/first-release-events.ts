import type { Client } from "pg";

/** F14 (Round 53 AC14), RD-08 and PLT-55-AC1. Exact kind AND recipient persona.
 * A new producer or copy key does not extend the first-release scope. */
export const SHARED_FIRST_RELEASE_LINE_EVENTS = Object.freeze({
  rent_due: "tenant", // B-037 TEN-09 / PLT-05, B-136 G4
  rent_overdue: "tenant", // B-037 TEN-09 / PLT-05, B-136 G4
  payment_confirmed: "tenant", // B-037, PLT-55-AC1 / TEN-53, RD-08 #461
  payment_rejected: "tenant", // B-037, PLT-55-AC1 / TEN-53, RD-08 #461
  visit_proposed: "tenant", // PLT-55-AC1 / TEN-56-AC8
  visit_agreed_in_slots: "tenant", // PLT-55-AC1 / TEN-56-AC8, the vendor picked a time inside the offered hours
  visit_agreed: "tenant", // PLT-55-AC1 / TEN-56-AC8, staff recorded a time agreed by phone
  dispatch_assigned: "vendor", // B-039 VEN-10 / PLT-05, PLT-55-AC1
  dispatch_rescheduled: "vendor", // B-039 VEN-10 / PLT-05, RD-08
  dispatch_cancelled: "vendor", // B-039 VEN-10 / PLT-05, RD-08
  vendor_time_confirmed: "vendor", // B-120 PLT-55-AC1 / VEN-30
  vendor_acceptance_recorded: "vendor", // B-120 PLT-55-AC1 / MGT-152-AC4
  vendor_case_reopened: "vendor", // B-120 PLT-55-AC1 / VEN-29-AC5
} as const);

/** What the SQL gateways keep working on: every event above, and the legacy repair progress (B-038 `ticket_status`).
 * LINE never sends that one, but its Email is still queued whenever the LINE message doesn't go out. */
export const LINE_OR_EMAIL_EVENTS = Object.freeze({ ...SHARED_FIRST_RELEASE_LINE_EVENTS, ticket_status: "tenant" } as const);
export function isLineOrEmailEvent(kind: unknown, persona: unknown): boolean {
  return (kind === "ticket_status" && persona === "tenant") || isFirstReleaseLineEvent(kind, persona);
}

/** Only the dedicated OPR lane may use this extended policy. */
export const OPR_FIRST_RELEASE_LINE_EVENTS = Object.freeze({
  ...SHARED_FIRST_RELEASE_LINE_EVENTS,
  owner_receipt_confirmation_requested: "owner", // gap2 OPR-AC1 / RD-08 #458/#461
  owner_receipt_confirmation_reminder: "owner", // gap2 OPR-AC2 / RD-08 #461
} as const);

/** Disabled provisional identifiers, if any. Never sent to SQL. */
export const DISABLED_FIRST_RELEASE_LINE_EVENTS = Object.freeze({} as const);

export const FIRST_RELEASE_LINE_DENIED = "first_release_event_denied";

/** Shared admission is the default; OPR explicitly opts into its owner events. */
export function isFirstReleaseLineEvent(kind: unknown, persona: unknown, lane: "shared" | "opr" = "shared"): boolean {
  const allowed: Readonly<Record<string, string>> = lane === "opr" ? OPR_FIRST_RELEASE_LINE_EVENTS : SHARED_FIRST_RELEASE_LINE_EVENTS;
  return typeof kind === "string" && typeof persona === "string" && Object.hasOwn(allowed, kind)
    && allowed[kind] === persona;
}

/** Commit a terminal decision in the owning outbox. The SQL gateway verifies scope,
 * retains any prior provider evidence, and deduplicates the suppression on replay. */
export async function suppressFirstReleaseLineClaim(client: Pick<Client, "query">, orgId: string, claimId: string,
  notificationId: string | null = null): Promise<void> {
  await client.query("SELECT app.f14_suppress_line_claim($1,$2,$3)", [orgId, claimId, notificationId]);
}

/** Shared SQL claim, expiry and Email scope calls use this mapping in their transaction.
 * Without a bound policy, the legacy candidate selection fails closed. */
export async function bindFirstReleaseLinePolicy(client: Pick<Client, "query">): Promise<void> {
  await client.query("SELECT set_config('app.f14_line_events',$1,true)", [JSON.stringify(LINE_OR_EMAIL_EVENTS)]);
}

/** B-033 expiry may enqueue Email before another source worker sees the row. */
export async function suppressFirstReleaseLineExpiry(client: Pick<Client, "query">, orgId: string): Promise<void> {
  await client.query("SELECT app.f14_suppress_expiring_pushes($1,$2::jsonb)", [orgId, JSON.stringify(LINE_OR_EMAIL_EVENTS)]);
}
