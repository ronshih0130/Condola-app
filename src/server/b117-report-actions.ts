"use server";

import { redirect, notFound } from "next/navigation";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { changeTenantReport, tenantReportEditEnabledForOrg } from "@/server/b117-report-change";
import { requireCurrentConsent } from "@/server/consent-gate";
import { FlowError } from "@/server/errors";
import { getSession } from "@/server/session";
import { tenantPayHome } from "@/lib/tenant-pay-home";

/**
 * B-117 server actions: RT-PAY-EDIT 修改 and RT-PAY-WD 「確定撤回」 (TEN-53-AC8; Round 10 batch 2 Q35–Q40).
 * Flag gate first (brand_v3 + tenant_report_edit, fail closed): OFF or a failed lookup is a 404 before any form field is
 * read, with no write and no audit row (b073-flag-off-endpoints.test.tsx). A failure keeps the form open (its draft
 * restores) or the sheet, with the error.
 */
function isRedirect(error: unknown) {
  return typeof error === "object" && error !== null && "digest" in error && String((error as { digest?: string }).digest).startsWith("NEXT_REDIRECT");
}
function back(path: string, error: unknown): never {
  if (isRedirect(error)) throw error;
  const key = error instanceof FlowError ? error.key : "errors.generic";
  redirect(`${path}&error=${encodeURIComponent(key)}`);
}
const field = (formData: FormData, name: string) => { const v = formData.get(name); return typeof v === "string" ? v : ""; };

/** After the consent gate (each action awaits it first): session, permission, then the flag gate (404 when OFF). */
async function admitted() {
  const session = await guardEffectiveSession(await getSession(), "pay.record");
  if (session.kind !== "tenant" || !await tenantReportEditEnabledForOrg(session.orgId)) notFound();
  return session;
}

export async function actionEditTenantReport(formData: FormData) {
  await requireCurrentConsent();
  const session = await admitted();
  const paymentId = field(formData, "paymentId"), home = tenantPayHome(formData);
  let outcome: Awaited<ReturnType<typeof changeTenantReport>>;
  try {
    outcome = await changeTenantReport(session, {
      kind: "edit", paymentId, requestId: field(formData, "requestId"), amountMajor: Number(field(formData, "amount")),
      paidOn: field(formData, "paidOn"), last5: field(formData, "last5").trim(), reference: field(formData, "reference"),
      ...(formData.has("screenshotIntentId") ? { screenshotIntentId: field(formData, "screenshotIntentId") } : {}),
    });
  } catch (error) {
    back(`${home}?edit=${encodeURIComponent(paymentId)}`, error);
  }
  redirect(outcome.state === "changed" ? `${home}?done=1` : home);
}

export async function actionWithdrawTenantReport(formData: FormData) {
  await requireCurrentConsent();
  const session = await admitted();
  const paymentId = field(formData, "paymentId"), home = tenantPayHome(formData);
  let outcome: Awaited<ReturnType<typeof changeTenantReport>>;
  try {
    outcome = await changeTenantReport(session, { kind: "withdraw", paymentId, requestId: field(formData, "requestId") });
  } catch (error) {
    back(`${home}?withdraw=${encodeURIComponent(paymentId)}`, error);
  }
  redirect(outcome.state === "changed" ? `${home}?done=1` : home);
}
