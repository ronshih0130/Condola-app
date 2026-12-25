import { parseSettlementEvidenceList } from "./deposit-settlement-evidence";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { settlementBigint, settlementMinor, SETTLEMENT_MAX_LINES } from "../lib/deposit-settlement";
import { OWNER_PARTS, type OwnerPart } from "../lib/owner-report-part";

/**
 * B-011 S1a deposit-settlement writers (design note r3, hub 20-build/receipts/b011/): open, edit the draft and send.
 * Each call is one service_role transaction around one SQL gateway (app.b011_open / app.b011_edit_draft / app.b011_send /
 * app.b011_view). A stale answer may additionally read its verified last editor in that same transaction.
 * The gateways repeat admission themselves (env/live tuple, live session, b017 'pay.record', the
 * deposit_settlement flag) after taking their locks. 1124b #320 (Ron 2026-12-02 「Split by duty」): open / edit / send also
 * require 'leases.edit' (TS here and SQL); recording refund and top-up money stays pay.record. Readers are unchanged.
 * MGT-107-AC7 as amended: admin and manager open/edit/send; admin, manager and accountant record refunds and top-ups.
 * S1b money and S1c evidence gateways remain behind deposit_settlement; no UI in S1c.
 * Nothing here sends anything, and nothing posts to the ledger (Ron PR-071, OQ-11). What a sent version counts in the owner's report: MGT-236.
 */
export type DepositSettlementStatus = { enabled: false };

/** Build-only inert status. Preserves the synchronous, always-OFF contract. */
export function getDepositSettlementStatus(session: Session): DepositSettlementStatus {
  requireOrgScope(session); // fail-closed on bad org/env
  return { enabled: false };
}

/** Fail closed without a reader client. */
export async function isDepositSettlementEnabled(
  session: Session,
  client?: Pick<import("pg").Client, "query">,
): Promise<boolean> {
  session = await guardEffectiveSession(session, "pay.record");
  requireOrgScope(session);
  if (!client) return false;
  try {
    const org = await client.query<{ id: string }>(`SELECT o.id FROM public.organizations o
      WHERE o.id=$1 AND o.environment::text=$2 AND coalesce(o.live_org_id,o.id)=$3
        AND o.feature_flags->'deposit_settlement'='true'::jsonb
        AND EXISTS (SELECT 1 FROM public.platform_settings p
          WHERE p.key='deposit_settlement' AND p.value->'enabled'='true'::jsonb
            AND jsonb_typeof(p.value->'allowed_org_ids')='array'
            AND p.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))`,
      [session.orgId, session.environment, session.liveOrgId]);
    return (org.rowCount ?? 0) === 1;
  } catch {
    return false;
  }
}

export type SettlementFailure = "disabled" | "forbidden" | "invalid" | "state" | "exists" | "conflict" | "busy" | "failed" | "limit" | "electricity_replaced";
export type SettlementPositionView = {
  versionNo: number; depositMinor: string; totalMinor: string; refundDueMinor: string; topupDueMinor: string;
  refundedMinor: string; toppedUpMinor: string; remainingRefundMinor: string; remainingTopupMinor: string;
};
export type DepositSettlementWriteResult =
  | { ok: true; settlementId: string; revision: string; draftVersion?: number; lineId?: string | null; versionNo?: number;
      cancelled?: true; evidenceId?: string; assetId?: string; position?: SettlementPositionView; replayed: boolean }
  | { ok: false; reason: "stale"; revision: string; depositMinor?: string; totalMinor?: string; lineCount?: number; lastEditorName?: string }
  /** MGT-168-AC10: nothing was sent; these bill deductions no longer match their bill, or a payment report still waits. */
  | { ok: false; reason: "bills"; lines: BillLineProblem[] }
  /** MGT-236-AC3, AC10, AC11: nothing was sent; where these deductions count for the owner isn't answered, or can't be read. */
  | { ok: false; reason: "owner_report"; problem: "unread" | "keeper" | "lines"; lines: { lineId: string; problem: "part" | "open_bill" }[] }
  | { ok: false; reason: SettlementFailure; settlementId?: string };
export type BillLineProblem = { lineId: string; problem: "changed" | "reported" };
type Deps = { transaction?: typeof svc };

