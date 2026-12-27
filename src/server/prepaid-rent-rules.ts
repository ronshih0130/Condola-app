import { FlowError } from "./errors";
import { planPaymentAllocation } from "./payment-allocation";

/**
 * MGT-245: a tenant pays several months of rent at once. The rules without a database: which months, what each new bill
 * will hold, and which bill gets how much. No amount is made here: every one comes from the planner behind 「帳單預覽」.
 * A month is always "YYYY-MM", an amount a decimal string in minor units.
 */
export const PREPAID_MONTHS_MAX = 12;
const ZERO = BigInt(0);
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const AMOUNT = /^(?:0|[1-9][0-9]*)$/;

export function addMonths(month: string, count: number): string {
  if (!MONTH.test(month)) throw new TypeError("prepaid month");
  const at = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + count;
  return `${String(Math.floor(at / 12)).padStart(4, "0")}-${String((at % 12) + 1).padStart(2, "0")}`;
}
const lastDay = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);

/** AC2: the last month that lies wholly within the lease; null for a lease without a last day. */
export function lastWholeMonth(endDate: string | null): string | null {
  if (endDate === null) return null;
  const month = endDate.slice(0, 7);
  return endDate === lastDay(month) ? month : addMonths(month, -1);
}

/** The months of a lease that have a bill, and those whose bill was voided or written off with none in its place. */
export type BilledMonths = { billed: readonly string[]; voided: readonly string[] };
/** AC2: somebody decided a voided month, and the app never bills it again. From the current month on, with no later bill, it's among
 * the new bills, and the planner refuses it. */
const decided = ({ billed, voided }: BilledMonths, currentMonth: string) =>
  [...new Set(voided)].filter(month => !billed.includes(month) && (month < currentMonth || billed.some(later => later > month))).sort();

/** AC2: the first new bill is the month after the last one, voided or not; without any bill, the current month. */
export function firstNewMonth(months: BilledMonths, currentMonth: string): string {
  return months.billed.length ? addMonths([...months.billed, ...decided(months, currentMonth)].sort().at(-1)!, 1) : currentMonth;
}

/** AC7: the first month after the first bill and before the last one that was never billed. */
export function monthInBetween(months: BilledMonths, currentMonth: string): string | null {
  const first = [...months.billed].sort()[0];
  const all = [...new Set([...months.billed, ...decided(months, currentMonth)])].filter(month => month >= first).sort();
  for (let i = 1; i < all.length; i++) if (addMonths(all[i - 1], 1) !== all[i]) return addMonths(all[i - 1], 1);
  return null;
}

/** AC2, sentence 21: the voided months of the last twelve that the page leaves out. */
export const voidedToName = (months: BilledMonths, currentMonth: string): string[] =>
  decided(months, currentMonth).filter(month => month >= addMonths(currentMonth, -12));

/** AC2: the months that can be chosen, at most twelve new bills. Empty: the lease has no whole month left to bill. A tenant who
 * stays after the last day goes on month by month, so that day sets no limit any more. */
export function monthsToChoose(first: string, endDate: string | null, today: string): { months: string[]; leaseIsLimit: boolean } {
  const last = endDate !== null && endDate < today ? null : lastWholeMonth(endDate), all = Array.from({ length: PREPAID_MONTHS_MAX }, (_, i) => addMonths(first, i));
  const months = last === null ? all : all.filter(month => month <= last);
  return { months, leaseIsLimit: months.length < all.length };
}

/** AC2: the lease starts within the first month that could be chosen. That bill isn't for a whole month and is made in 「帳單預覽」 (17). */
export const startsWithin = (months: readonly string[], startDate: string): boolean => months[0] === startDate.slice(0, 7) && !startDate.endsWith("-01");

export type PlannedPart = { kind: string; state: string; amountMinor: string | null; sourceId: string | null; frequency: string | null };
export type PlannedMonth = { month: string; dueDate: string; totalMinor: string; parts: PlannedPart[] };
export type NewBill = PlannedMonth & { /** What an earlier new bill already holds, left out here. */ usedUp: PlannedPart[] };

/** A part that belongs to one bill only: the deposit, a registered electricity, a one-time charge. Rent and monthly charges come back. */
const once = (part: PlannedPart) => part.kind !== "rent" && !(part.kind === "other" && part.frequency === "monthly");

/**
 * AC3: the planner answers for each month as if the bills before it didn't exist, so what an earlier new bill takes is
 * left out of the later ones. Throws when a month has a part to be checked, or parts that don't add up to its total.
 */
