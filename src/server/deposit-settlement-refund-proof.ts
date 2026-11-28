import { guardEffectiveSession } from "./b017-custom-role-governance";
import { svc } from "./db";
import { FlowError } from "./errors";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import { handoverMeta, handoverBytes, sealHandoverObject, readHandoverObject } from "./handover-storage";
import type { Session } from "./types";

type Deps = { transaction?: typeof svc; seal?: typeof sealHandoverObject; read?: typeof readHandoverObject; deadlineMs?: number };
type Target = { leaseId: string; settlementId: string };
type Meta = { path: string; mime: string; size: number; fileName: string; sha256: string | null };
const uuids = (...xs: unknown[]) => xs.every(x => typeof x === "string" && isUuid(x));
function scope(s: Session, staff = true) {
  if (!uuids(s.orgId, s.liveOrgId, s.sessionId, s.userId) || !["live", "sandbox"].includes(s.environment)) throw new FlowError("errors.forbidden");
  if (staff) { if (s.kind !== "staff") throw new FlowError("errors.forbidden"); assertPerm(s, "pay.record"); }
}
function target(t: Target) { if (!t || !uuids(t.leaseId, t.settlementId)) throw new FlowError("errors.required"); }
const pins = (s: Session) => [s.orgId, s.liveOrgId, s.environment, s.sessionId];
async function pin(c: Parameters<Parameters<typeof svc>[1]>[0], s: Session) {
  await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [s.orgId, s.environment]);
}
/** Strict private descriptor parser. A malformed DB answer must never select arbitrary storage. */
export function parseRefundProofObject(value: unknown, orgId: string): Meta | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.path !== "string" || !v.path.startsWith(`org/${orgId}/`) || !/^org\/[0-9a-f-]{36}\/settlements\/[0-9a-f-]{36}\/refunds\/[0-9a-f-]{36}\/sealed$/.test(v.path)) return null;
  if (typeof v.fileName !== "string" || typeof v.mime !== "string" || typeof v.size !== "number") return null;
  try { handoverMeta(v.fileName, v.mime, v.size); } catch { return null; }
  if (v.sha256 !== null && (typeof v.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(v.sha256))) return null;
  return { path: v.path, mime: v.mime, size: v.size, fileName: v.fileName, sha256: v.sha256 as string | null };
}

/** MGT-168-AC6: reserve one optional refund proof; no client storage grant. */
export async function prepareRefundProofUpload(input: Session, form: Target & { requestId: string; fileName: string; mime: string; size: number }, deps: Deps = {}) {
  const session = await guardEffectiveSession(input, "pay.record");
  scope(session); target(form);
  if (!uuids(form.requestId)) throw new FlowError("errors.required");
  const meta = handoverMeta(form.fileName, form.mime, form.size);
  return (deps.transaction ?? svc)(session.userId, async c => {
    await pin(c, session);
    const v = (await c.query<{ result: Record<string, unknown> }>(`SELECT app.b011_prepare_refund_proof($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::text,$9::text,$10::int) result`,
      [...pins(session), form.requestId, form.leaseId, form.settlementId, meta.fileName, meta.mime, meta.size])).rows[0]?.result;
    if (v?.status === "prepared" && uuids(v.intentId) && typeof v.replayed === "boolean") return { status: "prepared" as const, intentId: v.intentId as string, replayed: v.replayed };
    if (["disabled", "invalid", "state", "conflict", "limit", "stale"].includes(String(v?.status))) return { status: v.status as string };
    throw new FlowError("errors.generic");
  });
}

export const REFUND_PROOF_IO_DEADLINE_MS = 20_000;

