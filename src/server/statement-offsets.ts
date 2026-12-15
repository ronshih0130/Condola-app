// MGT-60-AC2, MGT-62-AC1…5. A correction starts from source facts, never prior debt.
export const CALC_S1_POLICY = "calc-s1-v1";
export const CALC_S3_POLICY = "calc-s3-v1";
export type Offset = { assessed: bigint; applied: bigint; open: bigint };
export type AdvanceOffset = Offset & { fromUtility: bigint; fromRent: bigint };
type Advance = { id: string; category: string; incurred_on: string; amount_minor: string; utility_run_id: string | null };

function oldestFirst(a: Advance, b: Advance) {
  if (a.incurred_on !== b.incurred_on) return a.incurred_on < b.incurred_on ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const zero = BigInt(0);
const min = (a: bigint, b: bigint) => a < b ? a : b;

export function allocateStatementOffsets<T extends Advance>(rent: bigint, assessedFee: bigint, sources: T[], companyUtility: bigint) {
  if (rent < zero || assessedFee < zero || companyUtility < zero) throw new RangeError("Invalid offset base or management fee");

  // S1 (d): match credits to their own run's oldest positives before sorting
  // by category. A negative line stays signed, even when it exceeds the run.
  const credits = new Map<string, bigint>();
  for (const { utility_run_id: run, amount_minor } of sources) {
    if (!run) continue;
    const amount = BigInt(amount_minor);
    if (amount < zero) credits.set(run, (credits.get(run) ?? zero) - amount);
  }
  const netted = [...sources].sort(oldestFirst).map(source => {
    const assessed = BigInt(source.amount_minor);
    const run = source.utility_run_id;
    const credit = run ? credits.get(run) ?? zero : zero;
    // Negative sources are fully applied themselves. Only positive matches
    // consume the credit collected above.
    const matched = min(assessed, credit);
    if (run && matched > zero) credits.set(run, credit - matched);
    return { source, assessed, matched };
  });

  // RD-02: the fee has first claim on rent. Only utility advances may use
  // collected utilities, and they exhaust that pool before taking any rent.
  const fee = min(assessedFee, rent);
  const feeOffset = { assessed: assessedFee, applied: fee, open: assessedFee - fee };
  let remainingRent = rent - fee;
  let remainingUtility = companyUtility;
  const ordered = [
    ...netted.filter(e => e.source.category === "utility"),
    ...netted.filter(e => e.source.category !== "utility"),
  ];
  const expenses = ordered.map(({ source, assessed, matched }) => {
    const due = assessed - matched;
    const fromUtility = source.category === "utility" ? min(due, remainingUtility) : zero;
    remainingUtility -= fromUtility;
    const fromRent = min(due - fromUtility, remainingRent);
    remainingRent -= fromRent;
    const applied = matched + fromUtility + fromRent;
    return { ...source, assessed, applied, open: assessed - applied, fromUtility, fromRent };
  });
  return {
    feeOffset, expenses, fee,
    grossExpenses: expenses.reduce((total, e) => total + e.assessed, zero),
    expenseTotal: expenses.reduce((total, e) => total + e.applied, zero),
  };
}
