import { isFutureVisit } from "../lib/b095-visit-time";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { canonicalSlots } from "./b088-visit-rules";
import { brandV2Enabled } from "./brand-v2";
import { svc } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { scheduleLineSend } from "./line/send-now";
import type { Session } from "./types";
import { hashVendorToken, vendorTokenAcceptable } from "./vendor-repair-rules";

/**
 * B-095 VEN-VISIT S1 (back end only; VEN-27-AC1…AC4 / AC6 data, MGT-146-AC1 / AC2 / AC4). The vendor's 「送出時間」, the
 * vendor's and staff's 「記下電話約好的時間」, and the RV-TIME / RV-MGR reads, all through the service-only app.b095_*
 * gateways (supabase/migrations/20261123120000_b095_ven_visit.sql) behind vendor_job_v3 AND tenant_visit. This module
 * also enforces future-only proposals inside the service transaction, after the gateway decides replay.
 * Nothing here sends anything outside the app.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** NUL and the other C0 controls except newline, DEL, C1 controls and the line / paragraph separators. */
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
const SLOTS = ["weekday_day", "weekday_evening", "weekend"] as const;
export type SlotKind = (typeof SLOTS)[number];
export type VisitState = "none" | "question" | "agreed" | "informed" | "waiting";
const STATES: readonly VisitState[] = ["none", "question", "agreed", "informed", "waiting"];
export type VendorBlocker = "no_version" | "no_choice" | "authorised_entry";
export type StaffBlocker = VendorBlocker | "closed" | "work_not_allowed";
const STAFF_BLOCKERS: readonly StaffBlocker[] = ["no_version", "no_choice", "authorised_entry", "closed", "work_not_allowed"];
const VENDOR_BLOCKERS: readonly VendorBlocker[] = ["no_version", "no_choice", "authorised_entry"];

/** RV-TIME data. Never the tenant's phone, name or contact (that is app.b098_vendor_tenant_phone only). */
export type VendorVisit = {
  choice: "home" | "authorised_entry" | null; slots: SlotKind[]; state: VisitState; start: string | null;
  phoneAgreed: boolean; timezone: string; blocker: VendorBlocker | null;
  /** True only when the separately reviewed V3 slot-agreement schema exists. */
  autoAgreementSupported?: true;
  proposalReason?: string | null;
  priorStart?: string | null;
  autoSlot?: SlotKind | null;
  /** The repair's latest reopen; the phone record sends it back. */
  reopenId?: string;
};
/** RV-MGR data. */
export type StaffVisit = {
  choice: "home" | "authorised_entry" | null; slots: SlotKind[] | null; chosenAt: string | null; chosenBy: string | null;
  currentSlots: SlotKind[]; state: VisitState; start: string | null; proposedAt: string | null; phoneAgreed: boolean;
  recordedBy: "vendor" | "staff" | null; recordedByName: string | null; recordedAt: string | null; timezone: string;
  blocker: StaffBlocker | null;
  proposalReason?: string | null;
  priorStart?: string | null;
  autoSlot?: SlotKind | null;
  /** The repair's latest reopen; the phone record sends it back. */
  reopenId?: string;
  /** Why no time can be agreed by phone with the vendor now, when the tenant's side allows one; left out when nothing stops it, and
   * on a database without app.b088_staff_agreement_refusal. */
  refusal?: AgreementRefusal;
};

export const VENDOR_VISIT_KEYS = ["blocker", "choice", "phoneAgreed", "slots", "start", "state", "timezone"] as const;
export const VENDOR_VISIT_EXTENDED_KEYS = [...VENDOR_VISIT_KEYS,"proposalReason","priorStart","autoSlot"] as const;
const STAFF_VISIT_KEYS = ["blocker", "chosenAt", "chosenBy", "choice", "currentSlots", "phoneAgreed", "proposedAt", "recordedAt",
  "recordedBy", "recordedByName", "slots", "start", "state", "timezone"];

