"use client";
import React,{useEffect,useRef,useState} from 'react';
import {R3MO_COPY as c} from '../../../i18n/lanes/brand-v3-r3mo';
import {evidenceProblem,r3moPost,uploadR3moFile,R3MO_ENDPOINT,type HandoverPhoto} from '../../../lib/r3mo-files';
import {DefinitiveReplyError} from '../../../lib/r3mo-attempt';
import type {R3moCommand} from '../../../server/b011-r3mo';
export type EvidenceTarget={leaseId:string;settlementId:string;lineId:string;expectedRevision:string};
type Attach=Extract<R3moCommand,{action:'attach'}>;
export function EvidenceField({evidence,versionNo,leaseId,settlementId,lineId,canPick,editable,disabled,begin,finish,attach,changeLink,commandEpoch=0}: {
 commandEpoch?:number;
 evidence:Record<string,unknown>[];versionNo:number;leaseId:string;settlementId:string;lineId?:string;canPick:boolean;editable:boolean;disabled:boolean;
 changeLink?:(op:'detach_evidence'|'restore_evidence',evidenceId:string,requestId:string)=>Promise<boolean>;
 begin:()=>Promise<EvidenceTarget|null>;finish:()=>void;attach:(command:Attach)=>Promise<boolean>;
}){
 const [removed,setRemoved]=useState<string|null>(null);
 const linkAttempt=useRef<{op:'detach_evidence'|'restore_evidence';id:string;requestId:string}|null>(null);
 async function change(op:'detach_evidence'|'restore_evidence',id:string){
  if(!changeLink)return;setPending(true);setError('');
  try{if(linkAttempt.current?.op!==op||linkAttempt.current.id!==id)linkAttempt.current={op,id,requestId:crypto.randomUUID()};
   const changed=await changeLink(op,id,linkAttempt.current.requestId);
   linkAttempt.current=null;if(!changed)throw Error();
   setRemoved(op==='detach_evidence'?id:null);
  }catch(e){if(e instanceof DefinitiveReplyError)linkAttempt.current=null;setError(e instanceof DefinitiveReplyError?e.message:c.saveFailed);}finally{setPending(false);}
 }
 const picker=useRef<HTMLInputElement>(null),active=useRef<AbortController|null>(null);
 const [error,setError]=useState(''),[pending,setPending]=useState(false),[file,setFile]=useState<File|null>(null),[preview,setPreview]=useState('');
 const retry=useRef<{file:File;requestId:string;command?:Attach;intent?:string;target?:EvidenceTarget}|undefined>(undefined);
 const pickAttempts=useRef(new Map<string,Attach>());
 const [photos,setPhotos]=useState<HandoverPhoto[]|null>(null),[selected,setSelected]=useState<string[]>([]);
 useEffect(()=>()=>active.current?.abort(),[]);
 useEffect(()=>{
  linkAttempt.current=null;pickAttempts.current.clear();
  // Keep completed upload bytes, but never the command/revision rejected before latest-content recovery.
  const uploaded=retry.current;retry.current=uploaded?.intent?{file:uploaded.file,intent:uploaded.intent,requestId:crypto.randomUUID()}:undefined;
  setPhotos(null);setSelected([]);
 },[commandEpoch]);
 useEffect(()=>{if(!file)return;const url=URL.createObjectURL(file);setPreview(url);return()=>URL.revokeObjectURL(url);},[file]);
 async function upload(chosen:File){
  const problem=evidenceProblem(chosen,evidence.length);if(problem){setError(problem);return;}
  const controller=new AbortController();active.current=controller;setFile(chosen);setPending(true);setError('');
  try{
   const target=await begin();if(!target)return;
   const attempt=retry.current?.file===chosen?retry.current:{file:chosen,requestId:crypto.randomUUID()};retry.current=attempt;
   if(!attempt.command){const intent=attempt.intent??await uploadR3moFile(chosen,target,attempt.requestId,controller.signal);attempt.intent=intent;
    attempt.command={action:'attach',form:{...target,requestId:crypto.randomUUID(),evidenceId:crypto.randomUUID(),source:{kind:'settlement_upload',completedUploadId:intent}}};}
   if(!await attach(attempt.command)){retry.current=undefined;throw Error(c.saveFailed);}
   retry.current=undefined;setFile(null);
  }catch(e){if(e instanceof DefinitiveReplyError){if(retry.current?.intent)retry.current.command=undefined;else retry.current=undefined;}if(!controller.signal.aborted)setError(e instanceof Error&&e.message===c.uploadLimit?c.uploadLimit:c.saveFailed);}
  finally{setPending(false);finish();}
 }
 async function openPicker(){setPending(true);setError('');try{const target=await begin();if(!target)return;const r=await r3moPost({action:'picker',form:target});if(!r.ok||!r.items)throw Error();setPhotos(r.items.filter(p=>p.mime.startsWith('image/')));setSelected([]);}catch{setError(c.readFailed);}finally{setPending(false);finish();}}
 async function addPhotos(){if(evidence.length+selected.length>8){setError(c.uploadLimit);return;}setPending(true);setError('');try{
  const target=await begin();if(!target)return;
  for(const photo of photos??[]){if(!selected.includes(photo.attachmentId))continue;
   let command=pickAttempts.current.get(photo.attachmentId);
   if(!command){command={action:'attach',form:{...target,requestId:crypto.randomUUID(),evidenceId:crypto.randomUUID(),source:{kind:'handover_attachment',recordId:photo.recordId,versionId:photo.versionId,attachmentId:photo.attachmentId}}};pickAttempts.current.set(photo.attachmentId,command);}
   try{const attached=await attach(command);pickAttempts.current.delete(photo.attachmentId);if(!attached)throw Error();}
   catch(e){if(e instanceof DefinitiveReplyError)pickAttempts.current.delete(photo.attachmentId);throw e;}
   // Parent owns the current revision; it refreshes it after each attachment.
   setSelected(ids=>ids.filter(id=>id!==photo.attachmentId));
  }setPhotos(null);
 }catch(e){setError(e instanceof DefinitiveReplyError?e.message:c.saveFailed);}finally{setPending(false);finish();}}
 return <div className="r3mo-evidence"><span>{editable?c.evidenceField:c.evidence}</span><div className="r3mo-thumbnails">{evidence.map(e=>{
  const url=`${R3MO_ENDPOINT}?${new URLSearchParams({action:'evidence',leaseId,settlementId,lineId:lineId??'',versionNo:String(versionNo),evidenceId:String(e.evidenceId)})}`;
  return <div className="r3mo-thumbnail" key={String(e.evidenceId)}><a href={url} target="_blank" rel="noreferrer">{String(e.mime).startsWith('image/')?
   /* eslint-disable-next-line @next/next/no-img-element */
   <img src={url} alt={String(e.fileName)}/>:String(e.fileName)}</a>{editable&&changeLink&&(e.kind!=='handover_attachment'||canPick)&&<button type="button" aria-label={c.removeFile} disabled={disabled||pending} onClick={()=>void change('detach_evidence',String(e.evidenceId))}>×</button>}</div>;
 })}{file&&<div>{preview&&file.type.startsWith('image/')&&
  /* eslint-disable-next-line @next/next/no-img-element */
  <img src={preview} alt={file.name}/>}<span>{file.name}</span>{pending&&<span role="status">{c.uploadingFile}</span>}</div>}</div>
 {editable&&<><input hidden ref={picker} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" aria-label={c.upload} onChange={e=>{const chosen=e.currentTarget.files?.[0];e.currentTarget.value='';if(chosen)void upload(chosen);}}/><button type="button" disabled={disabled||pending} onClick={()=>picker.current?.click()}>{c.upload}</button>{canPick&&<button type="button" disabled={disabled||pending} onClick={()=>void openPicker()}>{c.pick}</button>}</>}
 {editable&&removed&&<div role="status" className="r3mo-toast">{c.removedFile}<button type="button" disabled={disabled||pending} onClick={()=>void change('restore_evidence',removed)}>{c.undo}</button></div>}
 {error&&<p role="alert">{error}</p>}{file&&!pending&&error&&<button type="button" disabled={disabled} onClick={()=>void upload(file)}>{c.retry}</button>}
 {photos&&<div className="r3mo-scrim"><section role="dialog" aria-modal="true" aria-label={c.pickTitle} className="r3mo-card r3mo-dialog"><h2>{c.pickTitle}</h2>{!photos.length&&<p>{c.pickEmpty}</p>}<div className="r3mo-photo-grid">{photos.map(p=><button type="button" key={p.attachmentId} disabled={pending} aria-pressed={selected.includes(p.attachmentId)} onClick={()=>setSelected(ids=>ids.includes(p.attachmentId)?ids.filter(id=>id!==p.attachmentId):[...ids,p.attachmentId])}>
 {/* eslint-disable-next-line @next/next/no-img-element */}
 <img src={`/api/handover/${leaseId}/${p.attachmentId}`} alt={p.fileName}/></button>)}</div>{error&&<p role="alert">{error}</p>}<div className="r3mo-actions"><button type="button" disabled={pending} onClick={()=>setPhotos(null)}>{c.cancel}</button><button type="button" className="r3mo-primary" disabled={pending||!selected.length} onClick={()=>void addPhotos()}>{c.pickAdd.replace('{n}',String(selected.length))}</button></div></section></div>}
 </div>;
}
