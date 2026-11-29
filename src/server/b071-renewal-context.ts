import type { RenewalInputs } from '../lib/b071-renewal';
import type { LeaseInput } from './domain';
import { FlowError } from './errors';
import { addCalendarMonths, monthBounds } from './money';

/** Server projection of a private DB handoff; never accepted from the browser. */
export type RenewalHandoff = {
  handoffId: string; leaseId: string; targetId: string; tenantContactId: string; tenantUserId: string;
  inputs: RenewalInputs; fingerprint: string; termsRevision: number; depositReason: string;
};
export function renewalHandoffId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new FlowError('errors.leaseFailed');
  return value.toLowerCase();
}
/** Linked fields and idempotency are authoritative DB values, including on replay. */
export function renewalLeaseInput(input: LeaseInput, handoff: RenewalHandoff): LeaseInput {
  const values = handoff.inputs;
  const bounds = monthBounds(values.startDate.slice(0,7));
  return {...input,roomId:handoff.targetId,tenantContactId:handoff.tenantContactId,
    startDate:values.startDate,endDate:addCalendarMonths(values.startDate,Number(values.months)),
    rentMajor:Number(values.rent),depositMonths:Number(values.depositMonths),dueDay:Number(values.dueDay),
    depositReason:handoff.depositReason,periodStart:bounds.start,periodEnd:bounds.end,idempotencyKey:handoff.handoffId};
}
