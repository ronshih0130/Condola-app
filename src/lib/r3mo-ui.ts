import type { loadR3mo } from '../server/b011-r3mo';
import { parseR3moAmount } from './r3mo-amount';
import type { OwnerPart } from './owner-report-part';
import { R3MO_COPY, type R3moMessage } from '../i18n/lanes/brand-v3-r3mo';
export type R3moView = Extract<Awaited<ReturnType<typeof loadR3mo>>, {state:'ready'}>['view'];
/** All that goes back to the tenant, from the server's figures: what still goes back plus what already did, less what the tenant
 * owes again. It is the deposit less the deductions plus what the tenant paid on top, so the rows above it add up. */
export function refundInAll(t:R3moView['totals']):bigint {
  return BigInt(t.remainingRefundMinor??'0')+BigInt(t.refundedMinor)-BigInt(t.remainingTopupMinor??'0');
}
export type R3moRead = Awaited<ReturnType<typeof loadR3mo>>;
export type EditableLine = { clientId:string; lineId?:string; category:string; amount:string; note:string|null; dirty:boolean; failed?:boolean; requestId?:string;
  /** The registered electricity this line belongs to. */ registrationId?:string; /** The bill this line settles. */ invoiceId?:string;
  /** MGT-236-AC3: where a deduction typed by hand belongs. */ ownerPart?:OwnerPart };
export function decimal(minor:string, unit:number) {
  const padded=minor.padStart(unit+1,'0');
  return unit ? `${padded.slice(0,-unit)}.${padded.slice(-unit)}` : padded;
}
export function editableLines(view:R3moView):EditableLine[] {
  return view.lines.map(l=>({clientId:l.lineId,lineId:l.lineId,category:l.category,amount:decimal(l.amountMinor,Number(view.minorUnit)),note:l.note,dirty:false,...(l.sourceElectricityRegistrationId?{registrationId:l.sourceElectricityRegistrationId}:{}),...(l.sourceInvoiceId?{invoiceId:l.sourceInvoiceId}:{}),...(l.ownerPart?{ownerPart:l.ownerPart}:{})}));
}
export function message(m:R3moMessage) {
  return Object.entries(m.params??{}).reduce((s,[k,v])=>s.replace(`{${k}}`,String(v)),R3MO_COPY[m.key] as string);
}
export function validateLines(lines:EditableLine[], unit:number) {
  const fields:Record<string,{category?:string;amount?:string}>={};
  let total=BigInt(0);
  for(const l of lines) {
    const e:{category?:string;amount?:string}={};
    if(!l.category.trim()) e.category=R3MO_COPY.categoryRequired;
    const parsed=parseR3moAmount(l.amount,unit);
    if(!parsed.ok) e.amount=parsed.message?message(parsed.message):R3MO_COPY.saveFailed;
    else total+=BigInt(parsed.amountMinor);
    if(Object.keys(e).length) fields[l.clientId]=e;
  }
  return {fields,total:total.toString()};
}
export function mergeLatest(view:R3moView, local:EditableLine[]) {
  const fresh=editableLines(view);
  const changed=local.filter(l=>l.dirty);
  return [...fresh.map(l=>changed.find(d=>d.lineId===l.lineId)??l),...changed.filter(l=>!fresh.some(f=>f.lineId===l.lineId))];
}

/** AC4 has named copy only. A missing verified name keeps the existing GS-02 fallback and reload action. */
export function conflictBanner(result: {reason?:string;lastEditorName?:unknown}) {
  return result.reason==='stale'&&typeof result.lastEditorName==='string'&&result.lastEditorName.trim()
    ? R3MO_COPY.conflict.replace('{名字}',()=>String(result.lastEditorName).trim()) : R3MO_COPY.saveFailed;
}

/** AC5: trace copied line identities across versions, never infer removal from a category name. */
export function removedInLaterVersion(view:R3moView,versionNo:number,lineId:string):boolean {
 const descendants=new Set([lineId]);
 for(const version of [...view.versions].sort((a,b)=>a.versionNo-b.versionNo)){
  if(version.versionNo<=versionNo)continue;
  for(const raw of version.removed)if(raw&&typeof raw==='object'&&'copiedFromLineId' in raw&&typeof raw.copiedFromLineId==='string'&&descendants.has(raw.copiedFromLineId))return true;
  for(const line of version.lines)if(line.copiedFromLineId&&descendants.has(line.copiedFromLineId))descendants.add(line.lineId);
 }
 return false;
}
