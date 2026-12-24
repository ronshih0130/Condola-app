import { FlowError } from "./errors";
import { parseAmountCents } from "./expense-amount";

/** Who pays for a repair and how much of it becomes an expense (MGT-218). No database here: the pages use it too. */

/** The owner's part of a split cost, in minor units: above 0 and below the cost. Anything else is NaN. */
export function ownerPartOf(cost: number, raw: string) {
  const part = parseAmountCents(raw);
  return part < cost ? part : Number.NaN;
}

/**
 * What is booked, for the button on the repair and for 「核准並記帳」. One expense: the whole cost for the one who pays it, or of a
 * split cost only the owner's part, for the owner. The rest of a split cost is booked nowhere. Nobody chosen books nothing.
 */
export function repairCostBooking(payer: string, cost: number, ownerPart: string): { billTo: "owner" | "tenant" | "manager"; amount: number } {
  if (payer === "owner" || payer === "tenant" || payer === "manager") return { billTo: payer, amount: cost };
  if (payer !== "split") throw new FlowError("errors.expensePayer");
  const amount = ownerPartOf(cost, ownerPart);
  if (!amount) throw new FlowError("errors.ownerPart");
  return { billTo: "owner", amount };
}

/** An expense of a repair that is on the books. A draft isn't: until approval the repair decides who pays. */
export const BOOKED_STATUSES = ["approved", "posted"];

/** What the pages say about a booked cost. Null: nothing is booked, or it was booked whole as a split cost, before MGT-218. */
export function bookedAs(repair: { payer: string; cost: string | null }, expense: { status: string; billTo: string; amount: string } | null) {
  if (!expense || !BOOKED_STATUSES.includes(expense.status)) return null;
  const { billTo } = expense;
  if (billTo === "owner" && repair.payer === "split" && Number(expense.amount) < Number(repair.cost)) return "split";
  return billTo === "owner" || billTo === "tenant" || billTo === "manager" ? billTo : null;
}
