import { payDay } from "../lib/pay-day";
import type { SignerLeaseBill } from "./tenant-lease-due";
import type { BillState } from "./tenant-payment-history-rules";

/**
 * Brand 3.0 B-090 slice 1, RT-HOME (TEN-54-AC1): which one sentence the tenant 首頁 shows.
 * Pure: the inputs come from the v3-only reader (b090-tenant-home-reader.ts). Nothing is stored.
 */

/** Invoice facts the v3 reader loads, reduced to what the headline needs. */
export type HomeInvoice = {
  status: string; balance: number; dueOn: string; periodStart: string | null;
  /** MGT-203-AC1: the day the bill was issued and the lease's payment day (31 = last day of the month). */
  issuedOn?: string | null; dueDay?: number | null;
  /** MGT-195-AC5: what issued the bill; 'move_in' for the first one. */
  source?: string | null;
};
export type TenantHomeFacts = {
  /** F20: addressed invoices hidden by RLS mean only the lease total is known. */
  leaseTotalOnly?: true;
  /** MGT-204-AC7: a signer who can't read a bill addressed to another signer knows when it is due, and nothing about its lines. */
  signerBill?: { month: string | null; dueOn: string; overdueDays: number };
  /** MGT-204-AC7a: reports cover the whole open amount and the reader, who signed the running lease, sent none of them. */
  othersReport?: true;
  /**
   * Sum of the lease's tenant reports still waiting for the company (source tenant_portal, status submitted), any
   * payer on the lease: the B-087 server limit's predicate, as the 繳款 page counts them (PENDING-RON PR-042 (1) = a).
   */
  pendingMinor: number;
  /** Earliest invoice with an open balance: its billing month and due date. */
  nextDue: { month: string; dueOn: string; /** The lease's payment day, only for a bill that lateBillDay explains. */ lateDay?: number } | null;
  /** Earliest open invoice already past its due date (property's own date): its billing month and days past. */
  overdue: { month: string; days: number } | null;
  /** Billing months with an open balance past its due date, oldest first; only while the open bills span several months. */
  lateMonths?: string[];
  /**
   * What is left of those months together, as staff read it on their page of the month's rent. Absent where no single amount is right for
   * both: a credit is open (their page leaves it out, the tenant's total takes it off), or one of those months also holds a bill that is not due yet (their page
   * counts the month whole).
   */
  lateMinor?: number;
  /** Billing month of the latest fully paid invoice (staff-confirmed), if any. */
  paidMonth: string | null;
};

const month = (i: HomeInvoice) => (i.periodStart ?? i.dueOn).slice(0, 7);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const dayNumber = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;

/**
 * MGT-203-AC1: a bill issued after its month's payment day is due 7 days after the issue day. MGT-195-AC5: so is every bill
 * issued at move-in, also before the lease starts, and it says so when that isn't the payment day. Returns the lease's payment
 * day for such a bill, otherwise nothing.
 */
export function lateBillDay(i: HomeInvoice): number | undefined {
  if (!i.issuedOn || !DATE.test(i.issuedOn) || !DATE.test(i.dueOn) || !i.periodStart || !DATE.test(i.periodStart) || !i.dueDay) return;
  if (dayNumber(i.dueOn) - dayNumber(i.issuedOn) !== 7) return;
  const planned = payDay(i.periodStart, i.dueDay), late = planned !== null && i.issuedOn > planned;
  return late || (i.source === "move_in" && i.dueOn !== payDay(i.dueOn, i.dueDay)) ? i.dueDay : undefined;
}