const str = (value: unknown): value is string => typeof value === "string";
const uuid = (value: unknown): value is string => str(value) && isUuid(value);
const revisionText = (value: unknown): value is string => str(value) && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
const POSITION_KEYS = ["depositMinor", "totalMinor", "refundDueMinor", "topupDueMinor", "refundedMinor", "toppedUpMinor",
  "remainingRefundMinor", "remainingTopupMinor"] as const;

function sqlCode(error: unknown): unknown {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code ?? e?.cause?.code;
}

/** The position object both the writer answers and the reader carry; null when malformed. */
export function parsePosition(value: unknown): SettlementPositionView | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || !Number.isInteger(v.versionNo) || (v.versionNo as number) < 1) return null;
  if (!POSITION_KEYS.every(key => settlementBigint(v[key]))) return null;
  if (!settlementMinor(v.depositMinor) || !settlementMinor(v.totalMinor)) return null;
  const refund = BigInt(v.remainingRefundMinor as string), topup = BigInt(v.remainingTopupMinor as string);
  if (refund > BigInt(0) && topup > BigInt(0)) return null;
  // The gross figures of the sent version: refund due = max(0, D − T), top-up due = max(0, T − D) (G7).
  const gross = BigInt(v.depositMinor as string) - BigInt(v.totalMinor as string);
  if (v.refundDueMinor !== (gross > BigInt(0) ? gross : BigInt(0)).toString() || v.topupDueMinor !== (gross < BigInt(0) ? -gross : BigInt(0)).toString()) return null;
  const net = BigInt(v.depositMinor as string) - BigInt(v.totalMinor as string) - BigInt(v.refundedMinor as string) + BigInt(v.toppedUpMinor as string);
  if (refund - topup !== net) return null;
  return v as unknown as SettlementPositionView;
}

/** Strict mapping of a gateway answer. Anything unexpected is a failure, never a success. */
export function parseWriteAnswer(op: "open" | "edit" | "send" | "attach", value: unknown): DepositSettlementWriteResult {
  const v = value as Record<string, unknown> | null;
  const status = v?.status;
  if (status === "saved" && uuid(v?.settlementId) && revisionText(String(v?.revision ?? "")) && typeof v?.replayed === "boolean") {
    const revision = String(v.revision);
    if (op === "send") {
      const position = parsePosition(v.position);
      if (!Number.isInteger(v.versionNo) || (v.versionNo as number) < 1 || !position || position.versionNo !== v.versionNo) return { ok: false, reason: "failed" };
      return { ok: true, settlementId: v.settlementId, revision, versionNo: v.versionNo as number, position, replayed: v.replayed };
    }
    if (op === "attach") {
      if (!uuid(v.evidenceId) || !uuid(v.assetId) || !uuid(v.lineId) || !Number.isInteger(v.draftVersion) || (v.draftVersion as number) < 1) return { ok: false, reason: "failed" };
      return { ok: true, settlementId: v.settlementId, revision, draftVersion: v.draftVersion as number, lineId: v.lineId,
        evidenceId: v.evidenceId, assetId: v.assetId, replayed: v.replayed };
    }
    if (op === "edit" && v.cancelled === true && v.draftVersion === null && Number.isInteger(v.versionNo) && (v.versionNo as number) > 0)
      return { ok: true, settlementId: v.settlementId, revision, versionNo: v.versionNo as number, cancelled: true, replayed: v.replayed };
    if (!Number.isInteger(v.draftVersion) || (v.draftVersion as number) < 1) return { ok: false, reason: "failed" };
    if (op === "edit" && !(v.lineId === null || v.lineId === undefined || uuid(v.lineId))) return { ok: false, reason: "failed" };
    return { ok: true, settlementId: v.settlementId, revision, draftVersion: v.draftVersion as number,
      lineId: op === "edit" ? (v.lineId as string | null | undefined) ?? null : undefined, replayed: v.replayed };
  }
  if (status === "stale" && revisionText(String(v?.revision ?? ""))) {
    const out: DepositSettlementWriteResult = { ok: false, reason: "stale", revision: String(v!.revision) };
    if (op === "send" && settlementMinor(v!.depositMinor) && settlementBigint(v!.totalMinor) && Number.isInteger(v!.lineCount))
      return { ...out, depositMinor: v!.depositMinor as string, totalMinor: v!.totalMinor as string, lineCount: v!.lineCount as number };
    return out;
  }
  if (status === "bills" && op === "send" && Array.isArray(v?.lines) && v.lines.length > 0
    && v.lines.every((line: Record<string, unknown> | null) => uuid(line?.lineId) && (line?.problem === "changed" || line?.problem === "reported")))
    return { ok: false, reason: "bills", lines: v.lines.map((line: BillLineProblem) => ({ lineId: line.lineId, problem: line.problem })) };
  if (status === "owner_report" && op === "send" && (v?.problem === "unread" || v?.problem === "keeper" || v?.problem === "lines") && Array.isArray(v.lines)
    && v.lines.every((line: Record<string, unknown> | null) => uuid(line?.lineId) && (line?.problem === "part" || line?.problem === "open_bill")))
    return { ok: false, reason: "owner_report", problem: v.problem, lines: v.lines.map(line => ({ lineId: line.lineId, problem: line.problem })) };
  if (status === "exists" && uuid(v?.settlementId)) return { ok: false, reason: "exists", settlementId: v!.settlementId as string };
  if (status === "disabled" || status === "invalid" || status === "state" || status === "conflict" || status === "limit" || status === "electricity_replaced") return { ok: false, reason: status };
  logServerError("b011_write", new Error(`Unexpected settlement answer ${String(status)}`));
  return { ok: false, reason: "failed" };
}

