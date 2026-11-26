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
import { signingFailure, type SigningFailureReason } from "./failure-v3";
import type { Stroke } from "./rules";
import { MailDispatchError3 } from "./mail-v3";
import { sendSigning3 } from "./send3";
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
function text(form: FormData, key: string) {
  const value = form.get(key);
  if (typeof value !== "string" || value.length > 50000) throw new Error("Invalid field");
  return value;
}
function refresh(leaseId: string) {
  revalidatePath("/m/leases/" + leaseId);
  revalidatePath("/t/lease");
  revalidatePath("/o/leases/" + leaseId + "/esign");
}
type Result = { ok: true; leaseId: string; completion?: "done" | "complete"; emailOutcome?: "sent" | "unknown" }
  | { ok: false; error: string; emailOutcome?: "rejected" | "paused" | "unknown"; reason?: SigningFailureReason; retryAfterSeconds?: number };
const failed = (error: unknown): Result => {
  if (error instanceof MailDispatchError3) {
    return { ok: false, error: 'errors.generic', emailOutcome: error.outcome };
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
  try {
    const pdf = form.get("pdf");
    if (!(pdf instanceof File) || pdf.size > 7 * 1024 * 1024) throw new Error("PDF required");
    const pair = text(form, "pair");
    if (pair !== "company_tenant" && pair !== "owner_tenant") throw new Error("Signing pair required");
    const leaseId = text(form, "leaseId");
    const company = form.get("companySignerId");
    const signBy = form.has("signBy") ? text(form, "signBy") : undefined;
    const h = await headers();
    const origin = (h.get("x-forwarded-proto") ?? "https") + "://" + (h.get("host") ?? "");
    const result = await sendSigning3(session, {
      leaseId, pair, companySignerId: typeof company === "string" && company ? company : undefined,
      pdf: new Uint8Array(await pdf.arrayBuffer()), signBy,
      foreign: form.getAll("foreign").filter((v): v is string => typeof v === "string"),
    }, origin);
    refresh(result.leaseId);
    return { ok: true, leaseId: result.leaseId };
  } catch (error) { return failed(error); }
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
  } catch (error) { return failed(error); }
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
