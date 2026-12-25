import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { assertPerm, can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { bigintMinor, latestLocalToday, TOPUP_MAX_MINOR, TOPUP_NOTE_MAX, topupDateAllowed, topupMinorWithinCap } from "../lib/deposit-topup";

/**
 * MF-3 / MGT-151-AC1…AC5 (MO-TOPUP, 租約 › {租客} › 退租結算). One admitted SQL snapshot per read and one
 * gateway call per write: app.b011_topup_view / app.b011_record_topup (B-011 S1b, 20261123180000) repeat the B-011
 * admission themselves (env/live tuple, live session, b017 pay.record, `deposit_settlement` flag) after their locks.
 * The MF-3 entry points app.mf3_topup_* no longer have service_role EXECUTE. brand_v3 gates the presentation.
 * Money (design note r4-s1b, Ron PR-071): owedMinor = max(0, (T − D) + recorded refunds), paidMinor = recorded top-ups,
 * owed − paid = the remaining 應補. Each entry is capped at TOPUP_MAX_MINOR; the running total is bounded only by bigint
 * (B011-R12/R14).
 * Recording is pay.record (admin, manager, accountant); the tenant and the owner read the same version.
 * No payment method is taken or stored, and nothing is sent outside the app.
 */
export type TopupEntry = {
  id: string; amountMinor: string; receivedOn: string;
  /** MGT-236-AC14: it no longer counts. Staff get who, when and why; the tenant and the owner the mark alone. */ voided?: true | { reason: string; by: string; on: string };
  /** Staff only: a part of it counts in the owner's report. */ counted?: boolean;
};
export type TopupView = {
  settlementId: string; leaseId: string; tenant: string | null; currency: string; minorUnit: number;
  depositMinor: string; deductionMinor: string; owedMinor: string; paidMinor: string;
  entries: TopupEntry[]; canRecord: boolean;
  /** MGT-236, staff only: who receives what the tenant pays here, by the lease's payment setting. */ collector?: "company" | "owner";
  /** MGT-236-AC14, staff only: this person may void an entry (pay.reverse). The gateway decides again. */ canVoid?: boolean;
};
export type TopupRead = { state: "off" | "none" | "forbidden" | "unavailable" } | { state: "ready"; view: TopupView };
export type TopupInput = {
  leaseId: string; settlementId: string; requestId: string; amountMinor: string; receivedOn: string; note?: string | null;
};
export type TopupResult =
  | { ok: true; paidMinor: string; overMinor: string; replayed: boolean }
  | { ok: false; reason: "off" | "forbidden" | "invalid" | "conflict" | "failed" };
export type VoidTopupInput = { leaseId: string; settlementId: string; topupId: string; requestId: string; reason: string };
/** conflict: it was voided in the meantime, or this request was used for something else. */
export type VoidTopupResult = { ok: true; replayed: boolean } | { ok: false; reason: "off" | "forbidden" | "invalid" | "conflict" | "failed" };
type Deps = { v3?: typeof brandV3ReadForOrg; transaction?: typeof svc };
type Kind = Session["kind"];

const MAX_MINOR = BigInt(TOPUP_MAX_MINOR);
/** At most this many top-ups per settlement (B011-R12); the 101st is refused as a save failure. */
export const TOPUP_MAX_ENTRIES = 100;
const day = /^\d{4}-\d{2}-\d{2}$/;
const str = (value: unknown): value is string => typeof value === "string";
const uuid = (value: unknown): value is string => str(value) && isUuid(value);

/** svc rethrows DB errors through mapDbError, which keeps the SQLSTATE in `cause.code`. */
function sqlDenied(error: unknown): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === "42501" || e?.cause?.code === "42501";
}
const denied = (error: unknown) => sqlDenied(error) || (error instanceof FlowError && error.key === "errors.forbidden");

/** Never a reason or a name on a page of the tenant or the owner, whatever the answer holds. */
function voidedMark(value: unknown, kind: Kind): boolean {
  if (value === undefined) return true;
  if (kind !== "staff") return value === true;
  const v = value as Record<string, unknown> | null;
  return !!v && typeof v === "object" && Object.keys(v).length === 3 && str(v.reason) && v.reason !== "" && str(v.by) && str(v.on) && day.test(v.on);
}

