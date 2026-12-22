"use server";

import { notFound, redirect } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { brandV3EnabledForOrg } from "./brand-v3";
import { billWarningsAvailable, billPostingEnabledForOrg, readBillWarnings } from "./b169-bills";
import { fullBillEnabledForOrg, readFullBillPreview } from "./j32-full-bill-preview";
import { generateFullBills } from "./j32-full-bill-generate";
import { FlowError } from "./errors";
import { getSession } from "./session";
import type { FullBillActionResult, FullBillRequest } from "./j32-full-bill-view";

/** AC8: OFF or failed lookup returns 404 before reading the submitted request; existing role gate remains unchanged. */
export async function generateFullBillsAction(input: FullBillRequest): Promise<FullBillActionResult> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!(await brandV3EnabledForOrg(session.orgId)) || !(await billPostingEnabledForOrg(session.orgId))
    || !(await fullBillEnabledForOrg(session.orgId))) notFound();
  let result;
  try {
    if (!await billWarningsAvailable(session)) return { unavailable: true, outcomes: [], totals: { generated: 0, failed: 0 } };
    result = await generateFullBills(session, input);
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") redirect("/m/noperm?need=stmt.generate");
    throw error;
  }
  // Another writer may have generated a different amount. Never substitute the stale preview in that case.
  if (result.outcomes.some(o => o.status === "already_issued")) {
    const preview = await readFullBillPreview(session, input.month);
    if (preview.state === "forbidden") redirect("/m/noperm?need=stmt.generate");
    return { ...result, reconciled: preview.state === "ready" ? preview.rows : null,
      ...(preview.state === "ready" && preview.heldCount !== undefined
        ? { warnings: { held: preview.held, heldCount: preview.heldCount } } : {}) };
  }
  if (!result.outcomes.length) return result;
  // Issuance can remove a covered warning outside the cap. A stale digest
  // can also mean issue just repaired a previously skipped hold.
  const warnings = await readBillWarnings(session);
  return warnings ? { ...result, warnings } : { ...result, unavailable: true };
}
