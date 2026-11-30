import { brandPayConfirm } from "./b057-pay-confirm";
import { rejectPayment } from "./domain";
import { FlowError, logServerError } from "./errors";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { REJECT_REASON_MAX, reasonLength } from "./b169-paths";

/**
 * MGT-169-AC2…AC4 (R35-REJ-REASON, R35-REJ-ERR): the 「確認不通過」 command of the 3.0 confirm panel. It validates the
 * reason (required; at most 500 characters, counted as characters a person sees) and then calls the unchanged
 * rejectPayment writer, which keeps its own guards (guardEffectiveSession + pay.record, P-ADM / P-MGR / P-ACC), its
 * B-117 race refusal and its payment-result hooks. Those hooks emit nothing while payment_results_v2 and
 * notification_center_v2 are OFF, so nothing is sent (P56); the tenant reads the result in the app (TEN-53-AC5).
 * A retry after a lost reply re-reads the payment: a report that is already rejected is a success, never a second write.
 */
export type RejectReportResult = { ok: true } | { ok: false; reason: "required" | "too_long" | "changed" | "failed" };

type Deps = { reject?: typeof rejectPayment; read?: typeof brandPayConfirm };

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
  try {
    await (deps.reject ?? rejectPayment)(session, paymentId, reason);
    return { ok: true };
  } catch (error) {
    if (error instanceof FlowError) {
      if (error.key === "errors.paymentChangedByTenant") return { ok: false, reason: "changed" };
      if (error.key === "errors.required") return { ok: false, reason: "required" };
      if (error.key === "errors.reasonTooLong") return { ok: false, reason: "too_long" };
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