/** `today` is the property's local date (YYYY-MM-DD), as used for the bill's own overdue flag. */
export function tenantHomeFacts(invoices: HomeInvoice[], today: string, pendingMinor: number): TenantHomeFacts {
  if (!DATE.test(today) || !Number.isSafeInteger(pendingMinor) || pendingMinor < 0) throw new Error("Invalid home facts");
  const unpaid = invoices.filter(i => i.status === "open" || i.status === "partially_paid");
  // A credit is a bill of its own with a negative balance. A month it cancels owes nothing, so it isn't due or late.
  const owes = (ym: string) => unpaid.reduce((sum, i) => month(i) === ym ? sum + i.balance : sum, 0) > 0;
  const open = unpaid.filter(i => i.balance > 0 && owes(month(i)))
    .sort((a, b) => a.dueOn.localeCompare(b.dueOn));
  const late = open.find(i => i.dueOn < today);
  const lateDay = open[0] && lateBillDay(open[0]);
  const lateMonths = new Set(open.map(month)).size > 1 ? [...new Set(open.filter(i => i.dueOn < today).map(month))].sort() : [];
  const lateMinor = unpaid.some(i => i.balance < 0) || open.some(i => i.dueOn >= today && lateMonths.includes(month(i))) ? 0 : open.reduce((sum, i) => lateMonths.includes(month(i)) ? sum + i.balance : sum, 0);
  const paid = invoices.filter(i => i.status === "paid").sort((a, b) => month(b).localeCompare(month(a)) || b.dueOn.localeCompare(a.dueOn))[0];
  return {
    pendingMinor,
    nextDue: open[0] ? { month: month(open[0]), dueOn: open[0].dueOn, ...(lateDay && { lateDay }) } : null,
    overdue: late ? { month: month(late), days: dayNumber(today) - dayNumber(late.dueOn) } : null,
    ...(lateMonths.length && { lateMonths }), ...(lateMinor > 0 && { lateMinor }),
    paidMonth: paid ? month(paid) : null,
  };
}

export type TenantHomeBill = { state: BillState; overdue: boolean; balanceMinor: number; paidMinor: number; currency: string };
/**
 * MGT-204-AC7: puts what a signer may know about the lease's bills in place of what the invoices they can read say. Those are
 * enough while they add up to the open total; with nothing open, the last paid month is the lease's.
 */
export function withSignerBill(bill: TenantHomeBill, facts: TenantHomeFacts, signer: SignerLeaseBill | null, today: string): { bill: TenantHomeBill; facts: TenantHomeFacts } {
  if (!signer || (signer.state === "paid" || signer.state === "settled") !== (bill.balanceMinor === 0) || (bill.balanceMinor !== 0 && !facts.leaseTotalOnly)) return { bill, facts };
  const { pendingMinor } = facts;
  if (signer.state === "settled") return { bill: { ...bill, state: "nonpayable", overdue: false }, facts: { pendingMinor, nextDue: null, overdue: null, paidMonth: null } };
  if (signer.state === "paid") return { bill: { ...bill, state: "paid", overdue: false }, facts: { pendingMinor, nextDue: null, overdue: null, paidMonth: signer.month } };
  const { month, dueOn } = signer, overdueDays = Math.max(0, dayNumber(today) - dayNumber(dueOn));
  return {
    bill: { ...bill, state: signer.state, overdue: overdueDays > 0 },
    facts: {
      pendingMinor, paidMonth: null, signerBill: { month, dueOn, overdueDays },
      // Several months: only the total has a name, so the sentence stays the total's.
      ...(month ? { nextDue: { month, dueOn }, overdue: overdueDays > 0 ? { month, days: overdueDays } : null } : { leaseTotalOnly: true as const, nextDue: null, overdue: null }),
    },
  };
}

/** MGT-204-AC7a. Whether the reader has a waiting report of their own is all that is asked; whose the others are never leaves the database. */
export function withOthersReport(facts: TenantHomeFacts, balanceMinor: number, signs: boolean, ownWaiting: boolean): TenantHomeFacts {
  return signs && !ownWaiting && balanceMinor > 0 && facts.pendingMinor >= balanceMinor ? { ...facts, othersReport: true } : facts;
}

export type TenantHomeHeadline =
  | { kind: "total_due"; amountMinor: number }
  | { kind: "due"; month: string; amountMinor: number; dueOn: string }
  | { kind: "reported"; amountMinor: number }
  /** ahead: later than next month (MGT-245-AC11), so the sentence names the year. */
  | { kind: "paid"; month: string; ahead?: true }
  | { kind: "overdue"; month: string; days: number }
  | { kind: "partial"; month: string; restMinor: number }
  /** Nothing to pay and nothing confirmed to celebrate: the bill's own state label shows, never a tick. */
  | { kind: "none"; state: BillState };

