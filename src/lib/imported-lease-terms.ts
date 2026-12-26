import type { DepositPolicy } from "../server/deposit-rules";
import { firstInvoicePlan } from "../server/first-invoice-plan";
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
  /** Any bill at all, a voided one included. */
  billed: boolean;
  /** The newest month a bill that still stands was made for. */
  billedMonth: string | null;
  /** A recorded move-out or a termination date: bills stop there. */
  leftOn: string | null;
  plannedMoveOut: string | null;
  /** The day the lease was entered, in the company's time zone. */
  entryDay: string;
  depositHeld: boolean;
  /** Whether a new start date decides again if the deposit goes on the first bill (AC8). */
  depositDecides: boolean;
  /** The same tenant has another lease in this unit, which can hold the deposit too. Only the database knows for which dates. */
  otherLease: boolean;
  blocked: { by: "signing" | "signed" | "settlement" } | { by: "renewal"; leaseId: string } | null;
  /** MGT-201-AC9: a lease made here whose contract was recorded on paper, valid or voided. Absent for an imported one. */
  paperLease?: { bill: PaperBill | null };
};
/** MGT-201-AC10: why the only bill of a paper lease keeps its amount. In the order they are named; the first that holds counts. */
export type BillKept = "paid" | "reported" | "deducted" | "statement" | "closed" | "charges" | "preview";
/**
 * The bills of a paper lease that aren't voided (null: none). "own" is the one made when the paper was recorded and may be replaced:
 * dueOn is the due day of a bill made today, depositPaidMinor what is recorded as received, basis the stored first-month
 * calculation the bill was made with.
 */
export type PaperBill = { state: "several" } | { state: "kept"; month: string; why: BillKept }
  | { state: "own"; invoiceId: string; month: string; totalMinor: number; dueOn: string; depositPaidMinor: number; basis: Record<string, unknown> | null };
/** What the dialog said about the bill. The save compares it with its own answer, and anything else is "stale". */
export type ReplacedBill = { invoiceId: string; month: string; oldMinor: number; newMinor: number; dueOn: string };
export type TermsProblem =
  | { field: "rent" | "deposit" | "dueDay"; why: "amount" | "day" }
  | { field: "startDate"; why: "billed" | "paperLease" | "date" | "afterMoveOut" }
  | { field: "endDate"; why: "date" | "beforeStart" | "beforeToday" }
  | { field: "endDate"; why: "beforeBilled"; month: string }
  | { field: "endDate"; why: "beforeMoveOut"; on: string };

/** What the form needs besides the facts. */
export type ImportedLeaseForm = { facts: ImportedLeaseFacts; policy: DepositPolicy; paper: boolean; fullBill: boolean; notices: boolean; joined: { tenant: boolean; owner: boolean } };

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
    else if (facts.paperLease) problems.push({ field: "startDate", why: "paperLease" });
    else if (facts.leftOn !== null && next.startDate > facts.leftOn) problems.push({ field: "startDate", why: "afterMoveOut" });
  }
  // An open-ended lease may stay open-ended; an end date can be corrected but not removed.
  if (changed.has("endDate") && (next.endDate === null || !realDay(next.endDate))) return [...problems, { field: "endDate", why: "date" }];
  if (next.endDate !== null && next.endDate < next.startDate) problems.push({ field: "endDate", why: "beforeStart" });
  else if (changed.has("endDate") && next.endDate !== null) {
    if (facts.billedMonth !== null && next.endDate < `${facts.billedMonth}-01`) {
      problems.push({ field: "endDate", why: "beforeBilled", month: facts.billedMonth });
    } else if (facts.plannedMoveOut !== null && next.endDate < facts.plannedMoveOut) {
      problems.push({ field: "endDate", why: "beforeMoveOut", on: facts.plannedMoveOut });
    } else if (next.endDate < facts.today) problems.push({ field: "endDate", why: "beforeToday" });
  }
  return problems;
}

/**
 * AC4: which bills use a new rent or due day. "first": no rent bill yet, so the first one, without naming a month. "from": the
 * month after the newest rent bill. "none": the tenant has left before that. gaps are earlier months that never had a rent bill.
 * The end date doesn't stop bills on an active lease.
 */
export type TermsApply = { applies: "first" | "none" | "from"; month: string | null; gaps: string[] };
export function termsApplyFrom(facts: ImportedLeaseFacts, startDate: string): TermsApply {
  const first = later(facts.entryMonth, startDate.slice(0, 7)), stop = facts.leftOn?.slice(0, 7) ?? null;
  const had = new Set(facts.rentMonths), newest = facts.rentMonths.reduce((a, b) => later(a, b), "");
  const gaps: string[] = [];
  for (let month = first; newest && month < newest; month = nextMonth(month)) if (!had.has(month) && (!stop || month <= stop)) gaps.push(month);
  const month = newest ? nextMonth(newest) : first;
  if (stop && month > stop) return { applies: "none", month: null, gaps };
  return newest ? { applies: "from", month, gaps } : { applies: "first", month: null, gaps };
}

/**
 * MGT-201-AC10: the paper lease's own first bill, made again with these terms. Null when it stays: there is none that may be
 * replaced, only the end date or the due day changed, or its total is the same. The amounts come from the first bill's own plan.
 */
export function replacedBill(facts: ImportedLeaseFacts, next: ImportedTerms): ReplacedBill | null {
  const bill = facts.paperLease?.bill;
  if (bill?.state !== "own" || (next.rentMinor === facts.rentMinor && next.depositMinor === facts.depositMinor)) return null;
  const { totalMinor } = firstInvoicePlan({ rentMinor: next.rentMinor, depositMinor: Math.max(next.depositMinor - bill.depositPaidMinor, 0), utility: null,
    basis: bill.basis && { ...bill.basis, monthlyRentMinor: next.rentMinor, endDate: next.endDate } });
  return totalMinor === bill.totalMinor ? null
    : { invoiceId: bill.invoiceId, month: bill.month, oldMinor: bill.totalMinor, newMinor: totalMinor, dueOn: bill.dueOn };
}

/** MGT-201-AC10: the bill made again is due 7 days after it is issued, so a new due day counts from the month after it. Null when no
 * bill follows: the lease ends, or the tenant leaves, by the end of that month. */
export function dueDayFromMonth(facts: ImportedLeaseFacts, next: ImportedTerms, bill: ReplacedBill): string | null {
  if (next.dueDay === facts.dueDay) return null;
  return [next.endDate, facts.leftOn, facts.plannedMoveOut].some(day => day !== null && day.slice(0, 7) <= bill.month) ? null : nextMonth(bill.month);
}

/** AC8: what a new start date does to the deposit. null when it changes nothing. The database decides again while saving. */
export function depositAfterStart(facts: ImportedLeaseFacts, next: ImportedTerms): "held" | "billed" | null {
  if (!facts.depositDecides || next.startDate === facts.startDate || next.depositMinor === 0) return null;
  const held = next.startDate < facts.entryDay;
  if (held === facts.depositHeld) return null;
  return held ? "held" : facts.otherLease ? null : "billed";
}

/** AC6: the owner's page shows rent and dates, once the lease has started. app.mgt201_notify decides the same while saving. */
export function toldOnSave(form: Pick<ImportedLeaseForm, "facts" | "notices" | "joined">, next: ImportedTerms) {
  if (!form.notices) return { tenant: false, owner: false };
  return { tenant: form.joined.tenant, owner: form.joined.owner && next.startDate <= form.facts.today
    && changedTerms(form.facts, next).some(field => field === "rentMinor" || field === "startDate" || field === "endDate") };
}
