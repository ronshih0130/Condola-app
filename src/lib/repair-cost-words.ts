import type { T } from "@/i18n";
import type { bookedAs } from "@/server/repair-cost-rules";

/** MGT-218: who pays a booked repair cost. `amount` is the owner's part of a split cost, as the page writes it. */
export function bookedCostLine(t: T, as: NonNullable<ReturnType<typeof bookedAs>>, amount: string) {
  if (as === "split") return t("i_cost_done_split", { amount });
  return t({ owner: "i_vendor_confirmed", tenant: "i_cost_done_tenant", manager: "i_cost_done_manager" }[as]);
}
