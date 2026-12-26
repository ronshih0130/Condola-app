"use client";
import {useEffect,useRef,useState} from 'react';
import {R3MO_COPY as c} from '../../../i18n/lanes/brand-v3-r3mo';
import {parseR3moAmount} from '../../../lib/r3mo-amount';
import {message,refundInAll,type R3moView} from '../../../lib/r3mo-ui';
import {topupMoney,validTopupDate} from '../../../lib/deposit-topup';
import {evidenceProblem,r3moPost,uploadR3moFile} from '../../../lib/r3mo-files';
import {settleAttempt,DefinitiveReplyError} from '../../../lib/r3mo-attempt';
import type {R3moCommand} from '../../../server/b011-r3mo';
type Refund=Extract<R3moCommand,{action:'refund'}>;
export function refundError(remaining:string,currency:string,unit:number){return c.overRefund.replace('NT${c}',topupMoney(remaining,currency,unit));}
/** 記錄已退: what was typed, the proof and the request. The panels of 3.0 and 4.0 draw from it. */
export function useRefund({leaseId,view,saved,first=''}:{leaseId:string;view:R3moView;saved:(toast:string)=>Promise<void>;/** What stands in 金額 at first. */first?:string}){
 const unit=Number(view.minorUnit),currency=String(view.currency),money=(n:string)=>topupMoney(n,currency,unit);
 const [amount,setAmount]=useState(first),[date,setDate]=useState(()=>{const now=new Date();return `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;}),[method,setMethod]=useState<'bank_transfer'|'cash'|'other'>('bank_transfer');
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
 const due=refundInAll(view.totals);
 return {currency,money,amount,setAmount,date,setDate,method,setMethod,file,proof,uploading,busy,error,fileError,picker,uploadId,attempt,upload,submit,due};
}
