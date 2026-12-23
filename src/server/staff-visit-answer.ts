import { BUSY_CODES, sqlState } from "./b095-vendor-visit";
import { guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { canonicalSlots, type SlotKind } from "./b088-visit-rules";
import { STAFF_ANSWER_SQL, staffAnswerRole, tenantVisitEnabledForOrg, writeResult, type VisitWriteResult } from "./b088-visit";
import { brandV2Enabled } from "./brand-v2";
import { brandV3EnabledForOrg } from "./brand-v3";
import { svc, tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * MGT-205-AC1 to AC5: staff write down when the tenant is home, on the new-repair form and on the repair page. The
 * service-only gateways (supabase/migrations/20261231235340_staff_records_visit_answer.sql) repeat the admission, both
 * flags and every rule; this module shapes input and maps results. 授權進入 is never one of the inputs (AC7).
 */

export type RepairTenant = { contactId: string; name: string };
/** recorded: the answer that counts, when the company wrote it down. */
export type StaffAnswer = {
  leaseId: string; canRecord: boolean; tenants: RepairTenant[];
  recorded: { slots: SlotKind[]; at: string; by: string | null } | null;
};
export type StaffAnswerInput = { ticketId: string; requestId: string; contactId: string | null; slots: SlotKind[] };
export type StaffAnswerResult = VisitWriteResult | "busy";
const malformed = (): never => { throw new Error("Malformed visit answer read"); };
const object = (raw: unknown): Record<string, unknown> =>
  (raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : malformed());
const only = (row: Record<string, unknown>, keys: string) => Object.keys(row).sort().join() === keys || malformed();
const slotsOf = (raw: unknown): SlotKind[] => {
  const slots = Array.isArray(raw) ? canonicalSlots(raw) : null;
  return slots?.length ? slots : malformed();
};

/** Strict decode of app.b088_staff_answer; anything else is a read failure, never a guess. */
export function parseStaffAnswer(raw: unknown): StaffAnswer {
  const row = object(raw);
  only(row, "canRecord,leaseId,recorded,tenants");
  if (typeof row.canRecord !== "boolean" || typeof row.leaseId !== "string" || !isUuid(row.leaseId) || !Array.isArray(row.tenants)) return malformed();
  const tenants = row.tenants.map(value => {
    const t = object(value);
    only(t, "contactId,name");
    return typeof t.contactId === "string" && isUuid(t.contactId) && typeof t.name === "string" ? { contactId: t.contactId, name: t.name } : malformed();
  });
  if (row.recorded === null) return { leaseId: row.leaseId, canRecord: row.canRecord, tenants, recorded: null };
  const recorded = object(row.recorded);
  only(recorded, "at,by,slots");
  if (typeof recorded.at !== "string" || Number.isNaN(Date.parse(recorded.at)) || (recorded.by !== null && typeof recorded.by !== "string")) return malformed();
  return { leaseId: row.leaseId, canRecord: row.canRecord, tenants, recorded: { slots: slotsOf(recorded.slots), at: recorded.at, by: recorded.by } };
}

function context(session: Session) {
  requireOrgScope(session);
  return [session.orgId, session.liveOrgId ?? session.orgId, session.environment, session.sessionId, brandV2Enabled()];
}
function admitted(session: Session, ...ids: (string | null)[]) {
  if (!staffAnswerRole(session) || !isUuid(session.sessionId) || !ids.every(id => id === null || isUuid(id))) throw new FlowError("errors.forbidden");
}

/** Whether the new-repair form asks the question. A failed lookup is OFF. */
export async function staffAnswerFormOn(session: Session): Promise<boolean> {
  return staffAnswerRole(session) && await brandV3EnabledForOrg(session.orgId) && await tenantVisitEnabledForOrg(session.orgId);
}

/** null: OFF, or a repair without a lease. Throws FlowError("errors.forbidden") when not admitted. */
export async function loadStaffAnswer(session: Session, ticketId: string): Promise<StaffAnswer | null> {
  session = await guardEffectiveSession(session, "tickets.update");
  admitted(session, ticketId);
  let raw: unknown;
  try {
    raw = await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      (await client.query<{ r: unknown }>("SELECT app.b088_staff_answer($1,$2,$3,$4,$5,$6::uuid) AS r", [...context(session), ticketId])).rows[0]?.r ?? null));
  } catch (error) {
    if (sqlState(error) === "42501") throw new FlowError("errors.forbidden");
    throw error;
  }
  return raw === null ? null : parseStaffAnswer(raw);
}

/** 「記下租客的回覆」 on the repair page. Throws FlowError("errors.forbidden") when not admitted (nothing written). */
export async function recordStaffAnswer(session: Session, input: StaffAnswerInput): Promise<StaffAnswerResult> {
  session = await guardEffectiveSession(session, "tickets.update");
  admitted(session, input.ticketId, input.requestId, input.contactId);
  if (!input.slots.length) return "rejected_invalid";
  try {
    return await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      writeResult((await client.query<{ r: { status?: unknown } }>(STAFF_ANSWER_SQL, [...context(session), input.ticketId, input.requestId, input.contactId, input.slots])).rows[0]?.r)));
  } catch (error) {
    const code = sqlState(error);
    if (code === "42501") throw new FlowError("errors.forbidden");
    if (code && BUSY_CODES.has(code)) return "busy";
    throw error;
  }
}

/** The tenants of every lease the form offers: main tenant first. Read as the viewer (RLS) in their organization. */
export async function leaseTenants(session: Session): Promise<Record<string, RepairTenant[]>> {
  session = await guardEffectiveSession(session, "tickets.update");
  const rows = await tx(session.userId, client => withEffectiveReadAuthority(client, session, "tickets.update", async () =>
    (await client.query<{ lease: string; id: string; name: string }>(
      `SELECT lp.lease_id::text AS lease, c.id::text AS id, c.display_name AS name
         FROM lease_parties lp JOIN contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
        WHERE lp.org_id = $1 AND lp.role IN ('primary', 'co_tenant') AND c.is_tenant AND c.archived_at IS NULL
        ORDER BY lp.lease_id, lp.role <> 'primary', lp.created_at, lp.id`, [session.orgId])).rows), requireOrgScope(session), { readOnly: true });
  const out: Record<string, RepairTenant[]> = {};
  for (const row of rows) (out[row.lease] ??= []).push({ contactId: row.id, name: row.name });
  return out;
}

/** What the new-repair form sends about the visit. "required": the question, a slot or the tenant is missing. */
export type RepairAnswerFields = { answer: string; slots: string[]; tenant: string };
export function staffAnswerFields(fields: RepairAnswerFields): { slots: SlotKind[] | null; contactId: string | null } | "required" | "invalid" {
  if (fields.tenant && !isUuid(fields.tenant)) return "invalid";
  const contactId = fields.tenant || null;
  if (fields.answer === "not_asked") return { slots: null, contactId };
  if (fields.answer !== "home") return fields.answer ? "invalid" : "required";
  const slots = canonicalSlots(fields.slots);
  return !slots ? "invalid" : slots.length ? { slots, contactId } : "required";
}
