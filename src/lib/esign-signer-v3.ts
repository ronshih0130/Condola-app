import type { EsignFlowV3 } from "../server/esign/v3";
export type SignerView3 = Awaited<ReturnType<EsignFlowV3["signerView"]>>;
export type SignerState3 = "consent" | "identity" | "method-unavailable" | "document" | "review" | "signature" | "done" | "complete" | "halted" | "expired" | "voided";
/** Persisted state wins over all URL hints (TEN-60-AC2/7; R22-BELL-DOCCHECK). */
export function signerState3(view: SignerView3): SignerState3 {
  if (view.versionStatus === "voided") return "voided";
  if (view.versionStatus === "completed" || view.versionStatus === "superseded") return "complete";
  if (view.expired) return "expired";
  if (view.halted) return "halted";
  if (view.status === "completed") return "done";
  if (view.status === "pending_consent") return "consent";
  if (view.status === "pending_identity") return view.identityMethods.includes("email") ? "identity" : "method-unavailable";
  if (view.documentCheckPending) return "document";
  return view.status === "pending_review" ? "review" : "signature";
}
export function resendSeconds3(view: Pick<SignerView3, "challenge" | "secondsUntilResend">, now: number) {
  return view.challenge ? Math.max(0, Math.ceil((Date.parse(view.challenge.issuedAt) + 60_000 - now) / 1000)) : 0;
}
export function canResend3(view: Pick<SignerView3, "resendsLeftToday">, seconds: number, busy: boolean) {
  return !busy && seconds <= 0 && view.resendsLeftToday > 0;
}
export function signingDate3(instant: string | null, timezone: string) {
  // S3a persists exclusive end-of-day. Subtract 1 ms to label the chosen org-local date.
  if (!instant) return "";
  return new Intl.DateTimeFormat("zh-TW", { timeZone: timezone, month: "2-digit", day: "2-digit", weekday: "short" })
    .format(new Date(Date.parse(instant) - 1));
}