const malformed = (): never => { throw new Error("Malformed visit read"); };
const time = (value: unknown): string | null => {
  if (value === null) return null;
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : malformed();
};
const text = (value: unknown): string | null => (value === null ? null : typeof value === "string" ? value : malformed());
const slotList = (value: unknown): SlotKind[] => {
  if (!Array.isArray(value) || !value.every(v => (SLOTS as readonly unknown[]).includes(v))) return malformed();
  const kinds = SLOTS.filter(kind => value.includes(kind));
  return kinds.join() === value.join() ? kinds : malformed();
};
const choiceOf = (value: unknown) => (value === null || value === "home" || value === "authorised_entry" ? value : malformed());
const sameKeys = (row: Record<string, unknown>, keys: readonly string[]) => Object.keys(row).sort().join() === [...keys].sort().join();
function details(row: Record<string, unknown>, state: VisitState, phoneAgreed: boolean, allowWaitingReason=false) {
  const proposalReason=text(row.proposalReason), priorStart=time(row.priorStart), autoSlot=row.autoSlot;
  if (proposalReason!==null && ((state!=="question" && !(allowWaitingReason&&state==="waiting")) || [...proposalReason].length>500 || CONTROL.test(proposalReason))) malformed();
  if ((state==="waiting")!==(priorStart!==null)) malformed();
  if (autoSlot!==null && (state!=="agreed" || phoneAgreed || !SLOTS.includes(autoSlot as SlotKind))) malformed();
  return {proposalReason,priorStart,autoSlot:autoSlot as SlotKind|null};
}
const object = (raw: unknown): Record<string, unknown> =>
  (raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : malformed());
const stateOf = (value: unknown) => (STATES.includes(value as VisitState) ? value as VisitState : malformed());
const startFits = (state: VisitState, start: string | null) =>
  ((state === "question" || state === "agreed" || state === "informed") === (start !== null)) || malformed();

/** Strict decode of app.b095_vendor_visit; any other key or value is a read failure (G-ERR, never a guess). */
export function parseVendorVisit(raw: unknown): VendorVisit {
  const row = object(raw);
  const extended=sameKeys(row,VENDOR_VISIT_EXTENDED_KEYS);
  if(!extended&&!sameKeys(row,VENDOR_VISIT_KEYS))malformed();
  const state = stateOf(row.state), start = time(row.start);
  startFits(state, start);
  if (typeof row.phoneAgreed !== "boolean" || (row.phoneAgreed && state !== "agreed")) malformed();
  if (typeof row.timezone !== "string" || !row.timezone) malformed();
  if (row.blocker !== null && !VENDOR_BLOCKERS.includes(row.blocker as VendorBlocker)) malformed();
  return { choice: choiceOf(row.choice), slots: slotList(row.slots), state, start, phoneAgreed: row.phoneAgreed as boolean,
    timezone: row.timezone as string, blocker: row.blocker as VendorBlocker | null,
    ...(extended?details(row,state,row.phoneAgreed as boolean):{}) };
}

/** Strict decode of app.b095_staff_visit. */
export function parseStaffVisit(raw: unknown): StaffVisit {
  const row = object(raw);
  const extended=sameKeys(row,[...STAFF_VISIT_KEYS,"proposalReason","priorStart","autoSlot"]);
  if(!extended&&!sameKeys(row,STAFF_VISIT_KEYS))malformed();
  const state = stateOf(row.state), start = time(row.start);
  startFits(state, start);
  const recordedBy = row.recordedBy;
  if (recordedBy !== null && recordedBy !== "vendor" && recordedBy !== "staff") malformed();
  if (typeof row.phoneAgreed !== "boolean" || row.phoneAgreed !== (recordedBy !== null) || (row.phoneAgreed && state !== "agreed")) malformed();
  if (typeof row.timezone !== "string" || !row.timezone) malformed();
  if (row.blocker !== null && !STAFF_BLOCKERS.includes(row.blocker as StaffBlocker)) malformed();
  return {
    choice: choiceOf(row.choice), slots: row.slots === null ? null : slotList(row.slots), chosenAt: time(row.chosenAt),
    chosenBy: text(row.chosenBy), currentSlots: slotList(row.currentSlots), state, start, proposedAt: time(row.proposedAt),
    phoneAgreed: row.phoneAgreed as boolean, recordedBy: recordedBy as StaffVisit["recordedBy"], recordedByName: text(row.recordedByName),
    recordedAt: time(row.recordedAt), timezone: row.timezone as string, blocker: row.blocker as StaffBlocker | null,
    ...(extended?details(row,state,row.phoneAgreed as boolean,true):{}),
  };
}

