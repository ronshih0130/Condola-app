"use server";

import { notFound, redirect } from "next/navigation";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { helperTenantAudience, setHelperConsent, type HelperChoice } from "./helper-report";
import { helperGroupTestEnabledForOrg } from "./helper-urgent";
import { getSession } from "./session";

export type HelperConsentState = { result: "idle" | "saved" | "failed" };

/** PLT-69 「使用 AI 整理」 / 「改用自行填寫」. Consent, session and the company flag come before the form; OFF is 404. */
export async function actionHelperConsent(_state: HelperConsentState, form: FormData): Promise<HelperConsentState> {
  await requireCurrentConsent();
  const session = await guardEffectiveSession(await getSession(), "tickets.update");
  if (!helperTenantAudience(session) || !await helperGroupTestEnabledForOrg(session.orgId)) notFound();
  const choice = form.get("choice");
  if (choice !== "ai" && choice !== "manual") return { result: "failed" };
  try {
    if (!await setHelperConsent(session, choice satisfies HelperChoice)) return { result: "failed" };
  } catch (error) {
    if (!(error instanceof FlowError)) logServerError("helper_consent", error);
    return { result: "failed" };
  }
  if (choice === "manual") redirect("/t/repair?new=helper");
  return { result: "saved" };
}
