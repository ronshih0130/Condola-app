import { brandPayConfirm } from "./b057-pay-confirm";
import { rejectPayment } from "./domain";
import { FlowError, logServerError } from "./errors";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { svc } from "./db";
import type { Session } from "./types";
import { REJECT_REASON_MAX, reasonLength } from "./b169-paths";
import { rejectedReportBellReady } from "../i18n/lanes/brand-v3-mgt169";

/**
 * MGT-169-AC2…AC4 (R35-REJ-REASON, R35-REJ-ERR): the 「確認不通過」 command of the 3.0 confirm panel. It validates the
 * reason (required; at most 500 characters, counted as characters a person sees) and then calls the unchanged
 * rejectPayment writer in its quiet mode, which keeps its own guards (guardEffectiveSession + pay.record, P-ADM /
 * P-MGR / P-ACC) and its B-117 race refusal, and never produces a notification event, whatever the notification flags
 * say (P56). J3 bell (TEN-53-AC7; Ron 2026-11-30 「B」): with `bell` it also opens the B-028 center ticket, the payer's
 * in-app bell row under notification_center_v2, and nothing an outbound sender reads (mgt169-bell.integration.test.ts).
 * `bell` defaults to rejectedReportBellReady(): OFF until the 3.0 bell title is approved (MGT169_BELL_TITLE_PLACEHOLDER).
 * Under payment_results_v2 (B-010 requires a result source event) it is refused before the writer runs, and the panel
 * does not offer 不通過 there (quietRejectAvailable); the writer's own check is a backstop whose context row is rolled back.
 * The tenant reads the result on 繳款 and 首頁 (TEN-53-AC5).
 * A retry after a lost reply re-reads the payment: a report that is already rejected is a success, never a second write.
 */
export type RejectReportResult = { ok: true } | { ok: false; reason: "required" | "too_long" | "changed" | "failed" };

type Deps = { reject?: typeof rejectPayment; read?: typeof brandPayConfirm; available?: (orgId: string) => Promise<boolean>; bell?: boolean };

/** payment_results_v2 for the organization (the strict B-057 item predicate). A failed read THROWS. */
export async function paymentResultsOn(orgId: string): Promise<boolean> {
  if (!isUuid(orgId)) return false;
  return svc(null, async client => (await client.query<{ on: boolean }>(DAILY_OPS_FLAG_SQL, [orgId, "payment_results_v2"])).rows[0]?.on === true);
}
/** The panel offers 「不通過」 only where a quiet rejection can succeed: payment_results_v2 OFF. A failed lookup hides it. */
export async function quietRejectAvailable(orgId: string | null | undefined, lookup?: (orgId: string) => Promise<unknown>): Promise<boolean> {
  if (!orgId) return false;
  try { return (await (lookup ?? paymentResultsOn)(orgId)) === false; } catch { return false; }
}

export async function rejectReport(input: Session, body: unknown, deps: Deps = {}): Promise<RejectReportResult> {
  // A refused effective session throws (the client shows the save error); a native role without pay.record is refused here.
  const session = await guardEffectiveSession(input, "pay.record");
  if (!can(session, "pay.record")) return { ok: false, reason: "failed" };
  const fields = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const paymentId = typeof fields?.paymentId === "string" ? fields.paymentId : "";
  const raw = typeof fields?.reason === "string" ? fields.reason : null;
  if (!isUuid(paymentId) || raw === null) return { ok: false, reason: "failed" };
  const reason = raw.trim();
  if (!reason) return { ok: false, reason: "required" };
  if (reasonLength(reason) > REJECT_REASON_MAX) return { ok: false, reason: "too_long" };
  // P56: refused before the writer runs (no write of any kind) while payment_results_v2 is ON or its lookup fails.
  if (!(await (deps.available ?? quietRejectAvailable)(session.orgId))) return { ok: false, reason: "failed" };
  try {
    await (deps.reject ?? rejectPayment)(session, paymentId, reason, { quiet: true, bell: deps.bell ?? rejectedReportBellReady() });
    return { ok: true };
  } catch (error) {
    if (error instanceof FlowError) {
      if (error.key === "errors.paymentChangedByTenant") return { ok: false, reason: "changed" };
      if (error.key === "errors.required") return { ok: false, reason: "required" };
      if (error.key === "errors.reasonTooLong") return { ok: false, reason: "too_long" };
      if (error.key === "errors.paymentResultsActive") return { ok: false, reason: "failed" };
      if (error.key === "errors.paymentState") {
        // The report is no longer waiting: an earlier attempt whose reply was lost succeeded, or someone else acted.
        const now = await (deps.read ?? brandPayConfirm)(session, paymentId).catch(() => null);
        if (now?.state === "ready" && now.status === "rejected") return { ok: true };
        if (now?.state === "ready" && (now.status === "withdrawn" || now.status === "replaced")) return { ok: false, reason: "changed" };
        return { ok: false, reason: "failed" };
      }
      if (error.key !== "errors.forbidden") logServerError("b169_reject", error);
      return { ok: false, reason: "failed" };
    }
    logServerError("b169_reject", error);
    return { ok: false, reason: "failed" };
  }
}
