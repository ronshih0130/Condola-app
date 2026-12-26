import { EmailResendCooldownError } from "./rules";
import { EsignDenied } from "./access";

export type SigningFailureReason = "held" | "stale" | "open" | "tenant" | "owner" | "company" | "deadline" | "resend_too_soon" | "resend_limit" | "recipient" | "join_closed" | "join_email_tenant" | "join_email_owner" | "invitation" | "mail_limit" | "mail_signers" | "generic";
export type SigningFailure = { ok: false; reason: SigningFailureReason; retryAfterSeconds?: number };
export type SigningResult = { ok: true; leaseId: string } | SigningFailure;
const reasons: Readonly<Record<string, SigningFailureReason>> = {
  "Lease terms changed": "stale",
  "Held lease requires paper": "held",
  "Online signing already open": "open", "Tenant required": "tenant", "Owner required": "owner",
  "Signer not eligible: company": "company", "Signing deadline over 30 days": "deadline",
  "Invitation unavailable: errors.joinInviteClosed": "join_closed", // PLT-77-AC9
  "Invitation unavailable: errors.joinEmailTakenTenant": "join_email_tenant", "Invitation unavailable: errors.joinEmailTakenOwner": "join_email_owner", // PLT-77-AC4
  "Resend too soon": "resend_too_soon", "Resend limit": "resend_limit",
  // MGT-160-AC9: the signer still has an open invitation for another page. Every other invitation refusal stays generic.
  "Invitation unavailable: errors.portalRenew": "invitation",
  "Daily mail limit": "mail_limit", "Signers over daily mail limit": "mail_signers",
};
/** Only allowlisted refusal reasons cross the action boundary; never expose internal exception text. */
export function signingFailure(error: unknown): SigningFailure {
  const reason = error instanceof EsignDenied ? error.reason : error instanceof Error ? error.message : "";
  const code = reasons[reason] ?? "generic";
  const seconds = error instanceof EsignDenied ? error.vars?.retryAfterSeconds : undefined;
  return { ok: false, reason: code, ...(code === "resend_too_soon" && typeof seconds === "number" ? { retryAfterSeconds: seconds } : {}) };
}
/** Preserve known database/domain refusals before svc's generic error sanitization. */
export function preserveSigningFailure(error: unknown): never {
  if (error instanceof EsignDenied) throw error;
  if (error instanceof EmailResendCooldownError) {
    const denied = new EsignDenied(error.message);
    denied.vars = { retryAfterSeconds: error.retryAfterSeconds };
    throw denied;
  }
  if (error instanceof Error && reasons[error.message]) throw new EsignDenied(error.message);
  throw error;
}
