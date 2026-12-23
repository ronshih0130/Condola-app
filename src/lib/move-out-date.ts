/**
 * MGT-202 (CoS, 2026-12-22): what recording, correcting or removing the day a tenant moves out does to the bills, worked out from the
 * lease and its bills. Pure: the form says it while staff type, the server uses the same rule for the tenant's notice.
 * Days are "YYYY-MM-DD" and months "YYYY-MM", both on the property's calendar.
 */
export type RentCover = { from: string; to: string; state: "unpaid" | "paid" | "written_off" | "void" };
export type MoveOutFacts = {
  version: string; today: string; startDate: string; endDate: string | null; ended: boolean;
  /** The recorded day (leases.moved_out_on). */
  day: string | null;
  /** The day in a move-out notice that still stands. It is prefilled, never saved for staff. tenantNotice: the tenant gave it. */
  planned: string | null; tenantNotice: boolean;
  blocked: { by: "settlement" } | { by: "renewal"; leaseId: string } | null;
  place: "room" | "unit";
  monthly: boolean; fullBill: boolean; electricity: boolean;
  /** The last day of electricity on a bill that still stands. */
  electricityTo: string | null;
  /** false when the planner refuses every month of this lease for good: rent, currency or an old bill without a period. */
  billable: boolean;
  /** 1 to 31, where 31 is the last day of the month. A month without this day gets no bill. */
  dueDay: number;
  /** Rent periods on this lease's bills, and months the planner never bills again. */
  covers: RentCover[]; deadMonths: string[]; unpaid: number;
  tenantTold: boolean; reminders: boolean; stopBills: boolean; autoEnds: boolean;
};
export type MoveOutLine =
  | { key: "runs" | "whole" | "part" | "refund" | "earlierDay"; month: string; day: string }
  /** bill: the month of the day has a bill or still gets one, which these months' electricity is not on. */
  | { key: "electricity"; months: string[]; bill: boolean }
  | { key: "skipped"; months: string[] }
  | { key: "gap"; from: string; to: string }
  | { key: "later"; months: string[]; stop: boolean }
  | { key: "unpaid"; count: number; reminders: boolean }
  | { key: "notMonthly" } | { key: "told" } | { key: "ends" } | { key: "taken"; until: string };

export const isDay = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const monthOf = (day: string) => day.slice(0, 7);
const monthEnd = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

const stands = (cover: RentCover) => cover.state === "unpaid" || cover.state === "paid";
const nextMonth = (month: string) => monthOf(nextDay(monthEnd(month)));
/** Every month from the first to the last, both included; none when they are the wrong way round. */
function monthsFrom(first: string, last: string): string[] {
  const months: string[] = [];
  for (let month = first; month <= last; month = nextMonth(month)) months.push(month);
  return months;
}

/** The last day in this month that a bill still standing covers, or null. A voided or written-off bill covers nothing. */
function coveredTo(facts: MoveOutFacts, month: string): string | null {
  const end = monthEnd(month);
  const ends = facts.covers.filter(cover => stands(cover) && cover.from <= end && cover.to >= `${month}-01`).map(cover => cover.to < end ? cover.to : end);
  return ends.length ? ends.sort()[ends.length - 1] : null;
}
/** The planner can still make this month's bill. */
function toCome(facts: MoveOutFacts, month: string): boolean {
  const due = facts.dueDay === 31 || facts.dueDay <= Number(monthEnd(month).slice(8));
  return facts.monthly && facts.fullBill && facts.billable && due && coveredTo(facts, month) === null && !neverBilled(facts).includes(month);
}
/** The month's bill is still to come and will run up to the day. */
export const billRunsTo = (facts: MoveOutFacts, day: string): boolean => toCome(facts, monthOf(day));
/** Months without a standing bill that the planner never bills again: voided, written off, or stopped. */
function neverBilled(facts: MoveOutFacts): string[] {
  const months = new Set(facts.deadMonths);
  for (const cover of facts.covers) if (!stands(cover)) for (const month of monthsFrom(monthOf(cover.from), monthOf(cover.to))) months.add(month);
  return [...months].filter(month => coveredTo(facts, month) === null).sort();
}
/** Months whose bill stopped at an earlier move-out day. The planner never adds the days after it. */
function partMonths(facts: MoveOutFacts): { month: string; to: string }[] {
  const months = [...new Set(facts.covers.filter(stands).map(cover => monthOf(cover.to)))].sort();
  return months.flatMap(month => { const to = coveredTo(facts, month)!; return to < monthEnd(month) ? [{ month, to }] : []; });
}
/** Rent that no bill will ever ask for once the lease runs longer than before: the rest of a shortened month, and months that can't be billed again. */
function lostRent(facts: MoveOutFacts, before?: string): MoveOutLine[] {
  const old = facts.day === null ? null : monthOf(facts.day), counts = (month: string) => before === undefined || month < before;
  const lost = [
    ...partMonths(facts).filter(part => counts(part.month)).map(part => ({ month: part.month, from: nextDay(part.to), part: part.to })),
    ...neverBilled(facts).filter(month => old !== null && month >= old && counts(month)).map(month => ({ month, from: `${month}-01` < facts.startDate ? facts.startDate : `${month}-01`, part: null })),
  ].sort((a, b) => a.month.localeCompare(b.month));
  return lost.flatMap((item): MoveOutLine[] => [...(item.part ? [{ key: "earlierDay", month: item.month, day: item.part } as const] : []),
    { key: "gap", from: item.from, to: monthEnd(item.month) }]);
}
/** Months the earlier day kept from being billed that can be billed again once the lease runs up to before. Months after this one come by themselves. */
function skippedMonths(facts: MoveOutFacts, before?: string): MoveOutLine[] {
  if (facts.day === null) return [];
  const old = monthOf(facts.day), now = monthOf(facts.today);
  const months = monthsFrom(old, now).filter(month => (before === undefined || month < before) && !(month === old && month === now) && toCome(facts, month));
  return months.length ? [{ key: "skipped", months }] : [];
}
/**
 * Months up to the day whose electricity no bill will have. It goes on a later month's bill, so everything before the last bill still to
 * come is on that one. Before that: from the last electricity billed, or from the first month billed here (the month before the day at least).
 */