export function parseTopupView(value: unknown, leaseId: string, kind: Kind): TopupView | null {
  if (value === null || value === undefined) return null;
  const v = value as Record<string, unknown>;
  if (!v || typeof v !== "object" || v.leaseId !== leaseId || !uuid(v.settlementId) || !(v.tenant === null || str(v.tenant))
    || !str(v.currency) || !/^[A-Z]{3}$/.test(v.currency) || !Number.isInteger(v.minorUnit) || (v.minorUnit as number) < 0
    || (v.minorUnit as number) > 4 || ![v.depositMinor, v.deductionMinor, v.owedMinor, v.paidMinor].every(bigintMinor)
    || typeof v.canRecord !== "boolean" || (kind !== "staff" && v.canRecord) || (kind !== "staff" && v.tenant !== null) || !Array.isArray(v.entries)
    || (v.collector !== undefined && (kind !== "staff" || (v.collector !== "company" && v.collector !== "owner")))
    || (v.entries as unknown[]).length > TOPUP_MAX_ENTRIES
    // Shown while anything is owed or any top-up is recorded (PR-071: recorded money never disappears).
    || (BigInt(v.owedMinor as string) <= BigInt(0) && (v.entries as unknown[]).length === 0)
    // 記錄已收 exactly while a remaining 應補 is left, and only for staff (B011-R13; Codex B011B-C01).
    || v.canRecord !== (kind === "staff" && BigInt(v.owedMinor as string) > BigInt(v.paidMinor as string)))
    throw new Error("Invalid top-up view");
  let sum = BigInt(0);
  for (const row of v.entries as Record<string, unknown>[]) {
    if (!row || !uuid(row.id) || !topupMinorWithinCap(row.amountMinor) || !str(row.receivedOn) || !day.test(row.receivedOn)
      || Object.keys(row).some(key => !["id", "amountMinor", "receivedOn", "voided", "counted"].includes(key))
      || (row.counted !== undefined && (kind !== "staff" || typeof row.counted !== "boolean" || row.voided !== undefined))
      || !voidedMark(row.voided, kind)) throw new Error("Invalid top-up entry");
    if (row.voided === undefined) sum += BigInt(row.amountMinor);
  }
  // MGT-151-AC2: 已補 is the sum of the listed entries, without the voided ones (MGT-236-AC14).
  if (sum.toString() !== v.paidMinor) throw new Error("Top-up sum mismatch");
  return v as TopupView;
}

async function admit(input: Session, deps: Deps): Promise<Session | { state: "off" | "forbidden" }> {
  if (!(await (deps.v3 ?? brandV3ReadForOrg)(input.orgId))) return { state: "off" };
  // B-017: the effective session first (one literal guard for all three apps); staff then need pay.record.
  // B011-R05: staff need pay.record through their effective (custom or native) role; portal sessions pass unchanged.
  const session = await guardEffectiveSession(input, "pay.record");
  if (session.kind === "staff") assertPerm(session, "pay.record");
  if (!uuid(session.orgId) || !uuid(session.liveOrgId) || !uuid(session.sessionId)
    || !["live", "sandbox"].includes(session.environment)) return { state: "forbidden" };
  return session;
}

/** MGT-151-AC1/AC2: the same version for staff, the tenant and the owner of this lease. */
export async function depositTopupView(input: Session, leaseId: string, deps: Deps = {}): Promise<TopupRead> {
  try {
    const session = await admit(input, deps);
    if ("state" in session) return session;
    if (!uuid(leaseId)) return { state: "forbidden" };
    const view = await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      await client.query("SET LOCAL lock_timeout = '1s'");
      // MGT-236-AC14: this page shows voided entries. A page that doesn't ask gets only those that count.
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true),set_config('app.deposit_voided_entries','1',true)", [session.orgId, session.environment]);
      const row = (await client.query<{ result: unknown }>(
        "SELECT app.b011_topup_view($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, session.kind, leaseId],
      )).rows[0];
      if (!row) throw new Error("Missing top-up snapshot");
      return parseTopupView(row.result, leaseId, session.kind);
    }, { isolation: "repeatable read" });
    return view ? { state: "ready", view: session.kind === "staff" ? { ...view, canVoid: can(session, "pay.reverse") } : view } : { state: "none" };
  } catch (error) {
    if (denied(error)) return { state: "forbidden" };
    logServerError("mf3_topup_view", error);
    return { state: "unavailable" };
  }
}

