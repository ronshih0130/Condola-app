import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { tx } from './db';
import type { EndedLeaseBills } from './ended-lease-bills-rules';
import { logServerError } from './errors';
import { endedLeaseScope, type EndedLeaseSummaryRow } from './tenant-lease-history';
import { safeMinor } from './tenant-payment-history-rules';
import type { Session } from './types';

const { valid, args, context, eligibleLease, summarySelect, summaryJoins, currentContext } = endedLeaseScope;
const unavailable={state:'unavailable' as const};

/**
 * TEN-64: the ended leases of this tenant with an open bill, oldest due date first. The leases are those of 「已結束合約」 (tenant-lease-history.ts);
 * the amounts are the ones the lease's own page shows (app.f20_lease_due, TEN-59-AC1). A guarantor's page has no bill yet,
 * so a guarantor gets no row. A lease whose amount can't be read is never passed off as "nothing to pay".
 */
export async function tenantEndedLeaseBills(s:Session):Promise<EndedLeaseBills> {
 try{
  s = await guardEffectiveSession(s, null);
  if(!valid(s))return unavailable;
  return await tx(s.userId,async c=>withEffectiveAuthority(c, s, null, async () => {
   if(!await currentContext(c,s))return unavailable;
   const role=(roles:string)=>`EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id WHERE lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role IN (${roles}) AND c.user_id=$2::uuid AND c.is_tenant AND c.archived_at IS NULL)`;
   const result=await c.query<EndedLeaseSummaryRow & {company:string;currency:string;pays:boolean;signs:boolean;payee_owner:boolean;balance:string|null;pending:string|null}>(`SELECT ${summarySelect},o.name AS company,btrim(l.currency::text) AS currency,
     ${role("'primary','co_tenant','occupant'")} AS pays,${role("'primary','co_tenant'")} AS signs,app.ended_lease_payee_is_owner(l.org_id,l.id) AS payee_owner,due.balance_minor::text AS balance,due.pending_minor::text AS pending
    ${summaryJoins} LEFT JOIN LATERAL app.f20_lease_due(l.org_id,l.id) due ON true
    WHERE ${context} AND ${eligibleLease}
    ORDER BY (SELECT min(i.due_date) FROM public.invoices i WHERE i.org_id=l.org_id AND i.lease_id=l.id AND i.status IN ('open','partially_paid') AND i.balance_minor>0) NULLS LAST,l.end_date NULLS LAST,l.id`,args(s));
   if(!await currentContext(c,s))return unavailable;
   const pays=result.rows.filter(r=>r.pays),bills=pays.filter(r=>r.balance!==null&&r.pending!==null&&safeMinor(r.balance)>0).map(r=>({leaseId:r.lease_id,
     place:[r.property_label,r.unit_label,r.room_label].filter(Boolean).join(' '),company:r.company,currency:r.currency,balanceMinor:safeMinor(r.balance!),pendingMinor:safeMinor(r.pending!),signs:r.signs,...(r.payee_owner&&{payee:'owner' as const})}));
   const unreadable=pays.some(r=>r.balance===null||r.pending===null);
   if(!bills.length&&unreadable)return unavailable;
   return {state:'ready',bills,hasEnded:result.rows.length>0,...(unreadable&&{unreadable})};
  }),{orgId:s.orgId,environment:s.environment},{readOnly:true});
 }catch(error){logServerError('tenant_ended_lease_bills',error);return unavailable;}
}
