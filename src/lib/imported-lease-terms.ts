/**
 * MGT-201: correcting the terms of an imported lease. The form and the server share these rules, so what the form says
 * before 「儲存」 is what the server checks. Months are 「YYYY-MM」, days 「YYYY-MM-DD」, money is in minor units.
 */
export type ImportedTerms = { rentMinor: number; depositMinor: number; startDate: string; endDate: string | null; dueDay: number };
export type ImportedLeaseFacts = ImportedTerms & {
  /** Changes with the lease itself and with every bill made or voided. */
  version: string;
  currency: string;
  depositReason: string | null;
  today: string;
  /** The month the lease was imported. Earlier months were never billed here. */
  entryMonth: string;
  /** Months that had a rent bill, voided ones included: the app never makes a second bill for such a month. */
  rentMonths: string[];
  billed: boolean;
  billedThrough: string | null;
  movedOutOn: string | null;
  blocked: { by: "signing" | "signed" } | { by: "renewal"; leaseId: string } | null;
};
export type TermsProblem =
  | { field: "rent" | "deposit" | "dueDay"; why: "amount" | "day" }
  | { field: "startDate"; why: "billed" | "date" }
  | { field: "endDate"; why: "date" | "beforeStart" | "beforeToday" }
  | { field: "endDate"; why: "beforeBilled"; billedThrough: string };

export const IMPORTED_TERMS_MONEY_MAX = 100_000_000_00;
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const realDay = (day: string) => {
  if (!DAY.test(day)) return false;
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day;
};
export const nextMonth = (month: string) => {
  const [year, value] = month.split("-").map(Number);
  return value === 12 ? `${year + 1}-01` : `${year}-${String(value + 1).padStart(2, "0")}`;
};
const later = (a: string, b: string) => (a > b ? a : b);

export function changedTerms(facts: ImportedTerms, next: ImportedTerms): (keyof ImportedTerms)[] {
  return (["rentMinor", "depositMinor", "startDate", "endDate", "dueDay"] as const).filter(key => facts[key] !== next[key]);
}

/** AC2 and AC7. Only a changed field can be refused for its own value: an old lease keeps what it already had. */
export function termsProblems(facts: ImportedLeaseFacts, next: ImportedTerms): TermsProblem[] {
  const changed = new Set(changedTerms(facts, next)), problems: TermsProblem[] = [];
  const amount = (minor: number) => Number.isSafeInteger(minor) && minor >= 0 && minor <= IMPORTED_TERMS_MONEY_MAX
    && (facts.currency !== "TWD" || minor % 100 === 0);
  if (changed.has("rentMinor") && (!amount(next.rentMinor) || next.rentMinor === 0)) problems.push({ field: "rent", why: "amount" });
  if ((changed.has("depositMinor") && !amount(next.depositMinor)) || (next.rentMinor === 0 && next.depositMinor > 0)) {
    problems.push({ field: "deposit", why: "amount" });
  }
  if (changed.has("dueDay") && !(Number.isInteger(next.dueDay) && next.dueDay >= 1 && next.dueDay <= 28)) problems.push({ field: "dueDay", why: "day" });
  if (changed.has("startDate")) {
    if (!realDay(next.startDate)) return [...problems, { field: "startDate", why: "date" }];
    if (facts.billed) problems.push({ field: "startDate", why: "billed" });
  }
  // An open-ended lease may stay open-ended; an end date can be corrected but not removed.
  if (changed.has("endDate") && (next.endDate === null || !realDay(next.endDate))) return [...problems, { field: "endDate", why: "date" }];
  if (next.endDate !== null && next.endDate < next.startDate) problems.push({ field: "endDate", why: "beforeStart" });
  else if (changed.has("endDate") && next.endDate !== null) {
    if (facts.billedThrough !== null && next.endDate < facts.billedThrough) {
      problems.push({ field: "endDate", why: "beforeBilled", billedThrough: facts.billedThrough });
    } else if (next.endDate < facts.today) problems.push({ field: "endDate", why: "beforeToday" });
  }
  return problems;
}

/**
 * AC4: the first month whose bill uses a new rent or due day, and earlier months without a bill, which will use it too.
 * The end date doesn't stop bills on an active lease; only a recorded move-out does. from is null when no bill is left to come.
 */
export function termsApplyFrom(facts: ImportedLeaseFacts, startDate: string): { from: string | null; earlier: string[] } {
  const first = later(facts.entryMonth, startDate.slice(0, 7));
  const had = new Set(facts.rentMonths), last = facts.rentMonths.reduce((a, b) => later(a, b), "");
  const stop = facts.movedOutOn?.slice(0, 7) ?? null;
  const earlier: string[] = [];
  let month = first;
  for (; last && month <= last; month = nextMonth(month)) if (!had.has(month) && (!stop || month <= stop)) earlier.push(month);
  return { from: stop && month > stop ? null : month, earlier };
}
