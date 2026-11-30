"use server";

import { notFound, redirect } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { dailyOpsPayConfirmEnabledForOrg } from "./b057-daily-ops-flags";
import { brandV3EnabledForOrg } from "./brand-v3";
import { billPostingEnabledForOrg, generateBills } from "./b169-bills";
import { BILLS_PATH, billsHref, validBillMonth } from "./b169-paths";
import { FlowError } from "./errors";
import { rejectReport, type RejectReportResult } from "./b169-reject";
import { getSession } from "./session";

/**
 * MGT-169-AC2…AC4: 「確認不通過」 in the 3.0 confirm panel. Consent, then the session, then the panel's own flag
 * (daily_ops_pay_confirm on top of brand_v3): OFF, or a failed lookup, is a 404 before the input is read (AGENTS §7).
 * rejectReport applies guardEffectiveSession + pay.record and calls the unchanged rejectPayment writer.
 */
export async function rejectReportAction(input: unknown): Promise<RejectReportResult> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!(await dailyOpsPayConfirmEnabledForOrg(session.orgId))) notFound();
  return rejectReport(session, input);
}

/**
 * MGT-169-AC6/AC7: 「產生 {月} 月帳單」 and 「再試一次」 on 帳單預覽. Consent, session, then brand_v3, billing_previews and
 * monthly_rent_posting: OFF or a failed lookup is a 404 before the form is read. generateBills applies
 * guardEffectiveSession + stmt.generate (P-ADM, P-ACC); each lease goes through the unchanged writeMonthlyRent.
 * The page then reads the result back from the database.
 */
export async function generateBillsAction(formData: FormData): Promise<void> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!(await brandV3EnabledForOrg(session.orgId)) || !(await billPostingEnabledForOrg(session.orgId))) notFound();
  const month = formData.get("month");
  let denied = false, conflicts: string[] = [];
  try {
    const result = await generateBills(session, { month, entries: formData.getAll("lease") });
    conflicts = result.outcomes.filter(outcome => outcome.status === "rejected_conflict").map(outcome => outcome.leaseId);
  } catch (error) {
    if (!(error instanceof FlowError && error.key === "errors.forbidden")) throw error;
    denied = true;
  }
  if (denied) redirect("/m/noperm?need=stmt.generate");
  redirect(validBillMonth(month) ? billsHref(month, true, conflicts) : BILLS_PATH);
}
