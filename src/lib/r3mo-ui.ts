import type { loadR3mo } from '../server/b011-r3mo';
import { parseR3moAmount } from './r3mo-amount';
import { R3MO_COPY, type R3moMessage } from '../i18n/lanes/brand-v3-r3mo';
export type R3moView = Extract<Awaited<ReturnType<typeof loadR3mo>>, {state:'ready'}>['view'];
export type R3moRead = Awaited<ReturnType<typeof loadR3mo>>;
export type EditableLine = { clientId:string; lineId?:string; category:string; amount:string; note:string|null; dirty:boolean; failed?:boolean; requestId?:string };
export function decimal(minor:string, unit:number) {
  const padded=minor.padStart(unit+1,'0');
  return unit ? `${padded.slice(0,-unit)}.${padded.slice(-unit)}` : padded;
}
export function editableLines(view:R3moView):EditableLine[] {
  return view.lines.map(l=>({clientId:l.lineId,lineId:l.lineId,category:l.category,amount:decimal(l.amountMinor,Number(view.minorUnit)),note:l.note,dirty:false}));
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
