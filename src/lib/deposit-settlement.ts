/**
 * B-011 S1a deposit-settlement money rules (design note r3 §3), pure and exact: integer minor-unit strings and BigInt,
 * never floats. SQL (app.b011_send / app.b011_position) is the authority; these helpers mirror it for tests and the
 * later R3-MO front end.
 *  - Per sent version: refund due = max(0, D − T) (應退), top-up due = max(0, T − D) (應補). Deductions above the deposit
 *    are 應補, never rejected (Ron G7, 2026-11-23); the refund is never negative.
 *  - Recorded money stays across corrections (Ron PR-071): net = (D − T) − R + P, where R is every recorded refund and P
 *    every recorded top-up; remaining 應退 = max(0, net), remaining 應補 = max(0, −net).
 */
const ZERO = BigInt(0);
/** One cap, in minor units, for the deposit, each line and a version's total. */
export const SETTLEMENT_MAX_MINOR = "1000000000000000";
/** At most this many live lines in one version. */
export const SETTLEMENT_MAX_LINES = 200;
const MAX = BigInt(SETTLEMENT_MAX_MINOR);
const BIGINT_MAX = BigInt("9223372036854775807");

/** A non-negative integer string within the settlement cap. */
export function settlementMinor(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,15})$/.test(value) && BigInt(value) <= MAX;
}
/** A non-negative integer string within PostgreSQL bigint (recorded totals, positions). */
export function settlementBigint(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BIGINT_MAX;
}

export type SettlementTotals = { depositMinor: string; totalMinor: string; refundDueMinor: string; topupDueMinor: string };
/** One version's figures from its deposit and live line amounts. Throws on a value outside the caps. */
export function settlementTotals(depositMinor: string, lineAmounts: readonly string[]): SettlementTotals {
  if (!settlementMinor(depositMinor)) throw new Error("Invalid deposit");
  if (lineAmounts.length > SETTLEMENT_MAX_LINES) throw new Error("Too many lines");
  let total = ZERO;
  for (const amount of lineAmounts) {
    if (!settlementMinor(amount) || amount === "0") throw new Error("Invalid line amount");
    total += BigInt(amount);
  }
  if (total > MAX) throw new Error("Total above cap");
  const deposit = BigInt(depositMinor);
  return {
    depositMinor,
    totalMinor: total.toString(),
    refundDueMinor: (deposit > total ? deposit - total : ZERO).toString(),
    topupDueMinor: (total > deposit ? total - deposit : ZERO).toString(),
  };
}

export type SettlementPosition = { remainingRefundMinor: string; remainingTopupMinor: string };
/** The remaining position on the current sent version after recorded refunds (R) and top-ups (P). Never negative. */
export function settlementPosition(totals: Pick<SettlementTotals, "depositMinor" | "totalMinor">, refundedMinor: string, toppedUpMinor: string): SettlementPosition {
  if (![totals.depositMinor, totals.totalMinor].every(settlementMinor) || ![refundedMinor, toppedUpMinor].every(settlementBigint))
    throw new Error("Invalid position input");
  const net = BigInt(totals.depositMinor) - BigInt(totals.totalMinor) - BigInt(refundedMinor) + BigInt(toppedUpMinor);
  return { remainingRefundMinor: (net > ZERO ? net : ZERO).toString(), remainingTopupMinor: (net < ZERO ? -net : ZERO).toString() };
}
