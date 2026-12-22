'use client';
import React, {useEffect,useRef,useState} from 'react';
import Link from './link';
import { ContactWarning, OwnerInviteArea } from './owner-contact';
import { normalizeContactPhone } from '../lib/owner-contact';
import { errorText } from '../i18n/errors';
import {makeT,type Locale} from '@/i18n';
import {renewalV3Copy} from '../i18n/lanes/brand-v3-renewal';
import {tenantOneCopy} from '../i18n/lanes/brand-v3-tenant-one';
import {directoryEditCopy} from '@/i18n/lanes/tenant-directory-edit';
import type {DirectoryEditResult,DirectoryEditView} from '@/server/tenant-directory-edit';

type Props={locale:Locale;scope:string;contactId:string;view:DirectoryEditView;plain?:boolean;jump?:string;children?:React.ReactNode};
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// One request lifecycle for the inline directory editor and the 3.0 contact dialog.
function useDirectoryEdit({locale,scope,contactId,view,children,plain,jump}:Props, dialog=false){
 const copy=directoryEditCopy(locale),key=`b015-edit:${scope}:${contactId}`;
 const [phase,setPhase]=useState<'loading'|'idle'|'editing'|'pending'|'unknown'|'done'|'storage'>('loading');
 const [requestId,setRequestId]=useState<string|null>(null),[result,setResult]=useState<DirectoryEditResult|null>(null);
 const [name,setName]=useState(view.state==='enabled'?view.name:''),[email,setEmail]=useState(view.state==='enabled'?view.email??'':''),[phone,setPhone]=useState(view.state==='enabled'?view.phone??'':'');
 const [expected,setExpected]=useState(view.state==='enabled'?view.expected:'');
 const working=useRef(false);
 const recoveryNotice=useRef<HTMLParagraphElement>(null);
 const [scroll,setScroll]=useState(false);
 const [invalidPhone,setInvalidPhone]=useState(false);
 function refused(id:string,value:DirectoryEditResult){
  // Only release our own confirmed rollback or terminal rejection.
  if(sessionStorage.getItem(key)===id)sessionStorage.removeItem(key);
  setRequestId(null);setResult(value);setPhase('editing');
 }
 async function send(body:Record<string,string>,reload:boolean){
  if(working.current)return;working.current=true;setPhase('pending');
  try{
   const headers:Record<string,string>={'Content-Type':'application/json'};
   if(dialog && body.mode==='edit')headers['X-Tenant-Editor']='v3';
   const response=await fetch('/api/tenant-directory/edit',{method:'POST',credentials:'same-origin',headers,body:JSON.stringify(body),cache:'no-store'});
   const value:DirectoryEditResult=response.ok?await response.json():{status:'unknown'};
   if(value.status==='recorded'&&value.request_id===body.requestId){
    if(dialog && body.mode==='edit' && value.outcome.startsWith('rejected_')){
     refused(body.requestId,value);return;
    }
    setResult(value);setPhase('done');if(reload){
     if(value.outcome==='changed' && view.state==='enabled' && (dialog || (body.mode==='edit' && view.open))) {
       try{sessionStorage.setItem(key+':scroll',body.requestId);}catch{/* The receipt is already confirmed. */}
     }
     window.location.reload();
   }}
   else if(body.mode==='edit' && (value.status==='signing_open'||value.status==='joined'||value.status==='unavailable'))refused(body.requestId,value);
   else{setResult(value);setPhase('unknown');}
  }catch{setResult({status:'unknown'});setPhase('unknown');}
  finally{working.current=false;}
 }
 useEffect(()=>{
  let stored:string|null;
  try{
   stored=sessionStorage.getItem(key);
   if(sessionStorage.getItem(key+':scroll')===stored && stored!==null)setScroll(true);
   sessionStorage.removeItem(key+':scroll');
  }catch{setPhase('storage');return;}
  if(stored!==null){if(!UUID.test(stored)){setPhase('storage');return;}setRequestId(stored);void send({mode:'status',contactId,requestId:stored},false);}
  else setPhase('idle');
  // The scope/contact key defines one mounted command lifecycle. Its own status
  // call is read-only; no mutation is retried by mount or hydration.
  // eslint-disable-next-line react-hooks/exhaustive-deps
 },[key]);
 function start(){
  if(working.current||view.state!=='enabled')return;
  try{const stored=sessionStorage.getItem(key);if(stored!==null&&(!UUID.test(stored))){setPhase('storage');return;}
   if(stored!==null&&(phase!=='done'||stored!==requestId)){setRequestId(stored);setPhase('unknown');return;}
   if(phase==='done'){sessionStorage.removeItem(key);if(sessionStorage.getItem(key)!==null)throw new Error('Storage unavailable');}}
  catch{setPhase('storage');return;}
  setInvalidPhone(false);setRequestId(null);setResult(null);setName(view.name);setEmail(view.email??'');setPhone(view.phone??'');setExpected(view.expected);setPhase('editing');
 }
 function save(event:React.FormEvent){
  event.preventDefault();if(working.current||phase!=='editing'||view.state!=='enabled')return;
  const normalized=/^[+\d\s()-]+$/.test(phone)?normalizeContactPhone(phone):null;
  if(dialog && phone.trim() && !normalized){setInvalidPhone(true);return;}
  let id:string;try{const prior=sessionStorage.getItem(key);if(prior!==null){if(!UUID.test(prior))throw new Error('Storage unavailable');setRequestId(prior);setPhase('unknown');return;}id=crypto.randomUUID();sessionStorage.setItem(key,id);if(sessionStorage.getItem(key)!==id)throw new Error('Storage unavailable');}catch{setPhase('storage');return;}
  setRequestId(id);void send({mode:'edit',requestId:id,contactId,expected,name,email,phone:normalized??phone},true);
 }
 function recordedMessage(){if(result?.status!=='recorded')return copy.unknown;switch(result.outcome){case 'changed':return copy.changed;case 'no_change':return copy.noChange;case 'cancelled':return copy.cancelled;case 'rejected_conflict':return copy.conflict;case 'rejected_invalid':return copy.invalid;case 'rejected_disabled':return copy.disabled;case 'rejected_unavailable':return copy.missing;case 'rejected_email_exists':return copy.emailExists;}}
 const contact=view.state==="enabled" || view.state==="notice" ? view : null;
 const withdrawn=!!contact?.withdrawn;
 // The plain page only supplies a card for a fresh correction. Keep that card
 // through the issuing refresh, scoped to this mounted actor and contact.
 const [preview]=useState(plain && withdrawn ? children : null);
 const card=children || (plain && (view.state==="disabled" || (view.state==="enabled" && view.open)) && preview);
 const inviteArea=(withdrawn || (dialog && card)) && <OwnerInviteArea kind="tenant" jump={jump} withdrawn={withdrawn} scroll={scroll} canInvite={!!contact?.inviteHref || (dialog && !!card)}
   name={contact?.name??""} email={contact?.email??null} phone={contact?.phone??null}>
   {card || (withdrawn && contact?.inviteHref && <Link href={contact.inviteHref}>{makeT(locale)(contact.inviteHref.startsWith("/m/leases/") ? "i_nav_leases" : "i_space")}</Link>)}
 </OwnerInviteArea>;
 const recovery=<>
  {phase==='storage'?<p role="alert">{copy.storage}</p>:null}
  {phase==='unknown'?<><p role="alert" tabIndex={-1} ref={recoveryNotice}>{result?.status==='busy'?copy.busy:result?.status==='request_mismatch'?copy.mismatch:copy.unknown}</p><div className="acts" style={{display:'flex',flexWrap:'wrap',gap:8,marginBlock:12}}><button className="btn" type="button" disabled={!requestId} onClick={()=>requestId&&void send({mode:'status',contactId,requestId},true)}>{copy.check}</button><button className="btn" type="button" disabled={!requestId} onClick={()=>requestId&&void send({mode:'close',contactId,requestId},true)}>{copy.close}</button></div></>:null}
 </>;
 return {copy,phase,setPhase,result,setResult,name,setName,email,setEmail,phone,setPhone,
   invalidPhone,setInvalidPhone,scroll,inviteArea,start,save,recordedMessage,recovery,recoveryNotice};
}

