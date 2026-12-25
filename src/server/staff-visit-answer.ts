import { AGREEMENT_REFUSALS, BUSY_CODES, sqlState, type AgreementRefusal } from "./b095-vendor-visit";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { canonicalSlots, type SlotKind } from "./b088-visit-rules";
import { STAFF_ANSWER_SQL, staffAnswerRole, tenantVisitEnabledForOrg, writeResult, type VisitWriteResult } from "./b088-visit";
import { brandV2Enabled } from "./brand-v2";
import { brandV3EnabledForOrg } from "./brand-v3";
import { svc } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * MGT-205-AC1 to AC5 and AC8: staff write down when the tenant is home, on the new-repair form and on the repair page. The
 * service-only gateways (supabase/migrations/20261231235620_one_visit_answer.sql, 20261231235685_visit_after_leaving.sql) repeat the admission, both
 * flags and every rule; this module shapes input and maps results. 授權進入 is never one of the inputs (AC7).
 */

export type RepairTenant = { contactId: string; name: string };
/** recorded: the answer that counts, when the company wrote it down. */
export type StaffAnswer = {
  leaseId: string; canRecord: boolean; tenants: RepairTenant[];
  /** The contactIds of the tenants who have an account. */
  joined: string[];
  /** The repair belongs to somebody who has moved out: `tenants` can be asked, but they don't see it (AC12). */
  tenantLeft: boolean;
  /** No answer counts and no visit is ahead: somebody has to answer. */
  waits: boolean;
  /** The same, after a reopen (AC8). */
  reopened: boolean;
  /** The repair's latest reopen, or null; the form sends it back and the database refuses another one. */
  reopenId: string | null;
  /** name: the tenant staff spoke with (AC12). */
  recorded: { slots: SlotKind[]; at: string; by: string | null; name: string } | null;
  /** That tenant isn't the one the repair belongs to: they can't open it and get no notice (AC8). */
  recordedForOther: boolean;
  /** 授權進入 was taken back, and nobody has answered since. */
  withdrawn: { at: string; name: string } | null;
  /** The visit ahead was agreed by somebody who has moved out; livedIn: a tenant lives there now. */
  agreedByLeft: { name: string; livedIn: boolean } | null;
  /** The visit ahead was agreed when nobody who had answered lived there any more; livedIn as above. canRecord: staff may write
   * down what the tenant who lives there says together with the time (recordStaffAgreement), never the answer alone. refusal: why
   * no time can be agreed now, or null. */
  agreedByNobody: { livedIn: boolean; canRecord: boolean; refusal: AgreementRefusal | null } | null;
};
export type StaffAnswerInput = { ticketId: string; requestId: string; contactId: string | null; reopenId: string | null; slots: SlotKind[] };
export type StaffAnswerResult = VisitWriteResult | "busy";
const malformed = (): never => { throw new Error("Malformed visit answer read"); };
const object = (raw: unknown): Record<string, unknown> =>
  (raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : malformed());
const only = (row: Record<string, unknown>, keys: string) => Object.keys(row).sort().join() === keys || malformed();
const slotsOf = (raw: unknown): SlotKind[] => {
  const slots = Array.isArray(raw) ? canonicalSlots(raw) : null;
  return slots?.length ? slots : malformed();
};
const when = (raw: unknown) => (typeof raw === "string" && !Number.isNaN(Date.parse(raw)) ? raw : malformed());
const named = (raw: unknown) => (typeof raw === "string" ? raw : malformed());
const person = (raw: unknown): RepairTenant => {
  const t = object(raw);
  only(t, "contactId,name");
  return typeof t.contactId === "string" && isUuid(t.contactId) && typeof t.name === "string" ? { contactId: t.contactId, name: t.name } : malformed();
};

