import type { SettlementRead } from './deposit-settlement';
import { parseSettlementEvidenceList } from './deposit-settlement-evidence';
import { isUuid } from './repair-rules';
import type { R3moMessage } from './b011-r3mo-copy';
const object = (x: unknown): Record<string, unknown> => { if(!x || typeof x !== 'object' || Array.isArray(x)) throw Error('Invalid projection'); return x as Record<string,unknown>; };
const money = (x: unknown): string => { if(typeof x !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(x)) throw Error('Invalid money'); return x; };
const array = (x: unknown): unknown[] => { if(!Array.isArray(x)) throw Error('Invalid rows'); return x; };
export type R3moLine = { lineId: string; category: string; amountMinor: string; note: string | null; evidence: ReturnType<typeof parseSettlementEvidenceList>; evidenceCount: number };
function lines(value: unknown): R3moLine[] {
 return array(value).map(x=>{
  const l=object(x); if(typeof l.lineId !== 'string' || !isUuid(l.lineId) || typeof l.category !== 'string' || !(l.note===null || typeof l.note==='string')) throw Error('Invalid line');
  const evidence=parseSettlementEvidenceList(l.evidence);
  return {lineId:l.lineId,category:l.category,amountMinor:money(l.amountMinor),note:l.note,evidence,evidenceCount:evidence.length};
 });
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
 return {settlementId:view.settlementId,revision:String(view.revision),currency:view.currency,minorUnit:view.minorUnit,
  receiptSourceRevision:draft?.receiptSourceRevision??null,draftVersion:draft?.versionNo??null,sentVersion:view.sentVersion,lines:activeLines,versions,
  totals:{depositMinor,totalMinor,refundedMinor,toppedUpMinor,remainingRefundMinor:net===null?null:(net>BigInt(0)?net:BigInt(0)).toString(),remainingTopupMinor:net===null?null:(net<BigInt(0)?-net:BigInt(0)).toString()},
  publishedPosition:view.position,refunds:view.refunds,topups:view.topups};
}
/** UI may send a decimal amount through this pure mapper; the write contract itself is integer minor units. */
export function parseR3moAmount(raw: string, minorUnit: number): {ok:true;amountMinor:string}|{ok:false;code:string;message?:R3moMessage} {
 if(!Number.isInteger(minorUnit)||minorUnit<0||minorUnit>4) return {ok:false,code:'invalid_currency'};
 const value=raw.trim();
 if(!value) return {ok:false,code:'required',message:{key:'amountRequired'}};
 if(!/^\d+(?:\.\d+)?$/.test(value)||!/[1-9]/.test(value)) return {ok:false,code:'positive',message:{key:'amountPositive'}};
 const [whole,part='']=value.split('.');
 if(part.length>minorUnit) return {ok:false,code:'precision',message:minorUnit===0?{key:'noDecimals'}:{key:'decimals',params:{n:minorUnit}}};
 const amount=BigInt(whole+part.padEnd(minorUnit,'0'));
 if(amount>BigInt('1000000000000000')) return {ok:false,code:'amount_limit'};
 return {ok:true,amountMinor:amount.toString()};
}
