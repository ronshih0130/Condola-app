"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { dailyOpsPanelEnabledForOrg } from "./b057-daily-ops-flags";
import { saveLeaseGapEmail, type LeaseGapSave } from "./b3-lease-panel";
import { logServerError } from "./errors";
import { getSession } from "./session";

/** B-057 S3 補這筆資料. Consent, session, then brand_v3 + daily_ops_panel (OFF → 404 before the input is read). */
export async function actionOpsLeaseGap(input: { leaseId: string; contactId: string; email: string; requestId: string }): Promise<LeaseGapSave> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!(await dailyOpsPanelEnabledForOrg(session.orgId))) notFound();
  try {
    const value = (key: keyof typeof input) => typeof input?.[key] === "string" ? input[key] : "";
    const result = await saveLeaseGapEmail(session, { leaseId: value("leaseId"), contactId: value("contactId"), email: value("email"), requestId: value("requestId") });
    if (result.ok) revalidatePath("/m/leases");
    return result;
  } catch (error) {
    logServerError("b057_lease_gap", error);
    return { ok: false, reason: "failed" };
  }
}
