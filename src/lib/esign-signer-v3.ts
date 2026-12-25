import { visitWhen } from "../server/b088-visit-rules";
import type { EsignFlowV3 } from "../server/esign/v3";
import type { Signer, Version } from "../server/esign/rules";
export type SignerView3 = Awaited<ReturnType<EsignFlowV3["signerView"]>>;
export type SignerState3 = "photos" | "wait-for-id" | "consent" | "identity" | "method-unavailable" | "document" | "review" | "signature" | "done" | "complete" | "halted" | "expired" | "voided";
/** What decides the step. The server asks with it too, before it counts the pages for the reading step. */
type SignerFacts3 = Pick<Signer, "status"> & { versionStatus: Version["status"]; halted: NonNullable<Version["halted"]> | null; expired: boolean;
  needsIdPhotos?: boolean; waitingForId?: boolean; identityMethods: readonly string[]; documentCheckPending: boolean };
/** Persisted state wins over all URL hints (TEN-60-AC2/7; R22-BELL-DOCCHECK). */
export function signerState3(view: SignerFacts3): SignerState3 {
  if (view.versionStatus === "voided") return "voided";
  if (view.versionStatus === "completed" || view.versionStatus === "superseded") return "complete";
  if (view.expired) return "expired";
  if (view.halted) return "halted";
  if (view.needsIdPhotos) return "photos";
  if (view.waitingForId && view.status === "pending_signature") return "wait-for-id";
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
  return visitWhen(new Date(Date.parse(instant) - 1).toISOString(), timezone, "zh-TW").date
    .replace(/^(\d+)\/(\d+)/, (_match, month, day) => `${month.padStart(2, "0")}/${day.padStart(2, "0")}`);
}

/** B1/S11: only actionable persisted steps with an available, supported identity path. */
export function signerCanAct3(view: SignerView3) {
  const state = signerState3(view);
  if (state === "consent" || state === "identity" || state === "method-unavailable") {
    return view.identityMethods.some(method => view.identityAvailable[method]);
  }
  return state === "photos" || state === "wait-for-id" || state === "review" || state === "signature" || state === "document";
}

/** Only remaining steps take over a lease route, including unavailable-identity recovery. */
export function signerHasFrame3(view: SignerView3) {
  const state = signerState3(view);
  return signerCanAct3(view) || state === "identity" || state === "method-unavailable";
}

/** Before step 1 with no way to check who they are: no code mail, or only LINE. There is nothing to do yet but say so. */
export function signerNoIdentity3(view: SignerView3) {
  return signerState3(view) === "consent" && !signerCanAct3(view);
}

export function maskSignerEmail3(email: string | null | undefined) {
  if (!email) return null;
  const at = email.indexOf("@");
  return at > 0 ? `${email[0]}***${email.slice(at)}` : "***";
}