export function newBills(planned: readonly PlannedMonth[]): NewBill[] {
  const taken = new Set<string>();
  return planned.map((plan, i) => {
    if (i && addMonths(planned[i - 1].month, 1) !== plan.month) throw new TypeError("prepaid months in order");
    let total = ZERO, shown = ZERO;
    const parts: PlannedPart[] = [], usedUp: PlannedPart[] = [], here: string[] = [];
    for (const part of plan.parts) {
      if (part.state === "pending_confirmation") throw new TypeError("prepaid part to check");
      if (part.state !== "ready") continue;
      if (part.amountMinor === null || !AMOUNT.test(part.amountMinor)) throw new TypeError("prepaid part amount");
      total += BigInt(part.amountMinor);
      if (once(part)) {
        if (!part.sourceId) throw new TypeError("prepaid part source");
        const key = `${part.kind}:${part.sourceId}`;
        if (taken.has(key)) { usedUp.push(part); continue; }
        here.push(key);
      }
      parts.push(part);
      shown += BigInt(part.amountMinor);
    }
    if (total.toString() !== plan.totalMinor) throw new TypeError("prepaid total");
    if (shown <= ZERO) throw new TypeError("prepaid empty bill");
    here.forEach(key => taken.add(key));
    return { month: plan.month, dueDate: plan.dueDate, totalMinor: shown.toString(), parts, usedUp };
  });
}

/** A bill that is open already. In the order of ALLOCATION_BILLS_SQL. */
export type OpenBill = { id: string; month: string | null; dueDate: string; periodStart: string | null; balanceMinor: string };
export type Split = {
  totalMinor: string;
  /** Every bill in the order it is paid. id is null for a new one. */
  bills: { id: string | null; month: string | null; dueDate: string; balanceMinor: string; paidMinor: string; restMinor: string }[];
};

/** Today's order for a payment: due day, then month, then the older bill (ALLOCATION_BILLS_SQL). A new bill is the younger one. */
function inOrder(open: readonly OpenBill[], fresh: readonly Pick<NewBill, "month" | "dueDate" | "totalMinor">[]) {
  const rows = [...open.map(bill => ({ ...bill, id: bill.id as string | null })),
    ...fresh.map(bill => ({ id: null, month: bill.month as string | null, dueDate: bill.dueDate, periodStart: `${bill.month}-01` as string | null, balanceMinor: bill.totalMinor }))];
  // PostgreSQL sorts a missing period last.
  const key = (row: (typeof rows)[number]) => `${row.dueDate}|${row.periodStart ?? "9999-99-99"}`;
  return rows.map((row, at) => ({ row, at })).sort((a, b) => key(a.row) < key(b.row) ? -1 : key(a.row) > key(b.row) ? 1 : a.at - b.at).map(x => x.row);
}

export const totalOf = (open: readonly OpenBill[], fresh: readonly Pick<NewBill, "totalMinor">[]): string =>
  [...open.map(bill => bill.balanceMinor), ...fresh.map(bill => bill.totalMinor)].reduce((sum, amount) => sum + BigInt(amount), ZERO).toString();

/** AC4: who gets how much. "high": more than everything up to the chosen month. "low": a new bill would get nothing. */
export function splitPayment(amountMinor: string, open: readonly OpenBill[], fresh: readonly Pick<NewBill, "month" | "dueDate" | "totalMinor">[]): Split | "high" | "low" {
  if (!AMOUNT.test(amountMinor) || BigInt(amountMinor) <= ZERO) throw new FlowError("errors.amount");
  if (!fresh.length) throw new TypeError("prepaid without a new bill");
  const totalMinor = totalOf(open, fresh);
  if (BigInt(amountMinor) > BigInt(totalMinor)) return "high";
  const rows = inOrder(open, fresh);
  const plan = new Map(planPaymentAllocation(amountMinor, rows.map((row, i) => ({ id: String(i), balance_minor: row.balanceMinor }))).map(p => [p.invoiceId, p]));
  if (rows.some((row, i) => row.id === null && !plan.has(String(i)))) return "low";
  return { totalMinor, bills: rows.map((row, i) => ({ id: row.id, month: row.month, dueDate: row.dueDate, balanceMinor: row.balanceMinor,
    paidMinor: plan.get(String(i))?.amountMinor ?? "0", restMinor: plan.get(String(i))?.remainingMinor ?? row.balanceMinor })) };
}

/** AC4: what stays open, for the confirmation. */
export const restsOf = (split: Split) => split.bills.filter(bill => bill.restMinor !== "0").map(bill => ({ month: bill.month, restMinor: bill.restMinor }));

/** Sentence 10: electricity that isn't on a bill yet comes from this month on; null when the lease ends with the last new bill. */
export function electricityFrom(until: string, form: { endDate: string | null; today: string }): string | null {
  const last = form.endDate !== null && form.endDate >= form.today ? lastWholeMonth(form.endDate) : null;
  return last !== null && until >= last ? null : addMonths(until, 1);
}

/** An SQLSTATE that proves PostgreSQL undid the transaction. Not one about the connection or a shutdown, nor 40003, which says that
 * nobody knows. A code of the network, such as EPIPE, has five letters too, but no digit. */
export const undoneState = (code: string) => /^(?!08|57P|40003)(?=.*\d)[0-9A-Z]{5}$/.test(code);
