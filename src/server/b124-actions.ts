"use server";

import { notFound } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { leaseEndEnabledForOrg, stopLeaseEndBill, stopReceipt, type StopReceipt, type StopResult } from "./b124-lease-end";
import { getSession } from "./session";

/**
 * R11-STOP-COLLECT 「確定」 (MGT-157-AC8). Consent, then the session, then the item flag: OFF (or a failed lookup)
 * is a 404 before the input is read (AGENTS §7). stopLeaseEndBill then applies guardEffectiveSession + leases.edit,
 * and app.b124_stop_bill repeats every admission.
 */
export async function stopLeaseEndBillAction(input: unknown): Promise<StopResult> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!(await leaseEndEnabledForOrg(session.orgId))) notFound();
  return stopLeaseEndBill(session, input);
}

/** PR-059 (a): reconcile an unresolved send by its request id before any success is shown. Same gate order and 404. */
export async function stopReceiptAction(requestId: unknown): Promise<StopReceipt> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!(await leaseEndEnabledForOrg(session.orgId))) notFound();
  return stopReceipt(session, requestId);
}