/** A custom-role denial from the mapped guard becomes the documented `forbidden` result, never a rejection. */
function denied(error: unknown): null {
  if (error instanceof FlowError) return null;
  throw error;
}

/**
 * After the mapped guard: a staff writer with a well-formed scope, else null (forbidden).
 * 1124b #320, Ron 2026-12-02 「Split by duty」: settlement-terms writers (open, edit, evidence, send) also need
 * leases.edit; recording refund money ("money") stays pay.record only.
 */
async function staffScope(session: Session | null, duty: "terms" | "money" = "terms"): Promise<Session | null> {
  if (!session || session.kind !== "staff") return null;
  try { assertPerm(session, "pay.record"); } catch { return null; }
  if (duty === "terms") {
    session = await guardEffectiveSession(session, "leases.edit").catch(denied);
    if (!session) return null;
    try { assertPerm(session, "leases.edit"); } catch { return null; }
  }
  if (!uuid(session.orgId) || !uuid(session.liveOrgId) || !uuid(session.sessionId) || !uuid(session.userId)
    || !["live", "sandbox"].includes(session.environment)) return null;
  return session;
}

/** Taking a bill from the deposit has a switch of its own: the company's flag and the platform's row with its list. No row, a wrong value or a
 * failed read is closed. The app role can't call the gateways, so asking here, in the transaction that writes, is enough. */
export const DEPOSIT_BILLS_FLAG = "deposit_settles_bills";
type Reader = Pick<import("pg").Client, "query">;
const billsOpen = async (client: Reader, session: Session) =>
  (await client.query<{ on: boolean }>(DAILY_OPS_FLAG_SQL, [session.orgId, DEPOSIT_BILLS_FLAG])).rows[0]?.on === true;

/** Closed while a draft held a bill: only what the settlement sent last already took may be sent again, or less. The settlement's tables can be
 * read through its gateway alone. No draft means that there is nothing to send. A draft without such a line never asks the switch, so an
 * unreadable switch doesn't hold it up. Lines that can't be read, or another settlement's, are refused while the switch is closed. */
async function billsBeyondSent(client: Reader, session: Session, form: { leaseId: string; settlementId: string }): Promise<DepositSettlementWriteResult | null> {
  const { rows } = await client.query<{ same: boolean; result: { draft?: { snapshot?: { lines?: unknown } } | null } | null }>(
    `SELECT v.result, v.result->>'settlementId' = $6::uuid::text AS same
       FROM (SELECT app.b011_view($1::uuid,$2::uuid,$3::text,$4::uuid,'staff',$5::uuid) AS result) v`,
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.leaseId, form.settlementId]);
  const view = rows[0]?.same === true ? rows[0].result : null;
  if (view?.draft === null) return null;
  const lines = view?.draft?.snapshot?.lines;
  if (!Array.isArray(lines)) return await billsOpen(client, session) ? null : { ok: false, reason: "disabled" };
  const taken = (lines as { lineId: string; amountMinor: string; sourceInvoiceId?: string | null }[]).filter(line => line.sourceInvoiceId);
  if (!taken.length) return null;
  const sent = new Map((await client.query<{ id: string; part: string }>("SELECT id::text, deposit_settled_minor::text AS part FROM public.invoices WHERE org_id=$1 AND id=ANY($2::uuid[])",
    [session.orgId, taken.map(line => line.sourceInvoiceId)])).rows.map(row => [row.id, BigInt(row.part)]));
  const more = taken.filter(line => BigInt(line.amountMinor) > (sent.get(line.sourceInvoiceId!) ?? BigInt(0)));
  return more.length && !await billsOpen(client, session) ? { ok: false, reason: "bills", lines: more.map(line => ({ lineId: line.lineId, problem: "changed" })) } : null;
}

