import { guardEffectiveSession } from "./b017-custom-role-governance";
import { svc } from "./db";
import { FlowError } from "./errors";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import { handoverMeta, handoverBytes, sealHandoverObject, readHandoverObject } from "./handover-storage";
import type { Session } from "./types";

type Deps = { transaction?: typeof svc; seal?: typeof sealHandoverObject; read?: typeof readHandoverObject; deadlineMs?: number };
type Target = { leaseId: string; settlementId: string; lineId: string };
type Meta = { path: string; mime: string; size: number; fileName: string; sha256: string | null };
const uuids = (...xs: unknown[]) => xs.every(x => typeof x === "string" && isUuid(x));
function scope(s: Session, staff = true) {
  if (!uuids(s.orgId, s.liveOrgId, s.sessionId, s.userId) || !["live", "sandbox"].includes(s.environment)) throw new FlowError("errors.forbidden");
  if (staff) { if (s.kind !== "staff") throw new FlowError("errors.forbidden"); assertPerm(s, "pay.record"); }
}
/** 1124b #320 「Split by duty」: evidence prepare/upload changes settlement terms, so it also needs leases.edit. Reads stay pay.record. */
async function termsScope(input: Session) {
  let session = await guardEffectiveSession(input, "pay.record");
  scope(session);
  session = await guardEffectiveSession(session, "leases.edit");
  assertPerm(session, "leases.edit");
  return session;
}
function target(t: Target) { if (!t || !uuids(t.leaseId, t.settlementId, t.lineId)) throw new FlowError("errors.required"); }
const pins = (s: Session) => [s.orgId, s.liveOrgId, s.environment, s.sessionId];
async function pin(c: Parameters<Parameters<typeof svc>[1]>[0], s: Session) {
  await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [s.orgId, s.environment]);
}
/** Strict private descriptor parser. A malformed DB answer must never select arbitrary storage. */
export function parseEvidenceObject(value: unknown, orgId: string): Meta | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.path !== "string" || !v.path.startsWith(`org/${orgId}/`) || !/^org\/[0-9a-f-]{36}\/(?:handover\/[0-9a-f-]{36}\/[0-9a-f-]{36}|settlements\/[0-9a-f-]{36}\/lines\/[0-9a-f-]{36}\/[0-9a-f-]{36})\/sealed$/.test(v.path)) return null;
  if (typeof v.fileName !== "string" || typeof v.mime !== "string" || typeof v.size !== "number") return null;
  try { handoverMeta(v.fileName, v.mime, v.size); } catch { return null; }
  if (v.sha256 !== null && (typeof v.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(v.sha256))) return null;
  return { path: v.path, mime: v.mime, size: v.size, fileName: v.fileName, sha256: v.sha256 as string | null };
}

/** MGT-107-AC7: reserve a line slot; no client upload URL or storage I/O. */
export async function prepareSettlementEvidenceUpload(input: Session, form: Target & { requestId: string; expectedRevision: string; fileName: string; mime: string; size: number }, deps: Deps = {}) {
  const session = await termsScope(input); target(form);
  if (!uuids(form.requestId) || !/^[1-9][0-9]{0,18}$/.test(form.expectedRevision)) throw new FlowError("errors.required");
  const meta = handoverMeta(form.fileName, form.mime, form.size);
  return (deps.transaction ?? svc)(session.userId, async c => {
    await pin(c, session);
    const v = (await c.query<{ result: Record<string, unknown> }>(`SELECT app.b011_prepare_evidence_upload($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9::uuid,$10::text,$11::text,$12::int) result`,
      [...pins(session), form.requestId, form.leaseId, form.settlementId, form.expectedRevision, form.lineId, meta.fileName, meta.mime, meta.size])).rows[0]?.result;
    if (v?.status === "prepared" && uuids(v.intentId) && typeof v.replayed === "boolean") return { status: "prepared" as const, intentId: v.intentId as string, replayed: v.replayed };
    if (["disabled", "invalid", "state", "conflict", "limit", "stale"].includes(String(v?.status))) return { status: v.status as string };
    throw new FlowError("errors.generic");
  });
}

