"use server";

import { notFound } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { getSession } from "./session";
import { ownerPaymentsEnabled, isOwnerPaymentPersona } from "./b062-owner-payment-context";
import { ownerRecordSamePayment } from "./same-payment";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";

async function admitted() {
  const session = await getSession();
  if (!(await ownerPaymentsEnabled(session).catch(() => false)) || !isOwnerPaymentPersona(session)) notFound();
  if (!(await brandV3EnabledForOrg(session.orgId).catch(() => false))) notFound();
  return guardEffectiveSession(session,null);
}

/** OWN-38 AC1/2/3 — data only, no writes. */
export async function ownerPendingPaymentsAction(paymentId: string | null = null, opened: string | null = paymentId) {
  await requireCurrentConsent();
  return ownerPendingPayments(await admitted(),paymentId,opened);
}
/** OWN-38 AC3/4/5 — report ID and server-issued witness only. */
export async function ownerConfirmPaymentAction(body: unknown) {
  await requireCurrentConsent();
  return decideOwnerPayment(await admitted(),"confirm",body);
}
/** MGT-226-AC8: 「確認是同一筆」. */
export async function ownerSamePaymentAction(body: unknown) {
  await requireCurrentConsent();
  return ownerRecordSamePayment(await admitted(),body);
}
/** OWN-38 AC9 — no delivery policy argument. */
export async function ownerRejectPaymentAction(body: unknown) {
  await requireCurrentConsent();
  const session = await admitted();
  if (!body || typeof body !== "object" || !("rejectionVersion" in body) || typeof body.rejectionVersion !== "string") return {ok:false,reason:"changed"} as const;
  return decideOwnerPayment(session,"reject",body);
}