async function call(session: Session, sql: string, params: unknown[], op: "open" | "edit" | "send" | "attach", deps: Deps, target?: Target,
  refuse?: (client: Reader) => Promise<DepositSettlementWriteResult | null>, setting?: { name: "app.deposit_owner_answers" | "app.deposit_owner_part"; value: string }): Promise<DepositSettlementWriteResult> {
  let staleWithoutName: Extract<DepositSettlementWriteResult, { reason: "stale" }> | undefined;
  try {
    const result = await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
      // MGT-236: the signature of the writers stays, so the release before works on this database. For this transaction only.
      if (setting) await client.query("SELECT set_config($1,$2,true)", [setting.name, setting.value]);
      const refused = await refuse?.(client);
      if (refused) return refused;
      const answer = parseWriteAnswer(op, (await client.query<{ result: unknown }>(sql, params)).rows[0]?.result ?? null);
      // The gateway admitted and locked this settlement. Only a newer revision establishes someone changed it;
      // replay-key conflicts and same-revision figure mismatches do not establish a last editor.
      if (!answer.ok && answer.reason === "stale" && target && BigInt(answer.revision) > BigInt(target.expectedRevision)) {
        staleWithoutName = answer;
        const name = (await client.query<{ name: string | null }>(
          "SELECT app.b011_stale_editor($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::bigint) AS name",
          [session.orgId, session.liveOrgId, session.environment, session.sessionId, target.leaseId, target.settlementId, answer.revision],
        )).rows[0]?.name;
        if (typeof name === "string" && name.trim()) return { ...answer, lastEditorName: name.trim() };
      }
      return answer;
    });
    return result;
  } catch (error) {
    // An optional name lookup must not turn an already admitted stale answer into a generic write failure.
    // svc has rolled back the transaction; a stale gateway answer did not write anything.
    if (staleWithoutName) {
      logServerError("b011_stale_editor", error);
      return staleWithoutName;
    }
    const code = sqlCode(error);
    if (code === "42501") return { ok: false, reason: "forbidden" };
    if (code === "55P03") return { ok: false, reason: "busy" };
    logServerError(`b011_${op}`, error);
    return { ok: false, reason: "failed" };
  }
}

/** PR-097(a): SQL owns the received deposit. depositHeldMinor is accepted only for exact legacy request replay. */
export async function openSettlement(input: Session, form: { requestId: string; leaseId: string; depositHeldMinor?: string }, deps: Deps = {}): Promise<DepositSettlementWriteResult> {
  const guard = guardEffectiveSession(input, "pay.record");
  const session = await staffScope(await guard.catch(denied));
  if (!session) return { ok: false, reason: "forbidden" };
  {
    if (!form || !uuid(form.requestId) || !uuid(form.leaseId) || (form.depositHeldMinor !== undefined && !settlementMinor(form.depositHeldMinor))) return { ok: false, reason: "invalid" };
    return call(session, "SELECT app.b011_open($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::bigint) AS result",
      [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId, form.leaseId, form.depositHeldMinor ?? null], "open", deps);
  }
}

export type DraftEdit =
  | { op: "save_line"; lineId?: string | null; category: string; amountMinor: string; note?: string | null; sourceLeaseChargeId?: string | null; ownerPart?: OwnerPart }
  /** MGT-236-AC11: who holds the deposit, answered for this settlement. */
  | { op: "set_keeper"; keeper: "company" | "owner" }
  | { op: "remove_line"; lineId: string }
  | { op: "set_deposit"; depositHeldMinor: string }
  | { op: "begin_correction" | "cancel_correction" };
type Target = { requestId: string; leaseId: string; settlementId: string; expectedRevision: string };

