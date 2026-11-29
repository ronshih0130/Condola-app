import { randomUUID } from 'node:crypto';
import { scheduleHarness, ORG_ID, USERS, type Who } from './r34-handover-schedule-fixtures';
import type { RenewalResult } from './b071-renewal';
import type { RenewalInputs } from '../lib/b071-renewal';
import type { Session } from './types';
export { ORG_ID, USERS };
/** Disposable database only; never used by non-DB tests. */
export async function renewalHarness() {
 const h=await scheduleHarness();
 await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"lease_renewal\":true,\"owner_rules\":true}'::jsonb WHERE id=$1",[ORG_ID]);
 for(const flag of ['lease_renewal','owner_rules']) await h.db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[flag,ORG_ID]);
 async function read(lease:string,inputs?:RenewalInputs,who:Who='admin') {
  const c=await h.begin(who);try {return await h.call(c,'b071_read_renewal',[lease,inputs ?? null,null,false],who) as unknown as RenewalResult;}finally{await h.close(c);}
 }
 async function inputs(lease:string):Promise<RenewalInputs> {
  const start=(await h.db.query('SELECT (end_date+1)::text start FROM leases WHERE id=$1',[lease])).rows[0].start;
  return {startDate:start,months:'12',rent:'10000',dueDay:'5',depositMonths:'2'};
 }
 async function record(lease:string,choice='renew',party='tenant',date:string|null=null,request=randomUUID(),override?:RenewalResult) {
  const view=override ?? await read(lease),c=await h.begin();
  const revision=party==='tenant'?view.intentRevision:((view.owners as {partyKey:string;revision:number}[]).find(o=>o.partyKey===party)?.revision ?? 0);
  try {
   const r=await h.call(c,'b071_record_party_intent',[lease,request,party,revision,view.noticeRevision,view.intentFingerprint,choice,'phone','2026-11-28',date,false]);
   await c.query('COMMIT');return r;
  }finally{await h.close(c);}
 }
 function session(who:Who='admin'):Session {
  return {userId:USERS[who],sessionId:h.sessions[who],orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',kind:who==='tenant'||who==='tenant2'?'tenant':'staff',role:who==='manager'?'manager':'admin',locale:'zh-TW',calendar:'gregorian',leaseId:null,name:'Synthetic',email:'synthetic@example.invalid'};
 }
 return {...h,readRenewal:read,inputs,record,session};
}