export type ProposeInput = { requestId: string; start: string; reason: string | null };
/** reopenId: the latest reopen when the form was opened; left out for a repair that was never reopened. */
export type PhoneInput = { requestId: string; start: string; reopenId?: string };
export type StaffPhoneInput = PhoneInput & { ticketId: string };
export type WriteResult = { status: "recorded"; appointmentId: string; replayed: boolean }
  | { status: "rejected_invalid" | "rejected_conflict" | "rejected_closed" | "rejected_state" | "busy" };
/** The tenant staff called and when that tenant is home, saved together with the time (MGT-205-AC8). */
export type StaffAgreementInput = StaffPhoneInput & { answer: { contactId: string; slots: SlotKind[] } };
/** Why no time can be agreed: the estimate (no_version, work_not_allowed) or the vendor. */
export const AGREEMENT_REFUSALS = ["no_version", "work_not_allowed", "link", "unshared", "undecided", "declined"] as const;
export type AgreementRefusal = (typeof AGREEMENT_REFUSALS)[number];
export type AgreementResult = WriteResult | { status: "rejected_state"; reason: AgreementRefusal };

/** ISO only: JS and Postgres must read the same instant (a form like "10:00 UTC-08:00" flips its sign in one of them). */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/i;
const instant = (value: unknown) => (typeof value === "string" && INSTANT.test(value) && !Number.isNaN(Date.parse(value))
  ? value : null);
const keysWithin = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(key => keys.includes(key));

/** Request shapes shared by the S2 / S4 routes and the tests; the gateways re-validate everything. */
export function parseProposeInput(value: unknown): ProposeInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!keysWithin(v, ["token", "requestId", "start", "reason"])) return null;
  const start = instant(v.start);
  if (typeof v.requestId !== "string" || !UUID.test(v.requestId) || !start) return null;
  if (v.reason != null && typeof v.reason !== "string") return null;
  const reason = typeof v.reason === "string" ? v.reason.replace(/\r\n?/g, "\n").trim() : "";
  // Code points, as SQL char_length counts them (Codex code r1 SHOULD).
  if ([...reason].length > 500 || CONTROL.test(reason)) return null;
  return { requestId: v.requestId, start, reason: reason || null };
}
export function parsePhoneInput(value: unknown): PhoneInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!keysWithin(v, ["token", "requestId", "start", "reopenId"])) return null;
  const start = instant(v.start);
  if (typeof v.requestId !== "string" || !UUID.test(v.requestId) || !start) return null;
  if (v.reopenId === undefined) return { requestId: v.requestId, start };
  return typeof v.reopenId === "string" && UUID.test(v.reopenId) ? { requestId: v.requestId, start, reopenId: v.reopenId } : null;
}
export function parseStaffPhoneInput(value: unknown): StaffPhoneInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!keysWithin(v, ["ticketId", "requestId", "start", "reopenId"]) || typeof v.ticketId !== "string" || !UUID.test(v.ticketId)) return null;
  const rest = parsePhoneInput({ requestId: v.requestId, start: v.start, reopenId: v.reopenId });
  return rest ? { ...rest, ticketId: v.ticketId } : null;
}

/** The public route wire shapes are deliberately separate from gateway inputs. */
function wireObject(value:unknown):Record<string,unknown>|null{
 return value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:null;
}
export function parseVendorProposeBody(value:unknown):{token:string;input:ProposeInput}|null{
 const v=wireObject(value);
 if(!v||!keysWithin(v,["token","requestId","start","reason"])||typeof v.token!=="string"||!vendorTokenAcceptable(v.token))return null;
 const input=parseProposeInput({requestId:v.requestId,start:v.start,reason:v.reason??null});
 return input?{token:v.token,input}:null;
}
export function parseVendorPhoneBody(value:unknown):{token:string;input:PhoneInput}|null{
 const v=wireObject(value);
 if(!v||!keysWithin(v,["token","requestId","start","reopenId","confirmed"])||v.confirmed!==true||typeof v.token!=="string"||!vendorTokenAcceptable(v.token))return null;
 const input=parsePhoneInput({requestId:v.requestId,start:v.start,reopenId:v.reopenId});
 return input?{token:v.token,input}:null;
}
export function parseStaffPhoneBody(value:unknown):StaffPhoneInput|StaffAgreementInput|null{
 const v=wireObject(value);
 if(!v||!keysWithin(v,["ticketId","requestId","start","reopenId","confirmed","answer"])||v.confirmed!==true)return null;
 const input=parseStaffPhoneInput({ticketId:v.ticketId,requestId:v.requestId,start:v.start,reopenId:v.reopenId});
 if(!input||v.answer===undefined)return input;
 const answer=wireObject(v.answer),slots=answer&&Array.isArray(answer.slots)?canonicalSlots(answer.slots):null;
 return answer&&keysWithin(answer,["contactId","slots"])&&typeof answer.contactId==="string"&&UUID.test(answer.contactId)&&slots?.length
  ?{...input,answer:{contactId:answer.contactId,slots}}:null;
}