/** MGT-107-AC1/AC5: edit the open draft, or open a correction (version N+1) of a sent settlement. */
export async function addOrUpdateLine(input: Session, form: Target & DraftEdit, deps: Deps = {}): Promise<DepositSettlementWriteResult> {
  const guard = guardEffectiveSession(input, "pay.record");
  const session = await staffScope(await guard.catch(denied));
  if (!session) return { ok: false, reason: "forbidden" };
  {
    if (!form || !uuid(form.requestId) || !uuid(form.leaseId) || !uuid(form.settlementId) || !revisionText(form.expectedRevision))
      return { ok: false, reason: "invalid" };
    let line: string | null = null, category: string | null = null, amount: string | null = null, note: string | null = null;
    let charge: string | null = null;
    const deposit = null;
    if (form.op === "save_line") {
      category = typeof form.category === "string" ? form.category.trim() : "";
      note = form.note === undefined || form.note === null ? "" : typeof form.note === "string" ? form.note.trim() : "\u0000";
      if (!category || category.length > 180 || note === "\u0000" || note.length > 4000 || !settlementMinor(form.amountMinor) || form.amountMinor === "0"
        || (form.lineId !== undefined && form.lineId !== null && !uuid(form.lineId))
        || (form.sourceLeaseChargeId !== undefined && form.sourceLeaseChargeId !== null && !uuid(form.sourceLeaseChargeId))
        || (form.ownerPart !== undefined && !OWNER_PARTS.includes(form.ownerPart)))
        return { ok: false, reason: "invalid" };
      line = form.lineId ?? null; amount = form.amountMinor; charge = form.sourceLeaseChargeId ?? null;
    } else if (form.op === "remove_line") {
      if (!uuid(form.lineId)) return { ok: false, reason: "invalid" };
      line = form.lineId;
    } else if (form.op === "set_keeper") {
      if (form.keeper !== "company" && form.keeper !== "owner") return { ok: false, reason: "invalid" };
      category = form.keeper;
    } else if (form.op === "set_deposit") {
      if (!settlementMinor(form.depositHeldMinor)) return { ok: false, reason: "invalid" };
      return { ok: false, reason: "invalid" }; // Spec-Change: PR-097(a), receipt source only.
    } else if (form.op !== "begin_correction" && form.op !== "cancel_correction") return { ok: false, reason: "invalid" };
    return call(session, `SELECT app.b011_edit_draft($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9::text,
        $10::uuid,$11::text,$12::bigint,$13::text,$14::uuid,$15::bigint) AS result`,
      [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId, form.leaseId, form.settlementId,
        form.expectedRevision, form.op, line, category, amount, note, charge, deposit], "edit", deps, form, undefined,
      form.op === "save_line" && form.ownerPart ? { name: "app.deposit_owner_part", value: form.ownerPart } : undefined);
  }
}

/** MGT-170: all deduction terms are derived by the settlement writer under its lease lock. MGT-170-AC8: with `byHand`, staff entered the
 * tenant's part of a period that can't be taken over; the writer keeps the link and checks everything else as before. */
export async function addPostLeaseElectricity(input:Session,form:Target & {registrationId:string;byHand?:{category:string;amountMinor:string;note?:string|null}},deps:Deps={}):Promise<DepositSettlementWriteResult> {
  const guard = guardEffectiveSession(input, "pay.record");
  const session = await staffScope(await guard.catch(denied));
  if(!session)return {ok:false,reason:"forbidden"};
  if(!form||!uuid(form.requestId)||!uuid(form.leaseId)||!uuid(form.settlementId)||!uuid(form.registrationId)||!revisionText(form.expectedRevision))
    return {ok:false,reason:"invalid"};
  const own=form.byHand,category=typeof own?.category==="string"?own.category.trim():"",note=typeof own?.note==="string"?own.note.trim():"";
  if(own&&(!category||category.length>180||note.length>4000||!settlementMinor(own.amountMinor)||own.amountMinor==="0"))return {ok:false,reason:"invalid"};
  return call(session,`SELECT app.b011_edit_draft($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,
    'add_electricity',$9::uuid,$10::text,$11::bigint,$12::text,NULL,NULL) AS result`,
    [session.orgId,session.liveOrgId,session.environment,session.sessionId,form.requestId,form.leaseId,form.settlementId,form.expectedRevision,form.registrationId,
      own?category:null,own?own.amountMinor:null,own?note:null],"edit",deps,form);
}

