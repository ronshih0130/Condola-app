"use server";

import { notFound, redirect } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { brandV3EnabledForOrg } from "./brand-v3";
import { billWarningsAvailable, billPostingEnabledForOrg } from "./b169-bills";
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
    return { ...result, reconciled: preview.state === "ready" ? preview.rows : null };
  }
  return result;
}