export function sqlState(error: unknown): string | undefined {
  return (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
}
/** A bounded lock wait, a statement timeout or a deadlock victim: retry with the same request id. */
export const BUSY_CODES = new Set(["55P03", "57014", "40P01"]);
const INVALID_CODES = new Set(["22021", "22P05", "22007", "22008"]);

function writeResult(raw: unknown): WriteResult {
  const r = object(raw);
  if (r.status === "recorded") {
    if (typeof r.appointmentId !== "string" || !UUID.test(r.appointmentId) || typeof r.replayed !== "boolean") malformed();
    return { status: "recorded", appointmentId: r.appointmentId as string, replayed: r.replayed as boolean };
  }
  if (r.status === "rejected_invalid" || r.status === "rejected_conflict" || r.status === "rejected_closed" || r.status === "rejected_state") {
    return { status: r.status };
  }
  return malformed();
}
class ExpiredProposal extends FlowError {}

/** Maps the gateway outcome. `denied` is thrown for 42501 (not admitted, or the gate OFF): nothing was written. */
const gateway = (run: () => Promise<unknown>, denied: FlowError): Promise<WriteResult> => mapped(run, denied, writeResult);
async function mapped<T>(run: () => Promise<unknown>, denied: FlowError, read: (raw: unknown) => T): Promise<T | WriteResult> {
  try {
    return read(await run());
  } catch (error) {
    if (error instanceof ExpiredProposal) return { status: "rejected_invalid" };
    const code = sqlState(error);
    if (code === "42501") throw denied;
    if (code && INVALID_CODES.has(code)) return { status: "rejected_invalid" };
    if (code && BUSY_CODES.has(code)) return { status: "busy" };
    throw error;
  }
}

/** null: OFF, not admitted, not accepted, closed or work not allowed (the page 404s, as for an unknown link). */
export async function loadVendorVisit(token: string): Promise<VendorVisit | null> {
  if (!vendorTokenAcceptable(token)) return null;
  // The reopen is read first: a reopen in between leaves the older id with the newer state, and the record is refused.
  const row = await svc(null, async client => (await client.query<{ reopen: string | null; r: unknown; b118_installed: boolean }>(
    "SELECT app.b088_vendor_reopen($1)::text AS reopen, app.b095_vendor_visit($1,$2) AS r, to_regprocedure('app.b118_slot_match(uuid,uuid,timestamptz)') IS NOT NULL AS b118_installed",
    [hashVendorToken(token), brandV2Enabled()])).rows[0]);
  if (row?.r == null) return null;
  const parsed = { ...parseVendorVisit(row.r), ...(row.reopen ? { reopenId: row.reopen } : {}) };
  return row.b118_installed === true ? { ...parsed, autoAgreementSupported: true } : parsed;
}

/** MGT-205-AC3: whether the company wrote the tenant's times down. No name and nobody's id reaches the vendor. */
export async function loadVendorRecorded(token: string): Promise<boolean> {
  if (!vendorTokenAcceptable(token)) return false;
  return svc(null, async client => (await client.query<{ r: boolean }>("SELECT app.b088_vendor_recorded($1,$2) AS r",
    [hashVendorToken(token), brandV2Enabled()])).rows[0]?.r === true);
}

/** VEN-29-AC6: the case waits for the tenant's new answer after a reopen, so its page offers no time. */
export async function vendorVisitWaits(token: string): Promise<boolean> {
  if (!vendorTokenAcceptable(token)) return false;
  return svc(null, async client => (await client.query<{ waits: boolean }>(
    "SELECT app.b088_vendor_waits($1,$2) AS waits", [hashVendorToken(token), brandV2Enabled()])).rows[0]?.waits === true);
}

/** 送出時間 (VEN-27-AC2). Throws FlowError("errors.notFound") when the bearer is not admitted (nothing written). */
export async function proposeVendorVisit(token: string, input: ProposeInput): Promise<WriteResult> {
  if (!vendorTokenAcceptable(token)) throw new FlowError("errors.notFound");
  const saved = await gateway(() => svc(null, async client => {
    const result = writeResult((await client.query<{ r: unknown }>(
      "SELECT app.b095_vendor_propose($1,$2,$3::uuid,$4::timestamptz,$5) AS r",
      [hashVendorToken(token), brandV2Enabled(), input.requestId, input.start, input.reason])).rows[0]?.r);
    // Only the locked gateway can verify an exact replay. Throw inside svc so
    // any fresh expired appointment, receipt and handoffs roll back together.
    if (result.status === "recorded" && !result.replayed && !isFutureVisit(input.start, Date.now())) {
      throw new ExpiredProposal("errors.required");
    }
    return result;
  }), new FlowError("errors.notFound"));
  if (saved.status === "recorded") scheduleLineSend("visit", saved.appointmentId);
  return saved;
}

/** 記下電話約好的時間 by the vendor (VEN-27-AC3). */
export async function recordVendorPhone(token: string, input: PhoneInput): Promise<WriteResult> {
  if (!vendorTokenAcceptable(token)) throw new FlowError("errors.notFound");
  return gateway(() => svc(null, async client => (await client.query<{ r: unknown }>(
    "SELECT app.b088_vendor_phone($1,$2,$3::uuid,$4::timestamptz,$5::uuid) AS r",
    [hashVendorToken(token), brandV2Enabled(), input.requestId, input.start, input.reopenId ?? null])).rows[0]?.r), new FlowError("errors.notFound"));
}

function staffContext(session: Session) {
  requireOrgScope(session);
  if (session.kind !== "staff" || ![session.sessionId, session.liveOrgId].every(id => typeof id === "string" && UUID.test(id))) {
    throw new FlowError("errors.forbidden");
  }
  return [session.orgId, session.liveOrgId, session.environment, session.sessionId, brandV2Enabled()];
}

/** Asked only when the page would offer the phone form. Without an answer, also on a database that doesn't have the function yet,
 * the form stays and the save decides as before. svc notes a failed query. */
async function agreementRefusal(session: Session, context: unknown[], ticketId: string): Promise<AgreementRefusal | null> {
  try {
    const word = await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      (await client.query<{ r: string | null }>("SELECT app.b088_staff_agreement_refusal($1,$2,$3,$4,$5,$6::uuid) AS r", [...context, ticketId])).rows[0]?.r ?? null));
    return AGREEMENT_REFUSALS.find(reason => reason === word) ?? null;
  } catch { return null; }
}

