// MGT-60-AC2, MGT-62-AC1…5. A correction starts from source facts, never prior debt.
export const CALC_S1_POLICY = "calc-s1-v1";
export const CALC_S3_POLICY = "calc-s3-v1";
export type Offset = { assessed: bigint; applied: bigint; open: bigint };
export type AdvanceOffset = Offset & { fromUtility: bigint; fromRent: bigint };
type Advance = { id: string; category: string; incurred_on: string; amount_minor: string; utility_run_id: string | null };

function oldestFirst(a: Pick<Advance, "id" | "incurred_on">, b: Pick<Advance, "id" | "incurred_on">) {
  if (a.incurred_on !== b.incurred_on) return a.incurred_on < b.incurred_on ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Corrections of one day stay in the order they were made in, which is how they arrive. */
const byDay = (a: { incurred_on: string }, b: { incurred_on: string }) => a.incurred_on < b.incurred_on ? -1 : a.incurred_on > b.incurred_on ? 1 : 0;

const zero = BigInt(0);
const min = (a: bigint, b: bigint) => a < b ? a : b;

/** MGT-198-AC8: a difference from an earlier report, on a later one. `reported_id` is the earlier report. */
export type CorrectionSource = { id: string; reported_id: string; category: string; incurred_on: string; amount_minor: string };
export type CorrectionOffset = Offset & { fromUtility: bigint; fromRent: bigint };

// S1 (d): match credits to their own group's oldest positives before sorting
// by category. A negative line stays signed, even when it exceeds the group.
function setOff<T extends { id: string; incurred_on: string; amount_minor: string }>(sources: T[], group: (source: T) => string | null, order: (a: T, b: T) => number = oldestFirst) {
  const credits = new Map<string, bigint>();
  for (const source of sources) {
    const key = group(source), amount = BigInt(source.amount_minor);
    if (key && amount < zero) credits.set(key, (credits.get(key) ?? zero) - amount);
  }
  return [...sources].sort(order).map(source => {
    const assessed = BigInt(source.amount_minor), key = group(source);
    const credit = key ? credits.get(key) ?? zero : zero;
    // Negative sources are fully applied themselves. Only positive matches
    // consume the credit collected above.
    const matched = min(assessed, credit);
    if (key && matched > zero) credits.set(key, credit - matched);
    return { source, assessed, matched };
  });
}

/**
 * The whole order of a report's deductions, and the only place that decides it. A correction of an earlier report stands where the expense
 * itself would: a utility among the utilities, any other by its own date (MGT-198-AC8c). Money that goes back counts in full and is set
 * off only against a charge of the same earlier report; it never makes room for other expenses.
 */
export function allocateReport<T extends Advance, C extends CorrectionSource>(rent: bigint, assessedFee: bigint, sources: T[], companyUtility: bigint, corrections: C[]) {
  if (rent < zero || assessedFee < zero || companyUtility < zero) throw new RangeError("Invalid offset base or management fee");
  // RD-02: the fee has first claim on rent. Only utility advances may use
  // collected utilities, and they exhaust that pool before taking any rent.
  const fee = min(assessedFee, rent);
  const feeOffset = { assessed: assessedFee, applied: fee, open: assessedFee - fee };
  let remainingRent = rent - fee;
  let remainingUtility = companyUtility;
  const expenses: Array<T & AdvanceOffset> = [], corrected: Array<C & CorrectionOffset> = [];
  const own = setOff(sources, s => s.utility_run_id).map(row => ({ ...row, put: (o: CorrectionOffset) => expenses.push({ ...row.source, ...o }) }));
  const earlier = setOff(corrections, s => s.reported_id, byDay).map(row => ({ ...row, put: (o: CorrectionOffset) => corrected.push({ ...row.source, ...o }) }));
  // Both lists are in order already; on the same day the correction, which belongs to an earlier report, goes first.
  const byDate = [...earlier, ...own].sort((a, b) => byDay(a.source, b.source));
  for (const { source, assessed, matched, put } of [
    ...byDate.filter(e => e.source.category === "utility"),
    ...byDate.filter(e => e.source.category !== "utility"),
  ]) {
    const due = assessed - matched;
    const fromUtility = source.category === "utility" ? min(due, remainingUtility) : zero;
    remainingUtility -= fromUtility;
    const fromRent = min(due - fromUtility, remainingRent);
    remainingRent -= fromRent;
    const applied = matched + fromUtility + fromRent;
    put({ assessed, applied, open: assessed - applied, fromUtility, fromRent });
  }
  return {
    feeOffset, expenses, fee, corrections: corrected,
    grossExpenses: expenses.reduce((total, e) => total + e.assessed, zero),
    /** The report's own expenses, without the corrections. */
    expenseTotal: expenses.reduce((total, e) => total + e.applied, zero),
  };
}

export function allocateStatementOffsets<T extends Advance>(rent: bigint, assessedFee: bigint, sources: T[], companyUtility: bigint) {
  const { feeOffset, expenses, fee, grossExpenses, expenseTotal } = allocateReport(rent, assessedFee, sources, companyUtility, []);
  return { feeOffset, expenses, fee, grossExpenses, expenseTotal };
}
