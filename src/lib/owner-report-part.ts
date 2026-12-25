import type { EditableLine, R3moView } from './r3mo-ui';

/** MGT-236-AC3: where a deduction typed by hand belongs. */
export const OWNER_PARTS = ['rent', 'owner', 'company'] as const;
export type OwnerPart = (typeof OWNER_PARTS)[number];
export type DepositHolder = 'company' | 'owner';
type Report = NonNullable<R3moView['ownerReport']>;

/** AC3 asks as soon as deductions can count for the owner: the company holds the deposit, or they are more than the owner holds. */
export const partsAsked = (keeper: DepositHolder | null, totalMinor: string, depositMinor: string) =>
  keeper === 'company' || (keeper === 'owner' && BigInt(totalMinor) > BigInt(depositMinor));
/** A bill and registered electricity say themselves where they belong. */
export const typedByHand = (line: EditableLine) => !line.invoiceId && !line.registrationId;
/** Why this line can't be sent yet. AC3a: rent that an open bill still asks for would count twice. */
export const partProblem = (line: EditableLine, report: Pick<Report, 'openRent'>): 'part' | 'open_bill' | null =>
  !typedByHand(line) ? null : !line.ownerPart ? 'part' : line.ownerPart === 'rent' && report.openRent ? 'open_bill' : null;
