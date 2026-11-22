"use server";

import { requireCurrentConsent } from "./consent-gate";
import { stopLeaseEndBill, type StopResult } from "./b124-lease-end";
import { getSession } from "./session";

/**
 * R11-STOP-COLLECT 「確定」 (MGT-157-AC8). stopLeaseEndBill decides the item flag before it looks at the input,
 * then applies guardEffectiveSession + leases.edit; app.b124_stop_bill repeats every admission.
 */
export async function stopLeaseEndBillAction(input: unknown): Promise<StopResult> {
  await requireCurrentConsent();
  return stopLeaseEndBill(await getSession(), input);
}
