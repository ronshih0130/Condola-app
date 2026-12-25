import type { PostLeaseElectricity, ReplacedElectricity } from '../server/b011-r3mo-projection';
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

/** MGT-170-AC8: why staff enter the amount of an open period, and what they can do instead.
 * `correct`: 「更正」 in 電費登記 divides the period by the days of today, so its link comes first. It can still be refused there, so adding by
 * hand stays beside the link. `settled`: 更正 would change another tenant's part that is already billed or deducted. `ask`: this person may not
 * correct. `other`: 更正 changes nothing, as for 平均分攤 registered without days. MGT-208: 平均分攤 worked out from the days (`byDays`) is asked
 * the same, only a next lease that isn't signed changes nothing of this tenant's part. */
export function byHandReason(row: PostLeaseElectricity, mayCorrect: boolean): 'correct' | 'unsigned' | 'settled' | 'ask' | 'other' {
  if (row.shared && !row.byDays) return 'other';
  if (!row.shared && !row.daysChanged && row.nextLease === 'unsigned') return 'unsigned';
  if (row.otherSettled) return 'settled';
  if (!row.daysChanged || !row.runId) return 'other';
  return mayCorrect ? 'correct' : 'ask';
}

/** A line of the draft that has to go, or be corrected, before anything is added beside it or sent. `corrected`: its registration was corrected
 * since; `row` is what took its place, if anything is left for this tenant. `changed`: the line was taken with 「從押金扣」, and the days or the
 * leases changed afterwards. An amount entered by hand is never held back for that. */
export type BlockedLine<L> = { line: L; kind: 'corrected' | 'changed'; byHand: boolean; periodStart: string; periodEnd: string; row?: PostLeaseElectricity };
export function blockedLines<L extends { lineId?: string; sourceElectricityRegistrationId?: string | null; edited?: boolean }>(lines: L[], rows: PostLeaseElectricity[] | undefined, left: ReplacedElectricity[] | undefined): BlockedLine<L>[] {
  const corrected = (was: ReplacedElectricity, row?: PostLeaseElectricity): BlockedLine<L>[] => {
    const line = lines.find(l => l.lineId === was.lineId);
    return line ? [{ line, kind: 'corrected', byHand: was.byHand, periodStart: was.periodStart, periodEnd: was.periodEnd, row }] : [];
  };
  return [...(rows ?? []).flatMap(row => {
    if (row.replaced) return corrected(row.replaced, row);
    const line = row.byHand && row.state === 'unbilled' ? lines.find(l => l.lineId && !l.edited && l.sourceElectricityRegistrationId === row.registrationId) : undefined;
    return line ? [{ line, kind: 'changed' as const, byHand: false, periodStart: row.periodStart, periodEnd: row.periodEnd, row }] : [];
  }), ...(left ?? []).flatMap(was => corrected(was))];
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
