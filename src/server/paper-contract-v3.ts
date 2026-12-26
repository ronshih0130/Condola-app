import { createHash } from "node:crypto";
import type { Client } from "pg";
import { cache } from "react";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { ensureThread, issueMoveInInvoice, validateFirstPeriodSource, type FirstPeriodLeaseSource } from "./move-in-invoice";
import { admitLeaseArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { isUuid as isUuidText } from "./repair-rules";
import type { Session } from "./types";
import { recordUsage, usageDedupeKey } from "./usage-events";

/**
 * B001-S3b: the 3.0 paper-contract back end (hub 20-build/receipts/b001-s3b/design-note-r1.md). No UI here.
 * Every call is one service_role transaction around one SQL gateway (app.b001s3b_paper_stage / _unstage / _record /
 * _view / _file). The gateways repeat every admission themselves after their locks (scope pins, live session = auth.uid(),
 * paper_contract_v3 + both brand flags, b017 'leases.edit', native admin/manager, unpaused) and derive the reader persona
 * from DB facts. Paper files never create public.files rows (S3-R10). Nothing here sends anything (P56).
 */
const isUuid = (value: unknown): value is string => typeof value === "string" && isUuidText(value);

export const PAPER_MAX_BYTES = 8 * 1024 * 1024;
export const PAPER_MAX_FILES = 20;
/** MGT-158-AC13a: all files of one contract together. The page checks it before it sends anything; this is the check behind it. */
export const PAPER_MAX_TOTAL_BYTES = 10 * 1024 * 1024;

/** Env kill switch: exactly "true" turns the paper path on for this Worker. */
export function paperContractEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PAPER_CONTRACT_V3_ENABLED === "true";
}

async function readOrgPaperFlag(orgId: string): Promise<unknown> {
  const { query } = await import("./db");
  const { rows } = await query<{ flag: unknown }>(
    "SELECT feature_flags -> 'paper_contract_v3' AS flag FROM public.organizations WHERE id = $1", [orgId]);
  return rows[0]?.flag;
}

type AdmissionDeps = {
  env?: Record<string, string | undefined>;
  lookupFlag?: (orgId: string) => Promise<unknown>;
  brand?: (orgId: string) => Promise<boolean>;
};

/** Paper admission (design §0 row 9): env kill, org flag strictly true, effective 3.0. Any failure is OFF. */
export async function paperContractAvailableFor(session: Pick<Session, "orgId"> | null | undefined, deps: AdmissionDeps = {}): Promise<boolean> {
  if (!paperContractEnabled(deps.env) || !session?.orgId || !isUuid(session.orgId)) return false;
  try {
    if ((await (deps.lookupFlag ?? readOrgPaperFlag)(session.orgId)) !== true) return false;
    return (await (deps.brand ?? ((orgId: string) => brandV3ReadForOrg(orgId)))(session.orgId)) === true;
  } catch {
    return false;
  }
}

export type PaperFailure = "disabled" | "forbidden" | "invalid" | "not_found" | "signed" | "open" | "limit" | "conflict"
  | "busy" | "already_voided" | "state_conflict" | "failed";
export type PaperStageResult = { ok: true; stagedId: string; replayed: boolean } | { ok: false; reason: PaperFailure };
export type PaperUnstageResult = { ok: true } | { ok: false; reason: PaperFailure };
export type PaperRecordResult =
  | { ok: true; contractId: string; activated: boolean; invoiceId: string | null; replayed: boolean; voided: boolean }
  | { ok: false; reason: PaperFailure };
export type PaperFileSummary = { id: string; name: string; mime: string; size: number };
export type PaperContractView = {
  contract: { id: string; signedOn: string; uploadedAt: string; uploadedBy: { id: string; name: string | null }; files: PaperFileSummary[] } | null;
  legacy: { id: string; name: string; uploadedAt: string; size: number }[];
  /** Present only for an admitted native admin/manager. */
  voidedCount?: number;
  /** Staff only. Staging and recording recheck signing state under lock. */
  upload?: "allowed" | "open" | "signed" | "cancelled";
};
type Persona = "staff" | "tenant" | "owner";
type Deps = { transaction?: typeof svc };

