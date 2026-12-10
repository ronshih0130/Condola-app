"use server";

import { notFound } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { getSession } from "./session";
import { ownerPaymentsEnabled, isOwnerPaymentPersona } from "./b062-owner-payment-context";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";

async function admitted() {
  const session = await getSession();
  if (!(await ownerPaymentsEnabled(session).catch(() => false)) || !isOwnerPaymentPersona(session)) notFound();
  return guardEffectiveSession(session,null);
}

/** OWN-38 AC1/2/3 — data only, no writes. */
export async function ownerPendingPaymentsAction(paymentId: string | null = null) {
  await requireCurrentConsent();
  return ownerPendingPayments(await admitted(),paymentId);
}
/** OWN-38 AC3/4/5 — report ID and server-issued witness only. */
export async function ownerConfirmPaymentAction(body: unknown) {
  await requireCurrentConsent();
  return decideOwnerPayment(await admitted(),"confirm",body);
}
/** OWN-38 AC9 — no delivery policy argument. */
export async function ownerRejectPaymentAction(body: unknown) {
  await requireCurrentConsent();
  return decideOwnerPayment(await admitted(),"reject",body);
}
