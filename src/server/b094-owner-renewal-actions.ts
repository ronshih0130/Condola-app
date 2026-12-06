"use server";

import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { answerOwnerRenewal, type OwnerRenewalAnswerInput } from "./b094-owner-renewal";
import { requireCurrentConsent } from "./consent-gate";
import { getSession } from "./session";

/** B-094 RO-RENEW (OWN-36-AC1): the owner's answer. The gateway repeats every admission and the flag check. */
export async function answerOwnerRenewalAction(input: OwnerRenewalAnswerInput) {
  await requireCurrentConsent();
  return answerOwnerRenewal(await guardEffectiveSession(await getSession(), null), input);
}