export function TenantDirectoryEditor(props:Props){
 const {locale,view}=props;
 const {copy,phase,setPhase,result,name,setName,email,setEmail,phone,setPhone,inviteArea,start,save,recordedMessage,recovery}=useDirectoryEdit(props);
 if((phase==='idle'||phase==='loading')&&view.state==='disabled')return null;
 return <>
 {inviteArea}
 <section className="card pad" data-testid="directory-editor" aria-label={copy.title} style={{padding:16,marginTop:16}}>
  <h3>{copy.title}</h3><p style={{marginBlock:12}}>{copy.note}</p>
  {view.state==='enabled'&&(view.isOwner||view.isVendor)?<p data-testid="directory-shared-contact" style={{marginBlock:12}}>{copy.shared}</p>:null}
  {phase==='editing'&&view.state==='enabled'?<form onSubmit={save} data-testid="directory-edit-form" style={{display:'grid',gap:16}}>
   <label style={{display:'grid',gap:6}}><span className="f">{copy.name}</span><input className="inp" name="name" value={name} onChange={e=>setName(e.target.value)} maxLength={120} required autoComplete="off"/></label>
   <label style={{display:'grid',gap:6}}><span className="f">{copy.email}</span><input className="inp" name="email" type="email" value={email} onChange={e=>setEmail(e.target.value)} maxLength={320} autoComplete="off"/>
    <ContactWarning field="email" saved={view.email} value={email} open={view.open}/></label>
   <label style={{display:'grid',gap:6}}><span className="f">{copy.phone}</span><input className="inp" name="phone" type="tel" value={phone} onChange={e=>setPhone(e.target.value)} maxLength={32} autoComplete="off"/>
    <ContactWarning field="phone" saved={view.phone} value={phone} open={view.open}/></label>
   {result?.status==='joined' && <p role="alert">{renewalV3Copy(locale).stale}</p>}
   {result?.status==='unavailable' && <p role="alert">{errorText(makeT(locale),"errors.forbidden")}</p>}
   {result?.status==='signing_open' && <p role="alert">{errorText(makeT(locale),result.error)}</p>}
   <div className="acts"  style={{display:'flex',flexWrap:'wrap',gap:8}}><button className="btn primary" type="submit">{copy.save}</button><button className="btn" type="button" onClick={()=>setPhase('idle')}>{copy.cancel}</button></div>
  </form>:null}
  {phase==='loading'||phase==='pending'?<p role="status">{copy.working}</p>:null}
  {recovery}
  {phase==='done'?<><p role="status" data-testid="directory-edit-result">{recordedMessage()}</p>{view.state==='enabled'?<button className="btn" type="button" onClick={start}>{copy.newEdit}</button>:null}</>:null}
  {(phase==='idle'||phase==='loading')&&view.state==='enabled'?<button className="btn" type="button" disabled={phase==='loading'} onClick={start}>{copy.edit}</button>:null}
  {phase==='idle'&&['busy','unavailable','recovery_only'].includes(view.state)?<p role="status">{copy.unavailable}</p>:null}
  {['done','storage','unknown'].includes(phase)||view.state==='busy'||view.state==='unavailable'||view.state==='recovery_only'?<button className="btn" type="button" onClick={()=>window.location.reload()}>{copy.refresh}</button>:null}
 </section></>;
}

