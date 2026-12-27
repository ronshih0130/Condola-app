/** What `app.b074_record_owner` says about the deposit on a lease whose rent goes to the owner. */
export type OwnerDepositFacts = {
  /** What the open bills still ask for before the deposit. Null: no open bill has a deposit. */ beforeDepositMinor: number | null;
  depositMinor: number;
  custodian: "owner" | "company" | null;
  /** This lease already has a deposit entry, so the payment writes none. */ depositByHand: boolean;
};
export type OwnerDepositPart = { amountMinor: number; /** The bill is paid with it; only then is the deposit recorded, and all of it. */ paysBill: boolean; custodian: "owner" | "company"; byHand: boolean };

/** MGT-244-AC4: the part of a payment that reaches the deposit, which is the last part of the first bill. The payment's account doesn't decide who
 * holds it. Null: the payment doesn't reach it, or no holder is set and saving refuses. */
export function ownerDepositPart(facts: OwnerDepositFacts, paymentMinor: number): OwnerDepositPart | null {
  if (facts.beforeDepositMinor === null || !facts.custodian) return null;
  const amountMinor = Math.min(facts.depositMinor, paymentMinor - facts.beforeDepositMinor);
  return amountMinor > 0 ? { amountMinor, paysBill: amountMinor === facts.depositMinor, custodian: facts.custodian, byHand: facts.depositByHand } : null;
}

/** MGT-120-AC13: what 「代為確認」 sends about the deposit it showed; showing nothing is said as well. A page without this field compares nothing. */
export const depositShownValue = (part: OwnerDepositPart | null | undefined) =>
  part ? [part.amountMinor, part.paysBill ? "paid" : "open", part.custodian, part.byHand ? "by-hand" : "new"].join(":") : "none";