/** MGT-168-AC6: two short transactions; bytes and sealing outside DB locks. */
export async function uploadRefundProofBytes(input: Session, form: Target & { intentId: string }, receive: Uint8Array | ((signal: AbortSignal) => Promise<Uint8Array>), deps: Deps = {}) {
  const session = await guardEffectiveSession(input, "pay.record");
  scope(session); target(form);
  if (!uuids(form.intentId)) throw new FlowError("errors.required");
  const args = [...pins(session), form.leaseId, form.settlementId, form.intentId];
  const sql = "SELECT app.b011_refund_proof_bytes($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::text) result";
  const authorize = (hash: string | null) => (deps.transaction ?? svc)(session.userId, async c => {
    await c.query("SET LOCAL statement_timeout = '5s'");
    await c.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
    await pin(c, session);
    return (await c.query<{ result: Record<string, unknown> }>(sql, [...args, hash])).rows[0]?.result;
  });
  const v = await authorize(null);
  if (v?.status === "disabled") return { status: "disabled" as const };
  const meta = parseRefundProofObject(v, session.orgId);
  const expected = `org/${session.orgId}/settlements/${form.settlementId}/refunds/${form.intentId}/sealed`;
  if (v?.status !== "ready" || !meta || meta.path !== expected) throw new FlowError("errors.photoStorage");
  const controller = new AbortController();
  const deadlineMs = Math.max(1, Math.min(deps.deadlineMs ?? REFUND_PROOF_IO_DEADLINE_MS, REFUND_PROOF_IO_DEADLINE_MS));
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
  // Never reached after timeout or a failed read-back. Rechecks session, intent ownership and attachment state.
  const final = await authorize(hash);
  const sealed = parseRefundProofObject(final, session.orgId);
  if (final?.status !== "ready" || !sealed || sealed.path !== meta.path || sealed.mime !== meta.mime
    || sealed.size !== meta.size || sealed.fileName !== meta.fileName || sealed.sha256 !== hash) throw new FlowError("errors.photoStorage");
  return { status: "uploaded" as const, intentId: form.intentId };
}

/** MGT-168-AC6: private staff-only download with fresh authorization after storage I/O. */
export async function openRefundProof(input: Session, form: Target & { paymentId: string }, deps: Deps = {}) {
  const session = await guardEffectiveSession(input, "pay.record");
  scope(session); target(form);
  if (!uuids(form.paymentId)) throw new FlowError("errors.required");
  const args = [...pins(session), form.leaseId, form.settlementId, form.paymentId];
  const sql = "SELECT app.b011_refund_proof_read($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid) result";
  const authorize = () => (deps.transaction ?? svc)(session.userId, async c => {
    await c.query("SET LOCAL statement_timeout = '5s'");
    await c.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
    await pin(c, session);
    return (await c.query<{ result: unknown }>(sql, args)).rows[0]?.result;
  });
  const raw = await authorize();
  if (raw == null) return null;
  const meta = parseRefundProofObject(raw, session.orgId);
  if (!meta?.sha256 || !meta.path.startsWith(`org/${session.orgId}/settlements/${form.settlementId}/refunds/`)) throw new FlowError("errors.photoStorage");
  const controller = new AbortController();
  const deadlineMs = Math.max(1, Math.min(deps.deadlineMs ?? REFUND_PROOF_IO_DEADLINE_MS, REFUND_PROOF_IO_DEADLINE_MS));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new FlowError("errors.photoStorage")); }, deadlineMs);
  });
  let bytes: Uint8Array;
  try {
    bytes = await Promise.race([deadline, (deps.read ?? readHandoverObject)(meta.path, controller.signal)]);
  } finally { clearTimeout(timer); }
  if (handoverBytes(bytes, meta.mime, meta.size) !== meta.sha256) throw new FlowError("errors.photoStorage");
  const final = parseRefundProofObject(await authorize(), session.orgId);
  if (!final || final.path !== meta.path || final.sha256 !== meta.sha256 || final.mime !== meta.mime
    || final.size !== meta.size || final.fileName !== meta.fileName) throw new FlowError("errors.forbidden");
  return { bytes, mime: meta.mime, fileName: meta.fileName };
}