/** MGT-157-AC9: take an unpaid bill from the deposit. The writer reads the bill and what is still owed on it, under its locks. */
export async function addUnpaidBill(input: Session, form: Target & { invoiceId: string }, deps: Deps = {}): Promise<DepositSettlementWriteResult> {
  const guard = guardEffectiveSession(input, "pay.record");
  const session = await staffScope(await guard.catch(denied));
  if (!session) return { ok: false, reason: "forbidden" };
  if (!form || ![form.requestId, form.leaseId, form.settlementId, form.invoiceId].every(uuid) || !revisionText(form.expectedRevision)) return { ok: false, reason: "invalid" };
  return call(session, `SELECT app.b011_edit_draft($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,
    'add_bill',$9::uuid,NULL,NULL,NULL,NULL,NULL) AS result`,
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId, form.leaseId, form.settlementId, form.expectedRevision, form.invoiceId], "edit", deps, form,
    async client => await billsOpen(client, session) ? null : { ok: false, reason: "disabled" });
}

/** MGT-107-AC7 / MGT-131-AC6: attach verified evidence to one live draft line. */
export async function attachEvidence(input: Session, form: Target & {
  evidenceId: string; lineId: string;
  source: { kind: "handover_attachment"; recordId: string; versionId: string; attachmentId: string }
    | { kind: "settlement_upload"; completedUploadId: string };
}, deps: Deps = {}): Promise<DepositSettlementWriteResult> {
  const guard = guardEffectiveSession(input, "pay.record");
  const session = await staffScope(await guard.catch(denied));
  if (!session) return { ok: false, reason: "forbidden" };
  if (!form || !uuid(form.requestId) || !uuid(form.leaseId) || !uuid(form.settlementId) || !uuid(form.lineId)
    || !uuid(form.evidenceId) || !revisionText(form.expectedRevision) || !form.source) return { ok: false, reason: "invalid" };
  const source = form.source;
  if (source.kind === "handover_attachment" ? ![source.recordId, source.versionId, source.attachmentId].every(uuid)
    : source.kind !== "settlement_upload" || !uuid(source.completedUploadId)) return { ok: false, reason: "invalid" };
  return call(session, `SELECT app.b011_attach_evidence($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,
    $8::bigint,$9::uuid,$10::uuid,$11::text,$12::uuid,$13::uuid,$14::uuid,$15::uuid) AS result`,
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId, form.leaseId, form.settlementId,
      form.expectedRevision, form.lineId, form.evidenceId, source.kind, source.kind === "settlement_upload" ? source.completedUploadId : null,
      source.kind === "handover_attachment" ? source.recordId : null, source.kind === "handover_attachment" ? source.versionId : null,
      source.kind === "handover_attachment" ? source.attachmentId : null], "attach", deps, form);
}

/** MGT-168-AC3: audited draft-only detach/restore of the same evidence link. */
export async function changeEvidence(input: Session, form: Target & {
  op: "detach_evidence" | "restore_evidence"; lineId: string; evidenceId: string;
}, deps: Deps = {}): Promise<DepositSettlementWriteResult> {
  const guard = guardEffectiveSession(input, "pay.record");
  const session = await staffScope(await guard.catch(denied));
  if (!session) return { ok: false, reason: "forbidden" };
  if (!form || ![form.requestId,form.leaseId,form.settlementId,form.lineId,form.evidenceId].every(uuid)
    || !revisionText(form.expectedRevision) || !["detach_evidence","restore_evidence"].includes(form.op)) return { ok: false, reason: "invalid" };
  return call(session, `SELECT app.b011_change_evidence($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9::uuid,$10::uuid,$11::text) AS result`,
    [session.orgId,session.liveOrgId,session.environment,session.sessionId,form.requestId,form.leaseId,form.settlementId,
      form.expectedRevision,form.lineId,form.evidenceId,form.op], "attach", deps, form);
}

/** MGT-107-AC3/AC4/AC7: send 「送出給租客和屋主」. The figures the user saw must equal the locked recomputation. */
export async function finalizeSettlement(input: Session, form: Omit<Target, "expectedRevision"> & {
  expectedReceiptSourceRevision?: string; expectedRevision: string; expectedDepositMinor: string; expectedTotalDeductionMinor: string; expectedLineCount: number;
}, deps: Deps = {}): Promise<DepositSettlementWriteResult> {
  const guard = guardEffectiveSession(input, "pay.record");
  const session = await staffScope(await guard.catch(denied));
  if (!session) return { ok: false, reason: "forbidden" };
  {
    if (!form || !uuid(form.requestId) || !uuid(form.leaseId) || !uuid(form.settlementId) || !revisionText(form.expectedRevision)
      || !settlementMinor(form.expectedReceiptSourceRevision) || !settlementMinor(form.expectedDepositMinor) || !settlementMinor(form.expectedTotalDeductionMinor)
      || !Number.isInteger(form.expectedLineCount) || form.expectedLineCount < 0 || form.expectedLineCount > SETTLEMENT_MAX_LINES)
      return { ok: false, reason: "invalid" };
    return call(session, `SELECT app.b011_send($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9::bigint,$10::bigint,$11::int,$12::bigint) AS result`,
      [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId, form.leaseId, form.settlementId,
        form.expectedRevision, form.expectedDepositMinor, form.expectedTotalDeductionMinor, form.expectedLineCount, form.expectedReceiptSourceRevision], "send", deps, form,
      client => billsBeyondSent(client, session, form), { name: "app.deposit_owner_answers", value: "1" });
  }
}