/** RV-MGR read (MGT-146-AC1). null: OFF. Throws FlowError("errors.forbidden") without tickets.update or for another org. */
export async function loadStaffVisit(session: Session, ticketId: string): Promise<StaffVisit | null> {
  session = await guardEffectiveSession(session, "tickets.update");
  const context = staffContext(session);
  if (!UUID.test(ticketId)) throw new FlowError("errors.forbidden");
  let row: { reopen: string | null; r: unknown } | undefined;
  try {
    // The reopen first, as in loadVendorVisit; a refused read refuses both.
    row = await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      (await client.query<{ reopen: string | null; r: unknown }>(
        "SELECT app.b088_staff_reopen($1,$6::uuid)::text AS reopen, app.b095_staff_visit($1,$2,$3,$4,$5,$6::uuid) AS r", [...context, ticketId])).rows[0]));
  } catch (error) {
    if (sqlState(error) === "42501") throw new FlowError("errors.forbidden");
    throw error;
  }
  if (row?.r == null) return null;
  const visit = parseStaffVisit(row.r), refusal = visit.choice === "home" && visit.blocker === null ? await agreementRefusal(session, context, ticketId) : null;
  return { ...visit, ...(row.reopen ? { reopenId: row.reopen } : {}), ...(refusal ? { refusal } : {}) };
}

