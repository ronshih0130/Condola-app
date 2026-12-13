// CALC-S1 / MGT-60-AC2, MGT-62-AC1…5. One complete allocation per
// statement version. A correction starts from source facts, never prior debt.
export const CALC_S1_POLICY = "calc-s1-v1";
export type Offset = { assessed: bigint; applied: bigint; open: bigint };
type Advance = { id: string; incurred_on: string; amount_minor: string; utility_run_id: string | null };

function oldestFirst(a: Advance, b: Advance) {
  if (a.incurred_on !== b.incurred_on) return a.incurred_on < b.incurred_on ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function allocateStatementOffsets<T extends Advance>(rent: bigint, assessedFee: bigint, sources: T[]) {
  const zero = BigInt(0);
  if (rent < zero || assessedFee < zero) throw new RangeError("Invalid rent or management fee");
  // CALC-S1 (d): a credit may sort after the charges it offsets. Collect it
  // first so the global oldest-first pass also matches oldest first per run.
  const credits = new Map<string, bigint>();
  for (const { utility_run_id: run, amount_minor } of sources) {
    if (!run) continue;
    const amount = BigInt(amount_minor);
    if (amount < zero) credits.set(run, (credits.get(run) ?? zero) - amount);
  }

  let remainingRent = rent;
  function apply(assessed: bigint, run: string | null = null): Offset {
    // The full negative line credits the owner, including any unmatched excess.
    if (assessed < zero) return { assessed, applied: assessed, open: zero };
    const credit = run ? credits.get(run) ?? zero : zero;
    const matched = assessed < credit ? assessed : credit;
    if (run && matched > zero) credits.set(run, credit - matched);
    const due = assessed - matched;
    const fromRent = due < remainingRent ? due : remainingRent;
    remainingRent -= fromRent;
    return { assessed, applied: matched + fromRent, open: due - fromRent };
  }

  const feeOffset = apply(assessedFee);
  const expenses = [...sources].sort(oldestFirst).map(source => ({
    ...source, ...apply(BigInt(source.amount_minor), source.utility_run_id),
  }));
  return {
    feeOffset, expenses,
    fee: feeOffset.applied,
    grossExpenses: expenses.reduce((total, e) => total + e.assessed, zero),
    expenseTotal: expenses.reduce((total, e) => total + e.applied, zero),
  };
}
