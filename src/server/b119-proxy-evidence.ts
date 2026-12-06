import { createHash } from "node:crypto";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { BUSY_CODES, sqlState } from "./b095-vendor-visit";
import { brandV2Enabled } from "./brand-v2";
import { svc } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { sniffPhotoMime } from "./repair-rules";
import type { Session } from "./types";

/**
 * B-119 slice B2 (MGT-152-AC4 截圖或照片（選填）, MGT-152-AC5 操作紀錄 with any file; CoS 12/05). The optional screenshot
 * on 「師傅已接（代記錄）」, on the B-086 pattern: the app server receives the bytes, checks size, type signature and
 * SHA-256, and seals them in a private bucket at a path no client grant reaches. The SQL gateways own admission
 * (native admin/manager AND effective tickets.update, the flag) and bind the upload to one acceptance request.
 */
export const PROXY_EVIDENCE_BUCKET = "repair-proxy-evidence-private";
export const PROXY_EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;
export const PROXY_EVIDENCE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH = /^org\/[0-9a-f-]{36}\/tickets\/[0-9a-f-]{36}\/proxy-evidence\/[0-9a-f-]{36}\/sealed$/;

export function evidenceMeta(mime: unknown, size: unknown): { mime: string; size: number } | null {
  if (typeof mime !== "string" || !(PROXY_EVIDENCE_TYPES as readonly string[]).includes(mime)) return null;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > PROXY_EVIDENCE_MAX_BYTES) return null;
  return { mime, size };
}
/** The verified hash of exactly the declared bytes, or a FlowError. */
export function evidenceHash(bytes: Uint8Array, mime: string, size: number) {
  if (!evidenceMeta(mime, size)) throw new FlowError("errors.photoType");
  if (bytes.length !== size) throw new FlowError("errors.photoSize");
  if (sniffPhotoMime(bytes) !== mime) throw new FlowError("errors.photoType");
  return createHash("sha256").update(bytes).digest("hex");
}

function config() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!url || !key) throw new FlowError("errors.photoStorage");
  return { url, key };
}
const encoded = (path: string) => path.split("/").map(encodeURIComponent).join("/");
export async function readEvidenceObject(path: string): Promise<Uint8Array> {
  const { url, key } = config();
  let response: Response;
  try {
    response = await fetch(`${url}/storage/v1/object/${PROXY_EVIDENCE_BUCKET}/${encoded(path)}`, {
      method: "GET", cache: "no-store", signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${key}`, apikey: key } });
  } catch { throw new FlowError("errors.photoStorage"); }
  if (!response.ok || !response.body) throw new FlowError("errors.photoStorage");
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.length;
      if (total > PROXY_EVIDENCE_MAX_BYTES) throw new FlowError("errors.photoSize");
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return new Uint8Array(Buffer.concat(chunks, total));
}
export async function deleteEvidenceObject(path: string) {
  const { url, key } = config();
  let response: Response;
  try {
    response = await fetch(`${url}/storage/v1/object/${PROXY_EVIDENCE_BUCKET}/${encoded(path)}`, {
      method: "DELETE", cache: "no-store", signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${key}`, apikey: key } });
  } catch { throw new FlowError("errors.photoStorage"); }
  if (!response.ok && response.status !== 404) throw new FlowError("errors.photoStorage");
}
/** Store verified bytes (no upsert). A prior attempt may have committed even when its response failed, so an
 * existing object is accepted only after reading it back with the same hash. */
