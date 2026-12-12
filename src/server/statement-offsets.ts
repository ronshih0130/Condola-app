// CALC-S1 / MGT-60-AC2, MGT-62-AC1…5. One complete allocation per
// statement version. A correction starts from source facts, never prior debt.
export const CALC_S1_POLICY = "calc-s1-v1";
export type Offset = { assessed: bigint; applied: bigint; open: bigint };
type Advance = { id: string; incurred_on: string; amount_minor: string };

function oldestFirst(a: Advance, b: Advance) {
  if (a.incurred_on !== b.incurred_on) return a.incurred_on < b.incurred_on ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function allocateStatementOffsets<T extends Advance>(rent: bigint, assessedFee: bigint, sources: T[]) {
  const zero = BigInt(0);
  if (rent < zero || assessedFee < zero) throw new RangeError("Invalid rent or management fee");
  let remainingRent = rent;
  function apply(assessed: bigint): Offset {
    // Signed owner utility adjustments already enter closing in full. They
    // neither consume nor replenish rent for subsequent positive advances.
    if (assessed < zero) return { assessed, applied: assessed, open: zero };
    const applied = assessed < remainingRent ? assessed : remainingRent;
    remainingRent -= applied;
    return { assessed, applied, open: assessed - applied };
  }

  const feeOffset = apply(assessedFee);
  const expenses = [...sources].sort(oldestFirst).map(source => ({
    ...source, ...apply(BigInt(source.amount_minor)),
  }));
  return {
    feeOffset, expenses,
    fee: feeOffset.applied,
    grossExpenses: expenses.reduce((total, e) => total + e.assessed, zero),
    expenseTotal: expenses.reduce((total, e) => total + e.applied, zero),
  };
}