const MIMES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
const FAILURES = new Set<PaperFailure>(["disabled", "invalid", "not_found", "signed", "open", "limit", "conflict", "already_voided", "state_conflict"]);

function sqlCode(error: unknown): unknown {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code ?? e?.cause?.code;
}

/** A storable display name: the last path segment, NFC, no control characters, at most 255 characters. */
export function paperFileName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const base = raw.split(/[\\/]/).pop() ?? "";
  const clean = base.normalize("NFC").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  if (!clean) return null;
  return Array.from(clean).slice(0, 255).join("");
}

/** The mime of a supported file from its leading bytes (the gateway derives it again). */
export function paperMime(bytes: Uint8Array): string | null {
  const at = (i: number) => bytes[i];
  if (bytes.length >= 4 && at(0) === 0x25 && at(1) === 0x50 && at(2) === 0x44 && at(3) === 0x46) return "application/pdf";
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => at(i) === b)) return "image/png";
  if (bytes.length >= 12 && at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46
    && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) return "image/webp";
  return null;
}

/** A custom-role denial from the mapped guard becomes a refusal (null), never a rejection. */
function denied(error: unknown): null {
  if (error instanceof FlowError) return null;
  throw error;
}
/** After the mapped guard: a staff writer (admin or manager) with a well-formed scope; else null. */
function staffWriter(session: Session | null): Session | null {
  if (!session || session.kind !== "staff" || (session.role !== "admin" && session.role !== "manager")) return null;
  return wellFormed(session);
}
function wellFormed(session: Session): Session | null {
  if (!isUuid(session.orgId) || !isUuid(session.liveOrgId) || !isUuid(session.sessionId) || !isUuid(session.userId)
    || !["live", "sandbox"].includes(session.environment) || session.needsSandbox) return null;
  return session;
}
function sessionArgs(session: Session) {
  return [session.orgId, session.liveOrgId, session.environment, session.sessionId] as const;
}
async function pin(client: Pick<Client, "query">, session: Session) {
  await client.query("SET LOCAL statement_timeout = '15s'");
  await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
}
function failure(op: string, error: unknown): { ok: false; reason: PaperFailure } {
  const code = sqlCode(error);
  if (code === "42501") return { ok: false, reason: "forbidden" };
  if (code === "55P03") return { ok: false, reason: "busy" };
  logServerError(`b001s3b_${op}`, error);
  return { ok: false, reason: "failed" };
}
function answerFailure(op: string, value: unknown): { ok: false; reason: PaperFailure } {
  const status = (value as { status?: unknown } | null)?.status;
  if (typeof status === "string" && FAILURES.has(status as PaperFailure)) return { ok: false, reason: status as PaperFailure };
  logServerError(`b001s3b_${op}`, new Error(`Unexpected paper answer ${String(status)}`));
  return { ok: false, reason: "failed" };
}

/** MGT-158-AC5 / AC13: stage one file of the paper dialog (P-ADM, P-MGR). */
export async function stagePaperFile3(input: Session, form: { requestId: string; leaseId: string; fileName: unknown; bytes: Uint8Array }, deps: Deps = {}): Promise<PaperStageResult> {
  const guard = guardEffectiveSession(input, "leases.edit");
  const session = staffWriter(await guard.catch(denied));
  if (!session) return { ok: false, reason: "forbidden" };
  const name = paperFileName(form?.fileName);
  if (!isUuid(form?.requestId) || !isUuid(form?.leaseId) || !name || !(form.bytes instanceof Uint8Array)
    || form.bytes.length < 1 || form.bytes.length > PAPER_MAX_BYTES || !paperMime(form.bytes)) return { ok: false, reason: "invalid" };
  try {
    const value = await (deps.transaction ?? svc)(session.userId, async (client) => {
      await pin(client, session);
      return (await client.query<{ result: unknown }>(
        "SELECT app.b001s3b_paper_stage($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::text,$8::bytea) AS result",
        [...sessionArgs(session), form.requestId, form.leaseId, name, Buffer.from(form.bytes)])).rows[0]?.result ?? null;
    });
    const v = value as Record<string, unknown> | null;
    if (v?.status === "saved" && isUuid(v.stagedId) && typeof v.replayed === "boolean") return { ok: true, stagedId: v.stagedId, replayed: v.replayed };
    return answerFailure("stage", value);
  } catch (error) { return failure("stage", error); }
}