function lostElectricity(facts: MoveOutFacts, day: string): string[] {
  if (!facts.fullBill || !facts.electricity || (facts.electricityTo !== null && facts.electricityTo >= day)) return [];
  const last = monthOf(day), previous = monthOf(new Date(Date.parse(`${last}-01T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10));
  const billed = facts.covers.filter(stands).map(cover => monthOf(cover.from)).sort()[0];
  const from = facts.electricityTo !== null ? monthOf(nextDay(facts.electricityTo)) : billed && billed < previous ? billed : previous;
  const months = monthsFrom(from > monthOf(facts.startDate) ? from : monthOf(facts.startDate), last);
  const bill = months.map(month => toCome(facts, month)).lastIndexOf(true);
  return bill < 0 ? months : months.slice(bill);
}
/** Days that follow each other are read as one. */
function joinGaps(lines: MoveOutLine[]): MoveOutLine[] {
  return lines.reduce<MoveOutLine[]>((all, line) => {
    const last = all[all.length - 1];
    if (last?.key === "gap" && line.key === "gap" && nextDay(last.to) === line.from) all[all.length - 1] = { ...last, to: line.to };
    else all.push(line);
    return all;
  }, []);
}

/** The sentences under the date, in the order they are read. */
export function moveOutLines(facts: MoveOutFacts, day: string): MoveOutLine[] {
  const lines: MoveOutLine[] = [], month = monthOf(day), end = monthEnd(month), first = `${month}-01`;
  if (facts.monthly) {
    lines.push(...lostRent(facts, month), ...skippedMonths(facts, month));
    const covered = coveredTo(facts, month), months = lostElectricity(facts, day);
    const electricity: MoveOutLine[] = months.length ? [{ key: "electricity", months, bill: covered !== null || billRunsTo(facts, day) }] : [];
    if (covered === null) {
      lines.push(billRunsTo(facts, day) ? { key: "runs", month, day } : { key: "gap", from: facts.startDate > first ? facts.startDate : first, to: day }, ...electricity);
    } else {
      // A bill that stops before the month ends stopped at an earlier day; one that starts later is the first month of the lease.
      const whole = facts.covers.some(cover => stands(cover) && cover.from <= first && cover.to >= end);
      lines.push({ key: whole ? "whole" : covered < end ? "earlierDay" : "part", month, day });
      lines.push(...electricity);
      if (day > covered) lines.push({ key: "gap", from: nextDay(covered), to: day });
      else if (day < covered) lines.push({ key: "refund", month, day });
    }
    const later = facts.covers.filter(cover => stands(cover) && monthOf(cover.from) > month);
    if (later.length) lines.push({ key: "later", months: [...new Set(later.map(cover => monthOf(cover.from)))].sort(),
      stop: facts.stopBills && later.some(cover => cover.state === "unpaid") });
  } else lines.push({ key: "notMonthly" });
  if (facts.unpaid > 0) lines.push({ key: "unpaid", count: facts.unpaid, reminders: facts.reminders });
  if (facts.tenantTold) lines.push({ key: "told" });
  // The nightly run ends a lease once both its end date and this day have passed.
  if (!facts.ended && facts.autoEnds && facts.endDate && facts.endDate < facts.today && day <= facts.today) lines.push({ key: "ends" });
  if (!facts.ended && facts.endDate && facts.endDate >= facts.today && day < facts.endDate) lines.push({ key: "taken", until: facts.endDate });
  return joinGaps(lines);
}
/** What stays after the date is removed. */
export function moveOutRemovalLines(facts: MoveOutFacts): MoveOutLine[] {
  const lost = facts.monthly ? [...joinGaps(lostRent(facts)), ...skippedMonths(facts)] : [];
  return facts.tenantTold ? [...lost, { key: "told" }] : lost;
}

/** The latest day the form takes: two years ahead, against a wrong year. An ended lease stays ended, so today at the latest. */
export const latestDay = (facts: Pick<MoveOutFacts, "ended" | "today">) => facts.ended ? facts.today : `${Number(facts.today.slice(0, 4)) + 2}${facts.today.slice(4)}`;
export type MoveOutProblem = "invalid" | "beforeStart" | "afterToday" | "tooFar";
/** The first thing wrong with a typed day, or null. */
export function moveOutProblem(facts: MoveOutFacts, day: string): MoveOutProblem | null {
  if (!isDay(day)) return "invalid";
  if (day < facts.startDate) return "beforeStart";
  return day <= latestDay(facts) ? null : facts.ended ? "afterToday" : "tooFar";
}
