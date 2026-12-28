import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import type { Client } from "pg";
import { b087Enabled } from "./b087-report-guard";
import { brandV2Enabled } from "./brand-v2";
import { brandV3EnabledForOrg } from "./brand-v3";
import { svc } from "./db";
import { dbCodeOf, retryPaymentRowBusy } from "./domain";
import { FlowError } from "./errors";
import { toMinor } from "./money";
import { assertPaidOn } from "./paid-date";
import { isUuid } from "./repair-rules";
import { tenantHistorySessionValid } from "./tenant-payment-history";
import type { Session } from "./types";

/**
 * B-117 R8-REPORT-EDIT (TEN-53-AC8; Round 10 batch 2 Q35–Q40). A tenant edits (修改) or withdraws (撤回) their own
 * still-pending report. One call to the service-only gateway app.b117_change_report (migration 20261121230001), which
 * re-checks the session, the lease party, the submitter and the flag, and does the whole change in one transaction.
 * Gate (CEO 2026-11-21 16:55 PST, Q6; PR-008): the org's effective brand_v3 (b087Enabled, the B-087 report guard's gate)
 * AND the item flag tenant_report_edit (org override + platform_settings enabled/allowlist; missing = OFF, ops/flags.yaml).
 */

/** The item flag's predicate, the same as app.b117_edit_enabled minus brand_v3 (checked separately). $1 = org id. */
export const TENANT_REPORT_EDIT_ON_SQL = `SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='tenant_report_edit'
  WHERE o.id=$1::uuid AND o.feature_flags->'tenant_report_edit'='true'::jsonb AND f.value->'enabled'='true'::jsonb
    AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) AS on`;

/** In the caller's transaction: effective brand_v3 and the item flag. An unreadable org row throws (fail closed). */
export async function tenantReportEditOn(client: Client, orgId: string, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  if (!await b087Enabled(client, orgId, env)) return false;
  return (await client.query<{ on: boolean }>(TENANT_REPORT_EDIT_ON_SQL, [orgId])).rows[0]?.on === true;
}

/** Pages and actions: fail closed (a lookup failure is OFF: no 修改／撤回, no edit or withdraw screen, no write). */
export async function tenantReportEditEnabledForOrg(orgId: string | null | undefined,
  lookup: (orgId: string) => Promise<boolean> = async (id) => svc(null, async client => (await client.query<{ on: boolean }>(TENANT_REPORT_EDIT_ON_SQL, [id])).rows[0]?.on === true),
  v3: (orgId: string) => Promise<boolean> = (id) => brandV3EnabledForOrg(id)): Promise<boolean> {
  if (!orgId || !isUuid(orgId)) return false;
  try {
    return (await v3(orgId)) === true && (await lookup(orgId)) === true;
  } catch {
    return false;
  }
}
/** What 繳款 asks about the company, in one statement: may the tenant change a report, and does the owner confirm payments
 * themselves (app.b062_ready). A failed read is no to both: no 修改／撤回, and the page names the company. */
export type TenantPaySwitches = { edit: boolean; ownerConfirms: boolean };
export async function tenantPaySwitches(orgId: string | null | undefined): Promise<TenantPaySwitches> {
  const off = { edit: false, ownerConfirms: false };
  if (!orgId || !isUuid(orgId)) return off;
  try {
    if (await brandV3EnabledForOrg(orgId) !== true) return off;
    const row = await svc(null, async client => (await client.query<{ on: boolean; owner_confirms: boolean }>(
      `${TENANT_REPORT_EDIT_ON_SQL}, app.b062_ready($1::uuid) AS owner_confirms`, [orgId])).rows[0]);
    return { edit: row?.on === true, ownerConfirms: row?.owner_confirms === true };
  } catch {
    return off;
  }
}
export type ReportChangeKind = "edit" | "withdraw";
export type ReportChangeInput = {
  paymentId: string; kind: ReportChangeKind; requestId: string;
  screenshotIntentId?: string; amountMajor?: number; paidOn?: string; last5?: string; reference?: string;
};
/** changed: done (or replayed). gone: the report is no longer the caller's pending one (rejected or already changed): the
 * page then shows its current state (TEN-53-AC5 for a rejected one). Every other outcome is thrown as a FlowError. */
export type ReportChangeResult =
  | { state: "changed"; kind: ReportChangeKind; paymentId: string; newPaymentId: string | null; replayed: boolean }
  | { state: "gone" };

type Gateway = { status?: unknown; kind?: unknown; paymentId?: unknown; newPaymentId?: unknown; replayed?: unknown } | null;

