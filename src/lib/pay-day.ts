/** The payment day in a month, the one rule in TypeScript (the bill planners have it in SQL; next-lease-bills.integration.test.ts compares them).
 * 29, 30 and 31 are the last day of a month that is shorter. Null for a day that can't exist. `month`: YYYY-MM, or any day of it. */
export function payDay(month: string, dueDay: number): string | null {
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) return null;
  const end = new Date(0); end.setUTCFullYear(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0);
  return `${month.slice(0, 7)}-${String(Math.min(dueDay, end.getUTCDate())).padStart(2, "0")}`;
}