export type RefundResult =
  | { ok: true; paymentId: string; settlementId: string; revision: string; position: SettlementPositionView; replayed: boolean }
  | { ok: false; reason: "over_refund"; remainingRefundMinor: string; refundedMinor: string; toppedUpMinor: string }
  | { ok: false; reason: SettlementFailure | "limit" | "unavailable" };
const REFUND_METHODS = ["bank_transfer", "cash", "other"] as const;
const isoDay = /^\d{4}-\d{2}-\d{2}$/;

/** Strict mapping of an app.b011_record_refund answer. */
export function parseRefundAnswer(value: unknown): RefundResult {
  const v = value as Record<string, unknown> | null;
  const status = v?.status;
  if (status === "recorded" && uuid(v?.paymentId) && uuid(v?.settlementId) && revisionText(String(v?.revision ?? "")) && typeof v?.replayed === "boolean") {
    const position = parsePosition(v.position);
    if (!position) return { ok: false, reason: "failed" };
    return { ok: true, paymentId: v.paymentId, settlementId: v.settlementId, revision: String(v.revision), position, replayed: v.replayed };
  }
  if (status === "over_refund" && [v?.remainingRefundMinor, v?.refundedMinor, v?.toppedUpMinor].every(settlementBigint))
    return { ok: false, reason: "over_refund", remainingRefundMinor: v!.remainingRefundMinor as string, refundedMinor: v!.refundedMinor as string, toppedUpMinor: v!.toppedUpMinor as string };
  if (status === "disabled" || status === "invalid" || status === "state" || status === "conflict" || status === "limit" || status === "unavailable")
    return { ok: false, reason: status };
  logServerError("b011_record_refund", new Error(`Unexpected refund answer ${String(status)}`));
  return { ok: false, reason: "failed" };
}

/**
 * MGT-107-AC6 記錄已退 (refund, S1b): amount, date and method; the owner pays outside the app. Ceiling: the remaining 應退
 * net of recorded money (Ron PR-071). A top-up goes through the MO-TOPUP writer (recordDepositTopup, MGT-151).
 */
export async function recordPayment(input: Session, form: { leaseId: string; settlementId: string; requestId: string;
  amountMinor: string; paidOn: string; method: (typeof REFUND_METHODS)[number]; proofIntentId?: string | null }, deps: Deps = {}): Promise<RefundResult> {
  const guard = guardEffectiveSession(input, "pay.record");
  const session = await staffScope(await guard.catch(denied), "money");
  if (!session) return { ok: false, reason: "forbidden" };
  if (!form || !uuid(form.requestId) || !uuid(form.leaseId) || !uuid(form.settlementId) || !settlementMinor(form.amountMinor) || form.amountMinor === "0"
    || typeof form.paidOn !== "string" || !isoDay.test(form.paidOn) || !REFUND_METHODS.includes(form.method) || (form.proofIntentId != null && !uuid(form.proofIntentId))) return { ok: false, reason: "invalid" };
  try {
    const result = await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
      return (await client.query<{ result: unknown }>(
        form.proofIntentId ? "SELECT app.b011_record_refund_with_proof($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9::date,$10::text,$11::uuid) AS result" : "SELECT app.b011_record_refund($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9::date,$10::text) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId, form.leaseId, form.settlementId,
          form.amountMinor, form.paidOn, form.method, ...(form.proofIntentId ? [form.proofIntentId] : [])])).rows[0]?.result ?? null;
    });
    return parseRefundAnswer(result);
  } catch (error) {
    const code = sqlCode(error);
    if (code === "42501") return { ok: false, reason: "forbidden" };
    if (code === "55P03") return { ok: false, reason: "busy" };
    logServerError("b011_record_refund", error);
    return { ok: false, reason: "failed" };
  }
}

