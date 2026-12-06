import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { BUSY_CODES, sqlState } from "./b095-vendor-visit";
import { calendarDate } from "./b105-vendor-case";
import { brandV2Enabled } from "./brand-v2";
import { svc } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import type { Session } from "./types";

/**
 * B-119 slice B1 server adapter (MGT-152-AC4/AC5/AC6; CoS 12/05): 「師傅已接（代記錄）」. The SQL gateways decide
 * everything — the flag (vendor_proxy_acceptance on top of the B-105 gate), admission (native admin/manager AND the
 * effective tickets.update), the job's state, replay and the audit row. This module only shapes input and answers.
 * The operation time is the database clock; the client never sends one. Nothing here sends a message.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** NUL and the other C0 controls except newline, DEL, C1 controls and the line / paragraph separators. */
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
export const PROXY_SOURCES = ["phone", "line", "in_person", "other"] as const;
export type ProxySource = (typeof PROXY_SOURCES)[number];
const INVALID_CODES = new Set(["22021", "22P05", "22007", "22008", "22P02"]);

export type ProxyAcceptanceInput = {
  ticketId: string; jobId: string; requestId: string;
  source: ProxySource | null; agreedOn: string | null; note: string | null;
  /** B2: the verified upload intent of this request's optional screenshot (app.b119_evidence_prepare/bytes). */
  evidenceId?: string | null;
};
export type ProxyAcceptanceResult = { status: "recorded"; eventId: string; replayed: boolean }
  | { status: "rejected_invalid" | "rejected_conflict" | "rejected_state" | "rejected_closed" | "busy" };
export type ProxyAcceptanceContext = { eligible: false }
  | { eligible: true; jobId: string; vendorName: string; scheduledOn: string | null };

/** The request shape the B3 route accepts; the gateway re-validates everything. */
export function parseProxyAcceptanceInput(value: unknown): ProxyAcceptanceInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!Object.keys(v).every(key => ["ticketId", "jobId", "requestId", "source", "agreedOn", "note", "evidenceId"].includes(key))) return null;
  const { ticketId, jobId, requestId } = v;
  if (![ticketId, jobId, requestId].every(id => typeof id === "string" && UUID.test(id))) return null;
  const source = v.source ?? null, agreedOn = v.agreedOn ?? null, note = v.note ?? null;
  if (source !== null && !(PROXY_SOURCES as readonly unknown[]).includes(source)) return null;
  if (agreedOn !== null && !calendarDate(agreedOn)) return null;
  if (note !== null && (typeof note !== "string" || note.length > 500 || CONTROL.test(note))) return null;
  const evidenceId = v.evidenceId ?? null;
  if (evidenceId !== null && (typeof evidenceId !== "string" || !UUID.test(evidenceId))) return null;
  return { ticketId: ticketId as string, jobId: jobId as string, requestId: requestId as string,
    source: source as ProxySource | null, agreedOn: agreedOn as string | null, note: note === null || !note.trim() ? null : note,
    evidenceId: evidenceId as string | null };
}

function staffContext(session: Session) {
  requireOrgScope(session);
  if (session.kind !== "staff" || ![session.sessionId, session.liveOrgId].every(id => typeof id === "string" && UUID.test(id))) {
    throw new FlowError("errors.forbidden");
  }
  return [session.orgId, session.liveOrgId, session.environment, session.sessionId, brandV2Enabled()];
}

function result(raw: unknown): ProxyAcceptanceResult {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  if (r.status === "recorded" && typeof r.eventId === "string" && UUID.test(r.eventId) && typeof r.replayed === "boolean") {
    return { status: "recorded", eventId: r.eventId, replayed: r.replayed };
  }
  if (r.status === "rejected_invalid" || r.status === "rejected_conflict" || r.status === "rejected_state" || r.status === "rejected_closed") {
    return { status: r.status };
  }
  throw new Error("b119: malformed gateway answer");
}

/** Record 師傅已接 on the vendor's behalf. Throws FlowError("errors.forbidden") when OFF or not admitted. */
export async function recordProxyAcceptance(session: Session, input: ProxyAcceptanceInput): Promise<ProxyAcceptanceResult> {
  session = await guardEffectiveSession(session, "tickets.update");
  const context = staffContext(session);
  if (![input.ticketId, input.jobId, input.requestId].every(id => UUID.test(id))
    || (input.evidenceId != null && !UUID.test(input.evidenceId))) throw new FlowError("errors.forbidden");
  try {
    return result(await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      (await client.query<{ r: unknown }>(
        "SELECT app.b119_staff_record_acceptance($1,$2,$3,$4,$5,$6::uuid,$7::uuid,$8::uuid,$9,$10::date,$11,$12::uuid) AS r",
        [...context, input.ticketId, input.jobId, input.requestId, input.source, input.agreedOn, input.note, input.evidenceId ?? null])).rows[0]?.r)));
  } catch (error) {
    const code = sqlState(error);
    if (code === "42501") throw new FlowError("errors.forbidden");
    if (code && INVALID_CODES.has(code)) return { status: "rejected_invalid" };
    if (code && BUSY_CODES.has(code)) return { status: "busy" };
    throw error;
  }
}

/** Whether 「師傅已接（代記錄）」 is offered on this ticket now. null when OFF or not admitted (show nothing). */
export async function loadProxyAcceptanceContext(session: Session, ticketId: string): Promise<ProxyAcceptanceContext | null> {
  if (!UUID.test(ticketId)) return null;
  try {
    session = await guardEffectiveSession(session, "tickets.update");
    const context = staffContext(session);
    const raw = await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      (await client.query<{ r: unknown }>("SELECT app.b119_staff_acceptance_context($1,$2,$3,$4,$5,$6::uuid) AS r",
        [...context, ticketId])).rows[0]?.r));
    if (raw === null || raw === undefined) return null;
    const r = raw as Record<string, unknown>;
    if (r.eligible === false) return { eligible: false };
    if (r.eligible === true && typeof r.jobId === "string" && UUID.test(r.jobId) && typeof r.vendorName === "string"
      && (r.scheduledOn === null || (typeof r.scheduledOn === "string" && DATE.test(r.scheduledOn)))) {
      return { eligible: true, jobId: r.jobId, vendorName: r.vendorName, scheduledOn: r.scheduledOn as string | null };
    }
    throw new Error("b119: malformed context answer");
  } catch (error) {
    // A refused actor, or a busy session/membership row (Gemini MINOR 3): show nothing rather than fail the page.
    const code = sqlState(error);
    if (error instanceof FlowError || code === "42501" || (code && BUSY_CODES.has(code))) return null;
    throw error;
  }
}
