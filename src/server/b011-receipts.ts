import { R3MO_COPY } from './b011-r3mo-copy';
import { svc } from './db';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { assertPerm, can } from './perms';
import { FlowError } from './errors';
import { isUuid } from './repair-rules';
import { handoverMeta, handoverBytes, sealHandoverObject, readHandoverObject } from './handover-storage';
import type { Session } from './types';

export type ReceiptForm = { requestId: string; leaseId: string; receivedOn: string; amountMinor: string;
 method?: 'bank_transfer'|'cash'|'other'|null; proofId?: string|null;
 receiptId?: string; expectedRevision?: number; expectedSourceRevision?: string;
 confirm?: { allowOver: true; sourceRevision: string; agreedMinor: string } };
export type VoidReceiptForm = { requestId:string; leaseId:string; receiptId:string; expectedRevision:number; reason:string };
export type ReceiptCommand = {action:'record'|'correct';form:ReceiptForm}|{action:'void';form:VoidReceiptForm};
export function validateReceiptVoid(f:VoidReceiptForm):ReceiptAnswer|null {
 if(!f || !isUuid(f.requestId) || !isUuid(f.leaseId) || !isUuid(f.receiptId) || !Number.isInteger(f.expectedRevision) || f.expectedRevision<1 || f.expectedRevision>2147483647) return {status:'invalid'};
 if(typeof f.reason!=='string' || !f.reason.trim() || [...f.reason].length>500) return {status:'invalid',field:'reason'};
 return null;
}
type Deps = { transaction?: typeof svc; enabled?: (s: Session) => Promise<boolean>; seal?: typeof sealHandoverObject; read?: typeof readHandoverObject };
/** MGT-224: recorded since the first bill up to the deposit on it, what is left of that, and what is open on no bill. `rest`: that
 * bill has only the rest, because part of the deposit was recorded before it was made. */
