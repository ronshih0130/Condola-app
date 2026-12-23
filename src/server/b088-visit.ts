import type { Client } from "pg";
import { assertCustomAuthorityOn, guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV2Enabled } from "./brand-v2";
import { svc } from "./db";
import { FlowError } from "./errors";
import { isUuid } from "./repair-rules";
import { parseTenantVisits, type SlotKind, type TenantVisit, type VisitInput } from "./b088-visit-rules";
import type { Session } from "./types";

/**
 * B-088 TEN-VISIT: the server side of the tenant visit choice, the 授權進入 withdrawal and the answer to a vendor time.
 * Every call goes through a service-only SECURITY DEFINER gateway (20261121150000_b088_ten_visit.sql) that repeats
 * the tenant admission (env tuple, live session, primary / co_tenant party, lease, ticket) and the gate (tenant_visit
 * item flag AND effective brand_v3); this module only shapes input and maps results.
 */

type Status = { status?: unknown };

/**
 * The item flag (CEO Q5 ruling, PR-008 pattern): organizations.feature_flags.tenant_visit AND platform_settings.tenant_visit
 * (enabled + allowlist), the same predicate the gateways check together with effective brand_v3. A failed read THROWS.
 */
export async function tenantVisitFlagOn(orgId: string): Promise<boolean> {
  if (!isUuid(orgId)) return false;
  return svc(null, async client => (await client.query<{ on: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='tenant_visit'
       WHERE o.id=$1 AND o.feature_flags->'tenant_visit'='true'::jsonb
         AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
         AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) AS on`, [orgId])).rows[0]?.on === true);
}

/** Pages, views and actions: fail closed (a lookup failure is OFF). Used together with brand_v3 (both must be ON). */
export async function tenantVisitEnabledForOrg(orgId: string | null | undefined,
  lookup: (orgId: string) => Promise<boolean> = tenantVisitFlagOn): Promise<boolean> {
  if (!orgId) return false;
  try {
    return (await lookup(orgId)) === true;
  } catch {
    return false;
  }
}
export type VisitWriteResult = "recorded" | "rejected_invalid" | "rejected_conflict" | "rejected_disabled";

function tenantOnly(session: Session) {
  if (session.kind !== "tenant" || session.needsSandbox || !isUuid(session.sessionId) || !isUuid(session.orgId ?? "")) {
    throw new FlowError("errors.notFound");
  }
}
function sqlState(error: unknown) {
  return (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
}
function context(session: Session) {
  return [session.orgId, session.liveOrgId ?? session.orgId, session.environment, session.sessionId, brandV2Enabled()];
}
function writeResult(row: Status | undefined): VisitWriteResult {
  const status = row?.status;
  if (status === "recorded" || status === "rejected_invalid" || status === "rejected_conflict" || status === "rejected_disabled") return status;
  throw new Error("Unexpected visit gateway result");
}

/**
 * TEN-56-AC1: the initial visit choice, inside createTicket's tenant transaction (same transaction as the ticket
 * insert). The gateway is service-only, so the role is switched to service_role for the one call and back to
 * authenticated (the pattern of requireEffectivePerm). Fail-closed: a result other than recorded throws before the
 * role is restored, and any failing statement (the call or the restore) propagates at once, so tx() rolls back the
 * ticket, its opening comment and the visit row; nothing else runs on this connection except the ROLLBACK.
 */
export async function recordInitialVisitOn(client: Pick<Client, "query">, session: Session, ticketId: string,
  visit: VisitInput & { requestId: string }): Promise<void> {
  tenantOnly(session);
  await assertCustomAuthorityOn(client, session, "tickets.update"); // B-017: staff-only check; a tenant passes unchanged
  if (!isUuid(ticketId) || !isUuid(visit.requestId)) throw new FlowError("errors.notFound");
  const role = (await client.query<{ role: string }>("SELECT current_user AS role")).rows[0]?.role;
  if (role !== "authenticated") throw new FlowError("errors.forbidden");
  await client.query("SET LOCAL ROLE service_role");
  const row = (await client.query<{ r: Status }>(
    "SELECT app.b088_record_visit($1::uuid,$2::uuid,$3::text,$4::uuid,$5::boolean,$6::uuid,$7::uuid,'reported',$8::text,$9::text[]) AS r",
    [...context(session), ticketId, visit.requestId, visit.choice, visit.slots])).rows[0]?.r;
  const result = writeResult(row);
  if (result === "rejected_invalid") throw new FlowError("errors.required");
  if (result === "rejected_disabled") throw new FlowError("errors.notFound");
  if (result !== "recorded") throw new FlowError("errors.generic");
  await client.query("SET LOCAL ROLE authenticated");
}

async function gateway(session: Session, sql: string, params: unknown[]): Promise<VisitWriteResult> {
  session = await guardEffectiveSession(session, "tickets.update");
  tenantOnly(session);
  try {
    return writeResult((await svc(session.userId, async client => (await client.query<{ r: Status }>(sql, params)).rows[0]?.r)));
  } catch (error) {
    if (sqlState(error) === "42501") throw new FlowError("errors.notFound");
    throw error;
  }
}

/** TEN-56-AC2 / AC9: 「確定取消授權」 — 授權進入 becomes 在家 with any non-empty set of the three kinds. */
export function withdrawEntry(session: Session, input: { ticketId: string; requestId: string; slots: SlotKind[] }) {
  if (!isUuid(input.ticketId) || !isUuid(input.requestId)) throw new FlowError("errors.notFound");
  return gateway(session,
    "SELECT app.b088_record_visit($1::uuid,$2::uuid,$3::text,$4::uuid,$5::boolean,$6::uuid,$7::uuid,'authorisation_withdrawn','home',$8::text[]) AS r",
    [...context(session), input.ticketId, input.requestId, input.slots]);
}

/** TEN-56-AC12: after a reopen, 在家 with any non-empty set of the three kinds; one answer for each reopen. */
export function chooseVisitAgain(session: Session, input: { ticketId: string; requestId: string; slots: SlotKind[] }) {
  if (!isUuid(input.ticketId) || !isUuid(input.requestId)) throw new FlowError("errors.notFound");
  return gateway(session,
    "SELECT app.b088_record_visit($1::uuid,$2::uuid,$3::text,$4::uuid,$5::boolean,$6::uuid,$7::uuid,'reopened','home',$8::text[]) AS r",
    [...context(session), input.ticketId, input.requestId, input.slots]);
}

/** TEN-56-AC3 / AC9: 「可以」 (accepted, no slots) or 「換個時間」 (change_requested, slot kinds only). */
export function respondTime(session: Session, input: {
  ticketId: string; requestId: string; appointmentId: string; response: "accepted" | "change_requested"; slots: SlotKind[];
}) {
  if (!isUuid(input.ticketId) || !isUuid(input.requestId) || !isUuid(input.appointmentId)) throw new FlowError("errors.notFound");
  if (input.response === "accepted" ? input.slots.length !== 0 : input.slots.length === 0) return Promise.resolve<VisitWriteResult>("rejected_invalid");
  return gateway(session,
    "SELECT app.b088_respond_time($1::uuid,$2::uuid,$3::text,$4::uuid,$5::boolean,$6::uuid,$7::uuid,$8::uuid,$9::text,$10::text[]) AS r",
    [...context(session), input.ticketId, input.requestId, input.appointmentId, input.response, input.slots]);
}

/** Up to 20 of the lease's repairs: visit choice and time state only. Not admitted → throws (the page shows G-ERR). */
export async function tenantVisits(session: Session, leaseId: string, ticketIds: string[]): Promise<TenantVisit[]> {
  const ids = ticketIds.filter(isUuid);
  if (!isUuid(leaseId) || ids.length === 0) return [];
  tenantOnly(session);
  if (ids.length > 20) throw new Error("Too many repairs");
  session = await guardEffectiveSession(session, "tickets.update");
  const value = await svc(session.userId, async client => (await client.query<{ r: unknown }>(
    "SELECT app.b088_tenant_visits($1::uuid,$2::uuid,$3::text,$4::uuid,$5::boolean,$6::uuid,$7::uuid[]) AS r",
    [...context(session), leaseId, ids])).rows[0]?.r, { readOnly: true });
  return parseTenantVisits(value ?? null);
}