export const SETTLEMENT_EVIDENCE_IO_DEADLINE_MS = 20_000;

/** MGT-107-AC7: two short transactions; no receiving or storage while holding locks. */
export async function uploadSettlementEvidenceBytes(input: Session, form: Target & { intentId: string }, receive: Uint8Array | ((signal: AbortSignal) => Promise<Uint8Array>), deps: Deps = {}) {
  const session = await termsScope(input); target(form);
  if (!uuids(form.intentId)) throw new FlowError("errors.required");
  const args = [...pins(session), form.leaseId, form.settlementId, form.lineId, form.intentId];
  const sql = "SELECT app.b011_evidence_bytes($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9::text) result";
  const authorize = (hash: string | null) => (deps.transaction ?? svc)(session.userId, async c => {
    await c.query("SET LOCAL statement_timeout = '5s'");
    await c.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
    await pin(c, session);
    return (await c.query<{ result: Record<string, unknown> }>(sql, [...args, hash])).rows[0]?.result;
  });
  const v = await authorize(null);
  if (v?.status === "disabled") return { status: "disabled" as const };
  const meta = parseEvidenceObject(v, session.orgId);
  const expected = `org/${session.orgId}/settlements/${form.settlementId}/lines/${form.lineId}/${form.intentId}/sealed`;
  if (v?.status !== "ready" || !meta || meta.path !== expected) throw new FlowError("errors.photoStorage");
  const controller = new AbortController();
  const deadlineMs = Math.max(1, Math.min(deps.deadlineMs ?? SETTLEMENT_EVIDENCE_IO_DEADLINE_MS, SETTLEMENT_EVIDENCE_IO_DEADLINE_MS));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new FlowError("errors.photoStorage")); }, deadlineMs);
  });
  let hash: string;
  try {
    hash = await Promise.race([deadline, (async () => {
      const bytes = typeof receive === "function" ? await receive(controller.signal) : receive;
      controller.signal.throwIfAborted();
      const hash = handoverBytes(bytes, meta.mime, meta.size);
      if (meta.sha256 !== null && meta.sha256 !== hash) throw new FlowError("errors.photoStorage");
      await (deps.seal ?? sealHandoverObject)(meta.path, bytes, meta.mime, hash, controller.signal);
      controller.signal.throwIfAborted();
      return hash;
    })()]);
  } finally { clearTimeout(timer); }
  // Never reached after timeout or a failed read-back. Rechecks session, version and line state.
  const final = await authorize(hash);
  const sealed = parseEvidenceObject(final, session.orgId);
  if (final?.status !== "ready" || !sealed || sealed.path !== meta.path || sealed.mime !== meta.mime
    || sealed.size !== meta.size || sealed.fileName !== meta.fileName || sealed.sha256 !== hash) throw new FlowError("errors.photoStorage");
  return { status: "uploaded" as const, intentId: form.intentId };
}

