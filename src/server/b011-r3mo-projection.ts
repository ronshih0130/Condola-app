import type { SettlementRead } from './deposit-settlement';
import { parseSettlementEvidenceList } from './deposit-settlement-evidence';
import { isUuid } from './repair-rules';
const object = (x: unknown): Record<string, unknown> => { if(!x || typeof x !== 'object' || Array.isArray(x)) throw Error('Invalid projection'); return x as Record<string,unknown>; };
const money = (x: unknown): string => { if(typeof x !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(x)) throw Error('Invalid money'); return x; };
const array = (x: unknown): unknown[] => { if(!Array.isArray(x)) throw Error('Invalid rows'); return x; };
export type R3moLine = { lineId: string; copiedFromLineId?: string | null; /** MGT-157-AC9: the bill this deduction settles. */ sourceInvoiceId?: string; sourceElectricityRegistrationId?: string | null; category: string; amountMinor: string; note: string | null; evidence: ReturnType<typeof parseSettlementEvidenceList>; evidenceCount: number };
function lines(value: unknown): R3moLine[] {
 return array(value).map(x=>{
  const l=object(x); if(typeof l.lineId !== 'string' || !isUuid(l.lineId) || typeof l.category !== 'string' || !(l.note===null || typeof l.note==='string')) throw Error('Invalid line');
  const evidence=parseSettlementEvidenceList(l.evidence);
  if(l.copiedFromLineId!=null&&(typeof l.copiedFromLineId!=='string'||!isUuid(l.copiedFromLineId)))throw Error('Invalid line ancestry');
  if(l.sourceElectricityRegistrationId!=null&&(typeof l.sourceElectricityRegistrationId!=='string'||!isUuid(l.sourceElectricityRegistrationId)))throw Error('Invalid electricity source');
  if(l.sourceInvoiceId!=null&&(typeof l.sourceInvoiceId!=='string'||!isUuid(l.sourceInvoiceId)))throw Error('Invalid bill source');
  return {...(l.sourceInvoiceId!=null?{sourceInvoiceId:l.sourceInvoiceId as string}:{}),...('sourceElectricityRegistrationId' in l?{sourceElectricityRegistrationId:l.sourceElectricityRegistrationId as string|null}:{}),...('copiedFromLineId' in l?{copiedFromLineId:l.copiedFromLineId as string|null}:{}),lineId:l.lineId,category:l.category,amountMinor:money(l.amountMinor),note:l.note,evidence,evidenceCount:evidence.length};
 });
}
/** MGT-157-AC9: one bill the tenant still owed after the lease ended. Staff only. `problem` (MGT-168-AC10): the draft's deduction no longer
 * matches the bill, or a payment report of the tenant still waits. */
