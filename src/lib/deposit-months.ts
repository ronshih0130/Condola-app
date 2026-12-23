/**
 * A lease stores its deposit as an amount and, when it is a clean multiple of the rent, as months with two decimals.
 * fn_lease_deposit_check refuses a pair where the months don't give back exactly that amount (whole dollars for TWD),
 * so any other amount is stored with no months: the database then works out the ratio itself for the deposit limit.
 */
export function exactDepositMonths(depositMinor: number, rentMinor: number, currency: string): number | null {
  if (rentMinor <= 0) return depositMinor > 0 ? null : 0;
  const hundredths = Math.round((depositMinor / rentMinor) * 100);
  const amount = currency === "TWD" ? Math.round((rentMinor * hundredths) / 10000) * 100 : Math.round((rentMinor * hundredths) / 100);
  // The column holds at most 99.99.
  return amount === depositMinor && hundredths < 10000 ? hundredths / 100 : null;
}

/** Months to show and to check against the two-month limit. A deposit just above it never rounds down to exactly 2. */
export function depositMonthsShown(depositMinor: number, rentMinor: number): number {
  const months = Math.round((depositMinor / rentMinor) * 100) / 100;
  return depositMinor > rentMinor * 2 && months <= 2 ? 2.01 : months;
}
