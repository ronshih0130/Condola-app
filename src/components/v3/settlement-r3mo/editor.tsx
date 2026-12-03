"use client";
import React, { useEffect, useRef, useState } from 'react';
import { R3MO_COPY as c } from '../../../i18n/lanes/brand-v3-r3mo';
import { ImplicitSubmitSink, blockImplicitEnter } from '../../form-enter';
import { editableLines, removedInLaterVersion, mergeLatest, validateLines, conflictBanner, type EditableLine, type R3moRead, type R3moView } from '../../../lib/r3mo-ui';
import { parseR3moAmount } from '../../../lib/r3mo-amount';
import { topupMoney } from '../../../lib/deposit-topup';
import { EvidenceField, type EvidenceTarget } from './evidence';
import { ManagerStatusTag } from '../m/status-tag';
import { RefundSheet } from './refund';
import { settleAttempt, DefinitiveReplyError } from '../../../lib/r3mo-attempt';
import { r3moPost } from '../../../lib/r3mo-files';
import type { R3moCommand, R3moResult } from '../../../server/b011-r3mo';

type SaveResult = {ok:boolean;reason?:string;revision?:string;lastEditorName?:string;rows?:{clientId:string;result:R3moResult}[]};
const endpoint='/api/settlement-r3mo';
async function post(command:R3moCommand):Promise<SaveResult> {
  const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(command)});
  const reply:SaveResult=await response.json();
  if(!response.ok&&!(reply.ok===false&&typeof reply.reason==='string'))throw Error('write failed');
  if(typeof reply.ok!=='boolean')throw Error('unknown write outcome');
  return reply;
}
async function read(leaseId:string):Promise<R3moRead> {
  const response=await fetch(`${endpoint}?leaseId=${encodeURIComponent(leaseId)}`,{cache:'no-store'});
  if(!response.ok) throw Error('read failed');
  return response.json();
}
const uid=()=>crypto.randomUUID();
export function SettlementEditor({leaseId,address,tenant,owner,initial}:{leaseId:string;address:string;tenant:string;owner:string|null;initial:R3moRead}) {
  const [view,setView]=useState<R3moView|null>(initial.state==='ready'?initial.view:null);
  const [lines,setLines]=useState<EditableLine[]>(initial.state==='ready'?editableLines(initial.view):[]);
  const [loading,setLoading]=useState(initial.state==='none'&&initial.canEditTerms===true);
  const [noPermission,setNoPermission]=useState(initial.state==='none'&&initial.canEditTerms!==true);
  const [error,setError]=useState(initial.state!=='ready'&&initial.state!=='none');
  const [busy,setBusy]=useState(false), [saveFailed,setSaveFailed]=useState(false), [conflict,setConflict]=useState<string|null>(null);
  const [fields,setFields]=useState<ReturnType<typeof validateLines>['fields']>({});
  const [confirm,setConfirm]=useState(false), [toast,setToast]=useState('');
  const [uploadsPending,setUploadsPending]=useState(false), [uploadBlocked,setUploadBlocked]=useState(false), [refund,setRefund]=useState(false);
  const linkCommands=useRef(new Map<string,Extract<R3moCommand,{action:'evidenceLink'}>>());
  const attachCommands=useRef(new Map<string,Extract<R3moCommand,{action:'attach'}>>());
  const evidenceRevision=useRef(''), correctionAttempt=useRef<R3moCommand|null>(null);
  const [sent,setSent]=useState(false), [commandEpoch,setCommandEpoch]=useState(0);
  const [retainedEdits,setRetainedEdits]=useState<EditableLine[]>([]);
  const correctionOp=useRef<'begin_correction'|'cancel_correction'|null>(null);
  const lock=useRef(false), openId=useRef(''), sendId=useRef(''), initialized=useRef(false);
  async function refresh(open:boolean) {
    if(lock.current)return; lock.current=true;setLoading(true);setError(false);setNoPermission(false);
    try {
      let next=await read(leaseId);
      if(next.state==='none'&&open&&next.canEditTerms===true) {
        openId.current ||= uid();
        const result=await post({action:'open',form:{requestId:openId.current,leaseId}});
        if(!result.ok&&result.reason!=='exists')throw Error('open failed');
        next=await read(leaseId);
      }
      if(next.state==='none'&&next.canEditTerms!==true){setNoPermission(true);return;}
      if(next.state!=='ready')throw Error('read failed');
      setView(next.view);setLines(editableLines(next.view));setSent(false);
    } catch {setError(true);} finally {setLoading(false);lock.current=false;}
  }
  useEffect(()=>{if(initial.state==='none'&&initial.canEditTerms===true&&!initialized.current){initialized.current=true;void refresh(true);}},[]); // eslint-disable-line react-hooks/exhaustive-deps
  const unit=Number(view?.minorUnit??0), currency=String(view?.currency??'');
  const amount=(n:string)=>topupMoney(n,currency,unit);
  const draftActive=!!view&&view.draftVersion!=null&&!sent;
  // Split by duty: pay.record staff without leases.edit read the saved terms; money keeps its existing lifecycle.
  const editable=view?.canEditTerms===true&&draftActive;
  const deposit=view?(editable?view.actualDeposit.state==='ready'?view.actualDeposit.amountMinor:null:view.totals.depositMinor):null;
  const total=editable?validateLines(lines,unit).total:view?.totals.totalMinor??'0';
  const net=deposit===null?null:BigInt(deposit)-BigInt(total);
  const unavailable=error||(!loading&&(!view||deposit===null|| (editable&&view.totals.depositMinor!==deposit)));
  function change(id:string,key:'category'|'amount',value:string){sendId.current='';setLines(ls=>ls.map(l=>l.clientId===id?{...l,[key]:value,dirty:true,requestId:undefined}:l));setToast('');}
  function validate(){const v=validateLines(lines,unit);setFields(v.fields);return Object.keys(v.fields).length===0;}
  async function save():Promise<{revision:string;lines:EditableLine[]}|null> {
    if(!view||deposit===null||conflict||!validate())return null;
    const dirty=lines.filter(l=>l.dirty);
    if(!dirty.length)return {revision:view.revision,lines};
    const prepared=lines.map(l=>l.dirty?{...l,requestId:l.requestId??uid()}:l);
    setLines(prepared);
    const rows=prepared.filter(l=>l.dirty).map(l=>{
      const parsed=parseR3moAmount(l.amount,unit);
      if(!parsed.ok)throw Error('invalid');
      return {clientId:l.clientId,form:{op:'save_line' as const,requestId:l.requestId!,leaseId,settlementId:view.settlementId,expectedRevision:view.revision,lineId:l.lineId??null,category:l.category.trim(),amountMinor:parsed.amountMinor,note:l.note}};
    });
    const result=await post({action:'saveDraft',lines:rows});
    let stale: string|null=null;
    const updated=prepared.map(l=>{
  const row=result.rows?.find(r=>r.clientId===l.clientId)?.result;
      if(!row)return l;
      if(!row.ok){if(row.reason==='stale'||row.reason==='conflict')stale=conflictBanner(row);return {...l,requestId:undefined,failed:row.reason!=='not_attempted'};}
      if('lineId' in row&&row.lineId)return {...l,lineId:row.lineId,dirty:false,failed:false,requestId:undefined};
      if(l.lineId)return {...l,dirty:false,failed:false,requestId:undefined};
      return {...l,failed:true};
    });
    setLines(updated);
    const revision=result.revision??view.revision;setView({...view,revision});
    if(stale||result.reason==='stale'||result.reason==='conflict')setConflict(stale??conflictBanner(result));
    if(!result.ok||updated.some(l=>l.dirty)){setSaveFailed(true);return null;}
    return {revision,lines:updated};
  }
  async function run(send:boolean) {
    if(uploadsPending){setUploadBlocked(true);return;}
    if(lock.current||conflict||!view||unavailable||!editable||!validate())return;
    // A new action supersedes any pending correction retry (review r2 R2-2).
    correctionOp.current=null;correctionAttempt.current=null;
    lock.current=true;setBusy(true);setToast('');setSaveFailed(false);setConfirm(false);
    try {
      const saved=await save();if(!saved)return;
      if(!send){setToast(c.draftSaved);return;}
      sendId.current ||= uid();
      const result=await post({action:'send',uploadsPending,form:{requestId:sendId.current,leaseId,settlementId:view.settlementId,expectedRevision:saved.revision,expectedDepositMinor:deposit!,expectedTotalDeductionMinor:total,expectedLineCount:saved.lines.length,expectedReceiptSourceRevision:view.receiptSourceRevision==null?undefined:String(view.receiptSourceRevision)}});
      sendId.current='';
      if(!result.ok){if(result.reason==='stale'||result.reason==='conflict')setConflict(conflictBanner(result));setSaveFailed(true);return;}
      // The accepted send is not a fresh read. Keep the old draft off-screen until the server returns the authoritative view.
      setSent(true);setLoading(true);setToast(c.sent);
      try {const latest=await read(leaseId);if(latest.state==='ready'){setView(latest.view);setLines(editableLines(latest.view));setSent(false);}else setError(true);}catch{setError(true);}finally{setLoading(false);}
    }catch{setSaveFailed(true);}finally{setBusy(false);lock.current=false;}
  }
  async function latest(){
    if(lock.current||uploadsPending)return;lock.current=true;setBusy(true);
    // Explicit latest-content recovery abandons frozen retries in both parent and evidence fields.
    correctionAttempt.current=null;correctionOp.current=null;linkCommands.current.clear();attachCommands.current.clear();
    sendId.current='';openId.current='';evidenceRevision.current='';setCommandEpoch(n=>n+1);
    try{const fresh=await read(leaseId);if(fresh.state!=='ready')throw Error('read failed');
      const replaced=fresh.view.draftVersion!==view?.draftVersion||fresh.view.settlementId!==view?.settlementId
        || lines.some(l=>l.dirty&&l.lineId&&(!fresh.view.lines.some(f=>f.lineId===l.lineId)
          || fresh.view.lines.some(f=>f.lineId===l.lineId&&view?.lines.some(old=>old.lineId===l.lineId&&(old.category!==f.category||old.amountMinor!==f.amountMinor||old.note!==f.note)))));
      // Old line IDs must never be sent into a replacement draft. Keep their values visible for recovery.
      if(replaced){setRetainedEdits(ls=>[...ls,...lines.filter(l=>l.dirty).map(l=>({...l,requestId:undefined}))]);setLines(editableLines(fresh.view));}
      else setLines(mergeLatest(fresh.view,lines).map(l=>({...l,requestId:undefined})));
      setView(fresh.view);setSent(false);setConflict(null);setSaveFailed(false);setError(false);setFields({});setConfirm(false);
    }catch{setSaveFailed(true);}finally{setBusy(false);lock.current=false;}
  }
  async function evidenceBegin(clientId:string):Promise<EvidenceTarget|null>{
    if(lock.current||conflict||!view)return null;
    correctionOp.current=null;correctionAttempt.current=null;
    lock.current=true;setUploadsPending(true);setSaveFailed(false);
    try{const saved=await save();if(!saved)return null;const line=saved.lines.find(l=>l.clientId===clientId);if(!line?.lineId)return null;
      evidenceRevision.current=saved.revision;return {leaseId,settlementId:view.settlementId,lineId:line.lineId,expectedRevision:saved.revision};
    }catch{setSaveFailed(true);return null;}
  }
  function evidenceFinish(){lock.current=false;setUploadsPending(false);}
  async function evidenceAttach(command:Extract<R3moCommand,{action:'attach'}>){
    // Freeze each request's revision for uncertain retries; successive attachments use the last reply.
    let frozen=attachCommands.current.get(command.form.requestId);
    if(!frozen){frozen={...command,form:{...command.form,expectedRevision:evidenceRevision.current}};attachCommands.current.set(command.form.requestId,frozen);}
    const result=await r3moPost(frozen);
    attachCommands.current.delete(command.form.requestId);
    if(!result.ok){if(result.reason==='stale'||result.reason==='conflict')setConflict(conflictBanner(result));throw new DefinitiveReplyError(result);}
    evidenceRevision.current=result.revision??evidenceRevision.current;
    try{const latest=await read(leaseId);if(latest.state!=='ready')throw Error('read failed');setView(latest.view);}catch{setError(true);}
    return true;
  }
  async function evidenceLink(lineId:string|undefined,op:'detach_evidence'|'restore_evidence',evidenceId:string,requestId:string){
    if(lock.current||conflict||!view||!lineId)return false;
    lock.current=true;setBusy(true);
    try{
      let command=linkCommands.current.get(requestId);
      if(!command){command={action:'evidenceLink',form:{op,leaseId,settlementId:view.settlementId,lineId,evidenceId,requestId,expectedRevision:view.revision}};linkCommands.current.set(requestId,command);}
      const result=await post(command);
      linkCommands.current.delete(requestId);
      if(!result.ok){if(result.reason==='stale'||result.reason==='conflict')setConflict(conflictBanner(result));throw new DefinitiveReplyError(result);}
      try{const latest=await read(leaseId);if(latest.state!=='ready')throw Error('read failed');
        setLines(ls=>mergeLatest(latest.view,ls));setView(latest.view);
      }catch{setError(true);}
      sendId.current='';return true;
    }finally{lock.current=false;setBusy(false);}
  }
  async function correction(op:'begin_correction'|'cancel_correction'){
    if(lock.current||!view||conflict)return;lock.current=true;setBusy(true);setSaveFailed(false);
    try{correctionOp.current=op;
      const {result}=await settleAttempt(correctionAttempt,()=>({action:'edit',form:{op,leaseId,settlementId:view.settlementId,expectedRevision:view.revision,requestId:uid()}} as R3moCommand),post);if(!result.ok){if(result.reason==='stale'||result.reason==='conflict')setConflict(conflictBanner(result));setSaveFailed(true);return;}
      correctionOp.current=null;
      try{const next=await read(leaseId);if(next.state!=='ready')throw Error('read failed');setView(next.view);setLines(editableLines(next.view));setSent(false);sendId.current='';}catch{setError(true);}
    }catch{setSaveFailed(true);}finally{lock.current=false;setBusy(false);}
  }
  const row=(label:string,value:string)=><p className="r3mo-kv"><span>{label}</span><b>{value}</b></p>;
  return <main className="r3mo"><div className="r3mo-crumb"><a href={`/m/leases/${leaseId}`}>{c.lease}</a> › {address}</div><h1>{c.title}・{tenant}</h1><p className="r3mo-muted">{c.owner}：{owner??'—'}</p>
    {loading?<div className="r3mo-skeleton" aria-busy="true"><span/><span/><span/></div>:noPermission?<div className="r3mo-card" role="alert">{c.noPermission}</div>:unavailable?<div className="r3mo-card" role="alert">{c.readFailed} <button type="button" onClick={()=>void refresh(!sent)}>{c.retry}</button></div>:<>
    {conflict&&<div className="r3mo-banner" role="alert">{conflict}<button type="button" disabled={busy} onClick={()=>void latest()}>{c.latest}</button></div>}
    {editable&&!!view?.sentVersion&&<div className="r3mo-banner" role="status">{c.correcting.replaceAll('{N}',String(view.sentVersion)).replace('{N+1}',String(Number(view.sentVersion)+1))}<button type="button" disabled={busy||uploadsPending} onClick={()=>void correction('cancel_correction')}>{c.cancelCorrection}</button></div>}
    <div className="r3mo-grid"><form className="r3mo-card" onSubmit={e=>e.preventDefault()} onKeyDownCapture={blockImplicitEnter}><ImplicitSubmitSink/>
      <h2>{c.deductions}</h2><p className="r3mo-muted">{c.guidance}</p>
      {editable?lines.map(l=><div key={l.clientId} className={`r3mo-line ${l.failed?'r3mo-failed':''}`}><div className="r3mo-fields">
        <label>{c.category} <small>{c.required}</small><input value={l.category} disabled={busy||confirm||uploadsPending} onChange={e=>change(l.clientId,'category',e.target.value)} aria-invalid={!!fields[l.clientId]?.category}/>{fields[l.clientId]?.category&&<span role="alert">{fields[l.clientId].category}</span>}</label>
        <label>{c.amount}（{currency==='TWD'?'NT$':currency}） <small>{c.required}</small><input inputMode="decimal" value={l.amount} disabled={busy||confirm||uploadsPending} onChange={e=>change(l.clientId,'amount',e.target.value)} aria-invalid={!!fields[l.clientId]?.amount}/>{fields[l.clientId]?.amount&&<span role="alert">{fields[l.clientId].amount}</span>}</label></div><EvidenceField commandEpoch={commandEpoch} evidence={view?.lines.find(row=>row.lineId===l.lineId)?.evidence??[]} versionNo={Number(view?.draftVersion)} leaseId={leaseId} settlementId={view!.settlementId} lineId={l.lineId} canPick={view!.canPickHandover} editable disabled={busy||confirm||uploadsPending||!!conflict} begin={()=>evidenceBegin(l.clientId)} finish={evidenceFinish} attach={evidenceAttach} changeLink={(op,id,request)=>evidenceLink(l.lineId,op,id,request)}/>{l.failed&&<p role="alert">{c.lineFailed}</p>}</div>):view?.lines.map(l=><div key={l.lineId}><div className="r3mo-kv"><span>{l.category}</span><b>{amount(l.amountMinor)}</b></div><EvidenceField commandEpoch={commandEpoch} evidence={l.evidence} versionNo={Number(view.draftVersion??view.sentVersion)} leaseId={leaseId} settlementId={view!.settlementId} lineId={l.lineId} canPick={false} editable={false} disabled begin={async()=>null} finish={()=>{}} attach={async()=>false}/></div>)}
      {view?.canEditTerms&&retainedEdits.map((l,i)=><div className="r3mo-line r3mo-failed" key={`${l.clientId}-${i}`}><p>{c.lineFailed}</p><label>{c.category}<input readOnly value={l.category}/></label><label>{c.amount}<input readOnly value={l.amount}/></label></div>)}
      {editable&&<button type="button" disabled={busy||confirm||uploadsPending} onClick={()=>{sendId.current='';setLines(ls=>[...ls,{clientId:uid(),category:'',amount:'',note:null,dirty:true}]);}}>{c.add}</button>}
      <h2>{c.settlement}</h2>{deposit==='0'&&(editable?lines.length:view?.lines.length)===0?<p>{c.empty}</p>:net!==null&&<>{row(c.deposit,amount(deposit!))}{row(c.total,`−${amount(total)}`)}{row(net<0?c.topupDue:c.refundDue,amount((net<0?-net:net).toString()))}{net>0&&<p className="r3mo-muted">{c.refundHint}</p>}</>}
      {editable&&!!Object.keys(fields).length&&<p role="alert">{c.invalidFields}</p>}
      {view?.canEditTerms&&saveFailed&&<div className="r3mo-banner" role="alert">{c.saveFailed}<button type="button" disabled={busy||!!conflict} onClick={()=>{if(correctionOp.current)void correction(correctionOp.current);else void run(false);}}>{c.retry}</button></div>}
      {editable&&uploadBlocked&&uploadsPending&&<p role="alert">{c.uploading}</p>}
      {editable&&<div className="r3mo-actions"><button className="r3mo-primary" type="button" disabled={busy||confirm} onClick={()=>{if(uploadsPending){setUploadBlocked(true);return;}if(!conflict&&validate())setConfirm(true);}}>{c.sendAction}</button><button type="button" disabled={busy||confirm||uploadsPending} onClick={()=>void run(false)}>{busy?c.saving:c.draft}</button></div>}
      {!draftActive&&!!view?.sentVersion&&<>{view.canEditTerms&&<button type="button" disabled={busy} onClick={()=>void correction('begin_correction')}>{c.correct}</button>}<p>{c.refundPosition.replace('{a}',amount((net!==null&&net>0?net:BigInt(0)).toString())).replace('{b}',amount(view.totals.refundedMinor))}</p><button type="button" disabled={busy} onClick={()=>setRefund(true)}>{c.refund}</button></>}
      {toast&&<p role="status">{toast}</p>}
    </form><aside className="r3mo-card"><h2>{c.sharedVersion}</h2>{row(c.tenant,tenant)}{row(c.owner,owner??'—')}{row(c.version,view?.sentVersion?String(view.sentVersion):c.unpublished)}<p className="r3mo-muted">{c.sharedHint}</p>{view&&view.versions.length>0&&<><h2>{c.history}</h2>{[...view.versions].reverse().map(version=><section key={version.versionNo}><h3>{c.version} {version.versionNo}</h3>{version.lines.map(line=>{const removed=removedInLaterVersion(view,version.versionNo,line.lineId);return <div className="r3mo-kv" key={line.lineId}><span>{removed?<><s>{line.category}</s> <ManagerStatusTag status={c.deleted}>{c.deleted}</ManagerStatusTag></>:line.category}</span>{removed?<s>{amount(line.amountMinor)}</s>:<b>{amount(line.amountMinor)}</b>}</div>;})}</section>)}</>}</aside></div>
    {refund&&view&&<RefundSheet leaseId={leaseId} view={view} context={`${address}・${tenant}`} close={()=>setRefund(false)} saved={async text=>{setRefund(false);setToast(text);await refresh(false);}}/>}
    {editable&&confirm&&<div className="r3mo-scrim"><section role="dialog" aria-modal="true" aria-labelledby="r3mo-confirm" className="r3mo-card r3mo-dialog"><h2 id="r3mo-confirm">{c.sendTitle}</h2><p className="r3mo-muted">{address}・{tenant}</p><p>{c.sendBody}</p><div className="r3mo-actions"><button type="button" onClick={()=>setConfirm(false)}>{c.cancel}</button><button className="r3mo-primary" type="button" onClick={()=>void run(true)}>{c.send}</button></div></section></div>}
    </>}
  </main>;
}
