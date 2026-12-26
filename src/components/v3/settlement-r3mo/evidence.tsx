"use client";
import React from 'react';
import {R3MO_COPY as c} from '../../../i18n/lanes/brand-v3-r3mo';
import {R3MO_ENDPOINT} from '../../../lib/r3mo-files';
import {type EvidenceTarget,type Attach,useEvidence} from './use-evidence';
export {type EvidenceTarget} from './use-evidence';
export function EvidenceField({evidence,versionNo,leaseId,settlementId,lineId,canPick,editable,disabled,begin,finish,attach,changeLink,commandEpoch=0}: {
 commandEpoch?:number;
 evidence:Record<string,unknown>[];versionNo:number;leaseId:string;settlementId:string;lineId?:string;canPick:boolean;editable:boolean;disabled:boolean;
 changeLink?:(op:'detach_evidence'|'restore_evidence',evidenceId:string,requestId:string)=>Promise<boolean>;
 begin:()=>Promise<EvidenceTarget|null>;finish:()=>void;attach:(command:Attach)=>Promise<boolean>;
}){
 const {removed,change,picker,error,pending,file,preview,photos,setPhotos,selected,setSelected,upload,openPicker,addPhotos}=useEvidence({evidence,begin,finish,attach,changeLink,commandEpoch});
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