/** Pure: the gateway's jsonb result to the page outcome. */
export function reportChangeOutcome(result: Gateway, input: Pick<ReportChangeInput, "kind" | "last5">): ReportChangeResult {
  switch (result?.status) {
    case "changed": {
      const newPaymentId = typeof result.newPaymentId === "string" ? result.newPaymentId : null;
      if (typeof result.paymentId !== "string" || (result.kind !== "edit" && result.kind !== "withdraw")
        || (result.kind === "edit") !== (newPaymentId !== null)) throw new FlowError("errors.generic");
      return { state: "changed", kind: result.kind, paymentId: result.paymentId, newPaymentId, replayed: result.replayed === true };
    }
    case "confirmed": throw new FlowError("errors.reportConfirmed");
    case "rejected": case "stale": return { state: "gone" };
    case "over_unreported": throw new FlowError("errors.amountOverUnreported");
    case "invalid": throw new FlowError(input.kind === "edit" && !input.last5 ? "errors.last5" : "errors.amount");
    case "disabled": throw new FlowError("errors.notFound");
    default: throw new FlowError("errors.generic");
  }
}

/** Pure: the form values to the gateway's arguments (null when malformed; the gateway re-checks every rule). */
export function reportChangeArgs(input: ReportChangeInput) {
  if (!input || !isUuid(input.paymentId) || !isUuid(input.requestId) || (input.kind !== "edit" && input.kind !== "withdraw")) return null;
  if (input.screenshotIntentId !== undefined && (!isUuid(input.screenshotIntentId) || input.kind !== "edit")) return null;
  if (input.kind === "withdraw") return { amountMinor: null, paidOn: null, last5: null, reference: null };
  const amountMinor = toMinor(Number(input.amountMajor));
  const last5 = (input.last5 ?? "").trim();
  if (!(amountMinor > 0) || !Number.isSafeInteger(amountMinor) || !/^\d{4}-\d{2}-\d{2}$/.test(input.paidOn ?? "")) return null;
  if (last5 && !/^\d{5}$/.test(last5)) return null;
  return { amountMinor, paidOn: input.paidOn as string, last5: last5 || null, reference: input.reference ? input.reference : null };
}

type Deps = { transaction?: typeof svc; enabled?: typeof tenantReportEditOn; waits?: readonly number[]; env?: Record<string, string | undefined> };

export async function changeTenantReport(input: Session, form: ReportChangeInput, deps: Deps = {}): Promise<ReportChangeResult> {
  const session = await guardEffectiveSession(input, "pay.record");
  if (session.kind !== "tenant" || !tenantHistorySessionValid(session)) throw new FlowError("errors.forbidden");
  const args = reportChangeArgs(form);
  if (!args) throw new FlowError(form?.kind === "edit" && form.last5 && !/^\d{5}$/.test(form.last5.trim()) ? "errors.last5" : "errors.amount");
  const transaction = deps.transaction ?? svc, enabled = deps.enabled ?? tenantReportEditOn;
  // A staff write holding the row past the gateway's 3 s lock_timeout: retry the idempotent call (same request id).
  let result: Gateway;
  try {
  result = await retryPaymentRowBusy(() => transaction(session.userId, async (client) => withEffectiveAuthority(client, session, "pay.record", async () => {
    await assertCustomAuthorityOn(client, session, "pay.record");
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
    if (!await enabled(client, session.orgId, deps.env ?? process.env)) return { status: "disabled" } as Gateway;
    const changed = (await client.query<{ result: Gateway }>(
      `SELECT app.b117_change_report($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::text,$8::bigint,$9::date,$10::text,$11::text,$12::boolean,$13::uuid) AS result`,
      [session.orgId, session.liveOrgId, session.environment, session.sessionId, form.requestId, form.paymentId, form.kind,
        // PR-056 a: the gateway re-applies the effective Brand 3 rule (b087Enabled) with the env half passed in.
        args.amountMinor, args.paidOn, args.last5, args.reference, brandV2Enabled(deps.env ?? process.env), form.screenshotIntentId ?? null],
    )).rows[0]?.result ?? null;
    if (args.paidOn && changed?.status === "changed" && changed.replayed !== true) await assertPaidOn(client, session.orgId, args.paidOn);
    return changed;
  })), deps.waits ?? [100, 300]);
  } catch (error) {
    // The gateway's denials raise 42501 (any admission, party, submitter or session failure).
    if (dbCodeOf(error) === "42501") throw new FlowError("errors.forbidden");
    throw error;
  }
  return reportChangeOutcome(result, form);
}