export type BillDepositState = { recordedMinor: string; unrecordedMinor: string; openMinor: string; rest: boolean };
export type ReceiptAnswer = { status: string; [key: string]: unknown };
const minor = (v: unknown) => typeof v === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(v) && BigInt(v)<=BigInt('1000000000000000');
export function validReceiptDate(v: unknown): v is string {
 if(typeof v!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || v.startsWith('0000')) return false;
 const d=new Date(`${v}T00:00:00.000Z`);
 // MGT-110-AC9: any valid date; no future-date or lease-date bounds.
 return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10)===v;
}
/** MGT-110-AC2/AC7, PR-097(a): minor-unit strings, no rounding or currency assumptions. */
export function validateReceipt(f: ReceiptForm): ReceiptAnswer|null {
 if(!f || typeof f!=='object') return {status:'invalid'};
 if(typeof f.amountMinor!=='string' || !f.amountMinor.trim()) return {status:'invalid',field:'amountMinor',message:R3MO_COPY.amountRequired};
 if(/^-?\d+$/.test(f.amountMinor) && BigInt(f.amountMinor)<=BigInt(0)) return {status:'invalid',field:'amountMinor',message:R3MO_COPY.amountPositive};
 if(f.receivedOn==null || (typeof f.receivedOn==='string' && !f.receivedOn.trim())) return {status:'invalid',field:'receivedOn',key:'dateRequired',message:R3MO_COPY.dateRequired};
 if(!validReceiptDate(f.receivedOn)) return {status:'invalid',field:'receivedOn',key:'dateInvalid',message:R3MO_COPY.dateInvalid};
 if(!minor(f.amountMinor) || f.amountMinor==='0' || !isUuid(f.requestId) || !isUuid(f.leaseId)
 || (f.method!=null && !['bank_transfer','cash','other'].includes(f.method))
 || (f.expectedSourceRevision!==undefined && (typeof f.expectedSourceRevision!=='string' || !/^(0|[1-9][0-9]{0,18})$/.test(f.expectedSourceRevision) || BigInt(f.expectedSourceRevision)>BigInt('9223372036854775807')))
 || (f.proofId!=null && !isUuid(f.proofId)) || (f.receiptId!==undefined && (!isUuid(f.receiptId) || !Number.isInteger(f.expectedRevision) || f.expectedRevision!<1 || f.expectedRevision!>2147483647))
 || (f.confirm!==undefined && (f.confirm?.allowOver!==true || !minor(f.confirm.agreedMinor) || !minor(f.confirm.sourceRevision)))) return {status:'invalid'};
 return null;
}
export async function receiptsEnabled(s: Session,deps: Deps={}): Promise<boolean> {
 try { if(deps.enabled) return await deps.enabled(s);
 return await (deps.transaction??svc)(s.userId,async c=>(await c.query<{enabled:boolean}>(`SELECT EXISTS(SELECT 1 FROM public.organizations o WHERE o.id=$1 AND coalesce(o.live_org_id,o.id)=$2 AND o.environment::text=$3 AND o.feature_flags->'deposit_settlement'='true'::jsonb AND EXISTS(SELECT 1 FROM public.platform_settings p WHERE p.key='deposit_settlement' AND p.value->'enabled'='true'::jsonb AND p.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))) enabled`,[s.orgId,s.liveOrgId,s.environment])).rows[0]?.enabled===true);
 } catch {return false;}
}
async function admission(input: Session) {
 const s=await guardEffectiveSession(input,'pay.record');
 if(s.kind!=='staff' || !['admin','manager','accountant'].includes(s.role??'')) throw new FlowError('errors.forbidden');
 assertPerm(s,'pay.record'); return s;
}
async function query(s:Session,sql:string,args:unknown[],deps:Deps):Promise<ReceiptAnswer> {
 return (deps.transaction??svc)(s.userId,async c=>{
 await c.query("SET LOCAL statement_timeout='5s'");
 await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)",[s.orgId,s.environment]);
 const r=(await c.query<{result:ReceiptAnswer}>(sql,args)).rows[0]?.result;
 if(!r || typeof r.status!=='string') throw new Error('Invalid receipt gateway answer');
 // MGT-110-AC8/10: only enrich an already-authorized receipt read, inside
 // the same transaction as b011_receipt_access (its org/lease/authority locks still hold).
 if(r.status==='ready' && args[5]==='read' && Array.isArray(r.receipts)) {
  const details=(await c.query<{companyZone:string;address:string;tenant:string;start:string;state:string;minorUnit:number}>(`SELECT coalesce(nullif(p.address_display,''),p.name) AS address, ct.display_name AS tenant, l.start_date::text AS start,
 l.status::text AS state, cu.minor_unit AS "minorUnit", o.timezone AS "companyZone"
 FROM public.leases l JOIN public.properties p ON p.id=l.property_id AND p.org_id=l.org_id
 JOIN public.organizations o ON o.id=l.org_id
 JOIN public.lease_parties lp ON lp.lease_id=l.id AND lp.role='primary'
 JOIN public.contacts ct ON ct.id=lp.contact_id AND ct.org_id=l.org_id
 JOIN public.currencies cu ON cu.code=l.currency WHERE l.org_id=$1 AND l.id=$2`,[s.orgId,args[4]])).rows[0];
  if(!details) return {status:'unavailable'};
  const {companyZone,...lease}=details;
  const ids=[...new Set(r.receipts.map((row:{createdBy:string})=>row.createdBy))];
  const names=ids.length ? (await c.query<{id:string;name:string}>(`SELECT p.id::text AS id,p.display_name AS name FROM public.profiles p
   JOIN public.org_members m ON m.user_id=p.id WHERE m.org_id=$1 AND p.id=ANY($2::uuid[])`,[s.orgId,ids])).rows : [];
  const byId=new Map(names.map(n=>[n.id,n.name]));
  // MGT-224: what the bill's deposit still waits for, and what is open on no bill. Only then a paid bill is named (MGT-195-AC3).
  const deposit=(await c.query<BillDepositState>(`SELECT for_bill::text AS "recordedMinor",unrecorded::text AS "unrecordedMinor",
 open_minor::text AS "openMinor",rest FROM app.mgt224_deposit_state($1::uuid,$2::uuid)`,[s.orgId,args[4]])).rows[0];
  if(!deposit) return {status:'unavailable'};
  const bill=deposit.unrecordedMinor==='0' ? undefined : (await c.query<{month:string|null;amountMinor:string}>(`SELECT to_char(i.period_start,'YYYY-MM') AS month,d.amount::text AS "amountMinor" FROM public.invoices i
   CROSS JOIN LATERAL (SELECT sum(il.amount_minor) AS amount FROM public.invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='deposit') d
   WHERE i.org_id=$1 AND i.lease_id=$2 AND i.status='paid' AND d.amount>0 AND EXISTS(SELECT 1 FROM public.payment_allocations a
    JOIN public.payments p ON p.id=a.payment_id AND p.org_id=a.org_id WHERE a.org_id=i.org_id AND a.invoice_id=i.id AND p.status='confirmed')
   ORDER BY i.due_date,i.period_start,i.id LIMIT 1`,[s.orgId,args[4]])).rows[0];
  return {...r,lease,companyZone,billDeposit:deposit,...(bill ? {paidDepositBill:bill} : {}),receipts:r.receipts.map((row:{createdBy:string})=>({...row,actorName:byId.get(row.createdBy)??null}))};
 }
 if(r.key==='dateRequired' || r.key==='dateInvalid') return {...r,message:R3MO_COPY[r.key]};
 // B-135(b) PR 3: the writer refused a new receipt because no custodian resolves. Same transaction, lease already
 // authorized by the writer: add the property (for the 金流設定 link) and whether this person may set it (admin).
 if(r.status==='custodian_missing') {
  const p=(await c.query<{id:string}>('SELECT property_id::text AS id FROM public.leases WHERE org_id=$1 AND id=$2',[s.orgId,args[5]])).rows[0];
  return {status:'custodian_missing',propertyId:p?.id??null,canSet:s.kind==='staff' && s.role==='admin' && can(s,'settings.edit')};
 }
 return r;
 });
}
const pins=(s:Session)=>[s.orgId,s.liveOrgId,s.environment,s.sessionId];
const failed=(e:unknown):ReceiptAnswer=>{
 if(e instanceof FlowError) {
 if(e.key==='errors.photoType')return {status:'invalid',field:'proof',message:R3MO_COPY.uploadType};
 if(e.key==='errors.photoSize')return {status:'invalid',field:'proof',message:R3MO_COPY.uploadSize};
 if(e.key==='errors.required')return {status:'invalid'};
 }
 return {status:e instanceof FlowError && e.key==='errors.forbidden' || (e as {code?:string})?.code==='42501'?'forbidden':'unavailable'};
};
async function access(s:Session,leaseId:string,op:string,data:object,deps:Deps) {
 return query(s,'SELECT app.b011_receipt_access($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::text,$7::jsonb) result',[...pins(s),leaseId,op,JSON.stringify(data)],deps);
}
/** Lazy boundary: flag OFF/failure precedes authority, input, business reads and bytes. */
export async function receiptAction(input:Session,read:()=>Promise<ReceiptCommand>,deps:Deps={}):Promise<ReceiptAnswer> {
 if(!await receiptsEnabled(input,deps)) return {status:'disabled'};
 try {
 const s=await admission(input), command=await read();
 if(!command || !['record','correct','void'].includes(command.action)) return {status:'invalid'};
 if(command.action==='void') {
 const f=command.form, invalid=validateReceiptVoid(f); if(invalid) return invalid;
 return await query(s,'SELECT app.b011_receipt_void($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::int,$9::text) result',[...pins(s),f.requestId,f.leaseId,f.receiptId,f.expectedRevision,f.reason],deps);
 }
 const f=command.form, invalid=validateReceipt(f); if(invalid) return invalid;
 if((command.action==='correct') !== (f.receiptId!==undefined)) return {status:'invalid'};
 return await query(s,'SELECT app.b011_receipt_write($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::int,$9::text,$10::text,$11::text,$12::uuid,$13::boolean,$14::bigint,$15::bigint,$16::bigint) result',
 [...pins(s),f.requestId,f.leaseId,f.receiptId??null,f.expectedRevision??null,f.receivedOn,f.amountMinor,f.method??null,f.proofId??null,f.confirm?.allowOver??false,f.confirm?.sourceRevision??null,f.confirm?.agreedMinor??null,f.expectedSourceRevision??null],deps);
 } catch(e) {return failed(e);}
}
export async function readReceipts(input:Session,read:()=>Promise<string>,deps:Deps={}):Promise<ReceiptAnswer> {
 if(!await receiptsEnabled(input,deps)) return {status:'disabled'};
 try {const s=await admission(input),lease=await read(); if(!isUuid(lease)) return {status:'invalid'}; return await access(s,lease,'read',{},deps);} catch(e){return failed(e);}
}
export async function prepareReceiptProof(input:Session,read:()=>Promise<{leaseId:string;requestId:string;fileName:string;mime:string;size:number}>,deps:Deps={}):Promise<ReceiptAnswer> {
 if(!await receiptsEnabled(input,deps)) return {status:'disabled'};
 try {const s=await admission(input),f=await read(); if(!f || !isUuid(f.leaseId) || !isUuid(f.requestId)) return {status:'invalid'};
 if(!['image/jpeg','image/png','image/webp','application/pdf'].includes(f.mime))return {status:'invalid',field:'proof',message:R3MO_COPY.uploadType};
 if(!Number.isInteger(f.size)||f.size<1||f.size>5*1024*1024)return {status:'invalid',field:'proof',message:R3MO_COPY.uploadSize};
 if(typeof f.fileName!=='string'||!f.fileName.trim()||f.fileName.length>180)return {status:'invalid'};
 const meta=handoverMeta(f.fileName,f.mime,f.size); return await access(s,f.leaseId,'prepare',{...meta,requestId:f.requestId},deps);
 } catch(e){return failed(e);}
}
function proofMeta(v:ReceiptAnswer,s:Session,f:{leaseId:string;intentId:string}) {
 if(v.status!=='ready' || v.path!==`org/${s.orgId}/receipts/${f.leaseId}/${f.intentId}/sealed` || typeof v.fileName!=='string' || typeof v.mime!=='string' || typeof v.size!=='number'
 || (v.sha256!==null && (typeof v.sha256!=='string' || !/^[a-f0-9]{64}$/.test(v.sha256)))) throw new FlowError('errors.photoStorage');
 return {...handoverMeta(v.fileName,v.mime,v.size),path:v.path as string,sha256:v.sha256 as string|null};
}
/** Reuses S1c private storage with two short authorizations; no database locks during I/O. */
export async function receiptProofIO(input:Session,read:()=>Promise<{leaseId:string;intentId:string}>,receive:((signal:AbortSignal)=>Promise<Uint8Array>)|null,deps:Deps={}):Promise<ReceiptAnswer & {bytes?:Uint8Array;mime?:string}> {
 if(!await receiptsEnabled(input,deps)) return {status:'disabled'};
 try {
 const s=await admission(input),f=await read(); if(!f || !isUuid(f.leaseId) || !isUuid(f.intentId)) return {status:'invalid'};
 const op=receive?'bytes':'proof';
 const raw=await access(s,f.leaseId,op,{intentId:f.intentId},deps); if(raw.status!=='ready') return raw;
 const meta=proofMeta(raw,s,f),controller=new AbortController(); let timer:ReturnType<typeof setTimeout>|undefined;
 let bytes:Uint8Array;
 try {bytes=await Promise.race([new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new FlowError('errors.photoStorage'));},20000);}), (async()=>{
 const b=receive?await receive(controller.signal):await (deps.read??readHandoverObject)(meta.path,controller.signal);
 controller.signal.throwIfAborted(); const hash=handoverBytes(b,meta.mime,meta.size);
 if(meta.sha256!==null && meta.sha256!==hash) throw new FlowError('errors.photoStorage');
 if(receive) await (deps.seal??sealHandoverObject)(meta.path,b,meta.mime,hash,controller.signal);
 controller.signal.throwIfAborted(); return b;
 })()]);} finally {clearTimeout(timer);}
 const hash=handoverBytes(bytes,meta.mime,meta.size);
 const final=proofMeta(await access(s,f.leaseId,op,{intentId:f.intentId,...(receive?{sha256:hash}:{})},deps),s,f);
 if(final.sha256!==hash || final.mime!==meta.mime || final.size!==meta.size || final.fileName!==meta.fileName) throw new FlowError('errors.photoStorage');
 return receive?{status:'uploaded',intentId:f.intentId}:{status:'ready',bytes,mime:meta.mime};
 } catch(e){return failed(e);}
}