/** MGT-151-AC1/AC3/AC4/AC5. Over 應補 still saves (the sheet asks first); a retry with the same requestId replays. */
export async function recordDepositTopup(input: Session, form: TopupInput, deps: Deps = {}): Promise<TopupResult> {
  try {
    const session = await admit(input, deps);
    if ("state" in session) return { ok: false, reason: session.state };
    if (session.kind !== "staff") return { ok: false, reason: "forbidden" };
    const note = typeof form?.note === "string" ? form.note.trim() : "";
    if (!form || !uuid(form.leaseId) || !uuid(form.settlementId) || !uuid(form.requestId)
      || !str(form.amountMinor) || !/^[1-9][0-9]{0,15}$/.test(form.amountMinor) || BigInt(form.amountMinor) > MAX_MINOR
      // Not after today anywhere (UTC+14); the gateway then applies the org-local today exactly.
      || !str(form.receivedOn) || !topupDateAllowed(form.receivedOn, latestLocalToday()) || note.length > TOPUP_NOTE_MAX
      || (form.note !== undefined && form.note !== null && typeof form.note !== "string")) return { ok: false, reason: "invalid" };
    const result = await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SET LOCAL lock_timeout = '2s'");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
      return (await client.query<{ result: Record<string, unknown> | null }>(
        `SELECT app.b011_record_topup($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::bigint,$9::date,$10::text) AS result`,
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId,
          form.leaseId, form.settlementId, form.amountMinor, form.receivedOn, note || null],
      )).rows[0]?.result ?? null;
    });
    const status = result?.status;
    if (status === "recorded" && bigintMinor(result?.paidMinor) && bigintMinor(result?.overMinor) && typeof result?.replayed === "boolean")
      return { ok: true, paidMinor: result.paidMinor, overMinor: result.overMinor, replayed: result.replayed };
    if (status === "disabled") return { ok: false, reason: "off" };
    if (status === "invalid") return { ok: false, reason: "invalid" };
    if (status === "conflict") return { ok: false, reason: "conflict" };
    if (status !== "unavailable" && status !== "limit") logServerError("b011_record_topup", new Error(`Unexpected top-up result ${String(status)}`));
    return { ok: false, reason: "failed" };
  } catch (error) {
    if (denied(error)) return { ok: false, reason: "forbidden" };
    logServerError("mf3_topup_record", error);
    return { ok: false, reason: "failed" };
  }
}

/** MGT-236-AC14, 作廢: the entry stays and no longer counts. Nothing is sent to anybody. The same request twice voids once. */
export async function voidDepositTopup(input: Session, form: VoidTopupInput, deps: Deps = {}): Promise<VoidTopupResult> {
  try {
    if (!(await (deps.v3 ?? brandV3ReadForOrg)(input.orgId))) return { ok: false, reason: "off" };
    const session = await guardEffectiveSession(input, "pay.reverse");
    if (session.kind !== "staff") return { ok: false, reason: "forbidden" };
    assertPerm(session, "pay.reverse");
    if (!uuid(session.orgId) || !uuid(session.liveOrgId) || !uuid(session.sessionId) || !["live", "sandbox"].includes(session.environment)) return { ok: false, reason: "forbidden" };
    const reason = typeof form?.reason === "string" ? form.reason.trim() : "";
    if (!uuid(form?.leaseId) || !uuid(form.settlementId) || !uuid(form.topupId) || !uuid(form.requestId) || !reason || reason.length > TOPUP_NOTE_MAX) return { ok: false, reason: "invalid" };
    const result = await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SET LOCAL lock_timeout = '2s'");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
      return (await client.query<{ result: Record<string, unknown> | null }>(
        "SELECT app.b011_void_topup($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9::text) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId, form.leaseId, form.settlementId, form.topupId, reason],
      )).rows[0]?.result ?? null;
    });
    if (result?.status === "voided" && typeof result.replayed === "boolean") return { ok: true, replayed: result.replayed };
    if (result?.status === "disabled") return { ok: false, reason: "off" };
    if (result?.status === "invalid" || result?.status === "conflict") return { ok: false, reason: result.status };
    if (result?.status !== "unavailable") logServerError("b011_void_topup", new Error(`Unexpected void result ${String(result?.status)}`));
    return { ok: false, reason: "failed" };
  } catch (error) {
    if (denied(error)) return { ok: false, reason: "forbidden" };
    logServerError("mf3_topup_void", error);
    return { ok: false, reason: "failed" };
  }
}
