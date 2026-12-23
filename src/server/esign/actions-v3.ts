"use server";
// B001-S3a: the 3.0 e-sign server actions (no UI in this slice). Gate order, before ANY form read:
// consent → ESIGN_ENABLED → session (effective leases.edit) → org e-sign → brand_v3 (a failed lookup is OFF).
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { revalidatePath } from "next/cache";
import { brandV3ReadForOrg } from "../brand-v3";
import { requireCurrentConsent } from "../consent-gate";
import { getSession } from "../session";
import { EsignUnavailable, esignAvailableFor, esignEnabled } from "./access";
import { signingInviteElsewhere, type SigningInviteElsewhere } from "../invite-card";
import { signingFailure, type SigningFailureReason } from "./failure-v3";
import type { Stroke } from "./rules";
import { MailDispatchError3 } from "./mail-v3";
import { sendSigning3 } from "./send3";
import { parseSigningForm, signingFormText as text } from "./send-form-input";
import { esignFlowV3, type StepCommand3 } from "./v3";

/** After requireCurrentConsent (called first in each action): e-sign, session, org e-sign, brand_v3. */
async function admitted() {
  if (!esignEnabled()) notFound();
  const session = await guardEffectiveSession(await getSession(), "leases.edit");
  if (!(await esignAvailableFor(session))) notFound();
  let v3 = false;
  try { v3 = await brandV3ReadForOrg(session.orgId); } catch { v3 = false; }
  if (!v3) notFound();
  return session;
}
function refresh(leaseId: string) {
  revalidatePath("/m/leases/" + leaseId);
  revalidatePath("/m/leases/" + leaseId + "/esign");
  revalidatePath("/t/lease");
  revalidatePath("/o/leases/" + leaseId + "/esign");
}
type Result = { ok: true; leaseId: string; completion?: "done" | "complete"; emailOutcome?: "sent" | "unknown" }
  | { ok: false; error: string; cancelled?: boolean; emailOutcome?: "rejected" | "paused" | "unknown"; reason?: SigningFailureReason; retryAfterSeconds?: number; elsewhere?: SigningInviteElsewhere };
const failed = (error: unknown): Result => {
  if (error instanceof MailDispatchError3) {
    return { ok: false, error: 'errors.generic', emailOutcome: error.outcome, ...(error.recipient ? { reason: 'recipient' as const } : error.limit ? { reason: error.limit === 'people' ? 'mail_signers' as const : 'mail_limit' as const } : {}) };
  }
  // Legacy delivery failures remain save failures; real admission failures still 404.
  // The production transport now reports paused via MailDispatchError3 above.
  if (error instanceof EsignUnavailable && error.reason !== "Email code unavailable") notFound();
  return { ...signingFailure(error), error: error instanceof EsignUnavailable ? "errors.generic"
    : error instanceof Error && "key" in error ? String((error as { key: string }).key) : "errors.generic" };
};

/** MGT-158-AC1 / AC17 / AC19: send a 3.0 signing (P-ADM, P-MGR). */
export async function actionEsignSend3(form: FormData): Promise<Result> {
  await requireCurrentConsent();
  const session = await admitted();
  let leaseId = "", owners = false;
  try {
    leaseId = text(form, "leaseId");
    // Missing or malformed pins must fail the same comparison as stale ones.
    const pin = form.get("preparedTerms");
    const preparedTerms = typeof pin === "string" ? pin : "";
    const signing = await parseSigningForm(form);
    owners = signing.pair === "owner_tenant";
    const h = await headers();
    const origin = (h.get("x-forwarded-proto") ?? "https") + "://" + (h.get("host") ?? "");
    const result = await sendSigning3(session, { leaseId, ...signing, preparedTerms }, origin);
    refresh(result.leaseId);
    return { ok: true, leaseId: result.leaseId };
  } catch (error) {
    const refused = failed(error);
    if (refused.ok || refused.reason !== "invitation") return refused;
    // Name the invitation only when this person may read it; otherwise it is the general failure.
    const elsewhere = await signingInviteElsewhere(session, leaseId, owners).catch(() => null);
    return elsewhere ? { ...refused, elsewhere } : { ...refused, reason: "generic" };
  }
}

/** TEN-60-AC2 steps, MGT-158-AC3 void and AC9 document check on a 3.0 signing. */
export async function actionEsignStep3(form: FormData): Promise<Result> {
  await requireCurrentConsent();
  const session = await admitted();
  try {
    const step = text(form, "step");
    if (step === "email") throw new EsignUnavailable("Use the Email request action");
    const base = { caseId: text(form, "caseId"), versionId: text(form, "versionId") };
    let command: StepCommand3;
    switch (step) {
      case "consent": case "object": case "review": command = { ...base, type: step }; break;
      case "confirm": command = { ...base, type: "confirm", response: text(form, "response") }; break;
      case "void": command = { ...base, type: "void", reason: text(form, "reason") }; break;
      case "document": command = { ...base, type: "document", signerId: text(form, "signerId"),
        documentType: text(form, "documentType") as "passport" | "residence_permit" }; break;
      default: throw new Error("Unknown step");
    }
    const result = await esignFlowV3.step(session, command);
    refresh(result.leaseId);
    return { ok: true, ...result };
  } catch (error) { return failed(error); }
}

/** TEN-60-AC2 step 4: the handwritten signature. */
export async function actionEsignSign3(input: { caseId: string; versionId: string; digest: string; strokes: readonly Stroke[] }): Promise<Result> {
  await requireCurrentConsent();
  const session = await admitted();
  try {
    const h = await headers();
    const ip = h.get("cf-connecting-ip") ?? (process.env.NODE_ENV !== "production" ? "127.0.0.1" : "");
    const result = await esignFlowV3.step(session, { type: "sign", caseId: input.caseId, versionId: input.versionId,
      digest: input.digest, strokes: input.strokes, ip, userAgent: h.get("user-agent") ?? "" });
    // Dynamic routes read fresh on navigation; do not replace the current visit's done frame.
    return { ok: true, ...result };
  } catch (error) {
    // MGT-190-AC7. A refresh can select a different live lease. Re-admit the
    // signer to this exact version before returning the cancellation signal.
    // signerView admits only a signer of this version, the company's included (MGT-158-AC6).
    if (input && ["tenant", "owner", "staff"].includes(session.kind)) {
      const view = await esignFlowV3.signerView(session, input.caseId, input.versionId).catch(() => null);
      if (view?.cancelled && view.versionStatus === "voided") return { ok: false, error: "errors.staleLease", cancelled: true };
    }
    return failed(error);
  }
}

/** TEN-60-AC5: mail-only admission before reading any FormData. Other signing steps stay independent. */
export async function actionEsignEmail3(form: FormData): Promise<Result> {
  await requireCurrentConsent();
  const session = await admitted();
  try {
    if (!(await esignFlowV3.emailAvailable(session))) throw new EsignUnavailable("Email unavailable");
    const result = await esignFlowV3.step(session, { type: "email", caseId: text(form, "caseId"), versionId: text(form, "versionId") });
    refresh(result.leaseId);
    return { ok: true, leaseId: result.leaseId, emailOutcome: result.emailOutcome };
  } catch (error) { return failed(error); }
}
