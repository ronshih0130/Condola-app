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
  /** The day in a move-out notice that still stands. It is prefilled, never saved for staff. */
  planned: string | null;
  blocked: { by: "settlement" } | { by: "renewal"; leaseId: string } | null;
  place: "room" | "unit";
  monthly: boolean; fullBill: boolean; electricity: boolean;
  /** Rent periods on this lease's bills, and months the planner never bills again. */
  covers: RentCover[]; deadMonths: string[]; unpaid: number;
  tenantTold: boolean; reminders: boolean; stopBills: boolean; autoEnds: boolean;
};
export type MoveOutLine =
  | { key: "runs" | "electricity" | "whole" | "refund" | "earlierDay"; month: string; day: string }
  | { key: "gap"; from: string; to: string }
  | { key: "later"; months: string[]; stop: boolean }
  | { key: "unpaid"; count: number; reminders: boolean }
  | { key: "told" } | { key: "ends" } | { key: "taken"; until: string };

export const isDay = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const monthOf = (day: string) => day.slice(0, 7);
const monthEnd = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** The last day in this month that a bill still standing covers, or null. */
function coveredTo(facts: MoveOutFacts, month: string): string | null {
  const end = monthEnd(month);
  const ends = facts.covers.filter(cover => cover.state !== "void" && cover.from <= end && cover.to >= `${month}-01`).map(cover => cover.to < end ? cover.to : end);
  return ends.length ? ends.sort()[ends.length - 1] : null;
}
/** The month's bill is still to come and will run up to the day. */
export function billRunsTo(facts: MoveOutFacts, day: string): boolean {
  const month = monthOf(day);
  return facts.monthly && facts.fullBill && !facts.deadMonths.includes(month) && coveredTo(facts, month) === null
    && !facts.covers.some(cover => cover.state === "void" && cover.from <= monthEnd(month) && cover.to >= `${month}-01`);
}
/** Months whose bill stopped at an earlier move-out day. The planner never adds the days after it. */
function partMonths(facts: MoveOutFacts): { month: string; to: string }[] {
  const months = [...new Set(facts.covers.filter(cover => cover.state !== "void").map(cover => monthOf(cover.to)))].sort();
  return months.flatMap(month => { const to = coveredTo(facts, month)!; return to < monthEnd(month) ? [{ month, to }] : []; });
}

/** The sentences under the date, in the order they are read. */
export function moveOutLines(facts: MoveOutFacts, day: string): MoveOutLine[] {
  const lines: MoveOutLine[] = [], month = monthOf(day), end = monthEnd(month);
  if (facts.monthly) {
    for (const part of partMonths(facts)) if (part.month < month) {
      lines.push({ key: "earlierDay", month: part.month, day: part.to }, { key: "gap", from: nextDay(part.to), to: monthEnd(part.month) });
    }
    const covered = coveredTo(facts, month);
    if (covered === null) {
      const first = `${month}-01`;
      if (billRunsTo(facts, day)) {
        lines.push({ key: "runs", month, day });
        if (facts.electricity) lines.push({ key: "electricity", month, day });
      } else lines.push({ key: "gap", from: facts.startDate > first ? facts.startDate : first, to: day });
    } else {
      lines.push({ key: covered === end ? "whole" : "earlierDay", month, day });
      if (day > covered) lines.push({ key: "gap", from: nextDay(covered), to: day });
      else if (day < covered) lines.push({ key: "refund", month, day });
    }
    const later = facts.covers.filter(cover => (cover.state === "unpaid" || cover.state === "paid") && monthOf(cover.from) > month);
    if (later.length) lines.push({ key: "later", months: [...new Set(later.map(cover => monthOf(cover.from)))].sort(),
      stop: facts.stopBills && later.some(cover => cover.state === "unpaid") });
  }
  if (facts.unpaid > 0) lines.push({ key: "unpaid", count: facts.unpaid, reminders: facts.reminders });
  if (facts.tenantTold) lines.push({ key: "told" });
  // The nightly run ends a lease once both its end date and this day have passed.
  if (!facts.ended && facts.autoEnds && facts.endDate && facts.endDate < facts.today && day <= facts.today) lines.push({ key: "ends" });
  if (!facts.ended && facts.endDate && facts.endDate >= facts.today && day < facts.endDate) lines.push({ key: "taken", until: facts.endDate });
  return lines;
}
/** What stays after the date is removed. */
export function moveOutRemovalLines(facts: MoveOutFacts): MoveOutLine[] {
  const parts: MoveOutLine[] = facts.monthly ? partMonths(facts).flatMap((part): MoveOutLine[] => [
    { key: "earlierDay", month: part.month, day: part.to }, { key: "gap", from: nextDay(part.to), to: monthEnd(part.month) }]) : [];
  return facts.tenantTold ? [...parts, { key: "told" }] : parts;
}

/** The first thing wrong with a typed day, or null. An ended lease stays ended, so its day can't be in the future. */
export function moveOutProblem(facts: MoveOutFacts, day: string): "invalid" | "beforeStart" | null {
  if (!isDay(day)) return "invalid";
  if (day < facts.startDate) return "beforeStart";
  return facts.ended && day > facts.today ? "invalid" : null;
}
