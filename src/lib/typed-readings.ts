/** The readings typed on 電費登記, kept in the address when a registration is refused, so nobody types them twice. */
export type TypedReading = { space: string; prev: string; curr: string; /** MGT-241: the room's price. Absent where the form has none. */ rate?: string };

const MAX = 100;
const value = (raw: string) => raw.trim().slice(0, 16).replaceAll("_", "");
/** A space is named by the end of its id: enough within one unit, and short enough for a unit with many rooms. */
const tail = (spaceId: string) => spaceId.slice(-12);

export const typedReadingParams = (rows: TypedReading[]) => rows.slice(0, MAX).map(row => `${tail(row.space)}_${value(row.prev)}_${value(row.curr)}${row.rate === undefined ? "" : `_r${value(row.rate)}`}`);

export function typedReading(raw: string | string[] | undefined, spaceId: string): { prev: string; curr: string; rate?: string } | null {
  for (const row of (Array.isArray(raw) ? raw : raw ? [raw] : []).slice(0, MAX)) {
    const [space, prev, curr, rate, ...rest] = row.split("_");
    if (space === tail(spaceId) && prev !== undefined && curr !== undefined && (rate === undefined || rate.startsWith("r")) && !rest.length)
      return { prev: value(prev), curr: value(curr), ...(rate !== undefined && { rate: value(rate.slice(1)) }) };
  }
  return null;
}