/** MGT-205-AC8: a reopened repair that waits for the tenant's new times, and the tenants who can choose them. */
export type StaffVisitAgain = { leaseId: string; tenants: { contactId: string; name: string }[] };
function parseVisitAgain(raw: unknown): StaffVisitAgain {
  const row = object(raw);
  if (!sameKeys(row, ["leaseId", "tenants"]) || typeof row.leaseId !== "string" || !UUID.test(row.leaseId) || !Array.isArray(row.tenants)) return malformed();
  return { leaseId: row.leaseId, tenants: row.tenants.map(value => {
    const t = object(value);
    if (!sameKeys(t, ["contactId", "name"]) || typeof t.contactId !== "string" || !UUID.test(t.contactId) || typeof t.name !== "string") return malformed();
    return { contactId: t.contactId, name: t.name };
  }) };
}
/** null: OFF, or it doesn't wait. No tenants: none of them can answer. Throws FlowError("errors.forbidden") as loadStaffVisit does. */
export async function loadStaffVisitAgain(session: Session, ticketId: string): Promise<StaffVisitAgain | null> {
  session = await guardEffectiveSession(session, "tickets.update");
  const context = staffContext(session);
  if (!UUID.test(ticketId)) throw new FlowError("errors.forbidden");
  try {
    const raw = await svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
      (await client.query<{ r: unknown }>("SELECT app.b088_staff_visit_again($1,$2,$3,$4,$5,$6::uuid) AS r", [...context, ticketId])).rows[0]?.r ?? null));
    return raw === null ? null : parseVisitAgain(raw);
  } catch (error) {
    if (sqlState(error) === "42501") throw new FlowError("errors.forbidden");
    throw error;
  }
}

/** 記下電話約好的時間 by staff (MGT-146-AC2 / AC4). Throws FlowError("errors.forbidden") when not admitted. */
export async function recordStaffPhone(session: Session, input: StaffPhoneInput): Promise<WriteResult> {
  session = await guardEffectiveSession(session, "tickets.update");
  const context = staffContext(session);
  if (!UUID.test(input.ticketId) || !UUID.test(input.requestId)) throw new FlowError("errors.forbidden");
  const saved = await gateway(() => svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
    (await client.query<{ r: unknown }>("SELECT app.b088_staff_phone($1,$2,$3,$4,$5,$6::uuid,$7::uuid,$8::timestamptz,$9::uuid) AS r",
      [...context, input.ticketId, input.requestId, input.start, input.reopenId ?? null])).rows[0]?.r)), new FlowError("errors.forbidden"));
  if (saved.status === "recorded") scheduleLineSend("visit", saved.appointmentId, session);
  return saved;
}

/**
 * 記下電話約好的時間 while a visit is ahead that nobody living there agreed to (MGT-205-AC8): the tenant's answer and the time, or
 * nothing. The gateway names why no time can be agreed; the visit stands until this is recorded.
 */
export async function recordStaffAgreement(session: Session, input: StaffAgreementInput): Promise<AgreementResult> {
  session = await guardEffectiveSession(session, "tickets.update");
  const context = staffContext(session);
  if (![input.ticketId, input.requestId, input.answer.contactId].every(id => UUID.test(id))) throw new FlowError("errors.forbidden");
  const saved = await mapped(() => svc(session.userId, client => withEffectiveAuthority(client, session, "tickets.update", async () =>
    (await client.query<{ r: unknown }>("SELECT app.b088_staff_agree($1,$2,$3,$4,$5,$6::uuid,$7::uuid,$8::uuid,$9::uuid,$10::text[],$11::timestamptz) AS r",
      [...context, input.ticketId, input.requestId, input.answer.contactId, input.reopenId ?? null, input.answer.slots, input.start])).rows[0]?.r)), new FlowError("errors.forbidden"),
  (raw): AgreementResult => {
    const result = writeResult(raw);
    if (result.status !== "rejected_state") return result;
    const reason = AGREEMENT_REFUSALS.find(r => r === object(raw).reason);
    return reason ? { status: "rejected_state", reason } : malformed();
  });
  if (saved.status === "recorded") scheduleLineSend("visit", saved.appointmentId, session);
  return saved;
}