/** MGT-245-AC11: rent paid several months ahead. `today` is the day of the reader's page. */
export function withPaidAhead(headline: TenantHomeHeadline, today: string): TenantHomeHeadline {
  if (headline.kind !== "paid" || !DATE.test(today)) return headline;
  const at = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7));
  return at(headline.month) > at(today) + 1 ? { ...headline, ahead: true } : headline;
}

/** Only beside a sentence about that one bill: nothing to add while a report waits, or when only a total is known. */
export function lateBillNote(headline: TenantHomeHeadline, facts: TenantHomeFacts): number | undefined {
  return ["due", "overdue", "partial"].includes(headline.kind) ? facts.nextDue?.lateDay : undefined;
}

/**
 * TEN-54-AC1, first match wins:
 *  1. a zero balance on a bill settled by confirmed payments: 已繳清 with the tick (PLT-51); nothing owed otherwise: none;
 *     a positive balance never gives 已繳清, even on inconsistent input;
 *  2. the lease's waiting reports cover what is owed: 已回報 (clock);
 *  3. past due and nothing paid or reported yet: 逾期;
 *  4. something paid or reported, something still owed: 還差 (owed minus what is waiting);
 *  5. otherwise 待繳.
 */
export function tenantHomeHeadline(bill: TenantHomeBill, facts: TenantHomeFacts): TenantHomeHeadline {
  // 已繳清 (and its tick) needs an explicit zero balance on a settled bill; inconsistent input never claims it.
  if (bill.balanceMinor === 0 && bill.state === "paid" && facts.paidMonth) return { kind: "paid", month: facts.paidMonth };
  if (bill.balanceMinor <= 0) return { kind: "none", state: bill.state };
  // Somebody who sees only the lease's total also sees how much of it waits, never whose, so that nobody pays twice (TEN-52-AC3).
  if (facts.leaseTotalOnly) return facts.pendingMinor >= bill.balanceMinor ? { kind: "reported", amountMinor: facts.pendingMinor } : { kind: "total_due", amountMinor: bill.balanceMinor };
  if (!facts.nextDue) return { kind: "none", state: bill.state === "paid" ? "due" : bill.state };
  if (facts.pendingMinor >= bill.balanceMinor) return { kind: "reported", amountMinor: facts.pendingMinor };
  // The amount already paid is not known to a signer whose bill is addressed to another one; its state is.
  const partPaid = bill.paidMinor > 0 || (facts.signerBill !== undefined && bill.state === "partial");
  if (bill.overdue && facts.overdue && facts.pendingMinor === 0 && !partPaid) {
    return { kind: "overdue", month: facts.overdue.month, days: facts.overdue.days };
  }
  if (facts.pendingMinor > 0 || partPaid) {
    return { kind: "partial", month: facts.nextDue.month, restMinor: bill.balanceMinor - facts.pendingMinor };
  }
  return { kind: "due", month: facts.nextDue.month, amountMinor: bill.balanceMinor, dueOn: facts.nextDue.dueOn };
}

/** The clock line under the headline: shown whenever a report on the lease is waiting. The tick it promises is for whoever sent it. */
export function tenantHomeWaiting(headline: TenantHomeHeadline, facts: TenantHomeFacts): boolean {
  return facts.pendingMinor > 0 && !facts.othersReport && (headline.kind === "reported" || headline.kind === "partial" || headline.kind === "total_due");
}

/** TEN-53-AC5/AC7: the pay redo line and the home redo card have the same eligibility. */
export function tenantReportRedo(reReport: boolean, canReport: boolean): boolean {
  return reReport && canReport;
}

/** Repairs the 首頁 shows a card for: open ones only, newest first, at most three (TEN-54-AC2). */
export type HomeRepairStep = "reported" | "dispatched" | "working";
export const HOME_REPAIR_LIMIT = 3;
export function homeRepairStep(status: string): HomeRepairStep | null {
  if (status === "open" || status === "triaged") return "reported";
  if (status === "assigned") return "dispatched";
  if (status === "in_progress" || status === "on_hold") return "working";
  return null; // resolved, closed, cancelled or unknown: no card
}
export function homeRepairs<T extends { status: string; created_at: string }>(rows: T[]): (T & { step: HomeRepairStep })[] {
  return rows.flatMap(r => { const step = homeRepairStep(r.status); return step ? [{ ...r, step }] : []; })
    .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, HOME_REPAIR_LIMIT);
}
