import { estimateDay, estimateTime, isApproved, isReturned, type VendorEstimateView } from "./b066-estimate";
import { formatEstimateAmount } from "./b066-estimate-money";
import type { EstimateCard, EstimateLatest } from "../components/v3/vendor/vendor-estimate";

/**
 * B-066: server-side formatting for the vendor estimate view (exact amounts, property time zone). The latest own
 * version decides est-over / est-ok / returned; a superseded own version has no approved drawing (Q3s) and throws,
 * which the page shows as a read error (the page already sent superseded cases to the legacy page).
 */
export function estimateProps(view: VendorEstimateView) {
  const oldest = [...view.versions].sort((a, b) => a.jobVersionNo - b.jobVersionNo);
  const cards: EstimateCard[] = oldest.map(v => ({ jobVersionNo: v.jobVersionNo, amount: formatEstimateAmount(v.amountMinor, v.currency, v.minorUnit),
    submittedAt: estimateTime(v.submittedAt, view.timezone), workScope: v.workScope, isCurrent: v.isCurrent }));
  const own = oldest.at(-1);
  let latest: EstimateLatest | null = null;
  if (own) {
    const amount = formatEstimateAmount(own.amountMinor, own.currency, own.minorUnit);
    if (own.state === "pending_approval") latest = { kind: "over", jobVersionNo: own.jobVersionNo, amount };
    else if (isApproved(own.state)) latest = { kind: "ok", jobVersionNo: own.jobVersionNo, amount };
    else if (isReturned(own.state)) latest = { kind: "returned", state: own.state as "rejected" | "more_information",
      jobVersionNo: own.jobVersionNo, amount, day: estimateDay(own.submittedAt, view.timezone), reason: own.returnReason };
    else throw new Error("Superseded own version is not drawn (Q3s)");
  }
  return { headId: view.headId, currency: view.currency, minorUnit: view.minorUnit, cards, latest };
}
