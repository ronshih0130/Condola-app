"use client";
import React from 'react';
import {R3MO_COPY as c} from '../../../i18n/lanes/brand-v3-r3mo';
import {ImplicitSubmitSink,blockImplicitEnter} from '../../form-enter';
import {type R3moView} from '../../../lib/r3mo-ui';
import {useRefund} from './use-refund';
export {refundError} from './use-refund';
export function RefundSheet({leaseId,view,context,close,saved}:{leaseId:string;view:R3moView;context:string;close:()=>void;saved:(toast:string)=>Promise<void>}){
 const {currency,money,amount,setAmount,date,setDate,method,setMethod,file,proof,uploading,busy,error,fileError,picker,uploadId,attempt,upload,submit,due}=useRefund({leaseId,view,saved});
 return <div className="r3mo-scrim"><form role="dialog" aria-modal="true" aria-label={c.refund} className="r3mo-card r3mo-dialog r3mo-refund" onSubmit={e=>e.preventDefault()} onKeyDownCapture={blockImplicitEnter}><ImplicitSubmitSink/><h2>{c.refund}</h2><p className="r3mo-muted">{context}</p><p>{c.refundPosition.replace('{a}',money((due>0?due:BigInt(0)).toString())).replace('{b}',money(view.totals.refundedMinor))}</p>
 <label>{c.amount}（{currency==='TWD'?'NT$':currency}） <small>{c.required}</small><input inputMode="decimal" disabled={busy} value={amount} onChange={e=>setAmount(e.target.value)}/></label>{error&&<p role="alert">{error}</p>}
 <label>{c.date} <small>{c.required}</small><input type="date" disabled={busy} value={date} onChange={e=>setDate(e.target.value)}/></label>
 <fieldset disabled={busy}><legend>{c.method} <small>{c.required}</small></legend>{(['bank_transfer','cash','other'] as const).map((m,i)=><label key={m}><input type="radio" name="refund-method" checked={method===m} onChange={()=>setMethod(m)}/>{[c.transfer,c.cash,c.other][i]}</label>)}</fieldset>
 <div>{c.proof}<input hidden ref={picker} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" aria-label={c.proof} onChange={e=>{const f=e.currentTarget.files?.[0];e.currentTarget.value='';if(f){uploadId.current='';void upload(f);}}}/>{file&&<p>{file.name} {uploading&&<span role="status">{c.uploadingFile}</span>}</p>}<button type="button" disabled={busy||uploading} onClick={()=>picker.current?.click()}>{c.upload}</button>{fileError&&<p role="alert">{fileError}</p>}{file&&!proof&&!uploading&&<button type="button" disabled={busy} onClick={()=>void upload(file)}>{c.retry}</button>}</div>
 <div className="r3mo-actions"><button type="button" disabled={busy||!!attempt.current} onClick={close}>{c.cancel}</button><button type="button" className="r3mo-primary" disabled={busy||uploading||!!file&&!proof} onClick={()=>void submit()}>{c.refund}</button></div></form></div>;
}
