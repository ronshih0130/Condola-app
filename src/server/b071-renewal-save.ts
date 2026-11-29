import type { Client } from 'pg';
import type { Session } from './types';
import type { LeaseInput } from './domain';
import { FlowError } from './errors';
import { brandV2Enabled } from './brand-v2';
import type { RenewalHandoff } from './b071-renewal-context';

export type RenewalSaveResult = {status: string; leaseId: string; tenantUserId: string; depositWarn: boolean; exceeds: boolean; average: number; tenantAmount: number; reused: boolean; utilityKept?: boolean; billKept?: boolean};
/** Only the narrowly scoped service RPC runs elevated, on the SAME transaction connection. */
async function call(c: Client, s: Session, name: string, args: unknown[]): Promise<RenewalSaveResult> {
  await c.query("SET LOCAL lock_timeout='3s'");
  await c.query("SET LOCAL statement_timeout='8s'");
  await c.query('SET LOCAL ROLE service_role');
  const values = [s.orgId,s.liveOrgId,s.environment,s.sessionId,...args,brandV2Enabled()];
  const result = (await c.query<{r:RenewalSaveResult}>(`SELECT app.${name}(${values.map((_,i)=>'$'+(i+1)).join(',')}) r`,values)).rows[0].r;
  // On error leave the transaction aborted; never continue work under service_role.
  await c.query('SET LOCAL ROLE authenticated');
  if (!['ready','saved'].includes(result.status)) throw new FlowError(result.status==='disabled' ? 'errors.notFound' : ['conflict','locked','expired'].includes(result.status) ? 'b071.conflict' : 'errors.leaseFailed');
  return result;
}
export async function prepareRenewalSave(c: Client, s: Session, handoff: RenewalHandoff, input: LeaseInput) {
  return call(c,s,'b071_prepare_create',[handoff.handoffId,input]);
}
export async function recordRenewalCreated(c: Client, s: Session, handoff: RenewalHandoff, input: LeaseInput, result: Omit<RenewalSaveResult,'status'>) {
  return call(c,s,'b071_record_renewal_created',[handoff.handoffId,input,result.leaseId,result]);
}