/** MGT-177-AC9. Native modal focus containment, like the room invite dialog. */
export function TenantContactDialog(props: Props) {
  const {locale,view}=props;
  const {copy,phase,setPhase,result,setResult,name,setName,email,setEmail,phone,setPhone,
    invalidPhone,setInvalidPhone,scroll,inviteArea,start,save,recordedMessage,recovery,recoveryNotice}=useDirectoryEdit(props,true);
  const t=makeT(locale);
  const trigger=useRef<HTMLButtonElement>(null);
  const dialog=useRef<HTMLDialogElement>(null);
  const notice=useRef<HTMLParagraphElement>(null);
  const enabled=view.state==="enabled";
  const pending=phase==="pending";
  const withdrawn=(enabled || view.state==="notice") && view.withdrawn;
  useEffect(()=>{
    const modal=dialog.current;
    if (!modal) return;
    if (phase==="editing" && !modal.open) modal.showModal();
    if (phase!=="editing" && phase!=="pending" && modal.open) {
      modal.close();
      if (phase==="unknown") recoveryNotice.current?.focus();
      else trigger.current?.focus();
    }
  },[phase,enabled,recoveryNotice]);

  useEffect(()=>{
    if (phase==="done" && scroll) {
      notice.current?.focus({preventScroll:true});
      notice.current?.scrollIntoView({block:"center"});
    }
  },[phase,scroll]);
  const outcome=result?.status==="recorded"?result.outcome:null;
  const duplicate=outcome==="rejected_email_exists";
  const stale=result?.status==="joined" || outcome==="rejected_conflict";
  const message=result?.status==="joined" ? renewalV3Copy(locale).stale
    : result?.status==="unavailable" ? errorText(t,"errors.forbidden")
    : result?.status==="signing_open" ? errorText(t,result.error)
    : outcome && !duplicate ? recordedMessage() : null;
  function cancel(){
    if (pending) return;
    if (result?.status==="joined") window.location.reload();
    else setPhase("idle");
  }
  return <>
    {enabled && <>
      <span className="v3-invite-inline">
        <button type="button" ref={trigger} className="v3-invite-text" aria-haspopup="dialog"
          disabled={phase!=="idle" && phase!=="done"} onClick={start}>{copy.title}</button>
      </span>
      <dialog ref={dialog} className="v3-invite-dialog" aria-labelledby="tenant-edit-title"
        onCancel={event=>{event.preventDefault();cancel();}}>
        <h2 id="tenant-edit-title">{copy.title}</h2>
        {(view.isOwner || view.isVendor) && <p>{copy.shared}</p>}
        <form onSubmit={save} aria-busy={pending}>
          {phase==="editing" && message && <p role="alert">{message}</p>}
          <div className="fg">
            <label className="f" htmlFor="tenant-edit-name">{t("i_name")}</label>
            <input className="inp" id="tenant-edit-name" name="name" required maxLength={120} autoComplete="off"
              value={name} disabled={pending} onChange={event=>setName(event.target.value)}/>
          </div>
          <div className={invalidPhone?"fg err":"fg"}>
            <label className="f" htmlFor="tenant-edit-phone">{t("s_522cf12")}</label>
            <input className="inp" id="tenant-edit-phone" name="phone" type="tel" maxLength={32} autoComplete="off"
              aria-invalid={invalidPhone || undefined} aria-describedby={invalidPhone?"tenant-phone-error":undefined}
              value={phone} disabled={pending} onChange={event=>{setPhone(event.target.value);setInvalidPhone(false);}}/>
            {invalidPhone && <p id="tenant-phone-error" role="alert">{t("i_phone")}</p>}
            <ContactWarning field="phone" saved={view.phone} value={phone} open={view.open}/>
          </div>
          <div className={duplicate?"fg err":"fg"}>
            <label className="f" htmlFor="tenant-edit-email">{tenantOneCopy(locale).email}</label>
            <input className="inp" id="tenant-edit-email" name="email" type="email" maxLength={254} autoComplete="off"
              aria-invalid={duplicate || undefined} aria-describedby={duplicate?"tenant-email-error":undefined}
              value={email} disabled={pending} onChange={event=>{setEmail(event.target.value);if(duplicate)setResult(null);}}/>
            {duplicate && <p id="tenant-email-error" role="alert">{copy.emailExists}</p>}
            <ContactWarning field="email" saved={view.email} value={email} open={view.open}/>
          </div>
          {pending && <p role="status">{copy.working}</p>}
          <div className="v3-invite-dialog-actions">
            {stale ? <button type="button" className="btn pri" onClick={()=>window.location.reload()}>{copy.refresh}</button>
              : <button type="submit" className="btn pri" disabled={pending}>{copy.save}</button>}
            <button type="button" className="btn" disabled={pending} onClick={cancel}>{copy.cancel}</button>
          </div>
        </form>
      </dialog>
    </>}
    {recovery}
    {(phase==="storage" || phase==="unknown") && <button className="btn" type="button" onClick={()=>window.location.reload()}>{copy.refresh}</button>}
    {phase==="done" && !(withdrawn && outcome==="changed") && <p role="status" tabIndex={-1} ref={notice}>{recordedMessage()}</p>}
    {inviteArea}
  </>;
}