export type SettlementRead =
  | { state: "off" | "none" | "forbidden" | "unavailable" }
  | { state: "ready"; view: Record<string, unknown> & { settlementId: string; position: SettlementPositionView | null } };

const offered = (bill: { state?: unknown } | null) => bill?.state === "open" || bill?.state === "sent_locked";

/** OWN-22-AC1/AC3/AC4/AC5, TEN-48-AC1/AC2/AC4/AC5, MGT-107-AC3: one version history for staff, the tenant and the owner. */
export async function depositSettlementView(input: Session, leaseId: string, deps: Deps = {}): Promise<SettlementRead> {
  // Tenants and owners pass through the guard unchanged (portal authority is the gateway's lease / property check).
  const guard = guardEffectiveSession(input, "pay.record");
  const session = await guard.catch(denied);
  if (!session) return { state: "forbidden" };
  try {
    if (session.kind === "staff") assertPerm(session, "pay.record");
    if (!uuid(session.orgId) || !uuid(session.liveOrgId) || !uuid(session.sessionId) || !uuid(leaseId)
      || !["live", "sandbox"].includes(session.environment)) return { state: "forbidden" };
    const view = await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      // MGT-236-AC14: with the voided entries under 租客應補, marked. A page that doesn't ask gets only those that count.
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true),set_config('app.deposit_voided_entries','1',true)", [session.orgId, session.environment]);
      const result = (await client.query<{ result: unknown }>("SELECT app.b011_view($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, session.kind, leaseId])).rows[0]?.result ?? null;
      // The gateway admits everybody on the lease. The money is for the tenants who sign it, as for its photos and top-ups (TEN-52-AC3).
      if (result !== null && session.kind === "tenant" && !(await client.query(`SELECT 1 FROM public.lease_parties lp
        JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
        WHERE lp.org_id=$1 AND lp.lease_id=$2 AND lp.role IN ('primary','co_tenant') AND c.user_id=$3 AND c.is_tenant AND c.archived_at IS NULL LIMIT 1`,
        [session.orgId, leaseId, session.userId])).rowCount) throw new FlowError("errors.forbidden");
      return result;
    }, { isolation: "repeatable read" });
    if (view === null) return { state: "none" };
    const v = view as Record<string, unknown>;
    if (!uuid(v.settlementId) || v.leaseId !== leaseId || v.canEdit !== (session.kind === "staff") || !Array.isArray(v.versions))
      throw new Error("Invalid settlement view");
    const position = v.position === null ? null : parsePosition(v.position);
    if (v.position !== null && !position) throw new Error("Invalid settlement position");
    if (session.kind !== "staff" && (v.draft !== null || v.agreedDepositMinor !== null || "postLeaseElectricity" in v || "unpaidBills" in v)) throw new Error("Staff-only fields in a portal view");
    const normalizeLines = (lines: unknown) => {
      if (!Array.isArray(lines)) throw new Error("Invalid settlement lines");
      return lines.map((line: Record<string, unknown>) => {
        if (!line || typeof line !== "object") throw new Error("Invalid settlement line");
        return { ...line, evidence: parseSettlementEvidenceList(line.evidence, session.kind === "staff") };
      });
    };
    const versions = v.versions.map((version: Record<string, unknown>) => ({ ...version, lines: normalizeLines(version.lines) }));
    let draft = v.draft;
    if (draft && typeof draft === "object") {
      const d = draft as Record<string, unknown>, snapshot = d.snapshot as Record<string, unknown>;
      if (!snapshot) throw new Error("Invalid settlement draft");
      draft = { ...d, snapshot: { ...snapshot, lines: normalizeLines(snapshot.lines) } };
    }
    // With the switch closed no bill is offered. One that a draft holds, or that was settled, stays.
    let bills = v.unpaidBills;
    if (Array.isArray(bills) && bills.some(offered) && !await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return billsOpen(client, session);
    }).catch(() => false)) bills = bills.filter(bill => !offered(bill));
    return { state: "ready", view: { ...v, ...("unpaidBills" in v ? { unpaidBills: bills } : {}), versions, draft, settlementId: v.settlementId, position } };
  } catch (error) {
    if (sqlCode(error) === "42501" || (error instanceof FlowError && error.key === "errors.forbidden")) return { state: "forbidden" };
    logServerError("b011_view", error);
    return { state: "unavailable" };
  }
}
