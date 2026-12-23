"use server";

import { notFound, redirect } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { dailyOpsPayConfirmEnabledForOrg } from "./b057-daily-ops-flags";
import { brandV3EnabledForOrg } from "./brand-v3";
import { billWarningsAvailable, billPostingEnabledForOrg, billsView, generateBills, readBillPreview, type BillsView } from "./b169-bills";
import { BILLS_PATH, validBillMonth } from "./b169-paths";
import { FlowError } from "./errors";
import { rejectReport, type RejectReportResult } from "./b169-reject";
import { recordSamePayment, type SamePaymentResult } from "./same-payment";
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

/** MGT-226-AC5: 「確認是同一筆」 in the 3.0 confirm panel, behind the same flag as 「不通過」. */
export async function samePaymentAction(input: unknown): Promise<SamePaymentResult> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!(await dailyOpsPayConfirmEnabledForOrg(session.orgId))) notFound();
  return recordSamePayment(session, input);
}

/**
 * MGT-169-AC6/AC7: 「產生 {月} 月帳單」 and 「再試一次」 on 帳單預覽. Consent, session, then brand_v3, billing_previews and
 * monthly_rent_posting: OFF or a failed lookup is a 404 before the form is read. generateBills applies
 * guardEffectiveSession + stmt.generate (P-ADM, P-ACC); each lease goes through the unchanged writeMonthlyRent.
 * Read the result back from the database and return it to the page, keeping failures local to the current visit (#332).
 */
export async function generateBillsAction(formData: FormData): Promise<BillsView | null> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!(await brandV3EnabledForOrg(session.orgId)) || !(await billPostingEnabledForOrg(session.orgId))) notFound();
  const month = formData.get("month");
  const entries = formData.getAll("lease");
  let result;
  try {
    if (!await billWarningsAvailable(session)) return null;
    result = await generateBills(session, { month, entries });
  } catch (error) {
    if (!(error instanceof FlowError && error.key === "errors.forbidden")) throw error;
    redirect("/m/noperm?need=stmt.generate");
  }
  if (!validBillMonth(month)) redirect(BILLS_PATH);
  const preview = await readBillPreview(session, month);
  if (preview.state === "forbidden") redirect("/m/noperm?need=stmt.generate");
  if (preview.state !== "ready") return null;
  const conflicts = result.outcomes.filter(outcome => outcome.status === "rejected_conflict").map(outcome => outcome.leaseId);
  const failed = new Set(result.outcomes.filter(outcome => outcome.status !== "created" && outcome.status !== "already_issued"
    && outcome.status !== "replay").map(outcome => outcome.leaseId));
  // Keep the first submitted digest, just as generateBills deduplicates. Do not put visit-local failures in the URL.
  const failedEntries = new Map<string, string>();
  for (const entry of entries.slice(0, 2000)) {
    if (typeof entry !== "string" || !/^([0-9a-f-]{36}):([0-9a-f]{64})$/.test(entry)) continue;
    const leaseId = entry.split(":")[0];
    if (failed.has(leaseId) && !failedEntries.has(leaseId)) failedEntries.set(leaseId, entry);
  }
  return billsView(preview, true, conflicts, [...failedEntries.values()]);
}