/** 「移除」 on a staged file: the caller's own only. */
export async function unstagePaperFile3(input: Session, form: { leaseId: string; stagedId: string }, deps: Deps = {}): Promise<PaperUnstageResult> {
  const guard = guardEffectiveSession(input, "leases.edit");
  const session = staffWriter(await guard.catch(denied));
  if (!session) return { ok: false, reason: "forbidden" };
  if (!isUuid(form?.leaseId) || !isUuid(form?.stagedId)) return { ok: false, reason: "invalid" };
  try {
    const value = await (deps.transaction ?? svc)(session.userId, async (client) => {
      await pin(client, session);
      return (await client.query<{ result: unknown }>(
        "SELECT app.b001s3b_paper_unstage($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid) AS result",
        [...sessionArgs(session), form.leaseId, form.stagedId])).rows[0]?.result ?? null;
    });
    if ((value as { status?: unknown } | null)?.status === "removed") return { ok: true };
    return answerFailure("unstage", value);
  } catch (error) { return failure("unstage", error); }
}

/** A typed refusal inside the record transaction. A FlowError, so the rollback wrapper (mapDbError) passes it through intact. */
class Refused extends FlowError { constructor(readonly reason: PaperFailure) { super(`paper.${reason}`); } }

const SIGNED_ON = /^(\d{4})-(\d{2})-(\d{2})$/;
function validDate(value: unknown): value is string {
  const m = typeof value === "string" ? SIGNED_ON.exec(value) : null;
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/**
 * MGT-158-AC5 「上傳」: record the paper contract from the caller's staged files and activate the lease, in one
 * transaction. Order: organization → archive advisory locks → gateway (lease row lock, admission after it) → activation → post-wait
 * target recheck. Any refusal after the gateway (ID gate, archive move) rolls the whole record back.
 */
export async function recordPaperContract3(input: Session, form: { requestId: string; leaseId: string; signedOn: string; stagedIds: string[] }, deps: Deps = {}): Promise<PaperRecordResult> {
  const guard = guardEffectiveSession(input, "leases.edit");
  const session = staffWriter(await guard.catch(denied));
  if (!session) return { ok: false, reason: "forbidden" };
  if (!isUuid(form?.requestId) || !isUuid(form?.leaseId) || !validDate(form?.signedOn) || !Array.isArray(form?.stagedIds)
    || form.stagedIds.length < 1 || form.stagedIds.length > PAPER_MAX_FILES || !form.stagedIds.every(isUuid)
    || new Set(form.stagedIds).size !== form.stagedIds.length) return { ok: false, reason: "invalid" };
  try {
    return await (deps.transaction ?? svc)(session.userId, async (client) => {
      await pin(client, session);
      // Pin the same rollout row as the record gateway before ancestry,
      // in the same order as e-signing. The gateway repeats admission.
      await client.query("SELECT id FROM public.organizations WHERE id=$1 FOR SHARE", [session.orgId]);
      let target: Awaited<ReturnType<typeof admitLeaseArchiveAncestry>>;
      try {
        target = await admitLeaseArchiveAncestry(client, session.orgId, form.leaseId);
        await assertCurrentArchiveCaller(client, session);
      } catch (error) { if (error instanceof FlowError) throw new Refused("not_found"); throw error; }
      const value = (await client.query<{ result: unknown }>(
        "SELECT app.b001s3b_paper_record($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::date,$8::uuid[]) AS result",
        [...sessionArgs(session), form.requestId, form.leaseId, form.signedOn, form.stagedIds])).rows[0]?.result ?? null;
      const v = value as Record<string, unknown> | null;
      if (v?.status !== "saved" || !isUuid(v.contractId) || typeof v.replayed !== "boolean") {
        const failed = answerFailure("record", value);
        if (failed.reason === "failed") throw new Refused("failed");
        return failed;
      }
      if (v.replayed) return { ok: true as const, contractId: v.contractId, activated: false, invoiceId: null, replayed: true, voided: v.voided === true };
      const files = Array.isArray(v.files) ? v.files as { id: unknown; size: unknown }[] : [];
      if (!files.length || !files.every((f) => isUuid(f.id) && Number.isInteger(f.size)) || typeof v.recordedAt !== "string") throw new Refused("failed");
      if ((files as { size: number }[]).reduce((sum, file) => sum + file.size, 0) > PAPER_MAX_TOTAL_BYTES) throw new Refused("limit");
      const activation = await activatePaperContract3(client, session, form.leaseId, {
        contractId: v.contractId, recordedAt: v.recordedAt, files: files as { id: string; size: number }[] });
      const after = (await client.query<{ property_id: string; unit_id: string; target_room_id: string | null }>(
        "SELECT property_id::text,unit_id::text,target_room_id::text FROM public.leases WHERE org_id=$1 AND id=$2",
        [session.orgId, form.leaseId])).rows[0];
      if (!after || JSON.stringify(after) !== JSON.stringify(target)) throw new Refused("not_found");
      try { await assertCurrentArchiveCaller(client, session); } catch (error) { if (error instanceof FlowError) throw new Refused("not_found"); throw error; }
      return { ok: true as const, contractId: v.contractId, ...activation, replayed: false, voided: false };
    });
  } catch (error) {
    // svc rolls back and rethrows SQL errors as FlowError(key) with cause.code (mapDbError): read the SQLSTATE first.
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    if (sqlCode(error) !== undefined) return failure("record", error);
    if (error instanceof FlowError) return { ok: false, reason: "invalid" };
    return failure("record", error);
  }
}

/** An opaque 64-hex reference to a paper contract record (not a content hash): sha256 of a fixed prefix and the contract id. */
export function paperContractReference(contractId: string): string {
  return createHash("sha256").update(`condola:b001s3b:paper-contract:${contractId}`).digest("hex");
}

/**
 * Lease activation for a recorded 3.0 paper contract (B-004 activation half, without a files row). Same transaction as
 * the record. leases.document_file_id is not set: that is B-004's single-file pointer.
 */
async function activatePaperContract3(client: Pick<Client, "query">, session: Session, leaseId: string,
  paper: { contractId: string; recordedAt: string; files: { id: string; size: number }[] }) {
  const lease = (await client.query<FirstPeriodLeaseSource & { id: string; status: string; esign: string }>(
    `SELECT id::text, status::text, esign_status::text AS esign, first_period_basis, rent_amount_minor::text, currency,
            start_date::text, end_date::text, rent_frequency::text, prorate_first_period
       FROM public.leases WHERE id=$1 AND org_id=$2 FOR UPDATE`, [leaseId, session.orgId])).rows[0];
  if (!lease || lease.status === "cancelled") throw new Refused("not_found");
  const imported = lease.esign === "imported";
  const activate = !imported && (lease.status === "draft" || lease.status === "pending_signature");
  if (lease.status === "draft" || lease.status === "pending_signature") validateFirstPeriodSource(lease, true);
  // MGT-158-AC28: both parties already signed on paper. Only in-app signing checks ID photos.
  // No content digest leaves the private tables (S3B-R01): leases.document_sha256 keeps its generated-document value, and a
  // signed lease_signatures row (which must carry a document_sha256, schema CHECK) keeps its own value or gets an opaque
  // reference to the contract record, derived from the contract id only, never from file content (S3B-R2-01). The
  // signature event names the contract and carries no hash.
  if (!imported) {
    const reference = paperContractReference(paper.contractId);
    const signed = await client.query<{ id: string }>(
      `UPDATE public.lease_signatures
          SET status = 'signed', signed_name = coalesce(signed_name, 'paper'), document_sha256 = coalesce(document_sha256, $3),
              consent_text_key = 'lease.paper', signed_at = coalesce(signed_at, now())
        WHERE lease_id = $1 AND org_id = $2 AND status <> 'signed'
        RETURNING id::text`, [leaseId, session.orgId, reference]);
    if (signed.rows.length) {
      await client.query(
        `INSERT INTO public.lease_signature_events (org_id, signature_id, event, actor_user_id, details)
         SELECT $1, x.id, 'signed', $2, jsonb_build_object('medium','paper_v3','contractId',$3::text)
           FROM unnest($4::uuid[]) AS x(id)`,
        [session.orgId, session.userId, paper.contractId, signed.rows.map((r) => r.id)]);
    }
  }
  await client.query(
    `UPDATE public.leases
        SET esign_status = CASE WHEN esign_status = 'imported' THEN esign_status ELSE 'fully_signed'::esign_status END,
            status = CASE WHEN esign_status = 'imported' THEN status
                          WHEN status IN ('draft','pending_signature') THEN 'active'::lease_status ELSE status END,
            signed_at = CASE WHEN esign_status = 'imported' THEN signed_at ELSE coalesce(signed_at, now()) END
      WHERE id = $1 AND org_id = $2`, [leaseId, session.orgId]);
  for (const file of paper.files) {
    await recordUsage(client, { orgId: session.orgId, dimension: "stored_bytes", quantity: BigInt(file.size), occurredAt: paper.recordedAt,
      sourceTable: "lease_paper_contract_files", sourceId: file.id, dedupeKey: usageDedupeKey("stored_bytes", "lease_paper_contract_files", file.id) });
  }
  // Ron 2026-11-24 PR-079 OQ-S3B-5: a paper contract is metered as stored bytes only, never as a `signatures` event.
  if (!activate) return { activated: false, invoiceId: null as string | null };
  await ensureThread(client as Client, leaseId);
  const invoiceId = await issueMoveInInvoice(client as Client, leaseId, session.userId);
  await client.query(
    `INSERT INTO public.audit_log (org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, new_row, occurred_at)
     VALUES ($1,$2,$3,'leases',$4,'update','paper_contract_lease_activated',
             jsonb_build_object('contractId',$5::text,'invoiceId',$6::text),clock_timestamp())`,
    [session.orgId, session.userId, session.role, leaseId, paper.contractId, invoiceId]);
  return { activated: true, invoiceId: invoiceId as string | null };
}

/** After the mapped guard: a reader session (staff, tenant or owner) with a well-formed scope; else null. */
function reader(session: Session | null): { session: Session; persona: Persona } | null {
  if (!session || !["staff", "tenant", "owner"].includes(session.kind)) return null;
  const ok = wellFormed(session);
  return ok ? { session: ok, persona: session.kind } : null;
}

function parseView(value: unknown): PaperContractView | null {
  const v = value as Record<string, unknown> | null;
  if (v?.status !== "ok" || !Array.isArray(v.legacy)) return null;
  const c = v.contract as Record<string, unknown> | null;
  let contract: PaperContractView["contract"] = null;
  if (c) {
    const by = c.uploadedBy as Record<string, unknown> | null;
    const files = Array.isArray(c.files) ? c.files as Record<string, unknown>[] : null;
    if (!isUuid(c.id) || typeof c.signedOn !== "string" || typeof c.uploadedAt !== "string" || !by || !isUuid(by.id) || !files?.length
      || !files.every((f) => isUuid(f.id) && typeof f.name === "string" && typeof f.mime === "string" && MIMES.has(f.mime) && Number.isInteger(f.size))) return null;
    contract = { id: c.id, signedOn: c.signedOn, uploadedAt: c.uploadedAt,
      uploadedBy: { id: by.id, name: typeof by.name === "string" ? by.name : null },
      files: files.map((f) => ({ id: f.id as string, name: f.name as string, mime: f.mime as string, size: f.size as number })) };
  }
  const legacy = (v.legacy as Record<string, unknown>[]);
  if (!legacy.every((l) => isUuid(l.id) && typeof l.name === "string" && typeof l.uploadedAt === "string" && Number.isInteger(l.size))) return null;
  if (v.voidedCount !== undefined && (!Number.isInteger(v.voidedCount) || (v.voidedCount as number) < 0)) return null;
  return { ...(v.voidedCount === undefined ? {} : { voidedCount: v.voidedCount as number }), contract, legacy: legacy.map((l) => ({ id: l.id as string, name: l.name as string, uploadedAt: l.uploadedAt as string, size: l.size as number })) };
}

/**
 * The paper part of the 簽約 card (staff), RT-LEASE (TEN-60-AC4) and the owner's lease / RO-UNIT page (OWN-37-AC2/AC3):
 * the recorded 3.0 contract and any legacy B-004 rows (MGT-158-AC14: 簽約日 「未填」). null = unavailable or not allowed.
 */
export const paperContractView3 = cache(readPaperContractView3);
async function readPaperContractView3(input: Session, leaseId: string, deps: Deps = {}): Promise<PaperContractView | null> {
  const read = await paperContractRead3(input, leaseId, deps);
  return read.state === "ready" ? read.view : null;
}
/** The same read for a page that has to say when it failed (Brand 4.0, a lease that has ended). "none": off or not allowed. */
export async function paperContractRead3(input: Session, leaseId: string, deps: Deps = {}): Promise<{ state: "ready"; view: PaperContractView } | { state: "none" | "failed" }> {
  const guard = guardEffectiveSession(input, "leases.edit");
  const r = reader(await guard.catch(denied));
  if (!r || !isUuid(leaseId)) return { state: "none" };
  try {
    const row = await (deps.transaction ?? svc)(r.session.userId, async (client) => {
      await pin(client, r.session);
      // The gateway's private helpers are not executable by service_role. Mirror
      // b001s3b_online_open and the electronic part of b001s3b_lease_signed.
      // A halted version still blocks paper. The wizard's legacy 'sent' does not.
      return (await client.query<{ result: unknown; upload: unknown }>(
        `SELECT result, CASE WHEN $5 = 'staff' AND result->>'status' = 'ok' THEN (
           SELECT CASE WHEN l.status = 'cancelled' THEN 'cancelled'
                       WHEN l.esign_status = 'fully_signed' OR bool_or(v.status IN ('fully_signed','superseded')) THEN 'signed'
                       WHEN bool_or(v.status IN ('draft','sent','partially_signed')
                         AND (v.sign_by IS NULL OR v.sign_by > clock_timestamp())) THEN 'open'
                       ELSE 'allowed' END
             FROM public.leases l
             LEFT JOIN public.esign_cases c ON c.org_id=l.org_id AND c.lease_id=l.id
             LEFT JOIN public.esign_versions v ON v.case_id=c.id
            WHERE l.org_id=$1 AND l.id=$6 GROUP BY l.id, l.status, l.esign_status
         ) END AS upload
         FROM app.b001s3b_paper_view($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid) AS paper(result)`,
        [...sessionArgs(r.session), r.persona, leaseId])).rows[0];
    });
    const view = parseView(row?.result);
    const status = (row?.result as { status?: unknown } | null)?.status;
    if (!view) {
      if (status === "disabled" || status === "not_found") return { state: "none" };
      logServerError("b001s3b_view", new Error(`Unexpected paper view ${String(status)}`));
      return { state: "failed" };
    }
    if (r.persona === "staff") {
      const upload = row.upload;
      if (upload !== "allowed" && upload !== "open" && upload !== "signed" && upload !== "cancelled") return { state: "failed" };
      view.upload = view.contract || view.legacy.length ? "signed" : upload;
    }
    return { state: "ready", view };
  } catch (error) {
    if (sqlCode(error) === "42501") return { state: "none" };
    logServerError("b001s3b_view", error);
    return { state: "failed" };
  }
}

/** One file's bytes (3.0 file or legacy row) for the download route. null = not found or not allowed. */
export async function paperContractFile3(input: Session, leaseId: string, fileId: string, deps: Deps = {}): Promise<{ name: string; mime: string; bytes: Buffer } | null> {
  const guard = guardEffectiveSession(input, "leases.edit");
  const r = reader(await guard.catch(denied));
  if (!r || !isUuid(leaseId) || !isUuid(fileId)) return null;
  try {
    const row = await (deps.transaction ?? svc)(r.session.userId, async (client) => {
      await pin(client, r.session);
      return (await client.query<{ status: string; file_name: string | null; mime_type: string | null; content: Buffer | null }>(
        "SELECT status, file_name, mime_type, content FROM app.b001s3b_paper_file($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid,$7::uuid) LIMIT 1",
        [...sessionArgs(r.session), r.persona, leaseId, fileId])).rows[0] ?? null;
    });
    if (row?.status !== "ok" || !row.file_name || !row.mime_type || !MIMES.has(row.mime_type) || !Buffer.isBuffer(row.content)) return null;
    return { name: row.file_name, mime: row.mime_type, bytes: row.content };
  } catch (error) {
    if (sqlCode(error) !== "42501") logServerError("b001s3b_file", error);
    return null;
  }
}

/**
 * The staged-file sweep (P16 / P56, S3-R21). OFF unless platform_settings.paper_stage_sweep is {"enabled":true,...}.
 * "dry_run" only counts. Deleting needs the setting's mode "delete" AND mode "delete" here, which needs Ron's own P56
 * words for that scope first. No scheduler calls this in B001-S3b.
 */
export async function runPaperStageSweep(mode: "dry_run" | "delete", limit = 500, deps: Deps = {}) {
  return (deps.transaction ?? svc)(null, async (client) =>
    (await client.query<{ result: unknown }>("SELECT app.b001s3b_paper_stage_sweep($1::text,$2::integer) AS result", [mode, limit])).rows[0]?.result ?? null);
}

/** PR-080 / N2: the exact whitespace set is also in app.b001s3b_void_reason_valid. Count Unicode code points. */
export function paperVoidReasonValid(reason: unknown): reason is string {
  return typeof reason === "string" && !reason.includes("\u0000") && Array.from(reason).length <= 2000
    && /[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/u.test(reason);
}
export type PaperVoidResult = { ok: true; contractId: string; voidedAt: string; replayed: boolean } | { ok: false; reason: PaperFailure };
export type PaperVoidCursor = { voidedAt: string; contractId: string };
export type PaperVoidHistory = {
  total: number;
  items: { contractId: string; voidedAt: string; voidedBy: { id: string; name: string | null }; reason: string;
    signedOn: string; recordedAt: string; uploadedBy?: { id: string; name: string | null }; files: PaperFileSummary[] }[];
  next: PaperVoidCursor | null;
};

/** MGT-158-AC25: SQL owns the whole void transaction, including archive locks, attribution and closing admission. */
export async function voidPaperContract3(input: Session, form: { requestId: string; leaseId: string; contractId: string; reason: string }, deps: Deps = {}): Promise<PaperVoidResult> {
  const guard = guardEffectiveSession(input, "leases.edit");
  const session = staffWriter(await guard.catch(denied));
  if (!session || session.role !== "admin") return { ok: false, reason: "forbidden" };
  if (!isUuid(form?.requestId) || !isUuid(form?.leaseId) || !isUuid(form?.contractId) || !paperVoidReasonValid(form?.reason)) return { ok: false, reason: "invalid" };
  try {
    const value = await (deps.transaction ?? svc)(session.userId, async (client) => {
      await pin(client, session);
      return (await client.query<{ result: unknown }>(
        "SELECT app.b001s3b_paper_void($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::text) AS result",
        [...sessionArgs(session), form.requestId, form.leaseId, form.contractId, form.reason])).rows[0]?.result;
    });
    const v = value as Record<string, unknown> | null;
    if (v?.status === "voided" && isUuid(v.contractId) && typeof v.voidedAt === "string" && typeof v.replayed === "boolean") {
      return { ok: true, contractId: v.contractId, voidedAt: v.voidedAt, replayed: v.replayed };
    }
    return answerFailure("void", value);
  } catch (error) { return failure("void", error); }
}

/** AC25 staff history: native admin/manager only; no hashes/bytes, bounded keyset pages. */
export async function paperVoidHistory3(input: Session, leaseId: string,
  page: { limit?: number; cursor?: PaperVoidCursor | null } = {}, deps: Deps = {}): Promise<PaperVoidHistory | null> {
  const guard = guardEffectiveSession(input, "leases.edit");
  const session = staffWriter(await guard.catch(denied));
  const limit = page.limit ?? 25, cursor = page.cursor;
  if (!session || !isUuid(leaseId) || !Number.isInteger(limit) || limit < 1 || limit > 100
    || (cursor && (!isUuid(cursor.contractId) || typeof cursor.voidedAt !== "string" || cursor.voidedAt.length > 40 || !Number.isFinite(Date.parse(cursor.voidedAt))))) return null;
  try {
    const value = await (deps.transaction ?? svc)(session.userId, async (client) => {
      await pin(client, session);
      const result = (await client.query<{ result: unknown }>(
        "SELECT app.b001s3b_paper_void_history($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::timestamptz,$7::uuid,$8::integer) AS result",
        [...sessionArgs(session), leaseId, cursor?.voidedAt ?? null, cursor?.contractId ?? null, limit])).rows[0]?.result;
      const page = result as { status?: string; items?: Record<string, unknown>[] } | null;
      if (page?.status !== "ok" || !Array.isArray(page.items)) return result;
      const ids = page.items.map(item => item.contractId).filter(isUuid);
      if (ids.length) {
        // Only gateway-admitted records, pinned to session org/lease. The record audit identifies the uploader;
        // private contract tables have no service-role SELECT grant and must remain gateway-only.
        const people = await client.query<{ id: string; uploaded_by: string; name: string | null }>(
          `SELECT a.row_id AS id, a.actor_user_id::text AS uploaded_by, u.display_name AS name
             FROM public.audit_log a LEFT JOIN public.profiles u ON u.id=a.actor_user_id
            WHERE a.org_id=$1 AND a.new_row->>'leaseId'=$2::text AND a.row_id=ANY($3::text[])
              AND a.table_name='lease_paper_contracts' AND a.event_type='paper_contract_recorded'
              AND a.action='insert'`,
          [session.orgId, leaseId, ids]);
        for (const item of page.items) {
          const person = people.rows.find(row => row.id === item.contractId);
          if (person) item.uploadedBy = { id: person.uploaded_by, name: person.name };
        }
      }
      return result;
    });
    const v = value as Record<string, unknown> | null;
    if (v?.status !== "ok" || !Number.isInteger(v.total) || (v.total as number) < 0 || !Array.isArray(v.items)) return null;
    const items: PaperVoidHistory["items"] = [];
    for (const item of v.items as Record<string, unknown>[]) {
      const by = item.voidedBy as Record<string, unknown> | null;
      const files = item.files as Record<string, unknown>[] | null;
      if (!isUuid(item.contractId) || typeof item.voidedAt !== "string" || !by || !isUuid(by.id)
        || typeof item.reason !== "string" || typeof item.signedOn !== "string" || typeof item.recordedAt !== "string"
        || !Array.isArray(files) || !files.every(f => isUuid(f.id) && typeof f.name === "string" && typeof f.mime === "string" && MIMES.has(f.mime) && Number.isInteger(f.size))) return null;
      items.push({ contractId: item.contractId, voidedAt: item.voidedAt, voidedBy: { id: by.id, name: typeof by.name === "string" ? by.name : null },
        reason: item.reason, signedOn: item.signedOn, recordedAt: item.recordedAt,
        uploadedBy: item.uploadedBy as { id: string; name: string | null } | undefined,
        files: files.map(f => ({ id: f.id as string, name: f.name as string, mime: f.mime as string, size: f.size as number })) });
    }
    const more = items.length > limit, result = items.slice(0, limit), last = result.at(-1);
    return { total: v.total as number, items: result, next: more && last ? { voidedAt: last.voidedAt, contractId: last.contractId } : null };
  } catch (error) {
    if (sqlCode(error) !== "42501") logServerError("b001s3b_void_history", error);
    return null;
  }
}
