import type { PostLeaseElectricity } from '../server/b011-r3mo-projection';
/** A deduction as the page holds it. `saved`: the settlement has it, it isn't only typed. `known`: it had it, with this amount, when the rows were read. */
type Line = { sourceElectricityRegistrationId?: string | null; category: string; saved: boolean; known: boolean };
export type ElectricityPlace = 'take' | 'add' | 'typing' | 'added' | 'addedByHand' | 'locked' | 'deducted';

/** MGT-170-AC8: deductions entered by hand of more than was registered for their whole period. A warning, and a tick before sending. */
export function linesAboveRegistered<L extends { sourceElectricityRegistrationId?: string | null; amountMinor: string | null }>(lines: L[], rows: PostLeaseElectricity[] | undefined): L[] {
  return lines.filter(l => {
    const row = l.sourceElectricityRegistrationId ? rows?.find(r => r.registrationId === l.sourceElectricityRegistrationId) : undefined;
    return row?.byHand === true && l.amountMinor !== null && BigInt(l.amountMinor) > BigInt(row.amountMinor);
  });
}

/** MGT-170-AC8: why staff enter the amount of an open period, and what they can do instead. One place for both kinds of electricity.
 * `correct`: 「更正」 in 電費登記 divides the period by days, so its link comes first. For a meter of its own once the next lease is signed,
 * for 平均分攤 that was worked out from the days (MGT-208: also without a next lease, `correctDays`), and until a sent settlement holds the
 * period. It can still be refused there, so adding by hand stays beside the link. */
export function byHandReason(row: PostLeaseElectricity, mayCorrect: boolean): 'correct' | 'correctDays' | 'unsigned' | 'meter' | 'days' | 'movedOut' {
  if (row.shared && row.byDays && mayCorrect && row.runId) return row.nextLease === 'signed' ? 'correct' : 'correctDays';
  if (row.shared) return row.nextLease ? 'days' : 'movedOut';
  if (row.nextLease === 'unsigned') return 'unsigned';
  return mayCorrect && row.runId ? 'correct' : 'meter';
}

/** Lines entered by hand whose registration was corrected since, each with the row that took its place and can be taken with one press. */
export function replacedLines<L extends { lineId?: string }>(lines: L[], rows: PostLeaseElectricity[] | undefined): { line: L; row: PostLeaseElectricity }[] {
  return (rows ?? []).flatMap(row => {
    const line = row.replaced && row.byHand !== true ? lines.find(l => l.lineId === row.replaced!.lineId) : undefined;
    return line ? [{ line, row }] : [];
  });
}

/** MGT-170: what stands beside each listed period, and whether an electricity deduction without a period leaves it open which of them it
 * means. Such a line counts for a period entered by hand only when it is the only period listed; a period that can be taken over
 * automatically keeps 「從押金扣」. */
export function electricityPlaces(rows: PostLeaseElectricity[], lines: Line[]): { places: ElectricityPlace[]; unspecified: boolean } {
  const typed = lines.some(l => l.saved && !l.sourceElectricityRegistrationId && l.category.trim() === '電費');
  const places = rows.map((row): ElectricityPlace => {
    if (row.byHand !== true) return row.state === 'unbilled' ? 'take' : row.state === 'sent_locked' ? 'locked' : row.state;
    if (row.state === 'added' || row.state === 'deducted' || (typed && rows.length === 1)) return 'addedByHand';
    const line = lines.find(l => l.sourceElectricityRegistrationId === row.registrationId);
    // A line that was there and still leaves the row open took the whole amount before the next lease existed: staff change or remove it.
    if (line) return line.saved && !line.known ? 'addedByHand' : 'typing';
    return row.state === 'sent_locked' ? 'locked' : 'add';
  });
  return { places, unspecified: typed && rows.length > 1 && places.some(p => p === 'take' || p === 'add' || p === 'typing' || p === 'locked') };
}
