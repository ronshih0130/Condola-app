/** MGT-166 / PLT-58: date-only arithmetic avoids DST and server-local calendar drift. */
export function listDate(value: string | null | undefined, today: string | null | undefined, alwaysYear = false): string {
  if (!value || !today || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "—";
  const [year, month, day] = value.split("-");
  return `${!alwaysYear && year === today.slice(0, 4) ? "" : `${year}/`}${Number(month)}/${Number(day)}`;
}
export function elapsedDays(from: string | null | undefined, today: string | null | undefined): number | null {
  if (!from || !today) return null;
  const days = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000;
  return Number.isInteger(days) && days >= 0 ? days : null;
}