/** OWN-22 / TEN-48: stream only an authorized bound link, with a fresh read after storage I/O. */
export async function openSettlementEvidence(input: Session, form: Target & { versionNo: number; evidenceId: string }, deps: Deps = {}) {
  const session = await guardEffectiveSession(input, "pay.record");
  scope(session, false); target(form);
  if (!uuids(form.evidenceId) || !Number.isInteger(form.versionNo) || form.versionNo < 1) throw new FlowError("errors.required");
  const args = [...pins(session), session.kind, form.leaseId, form.settlementId, form.versionNo, form.lineId, form.evidenceId];
  const sql = "SELECT app.b011_evidence_read($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid,$7::uuid,$8::int,$9::uuid,$10::uuid) result";
  const authorize = () => (deps.transaction ?? svc)(session.userId, async c => {
    await c.query("SET LOCAL statement_timeout = '5s'");
    await c.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
    await pin(c, session);
    return (await c.query<{ result: unknown }>(sql, args)).rows[0]?.result;
  });
  const raw = await authorize();
  if (raw == null) return null;
  const meta = parseEvidenceObject(raw, session.orgId);
  if (!meta?.sha256) throw new FlowError("errors.photoStorage");
  const controller = new AbortController();
  const deadlineMs = Math.max(1, Math.min(deps.deadlineMs ?? SETTLEMENT_EVIDENCE_IO_DEADLINE_MS, SETTLEMENT_EVIDENCE_IO_DEADLINE_MS));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new FlowError("errors.photoStorage")); }, deadlineMs);
  });
  let bytes: Uint8Array;
  try {
    bytes = await Promise.race([deadline, (deps.read ?? readHandoverObject)(meta.path, controller.signal)]);
  } finally { clearTimeout(timer); }
  if (handoverBytes(bytes, meta.mime, meta.size) !== meta.sha256) throw new FlowError("errors.photoStorage");
  const final = parseEvidenceObject(await authorize(), session.orgId);
  if (!final || final.path !== meta.path || final.sha256 !== meta.sha256 || final.mime !== meta.mime
    || final.size !== meta.size || final.fileName !== meta.fileName) throw new FlowError("errors.forbidden");
  return { bytes, mime: meta.mime, fileName: meta.fileName };
}

/** MGT-131-AC6 / PR-091 a-prime: the DB's named authority check gates both picker and bind. */
export async function settlementHandoverEvidencePicker(input: Session, form: Target, deps: Deps = {}) {
  const session = await guardEffectiveSession(input, "pay.record");
  scope(session); target(form);
  return (deps.transaction ?? svc)(session.userId, async c => {
    await pin(c, session);
    const result = (await c.query<{ result: unknown }>("SELECT app.b011_handover_evidence_picker($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid) result", [...pins(session), form.leaseId, form.settlementId, form.lineId])).rows[0]?.result;
    if (result === null) return null;
    if (!Array.isArray(result)) throw new FlowError("errors.generic");
    return result.map((v: Record<string, unknown>) => {
      if (!v || !uuids(v.recordId, v.versionId, v.attachmentId) || typeof v.fileName !== "string" || typeof v.mime !== "string" || typeof v.size !== "number") throw new FlowError("errors.generic");
      const meta = handoverMeta(v.fileName, v.mime, v.size);
      return { recordId: v.recordId as string, versionId: v.versionId as string, attachmentId: v.attachmentId as string, ...meta };
    });
  });
}

/** Old snapshots normalize absent evidence to []; malformed source tuples fail closed. */
export function parseSettlementEvidenceList(value: unknown, staff = true): Record<string, unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) throw new FlowError("errors.generic");
  return value.map((v: Record<string, unknown>) => {
    if (!v || !uuids(v.evidenceId, v.assetId, v.originLineId) || (staff && !uuids(v.createdBy)) || typeof v.createdAt !== "string"
      || !Number.isFinite(Date.parse(v.createdAt)) || typeof v.fileName !== "string" || typeof v.mime !== "string" || typeof v.size !== "number") throw new FlowError("errors.generic");
    handoverMeta(v.fileName, v.mime, v.size);
    if (staff && (v.kind === "handover_attachment" ? !uuids(v.handoverRecordId, v.handoverVersionId, v.handoverAttachmentId)
      : v.kind !== "settlement_upload" || v.handoverRecordId !== null || v.handoverVersionId !== null || v.handoverAttachmentId !== null)) throw new FlowError("errors.generic");
    if (!["handover_attachment", "settlement_upload"].includes(String(v.kind))) throw new FlowError("errors.generic");
    return Object.fromEntries(["evidenceId", "assetId", "originLineId", "kind", "fileName", "mime", "size", "createdAt", ...(staff ? ["createdBy", "handoverRecordId", "handoverVersionId", "handoverAttachmentId"] : [])].map(k => [k, v[k]]));
  });
}
