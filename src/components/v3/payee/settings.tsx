"use client";
import React, {useState,useRef,useId} from "react";
import {useRouter} from "next/navigation";
import {PayeeAccountFields} from "../../payee-account-fields";
import {CustodianStyles} from "../m/custodian/loading";
import {brandV3CustodianCopy} from "../../../i18n/lanes/brand-v3-custodian";
import type {Locale} from "../../../i18n";
import type {M176Account,M176StaffView,M176PortalView,PayeeMode,M176Answer} from "../../../server/mgt176-payee";
import {payeeSuffix} from "../../../server/payee-rules";

import {payeeReplaced,payeeTitle,payeeToChoose} from "../../../server/mgt176-copy";
import {plt77} from "../../../i18n/lanes/brand-v3-plt77";
const company="匯到公司帳戶", owner="直接匯給屋主", choiceLabel="匯到哪個帳戶";
const bank=(a:M176Account|null|undefined)=>a ? [a.bank_name??"",a.bank_code ? `（${a.bank_code}）` : ""].join("") : "—";
const suffix=(a:M176Account)=>payeeSuffix(a.account_last5) ?? "—";
const masked=(a:M176Account|null|undefined)=>a ? `${bank(a)}・末碼 ${suffix(a)}` : "—";

async function post(input:object):Promise<M176Answer> {
  try {
    const r=await fetch("/api/mgt176-payee",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)});
    return await r.json();
  } catch {return {status:"unavailable"};}
}
type AddProps={owners:{id:string;name:string}[];country:string;locale:Locale;onAdd:(a:M176Account)=>void;onCancel:()=>void};
function AddAccount({owners,country,locale,onAdd,onCancel}:AddProps) {
  const c=brandV3CustodianCopy(locale);
  const [busy,setBusy]=useState(false),[failed,setFailed]=useState(false);
  return <form className="v3-custodian" onSubmit={async e=>{
    e.preventDefault();setBusy(true);setFailed(false);
    const form=Object.fromEntries(new FormData(e.currentTarget));
    const result=await post({...form,op:"add",kind:"owner",target:owners.length===1?owners[0].id:form.target});
    setBusy(false);
    if(result.status==="ok" && result.account) onAdd(result.account as M176Account);
    else setFailed(true);
  }}>
    <h3>新增帳戶</h3>
    {owners.length>1&&<label className="fg">屋主<select name="target" required>{owners.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
    <PayeeAccountFields locale={locale} country={country}/>
    {failed&&<p role="alert">{c.failed}</p>}
    <div className="v3-custodian-actions"><button type="button" className="btn" disabled={busy} onClick={onCancel}>{c.cancel}</button><button className="btn pri" disabled={busy}>儲存</button></div>
  </form>;
}
export function AccountChoices({accounts,selected,onSelect,disabled=false}:{accounts:M176Account[];selected:string|null;onSelect:(id:string)=>void;disabled?:boolean}) {
  const group=useId();
  return <fieldset className="v3-custodian-choices" disabled={disabled}><legend>{choiceLabel}</legend>
    {accounts.map(a=><label className="v3-custodian-choice" data-selected={a.id===selected} key={a.id}><input type="radio" name={group} checked={a.id===selected} onChange={()=>onSelect(a.id)}/><span><strong>{a.ownerName ?? a.holder_name}・{bank(a)}</strong><br/><small>帳號末碼 {suffix(a)}</small></span></label>)}
  </fieldset>;
}
export function StaffPayeeSettings({view,kind,target,locale}:{view:M176StaffView;kind:"owner"|"property";target:string;locale:Locale}) {
  const router=useRouter(), c=brandV3CustodianCopy(locale);
  const dialog=useRef<HTMLDialogElement>(null),titleId=useId();
  const again=payeeToChoose(view);
  const initialMode:PayeeMode=view.mode==="inherit"&&(view.coowned||again) ? "owner":view.mode;
  const [mode,setMode]=useState<PayeeMode>(initialMode),[accountId,setAccount]=useState(view.accountId);
  const [accounts,setAccounts]=useState(view.accounts),[add,setAdd]=useState(false),[confirm,setConfirm]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const next=mode==="owner"?accounts.find(a=>a.id===accountId):mode==="inherit"?view.inherited:view.company;
  const chosen=!!next;
  const needsConfirmation=!!(view.previous?.owner_contact_id || next?.owner_contact_id);
  async function save(confirmed:boolean) {
    setBusy(true);setError("");
    const r=await post({op:"save",kind,target,mode,accountId:mode==="owner"?accountId:null,version:view.version,previousAccountId:payeeReplaced(view),confirmed});
    setBusy(false);setConfirm(false);dialog.current?.close();
    if(r.status==="ok") {router.refresh();}
    else setError(r.status==="conflict"?c.conflict:c.failed);
  }
  return <><CustodianStyles/><section className="card v3-custodian" data-testid="m176-staff">
    <div className="v3-custodian-row"><h2>{payeeTitle}</h2>{kind==="property"&&<button type="button" role="switch" aria-label={payeeTitle} aria-checked={mode!=="inherit"} disabled={view.coowned||again||!view.canEdit||busy} className="btn v3-custodian-switch" onClick={()=>{
      setMode(mode==="inherit"?(view.resolvedMode==="owner"?"owner":"company"):"inherit");
    }}>{mode==="inherit"?c.follow:c.override}</button>}</div>
    {again&&<p role="status" data-testid="m176-again">{plt77.payee}</p>}
    {kind==="property"&&<p>{view.coowned?"屋主設定：共有物件需在此設定":("屋主設定："+(view.inherited?.owner_contact_id?owner:company))}</p>}
    {kind==="property"&&mode==="inherit"&&view.previous&&<p>{masked(view.previous)}</p>}
    {(kind==="owner"||mode!=="inherit")&&<fieldset className="v3-custodian-choices" disabled={!view.canEdit||busy}>
      {(["company","owner"] as const).map(m=><label className="v3-custodian-choice" data-selected={mode===m} key={m}><input type="radio" name="mode" checked={mode===m} onChange={()=>{setMode(m);}}/>{m==="company"?company:owner}</label>)}
    </fieldset>}
    {mode==="owner"&&(accounts.length?<AccountChoices accounts={accounts} selected={accountId} onSelect={id=>{setAccount(id);}} disabled={!view.canEdit||busy}/>:<><h3>{choiceLabel}</h3><p>{view.owners.map(o=>o.name).join("、")}尚未有匯款帳戶，請先新增。</p></>)}
    {mode==="owner"&&view.canEdit&&!add&&view.owners.length>0&&<button type="button" className="btn" onClick={()=>setAdd(true)}>新增帳戶</button>}
    {add&&<AddAccount owners={view.owners} locale={locale} country={view.country} onCancel={()=>setAdd(false)} onAdd={a=>{setAccounts(prev=>[...prev,a]);setAccount(a.id);setAdd(false);}}/>}
    {view.latest&&<p className="v3-custodian-note">{view.latest}</p>}
    {error&&<p role="alert">{error}</p>}
    {view.canEdit&&<div className="v3-custodian-actions"><button type="button" className="btn" onClick={()=>{setMode(initialMode);setAccount(view.accountId);setError("");}}>{c.cancel}</button><button type="button" className="btn pri" disabled={!chosen||busy||add||confirm||(mode===view.mode&&accountId===view.accountId&&!view.missing)} onClick={()=>{if(needsConfirmation){setConfirm(true);dialog.current?.showModal();}else void save(false);}}>儲存變更</button></div>}
    {view.canEdit&&<dialog ref={dialog} aria-modal="true" aria-labelledby={titleId} className="v3-custodian-dialog" onCancel={e=>{e.preventDefault();if(!busy){dialog.current?.close();setConfirm(false);}}}><h2 id={titleId}>修改屋主的匯款帳戶</h2><p>這是屋主自己的帳戶設定。修改會留下紀錄，並通知屋主。</p>
      <dl><dt>屋主</dt><dd>{view.owners.filter(o=>o.id===next?.owner_contact_id||o.id===view.previous?.owner_contact_id).map(o=>o.name).join("、")}</dd><dt>原本</dt><dd>{masked(view.previous)}</dd><dt>改成</dt><dd>{masked(next)}</dd></dl>
      <div className="v3-custodian-actions"><button type="button" className="btn" disabled={busy} onClick={()=>{dialog.current?.close();setConfirm(false);}}>{c.cancel}</button><button type="button" className="btn pri" disabled={busy} onClick={()=>void save(true)}>確認修改</button></div></dialog>}
  </section></>;
}
export function OwnerPayeePage({view,locale}:{view:M176PortalView;locale:Locale}) {
  const router=useRouter(),c=brandV3CustodianCopy(locale);
  const [editing,setEditing]=useState<string|null>(null),[account,setAccount]=useState<string|null>(null),[add,setAdd]=useState(false),
    [accounts,setAccounts]=useState(view.accounts),[busy,setBusy]=useState(false),[error,setError]=useState("");
  return <><CustodianStyles/><section className="card v3-custodian"><h2>租金匯到哪裡</h2>
    {view.rows.map(row=><div key={row.id} className="v3-custodian"><strong>{row.name}</strong><p>{masked(accounts.find(a=>a.id===row.accountId))}</p>
      {editing===row.id?<><AccountChoices accounts={accounts.filter(a=>!a.propertyId||a.propertyId===row.id)} selected={account} onSelect={setAccount} disabled={busy}/>
        <div className="v3-custodian-actions"><button type="button" className="btn" onClick={()=>setEditing(null)}>{c.cancel}</button><button type="button" className="btn pri" disabled={busy||!account||account===row.accountId} onClick={async()=>{
          setBusy(true);setError("");
          const result=await post({op:"save",kind:"property",target:row.id,mode:"owner",accountId:account,version:row.version});
          setBusy(false);
          if(result.status==="ok"){setEditing(null);router.refresh();}else setError(result.status==="conflict"?c.conflict:c.failed);
        }}>儲存變更</button></div></>:<button type="button" className="btn" onClick={()=>{setEditing(row.id);setAccount(row.accountId);setError("");}}>修改</button>}
    </div>)}
    {error&&<p role="alert">{error}</p>}
    </section><section className="card v3-custodian"><h2>我的帳戶</h2>{accounts.map(a=><p key={a.id}>{bank(a)}<br/><small>戶名 {a.holder_name}・末碼 {suffix(a)}</small></p>)}
      {add?<AddAccount owners={[{id:view.ownerId,name:""}]} country={view.country} locale={locale} onCancel={()=>setAdd(false)} onAdd={a=>{setAccounts(prev=>[...prev,a]);setAdd(false);}}/>:<button type="button" className="btn" onClick={()=>setAdd(true)}>新增帳戶</button>}</section>
    <section className="card v3-custodian"><h2>修改紀錄</h2>{view.logs.map((l,i)=><p key={i} className="v3-custodian-note">{l.line}</p>)}</section></>;
}
