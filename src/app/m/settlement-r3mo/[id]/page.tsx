import React from 'react';
import { notFound, redirect } from 'next/navigation';
import { withPageFlagGate } from '@/server/page-flag-gate';
import { loadR3mo, r3moEnabled } from '@/server/b011-r3mo';
import { guardEffectiveSession } from '@/server/b017-custom-role-governance';
import { FlowError } from '@/server/errors';
import { isUuid } from '@/server/repair-rules';
import { leaseDetail, leasePdfSource } from '@/server/queries';
import { SettlementEditor } from '@/components/v3/settlement-r3mo/editor';
import { displaySampleName } from '@/server/sandbox-data';
import { actionCollectSettledRent } from '@/server/expense-correction-action';
import { taipeiToday } from '@/server/money';
import { can } from '@/server/perms';
import { mgt180OldRoute } from '@/server/mgt180-old-routes';

export const dynamic='force-dynamic';
export default withPageFlagGate({flagKey:'deposit_settlement',flag:async s=>r3moEnabled(s).catch(()=>false)},async ({params}:{params:Promise<{id:string}>},input)=>{
  let session;
  try {session=await guardEffectiveSession(input,'pay.record');}
  catch(e){if(e instanceof FlowError&&e.key==='errors.forbidden')redirect('/m/noperm?need=pay.record');throw e;}
  if(session.kind!=='staff'||!['admin','manager','accountant'].includes(session.role??''))redirect('/m/noperm?need=pay.record');
  const {id}=await params;if(!isUuid(id))notFound();
  const initial=await loadR3mo(session,async()=>id);
  if(initial.state==='off')notFound();
  if(initial.state==='forbidden')redirect('/m/noperm?need=pay.record');
  if(initial.state==='invalid')notFound();
  // MGT-180-AC2: under the 3.0 lease page this page is its 退租結算 tab.
  await mgt180OldRoute(session,id,'settlement');
  const detail=await leaseDetail(session,id);if(!detail)notFound();
  // Existing staff lease reader; take only the primary owner's display name, never PDF/bank data.
  const ownerSource=await leasePdfSource(session,id);
  const owner=ownerSource?.orgId===session.orgId&&ownerSource.id===id&&ownerSource.ownerName?displaySampleName(ownerSource.ownerName)||null:null;
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/settlement-r3mo.css"/><link rel="stylesheet" href="/brand/v3/taipower.css"/><link rel="stylesheet" href="/brand/v3/esign.css"/><SettlementEditor leaseId={id} address={displaySampleName(detail.lease.place)} tenant={displaySampleName(detail.lease.tenant)} owner={owner} initial={initial} collect={can(session,'stmt.generate')?{today:taipeiToday(),action:actionCollectSettledRent}:undefined}/></>;
});
