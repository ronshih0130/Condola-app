"use client";
import React,{useEffect,useRef,useState} from 'react';
import {R3MO_COPY as c} from '../../../i18n/lanes/brand-v3-r3mo';
import {ImplicitSubmitSink,blockImplicitEnter} from '../../form-enter';
import {parseR3moAmount} from '../../../lib/r3mo-amount';
import {message,type R3moView} from '../../../lib/r3mo-ui';
import {topupMoney,validTopupDate} from '../../../lib/deposit-topup';
import {evidenceProblem,r3moPost,uploadR3moFile} from '../../../lib/r3mo-files';
import {settleAttempt,DefinitiveReplyError} from '../../../lib/r3mo-attempt';
import type {R3moCommand} from '../../../server/b011-r3mo';
type Refund=Extract<R3moCommand,{action:'refund'}>;
export function refundError(remaining:string,currency:string,unit:number){return c.overRefund.replace('NT${c}',topupMoney(remaining,currency,unit));}
export function RefundSheet({leaseId,view,context,close,saved}:{leaseId:string;view:R3moView;context:string;close:()=>void;saved:(toast:string)=>Promise<void>}){
 const unit=Number(view.minorUnit),currency=String(view.currency),money=(n:string)=>topupMoney(n,currency,unit);
 const [amount,setAmount]=useState(''),[date,setDate]=useState(()=>{const now=new Date();return `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;}),[method,setMethod]=useState<'bank_transfer'|'cash'|'other'>('bank_transfer');
 const [file,setFile]=useState<File|null>(null),[proof,setProof]=useState<string|null>(null),[uploading,setUploading]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[fileError,setFileError]=useState('');
 const picker=useRef<HTMLInputElement>(null),active=useRef<AbortController|null>(null),uploadId=useRef(''),lock=useRef(false),attempt=useRef<Refund|null>(null);
 useEffect(()=>()=>active.current?.abort(),[]);
 async function upload(chosen:File){const problem=evidenceProblem(chosen);if(problem){setFileError(problem);return;}setFile(chosen);setProof(null);setUploading(true);setFileError('');const controller=new AbortController();active.current=controller;
  try{uploadId.current ||= crypto.randomUUID();setProof(await uploadR3moFile(chosen,{leaseId,settlementId:view.settlementId},uploadId.current,controller.signal));}catch(e){if(e instanceof DefinitiveReplyError)uploadId.current='';if(!controller.signal.aborted)setFileError(c.saveFailed);}finally{setUploading(false);}}
 async function submit(){if(lock.current||uploading||file&&!proof)return;const parsed=parseR3moAmount(amount,unit);if(!parsed.ok){setError(parsed.message?message(parsed.message):c.saveFailed);return;}
  if(!validTopupDate(date)){setError(c.invalidFields);return;}
  const remaining=view.totals.remainingRefundMinor??'0';if(!attempt.current&&BigInt(parsed.amountMinor)>BigInt(remaining)){setError(refundError(remaining,currency,unit));return;}
  lock.current=true;setBusy(true);setError('');
  const form={leaseId,settlementId:view.settlementId,requestId:crypto.randomUUID(),amountMinor:parsed.amountMinor,paidOn:date,method,proofIntentId:proof};
  try{const {command,result}=await settleAttempt(attempt,():Refund=>({action:'refund',form}),async command=>{try{return await r3moPost(command);}catch{return await r3moPost(command);}});
   const changed=command.form.amountMinor!==form.amountMinor||command.form.paidOn!==form.paidOn||command.form.method!==form.method||command.form.proofIntentId!==proof;
   if(!result.ok){if(result.reason==='over_refund'){setError(refundError(result.remainingRefundMinor??remaining,currency,unit));}else setError(c.saveFailed);return;}
   await saved(changed?c.duplicate:c.refundSaved);
  }catch{setError(c.saveFailed);}finally{setBusy(false);lock.current=false;}
 }
 const due=BigInt(view.totals.depositMinor??'0')-BigInt(view.totals.totalMinor??'0');
 return <div className="r3mo-scrim"><form role="dialog" aria-modal="true" aria-label={c.refund} className="r3mo-card r3mo-dialog r3mo-refund" onSubmit={e=>e.preventDefault()} onKeyDownCapture={blockImplicitEnter}><ImplicitSubmitSink/><h2>{c.refund}</h2><p className="r3mo-muted">{context}</p><p>{c.refundPosition.replace('{a}',money((due>0?due:BigInt(0)).toString())).replace('{b}',money(view.totals.refundedMinor))}</p>
 <label>{c.amount}（{currency==='TWD'?'NT$':currency}） <small>{c.required}</small><input inputMode="decimal" disabled={busy} value={amount} onChange={e=>setAmount(e.target.value)}/></label>{error&&<p role="alert">{error}</p>}
 <label>{c.date} <small>{c.required}</small><input type="date" disabled={busy} value={date} onChange={e=>setDate(e.target.value)}/></label>
 <fieldset disabled={busy}><legend>{c.method} <small>{c.required}</small></legend>{(['bank_transfer','cash','other'] as const).map((m,i)=><label key={m}><input type="radio" name="refund-method" checked={method===m} onChange={()=>setMethod(m)}/>{[c.transfer,c.cash,c.other][i]}</label>)}</fieldset>
 <div>{c.proof}<input hidden ref={picker} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" aria-label={c.proof} onChange={e=>{const f=e.currentTarget.files?.[0];e.currentTarget.value='';if(f){uploadId.current='';void upload(f);}}}/>{file&&<p>{file.name} {uploading&&<span role="status">{c.uploadingFile}</span>}</p>}<button type="button" disabled={busy||uploading} onClick={()=>picker.current?.click()}>{c.upload}</button>{fileError&&<p role="alert">{fileError}</p>}{file&&!proof&&!uploading&&<button type="button" disabled={busy} onClick={()=>void upload(file)}>{c.retry}</button>}</div>
 <div className="r3mo-actions"><button type="button" disabled={busy||!!attempt.current} onClick={close}>{c.cancel}</button><button type="button" className="r3mo-primary" disabled={busy||uploading||!!file&&!proof} onClick={()=>void submit()}>{c.refund}</button></div></form></div>;
}