/** Strict decode of app.b088_staff_answer_read; anything else is a read failure, never a guess. */
export function parseStaffAnswer(raw: unknown): StaffAnswer {
  const row = object(raw);
  only(row, "agreedByLeft,agreedByNobody,canRecord,joined,leaseId,recorded,recordedForOther,reopenId,reopened,tenantLeft,tenants,waits,withdrawn");
  if (typeof row.canRecord !== "boolean" || typeof row.reopened !== "boolean" || typeof row.waits !== "boolean" || typeof row.recordedForOther !== "boolean" || typeof row.tenantLeft !== "boolean" || typeof row.leaseId !== "string" || !isUuid(row.leaseId) || !Array.isArray(row.tenants)) return malformed();
  const reopenId = row.reopenId === null || (typeof row.reopenId === "string" && isUuid(row.reopenId)) ? row.reopenId : malformed();
  const tenants = row.tenants.map(person);
  const joined = Array.isArray(row.joined) ? row.joined.map(id => (tenants.some(t => t.contactId === id) ? id as string : malformed())) : malformed();
  const recorded = row.recorded === null ? null : object(row.recorded), withdrawn = row.withdrawn === null ? null : object(row.withdrawn);
  const left = row.agreedByLeft === null ? null : object(row.agreedByLeft), nobody = row.agreedByNobody === null ? null : object(row.agreedByNobody);
  if (recorded) only(recorded, "at,by,name,slots");
  if (withdrawn) only(withdrawn, "at,name");
  if (left) only(left, "livedIn,name");
  if (nobody) only(nobody, "canRecord,livedIn,refusal");
  return { leaseId: row.leaseId, canRecord: row.canRecord, waits: row.waits, reopened: row.reopened, reopenId, tenants, joined, tenantLeft: row.tenantLeft, recordedForOther: row.recordedForOther,
    recorded: recorded && { slots: slotsOf(recorded.slots), at: when(recorded.at), by: recorded.by === null ? null : named(recorded.by), name: named(recorded.name) },
    withdrawn: withdrawn && { at: when(withdrawn.at), name: named(withdrawn.name) },
    agreedByLeft: left && { name: named(left.name), livedIn: typeof left.livedIn === "boolean" ? left.livedIn : malformed() },
    agreedByNobody: nobody && { livedIn: typeof nobody.livedIn === "boolean" ? nobody.livedIn : malformed(), canRecord: typeof nobody.canRecord === "boolean" ? nobody.canRecord : malformed(),
      refusal: nobody.refusal === null ? null : AGREEMENT_REFUSALS.find(r => r === nobody.refusal) ?? malformed() } };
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
      (await client.query<{ r: unknown }>("SELECT app.b088_staff_answer_read($1,$2,$3,$4,$5,$6::uuid) AS r", [...context(session), ticketId])).rows[0]?.r ?? null));
  } catch (error) {
    if (sqlState(error) === "42501") throw new FlowError("errors.forbidden");
    throw error;
  }
  return raw === null ? null : parseStaffAnswer(raw);
}

/** 「記下租客的回覆」 on the repair page. Throws FlowError("errors.forbidden") when not admitted (nothing written). */
export async function recordStaffAnswer(session: Session, input: StaffAnswerInput): Promise<StaffAnswerResult> {
  session = await guardEffectiveSession(session, "tickets.update");
  admitted(session, input.ticketId, input.requestId, input.contactId, input.reopenId);
  if (!input.slots.length) return "rejected_invalid";
  try {
    return await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      writeResult((await client.query<{ r: { status?: unknown } }>(STAFF_ANSWER_SQL, [...context(session), input.ticketId, input.requestId, input.contactId, input.reopenId, input.slots])).rows[0]?.r)));
  } catch (error) {
    const code = sqlState(error);
    if (code === "42501") throw new FlowError("errors.forbidden");
    if (code && BUSY_CODES.has(code)) return "busy";
    throw error;
  }
}

/** The new-repair form: whom staff can ask, by lease, main tenant first. A lease whose tenants all left isn't in it. */
export async function leaseTenants(session: Session): Promise<Record<string, RepairTenant[]>> {
  session = await guardEffectiveSession(session, "tickets.update");
  admitted(session);
  let raw: unknown;
  try {
    raw = await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      (await client.query<{ r: unknown }>("SELECT app.b088_lease_tenants($1,$2,$3,$4,$5) AS r", context(session))).rows[0]?.r ?? null));
  } catch (error) {
    if (sqlState(error) === "42501") throw new FlowError("errors.forbidden");
    throw error;
  }
  return raw === null ? {} : Object.fromEntries(Object.entries(object(raw)).map(([lease, people]) => {
    if (!isUuid(lease) || !Array.isArray(people)) return malformed();
    return [lease, people.map(person)];
  }));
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
