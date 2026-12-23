"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { helperGroupTestEnabledForOrg, helperUrgentAudience, takeUrgentItem } from "./helper-urgent";
import { getSession } from "./session";

export type UrgentTakeState = { failed: boolean };

/** PLT-65 「接手急件」. Consent, session and the company flag come before the form; OFF or a failed lookup is 404. */
export async function actionTakeUrgent(_state: UrgentTakeState, form: FormData): Promise<UrgentTakeState> {
  await requireCurrentConsent();
  const session = await guardEffectiveSession(await getSession(), "tickets.update");
  if (!helperUrgentAudience(session) || !await helperGroupTestEnabledForOrg(session.orgId)) notFound();
  try {
    // Someone else was first: the refreshed page shows 「已接手」.
    await takeUrgentItem(session, String(form.get("itemId") ?? ""));
  } catch (error) {
    if (!(error instanceof FlowError)) logServerError("helper_urgent_take", error);
    return { failed: true };
  }
  revalidatePath("/m");
  revalidatePath("/m/notifications");
  return { failed: false };
}