export type UnpaidBill = { invoiceId:string; month:string; charge:'rent'|'utility'|'bill'; amountMinor:string; /** Something is owed on the bill as it stands now, whatever the draft says. */ owed:boolean; state:'open'|'added'|'sent_locked'|'settled'; problem?:'changed'|'reported' };
export function projectUnpaidBills(value:unknown):UnpaidBill[] {
 const seen=new Set<string>();
 return array(value).map(raw=>{
  const r=object(raw);
  if(typeof r.invoiceId!=='string'||!isUuid(r.invoiceId)||seen.has(r.invoiceId)||typeof r.month!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(r.month)
   ||!['rent','utility','bill'].includes(r.charge as string)||!['open','added','sent_locked','settled'].includes(r.state as string)
   ||typeof r.owed!=='boolean'||!(r.problem===null||r.state==='added'&&['changed','reported'].includes(r.problem as string)))throw Error('Invalid unpaid bill');
  seen.add(r.invoiceId);
  return {invoiceId:r.invoiceId,month:r.month,charge:r.charge as UnpaidBill['charge'],amountMinor:money(r.amountMinor),owed:r.owed as boolean,state:r.state as UnpaidBill['state'],
   ...(r.problem===null?{}:{problem:r.problem as 'changed'|'reported'})};
 });
}
/** A line of the draft whose registration was corrected since: entered by hand, or taken with 「從押金扣」. */
export type ReplacedElectricity = {lineId:string;byHand:boolean;periodStart:string;periodEnd:string};
export type PostLeaseElectricity = {
 registrationId:string; periodStart:string; periodEnd:string; amountMinor:string; currency:string;
 kwh:string|null; rateMinor:string|null; shared:boolean; state:'unbilled'|'added'|'sent_locked'|'deducted';
 /** MGT-170-AC8: part of this period isn't this tenant's and nobody split it, so staff enter the tenant's part. */ byHand?:true;
 /** The next lease of the same space starts inside the period. 電費登記 divides a period only among signed ones. */ nextLease?:'signed'|'unsigned'; nextLeaseStart?:string; /** The room, or the unit of a whole flat. */ space?:string;
 /** The registration, while 「更正」 may still change this lease's part and the others of the same space. */ runId?:string;
 /** The registration holds a share of this lease's own, not the whole period. */ ownShare?:true;
 /** 「更正」 would divide the period by other days today. */ daysChanged?:true; /** Another lease's part is already billed or deducted. */ otherSettled?:true;
 /** MGT-208: 平均分攤 worked out from the tenant's own days, not the whole period on one tenant. */ byDays?:true;
 /** MGT-208: a lease of the same space that isn't signed by everybody yet. The owner bears the electricity of its days. */ unsignedNext?:{start:string;end:string;space:string};
 /** A line of the draft for a registration that was corrected since. This row took its place. */ replaced?:ReplacedElectricity;
 /** What the sent settlement really took, when that isn't the whole amount. */ deductedMinor?:string;
};
const date=(x:unknown):string=>{
 if(typeof x!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(x)||!Number.isFinite(Date.parse(x))||new Date(x).toISOString().slice(0,10)!==x)throw Error('Invalid period');
 return x;
};
const replaced=(x:unknown):ReplacedElectricity=>{
 const l=object(x);if(typeof l.lineId!=='string'||!isUuid(l.lineId))throw Error('Invalid electricity row');
 return {lineId:l.lineId,byHand:l.byHand===true,periodStart:date(l.periodStart),periodEnd:date(l.periodEnd)};
};
export function projectPostLeaseElectricity(value:unknown):PostLeaseElectricity[] {
 const decimal=(x:unknown):string|null=>{
  if(x===null)return null;
  if(typeof x!=='string'||!/^\d+(?:\.\d+)?$/.test(x))throw Error('Invalid electricity calculation');
  return x;
 };
 const unsignedNext=(x:unknown)=>{const l=object(x);return {start:date(l.start),end:date(l.end),space:typeof l.space==='string'?l.space:''};};
 const seen=new Set<string>();
 return array(value).map(raw=>{
  const r=object(raw);
  if(typeof r.registrationId!=='string'||!isUuid(r.registrationId)||seen.has(r.registrationId)
   ||typeof r.currency!=='string'||! /^[A-Z]{3}$/.test(r.currency)||typeof r.shared!=='boolean'
   ||!['unbilled','added','sent_locked','deducted'].includes(r.state as string))throw Error('Invalid electricity row');
  seen.add(r.registrationId);
  const periodStart=date(r.periodStart),periodEnd=date(r.periodEnd);
  if(periodStart>periodEnd)throw Error('Invalid period');
  return {registrationId:r.registrationId,periodStart,periodEnd,amountMinor:money(r.amountMinor),currency:r.currency,
   kwh:decimal(r.kwh),rateMinor:decimal(r.rateMinor),shared:r.shared,state:r.state as PostLeaseElectricity['state'],
   ...(r.byHand===true?{byHand:true as const}:{}),...(r.nextLease==='signed'||r.nextLease==='unsigned'?{nextLease:r.nextLease as 'signed'|'unsigned'}:{}),
   ...(r.nextLease==='unsigned'?{nextLeaseStart:date(r.nextLeaseStart),space:typeof r.space==='string'?r.space:''}:{}),
   ...(r.byHand===true&&typeof r.runId==='string'&&isUuid(r.runId)?{runId:r.runId}:{}),
   ...(r.byHand===true?{...(r.ownShare===true?{ownShare:true as const}:{}),...(r.daysChanged===true?{daysChanged:true as const}:{}),...(r.otherSettled===true?{otherSettled:true as const}:{})}:{}),
   ...(r.byDays===true?{byDays:true as const}:{}),...(r.unsignedNext!=null?{unsignedNext:unsignedNext(r.unsignedNext)}:{}),
   ...(r.replaced!=null?{replaced:replaced(r.replaced)}:{}),...(r.deductedMinor!=null&&r.deductedMinor!==r.amountMinor?{deductedMinor:money(r.deductedMinor)}:{})};
 });
}
/** MGT-170-AC8: lines whose corrected registration leaves nothing for this lease, so no row names them. */
const projectReplaced=(value:unknown):ReplacedElectricity[]=>value==null?[]:array(value).map(replaced);
/** MGT-170-AC8: the draft's lines and the listed electricity, as much as the check before sending needs. */
export function projectDraftElectricity(view:Extract<SettlementRead,{state:'ready'}>['view']):{lines:R3moLine[];rows:PostLeaseElectricity[];left:ReplacedElectricity[]} {
 if(view.draft==null||view.postLeaseElectricity==null)return {lines:[],rows:[],left:[]};
 return {lines:lines(object(object(view.draft).snapshot).lines),rows:projectPostLeaseElectricity(view.postLeaseElectricity),left:projectReplaced(view.replacedElectricity)};
}
/** MGT-168: display projection, exact string minor units, sent history distinct from the editable draft. */
export function projectR3mo(view: Extract<SettlementRead,{state:'ready'}>['view']) {
 const versions=array(view.versions).map(x=>{
  const v=object(x);
  if(!Number.isInteger(v.versionNo) || typeof v.sentAt!=='string') throw Error('Invalid version');
  return {receiptSourceRevision:v.receiptSourceRevision??null,versionNo:v.versionNo as number,sentAt:v.sentAt,depositMinor:money(v.depositMinor),totalMinor:money(v.totalMinor),lines:lines(v.lines),removed:array(v.removed)};
 });
 const draft=view.draft==null?null:object(view.draft), snapshot=draft?object(draft.snapshot):null;
 const totals=snapshot?object(snapshot.totals):versions.at(-1);
 const activeLines=snapshot?lines(snapshot.lines):versions.at(-1)?.lines??[];
 const depositMinor=totals?money(totals.depositMinor):null, totalMinor=totals?money(totals.totalMinor):null;
 const refundedMinor=view.position?.refundedMinor??'0', toppedUpMinor=view.position?.toppedUpMinor??'0';
 const net=depositMinor===null||totalMinor===null?null:BigInt(depositMinor)-BigInt(totalMinor)-BigInt(refundedMinor)+BigInt(toppedUpMinor);
 return {settlementId:view.settlementId,...(typeof view.agreedDepositMinor==='string'?{agreedDepositMinor:money(view.agreedDepositMinor)}:{}),revision:String(view.revision),currency:view.currency,minorUnit:view.minorUnit,
  receiptSourceRevision:draft?.receiptSourceRevision??null,draftVersion:draft?.versionNo??null,sentVersion:view.sentVersion,lines:activeLines,versions,
  totals:{depositMinor,totalMinor,refundedMinor,toppedUpMinor,remainingRefundMinor:net===null?null:(net>BigInt(0)?net:BigInt(0)).toString(),remainingTopupMinor:net===null?null:(net<BigInt(0)?-net:BigInt(0)).toString()},
   ...('unpaidBills' in view?{unpaidBills:projectUnpaidBills(view.unpaidBills)}:{}),...('postLeaseElectricity' in view?{postLeaseElectricity:projectPostLeaseElectricity(view.postLeaseElectricity)}:{}),...(projectReplaced(view.replacedElectricity).length?{replacedElectricity:projectReplaced(view.replacedElectricity)}:{}),publishedPosition:view.position,refunds:view.refunds,topups:view.topups};
}
export { parseR3moAmount } from '../lib/r3mo-amount';