export async function sealEvidenceObject(path: string, bytes: Uint8Array, mime: string, hash: string) {
  const { url, key } = config();
  let response: Response;
  try {
    response = await fetch(`${url}/storage/v1/object/${PROXY_EVIDENCE_BUCKET}/${encoded(path)}`, {
      method: "POST", cache: "no-store", signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${key}`, apikey: key, "content-type": mime, "x-upsert": "false" }, body: Buffer.from(bytes) });
  } catch { throw new FlowError("errors.photoStorage"); }
  await response.body?.cancel().catch(() => undefined);
  const stored = await readEvidenceObject(path).catch(() => { throw new FlowError("errors.photoStorage"); });
  let storedHash: string;
  try { storedHash = evidenceHash(stored, mime, bytes.length); } catch { throw new FlowError("errors.photoStorage"); }
  if (storedHash !== hash) throw new FlowError("errors.photoStorage");
}

type Deps = { transaction?: typeof svc; seal?: typeof sealEvidenceObject; read?: typeof readEvidenceObject };
type Meta = { path: string; mime: string; size: number; sha256: string | null };
type Client = Parameters<Parameters<typeof svc>[1]>[0];
function pins(session: Session) {
  requireOrgScope(session);
  if (session.kind !== "staff" || ![session.sessionId, session.liveOrgId].every(id => typeof id === "string" && UUID.test(id))) {
    throw new FlowError("errors.forbidden");
  }
  return [session.orgId, session.liveOrgId, session.environment, session.sessionId, brandV2Enabled()];
}
async function run<T>(input: Session, deps: Deps, fn: (client: Client, session: Session, context: unknown[]) => Promise<T>): Promise<T> {
  const session = await guardEffectiveSession(input, "tickets.update");
  const context = pins(session);
  try {
    return await (deps.transaction ?? svc)(session.userId, client =>
      withEffectiveAuthority(client, session, "tickets.update", () => fn(client, session, context)));
  } catch (error) {
    const code = sqlState(error);
    if (code === "42501") throw new FlowError("errors.forbidden");
    if (code && BUSY_CODES.has(code)) throw new FlowError("errors.busy");
    throw error;
  }
}
function meta(raw: unknown, org: string): Meta {
  const v = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
  if (!v || typeof v.path !== "string" || !PATH.test(v.path) || !v.path.startsWith(`org/${org}/`)
    || !evidenceMeta(v.mime, v.size) || (v.sha256 !== null && (typeof v.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(v.sha256)))) {
    throw new FlowError("errors.photoStorage");
  }
  return { path: v.path, mime: v.mime as string, size: v.size as number, sha256: v.sha256 as string | null };
}

export type PrepareResult = { status: "prepared"; intentId: string } | { status: "rejected_invalid" | "rejected_conflict" | "rejected_state" | "rejected_closed" };
/** Reserve the upload for one acceptance request (its requestId). A replay returns the same intent. */
export async function prepareProxyEvidence(session: Session, form: { ticketId: string; jobId: string; requestId: string; mime: string; size: number },
  deps: Deps = {}): Promise<PrepareResult> {
  if (![form.ticketId, form.jobId, form.requestId].every(id => typeof id === "string" && UUID.test(id)) || !evidenceMeta(form.mime, form.size)) {
    return { status: "rejected_invalid" };
  }
  const raw = await run(session, deps, async (client, _s, context) => (await client.query<{ r: Record<string, unknown> }>(
    "SELECT app.b119_evidence_prepare($1,$2,$3,$4,$5,$6::uuid,$7::uuid,$8::uuid,$9,$10::int) AS r",
    [...context, form.ticketId, form.jobId, form.requestId, form.mime, form.size])).rows[0]?.r);
  if (raw?.status === "prepared" && typeof raw.intentId === "string" && UUID.test(raw.intentId)) return { status: "prepared", intentId: raw.intentId };
  if (raw?.status === "rejected_invalid" || raw?.status === "rejected_conflict" || raw?.status === "rejected_state" || raw?.status === "rejected_closed") {
    return { status: raw.status };
  }
  throw new Error("b119: malformed prepare answer");
}

/** Receive, verify and seal (outside a DB transaction); then claim the hash. Same intent, same bytes: idempotent. */
export async function uploadProxyEvidence(session: Session, rawIntentId: string, receive: () => Promise<Uint8Array>, deps: Deps = {}):
  Promise<{ status: "verified"; intentId: string } | { status: "rejected_conflict" }> {
  if (!UUID.test(rawIntentId)) throw new FlowError("errors.forbidden");
  const intentId = rawIntentId.toLowerCase();
  const sql = "SELECT app.b119_evidence_bytes($1,$2,$3,$4,$5,$6::uuid,$7) AS r";
  const before = await run(session, deps, async (client, s, context) =>
    meta((await client.query<{ r: unknown }>(sql, [...context, intentId, null])).rows[0]?.r, s.orgId));
  if (!before.path.endsWith(`/proxy-evidence/${intentId}/sealed`)) throw new FlowError("errors.photoStorage");
  const bytes = await receive();
  const hash = evidenceHash(bytes, before.mime, before.size);
  if (before.sha256 !== null && before.sha256 !== hash) return { status: "rejected_conflict" };
  await (deps.seal ?? sealEvidenceObject)(before.path, bytes, before.mime, hash);
  const claimed = await run(session, deps, async (client, _s, context) =>
    (await client.query<{ r: unknown }>(sql, [...context, intentId, hash])).rows[0]?.r);
  if ((claimed as { status?: unknown } | null)?.status === "rejected_conflict") return { status: "rejected_conflict" };
  const after = meta(claimed, session.orgId);
  if (after.path !== before.path || after.sha256 !== hash || after.mime !== before.mime || after.size !== before.size) {
    throw new FlowError("errors.photoStorage");
  }
  return { status: "verified" as const, intentId };
}

/** The file of one recorded acceptance for admitted staff; null when there is none or the caller is not admitted. */
export async function openProxyEvidence(session: Session, eventId: string, deps: Deps = {}): Promise<{ bytes: Uint8Array; mime: string } | null> {
  if (!UUID.test(eventId)) return null;
  const read = async () => {
    try {
      return await run(session, deps, async (client, _s, context) => (await client.query<{ r: unknown }>(
        "SELECT app.b119_evidence_read($1,$2,$3,$4,$5,$6::uuid) AS r", [...context, eventId])).rows[0]?.r ?? null);
    } catch (error) { if (error instanceof FlowError && error.key === "errors.forbidden") return null; throw error; }
  };
  const first = await read();
  if (!first) return null;
  const before = meta(first, session.orgId);
  if (!before.sha256) throw new FlowError("errors.photoStorage");
  const bytes = await (deps.read ?? readEvidenceObject)(before.path);
  if (evidenceHash(bytes, before.mime, before.size) !== before.sha256) throw new FlowError("errors.photoStorage");
  // Authority is re-read after storage I/O: a session revoked meanwhile gets nothing.
  const again = await read();
  if (!again) return null;
  const after = meta(again, session.orgId);
  if (after.path !== before.path || after.sha256 !== before.sha256) return null;
  return { bytes, mime: before.mime };
}

export const EVIDENCE_BODY_DEADLINE_MS = 15_000;
/** The request body, exactly Content-Length bytes and at most the cap, within a deadline. */
export async function receiveEvidence(request: Request, deadlineMs = EVIDENCE_BODY_DEADLINE_MS) {
  const declared = Number(request.headers.get("content-length"));
  if (!Number.isInteger(declared) || declared < 1 || declared > PROXY_EVIDENCE_MAX_BYTES || !request.body) throw new FlowError("errors.photoSize");
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new FlowError("errors.photoStorage")); void reader.cancel().catch(() => undefined); }, deadlineMs);
  });
  try {
    while (true) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      size += part.value.length;
      if (size > declared || size > PROXY_EVIDENCE_MAX_BYTES) throw new FlowError("errors.photoSize");
      chunks.push(part.value);
    }
  } finally { clearTimeout(timer); void reader.cancel().catch(() => undefined); }
  if (size !== declared) throw new FlowError("errors.photoSize");
  return new Uint8Array(Buffer.concat(chunks, size));
}
