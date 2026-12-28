import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { ownerPaymentsEnabled } from './b062-owner-payment-context';
import { tx } from './db';
import type { EndedLeaseBills } from './ended-lease-bills-rules';
import { logServerError } from './errors';
import { endedLeaseSigner } from './ended-lease-signer';
import { endedLeaseScope, type EndedLeaseSummaryRow } from './tenant-lease-history';
import { safeMinor } from './tenant-payment-history-rules';
import type { Session } from './types';

const { valid, args, context, eligibleLease, summarySelect, summaryJoins, currentContext } = endedLeaseScope;
const unavailable={state:'unavailable' as const};

/**
 * TEN-64: the ended leases of this tenant with an open bill, oldest due date first. The leases are those of 「已結束合約」 (tenant-lease-history.ts);
 * the amounts are the ones the lease's own page shows (app.f20_lease_due, TEN-59-AC1). For the people who signed only (CoS,
 * 2026-12-23): after the end, an occupant or a guarantor gets no row, and no amount is read for them. A lease whose
 * amount can't be read is never passed off as "nothing to pay".
 */
export async function tenantEndedLeaseBills(s:Session):Promise<EndedLeaseBills> {
 try{
  s = await guardEffectiveSession(s, null);
  if(!valid(s))return unavailable;
  const found:EndedLeaseBills=await tx(s.userId,async c=>withEffectiveAuthority(c, s, null, async () => {
   if(!await currentContext(c,s))return unavailable;
   const signs=endedLeaseSigner('l','$2');
   const result=await c.query<EndedLeaseSummaryRow & {company:string;currency:string;signs:boolean;payee_owner:boolean|null;balance:string|null;pending:string|null}>(`SELECT ${summarySelect},o.name AS company,btrim(l.currency::text) AS currency,
     ${signs} AS signs,CASE WHEN ${signs} THEN app.ended_lease_payee_is_owner(l.org_id,l.id) END AS payee_owner,due.balance_minor::text AS balance,due.pending_minor::text AS pending
    ${summaryJoins} LEFT JOIN LATERAL app.f20_lease_due(l.org_id,l.id) due ON ${signs}
    WHERE ${context} AND ${eligibleLease}
    ORDER BY (SELECT min(i.due_date) FROM public.invoices i WHERE i.org_id=l.org_id AND i.lease_id=l.id AND i.status IN ('open','partially_paid') AND i.balance_minor>0) NULLS LAST,l.end_date NULLS LAST,l.id`,args(s));
   if(!await currentContext(c,s))return unavailable;
   const signed=result.rows.filter(r=>r.signs),bills=signed.filter(r=>r.balance!==null&&r.pending!==null&&safeMinor(r.balance)>0).map(r=>({leaseId:r.lease_id,
     place:[r.property_label,r.unit_label,r.room_label].filter(Boolean).join(' '),company:r.company,currency:r.currency,balanceMinor:safeMinor(r.balance!),pendingMinor:safeMinor(r.pending!),...(r.payee_owner&&{confirmer:'owner' as const})}));
   const unreadable=signed.some(r=>r.balance===null||r.pending===null);
   if(!bills.length&&unreadable)return unavailable;
   return {state:'ready',bills,hasEnded:result.rows.length>0,...(unreadable&&{unreadable})};
  }),{orgId:s.orgId,environment:s.environment},{readOnly:true});
  // Only a row with a waiting report names somebody. Asked after the first transaction has given its connection back.
  if(found.state!=='ready'||!found.bills.some(b=>b.confirmer&&b.pendingMinor>0)||await ownerPaymentsEnabled(s))return found;
  return {...found,bills:found.bills.map(bill=>({...bill,confirmer:undefined}))};
 }catch(error){logServerError('tenant_ended_lease_bills',error);return unavailable;}
}
