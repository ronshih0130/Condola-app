"use client";
import React from 'react';
import { R3MO_COPY as c } from '../../../i18n/lanes/brand-v3-r3mo';
import { ImplicitSubmitSink, blockImplicitEnter } from '../../form-enter';
import { removedInLaterVersion, type EditableLine, type R3moRead } from '../../../lib/r3mo-ui';
import { topupMoney } from '../../../lib/deposit-topup';
import { EvidenceField } from './evidence';
import { ManagerStatusTag } from '../m/status-tag';
import { brandV3TopupCopy } from '../../../i18n/lanes/brand-v3-topup';
import { RefundSheet } from './refund';
import { displaySampleName } from '../../../sample-name';
import { SettleCorrection } from '../m/expenses/correct-form';
import { HolderQuestion, PartQuestion } from './owner-report';
import { countLines, openRentText } from '../../../i18n/lanes/brand-v3-settled-staff';
import { partProblem, typedByHand } from '../../../lib/owner-report-part';
import { billWords, ownerWords, collectWords, billTitle, billProblem, type ElectricityRow, useSettlement } from './use-settlement';
export { dispatchFailedAttempt } from './use-settlement';

/** MGT-236-AC12: given to those who may record that the owner paid back what is still open. */
export type CollectRent={today:string;action:React.ComponentProps<typeof SettleCorrection>['action']};
export function SettlementEditor({leaseId,address,tenant,owner,initial,collect}:{leaseId:string;address:string;tenant:string;owner:string|null;initial:R3moRead;collect?:CollectRent}) {
  const {view,lines,start,begun,setBegun,loading,noPermission,error,busy,saveFailed,conflict,fields,confirm,setConfirm,toast,setToast,uploadsPending,uploadBlocked,refund,setRefund,commandEpoch,retainedEdits,setCheckedAbove,notReceived,setNotReceived,askDeposit,setAskDeposit,askReplaced,notReceivedBox,askOwner,ownerUnread,refresh,currency,amount,draftActive,editable,minorOf,above,aboveKey,checked,wholeOf,electricity,replaced,deposit,unrecorded,total,net,ownerReport,holder,askParts,countsShown,paid,back,unavailable,toDeposit,change,chooseHolder,addElectricity,addBill,removeLine,run,latest,evidenceBegin,openRentAgain,evidenceFinish,evidenceAttach,evidenceLink,correction,retryFailed,addByHand,addLine,askSend,wholeAmount,aboveText,shortDate,reasonOf,replacedText,periodText,byHandText,record,toEntries}=useSettlement({leaseId,initial});
  const correctLink=(p:ElectricityRow)=>reasonOf(p)==='correct'&&<a className="r3mo-text" href={`/m/rent/utilities?run=${p.runId}`} onClick={e=>void toDeposit(e)}>{c.electricityCorrectLink}</a>;
  function electricityHint(l:EditableLine){
    const taken=replaced.find(r=>r.line.clientId===l.clientId);if(taken)return <><p role="status">{replacedText(taken)}</p>{taken.row&&taken.kind==='changed'&&correctLink(taken.row)}</>;
    const p=wholeOf(l.registrationId);if(!p)return null;
    const typed=minorOf(l.amount), rest=typed!==null&&BigInt(typed)>BigInt(0)?BigInt(p.amountMinor)-BigInt(typed):BigInt(0);
    return <>{p.byHand&&<p className="r3mo-muted">{(p.ownShare?c.electricityOwnPart:c.electricityOnlyPart).replace('{金額}',wholeAmount(l.registrationId))}</p>}{above.some(a=>a.clientId===l.clientId)&&<p role="status">{aboveText(l.registrationId)}</p>}{rest>BigInt(0)&&<p role="status">{c.electricityRest.replace('{金額}',amount(String(rest)))}</p>}</>;
  }
  function billHint(l:EditableLine){
    const problem=l.invoiceId?view?.unpaidBills?.find(bill=>bill.invoiceId===l.invoiceId)?.problem:undefined;
    return problem?<p role="alert" data-testid="r3mo-bill-problem">{billProblem(problem)}</p>:null;
  }
  /** MGT-236-AC3: every deduction typed by hand, as soon as deductions can count for the owner. */
  const partQuestion=(l:EditableLine)=>askParts&&typedByHand(l)&&<PartQuestion value={l.ownerPart} openBill={ownerReport!.openBill===true} openRent={ownerReport!.openRent===true}
    problem={askOwner?partProblem(l,ownerReport!):null} disabled={busy||confirm||uploadsPending} onChange={value=>change(l.clientId,'ownerPart',value)}/>;
  /** MGT-236-AC8, staff only. */
  const countHint=(lineId?:string)=>{
    const at=countsShown?ownerReport!.counts.find(x=>x.lineId===lineId):undefined;
    return at&&countLines(at,at.waitingMinor==='0'?null:amount(at.waitingMinor),'zh-TW').map(text=><p className="r3mo-muted r3mo-counts" key={text}>{text}</p>);
  };
  const row=(label:string,value:string)=><p className="r3mo-kv"><span>{label}</span><b>{value}</b></p>;
  return <main className="r3mo"><div className="r3mo-crumb"><a href={`/m/leases/${leaseId}`}>{c.lease}</a> › {address}</div><h1>{c.title}・{tenant}</h1><p className="r3mo-muted">{c.owner}：{owner??'—'}</p>
    {start&&!begun&&!loading&&!error?<div className="r3mo-card r3mo-start" data-testid="r3mo-start"><p>{c.noNotice}</p>{start.canStart&&<button type="button" className="r3mo-primary" onClick={()=>setBegun(true)}>{c.start}</button>}{start.canStart&&start.recordNotice&&<a className="r3mo-text" href={`/m/handover/${leaseId}`}>{c.recordNotice}</a>}</div>:loading?<div className="r3mo-skeleton" aria-busy="true"><span/><span/><span/></div>:noPermission?<div className="r3mo-card" role="alert">{c.noPermission}</div>:unavailable?<div className="r3mo-card" role="alert">{c.readFailed} <button type="button" onClick={()=>void refresh()}>{c.retry}</button></div>:<>
    {conflict&&<div className="r3mo-banner" role="alert">{conflict}<button type="button" disabled={busy} onClick={()=>void latest()}>{c.latest}</button></div>}
    {editable&&!!view?.sentVersion&&<div className="r3mo-banner" role="status">{c.correcting.replaceAll('{N}',String(view.sentVersion)).replace('{N+1}',String(Number(view.sentVersion)+1))}<button type="button" disabled={busy||uploadsPending} onClick={()=>void correction('cancel_correction')}>{c.cancelCorrection}</button></div>}
    {!!ownerReport?.open.length&&<section className="r3mo-card r3mo-electricity" data-testid="r3mo-open-rent">{ownerReport.open.map(row=>{const net=topupMoney(row.netMinor,row.currency,row.minorUnit),name=displaySampleName(row.owner);
      return <div key={row.ownerId}><p>{openRentText({property:displaySampleName(row.property),owner:name,fee:row.rentMinor!==row.netMinor,rent:topupMoney(row.rentMinor,row.currency,row.minorUnit),net,collect:!!collect},'zh-TW')}</p>
        {collect&&<SettleCorrection copy={collectWords} cancel={c.cancel} button={collectWords.recordCollect} ask={collectWords.askCollect.replace('{owner}',()=>name).replace('{amount}',()=>net)} amount={row.netMinor}
          fields={{settlementId:row.settlementId,ownerId:row.ownerId}} today={collect.today} action={collect.action} onDone={()=>void openRentAgain()}/>}</div>;})}</section>}
    {!!ownerReport?.collected?.length&&<section className="r3mo-card r3mo-electricity" data-testid="r3mo-collected">{ownerReport.collected.map((row,n)=><p className="r3mo-muted" key={n}>{collectWords.collected
      .replace(/\{(amount|date|name|note)\}/g,(_,key:'amount'|'date'|'name'|'note')=>({amount:topupMoney(row.netMinor,row.currency,row.minorUnit),date:shortDate(row.on),name:row.by,note:row.note})[key])}</p>)}</section>}
    {!!view?.unpaidBills?.length&&<section className="r3mo-card r3mo-electricity" data-testid="r3mo-bills"><h2>{c.unpaidBills}</h2>
      {view.unpaidBills.map(bill=><div className="r3mo-electricity-row" key={bill.invoiceId} data-state={bill.state}><div><b>{billTitle(bill)}</b>
        <div className="r3mo-muted">{amount(bill.amountMinor)} {bill.owed&&<ManagerStatusTag status={billWords.leaseEnded}>{billWords.leaseEnded}</ManagerStatusTag>}</div></div>
        {bill.state==='open'?editable&&<button className="r3mo-text" type="button" aria-label={`${c.electricityAdd} ${billTitle(bill)}`} disabled={busy||confirm||uploadsPending||!!conflict} onClick={()=>void addBill(bill.invoiceId)}>{c.electricityAdd}</button>
         :bill.state==='added'?<span className="r3mo-muted">{c.electricityAdded}</span>:bill.state==='settled'?<span>{c.electricityDeducted}</span>:null}</div>)}
      {view.canEditTerms&&view.unpaidBills.some(bill=>bill.state==='sent_locked')&&<p className="r3mo-muted">{c.electricitySentLocked}</p>}
    </section>}
    {!!view?.postLeaseElectricity?.length&&<section className="r3mo-card r3mo-electricity"><h2>{c.postLeaseElectricity}</h2>
      {view.postLeaseElectricity.map((p,at)=>{const {place,period,details,open,rowUnit}=periodText(p,at);
        return <div className="r3mo-electricity-row" key={p.registrationId}><div><b>{period}</b><div className="r3mo-muted">{details} {open&&<ManagerStatusTag status={c.electricityUnbilled}>{c.electricityUnbilled}</ManagerStatusTag>}</div>
          {p.byHand&&<p className="r3mo-muted">{open?byHandText(p):c.electricityByHandAdded}</p>}
          {p.byHand&&open&&correctLink(p)}
          {p.unsignedNext&&<p className="r3mo-muted">{c.electricityOwnerUntilSigned.replace('{房間}',p.unsignedNext.space).replaceAll('{起租日}',shortDate(p.unsignedNext.start)).replace('{迄}',shortDate(p.unsignedNext.end))}</p>}</div>
          {place==='add'&&editable&&p.currency===currency?<button className="r3mo-text" type="button" disabled={busy||confirm||uploadsPending||!!conflict} onClick={()=>addByHand(p.registrationId,`${shortDate(p.periodStart)}–${shortDate(p.periodEnd)}`)}>{c.electricityAddByHand}</button>
           :p.byHand&&place==='locked'?view.canEditTerms&&p.currency===currency&&<span className="r3mo-muted">{c.electricitySentLocked}</span>
           :p.byHand&&p.state!=='deducted'?null:p.state==='unbilled'&&editable&&p.currency===currency?<button className="r3mo-text" type="button" disabled={busy||confirm||uploadsPending||!!conflict} onClick={()=>void addElectricity(p.registrationId)}>{c.electricityAdd}</button>
           :p.state==='added'?<span className="r3mo-muted">{c.electricityAdded}</span>:p.state==='deducted'?<span>{p.deductedMinor?c.electricityPart.replace('{金額}',topupMoney(p.deductedMinor,p.currency,rowUnit)):c.electricityDeducted}</span>:null}</div>;
      })}
      {electricity.unspecified&&<p>{c.electricityUnspecified}</p>}
      {view.canEditTerms&&view.postLeaseElectricity.some(p=>p.state==='sent_locked'&&!p.byHand&&p.currency===currency)&&<p className="r3mo-muted">{c.electricitySentLocked}</p>}
    </section>}
    {editable&&ownerReport?.ask&&<HolderQuestion value={holder} why={ownerReport.ask} problem={askOwner&&holder===null} disabled={busy||confirm||uploadsPending||!!conflict} onChange={chooseHolder}/>}
    <div className="r3mo-grid"><form className="r3mo-card" onSubmit={e=>e.preventDefault()} onKeyDownCapture={blockImplicitEnter}><ImplicitSubmitSink/>
      <h2>{c.deductions}</h2><p className="r3mo-muted">{c.guidance}</p>
      {editable?lines.map(l=><div key={l.clientId} className={`r3mo-line ${l.failed?'r3mo-failed':''}`}><div className="r3mo-fields">
        <label>{c.category} <small>{c.required}</small><input value={l.category} disabled={busy||confirm||uploadsPending} onChange={e=>change(l.clientId,'category',e.target.value)} aria-invalid={!!fields[l.clientId]?.category}/>{fields[l.clientId]?.category&&<span role="alert">{fields[l.clientId].category}</span>}</label>
        <label>{c.amount}（{currency==='TWD'?'NT$':currency}） <small>{c.required}</small><input inputMode="decimal" value={l.amount} disabled={busy||confirm||uploadsPending} onChange={e=>change(l.clientId,'amount',e.target.value)} aria-invalid={!!fields[l.clientId]?.amount}/>{fields[l.clientId]?.amount&&<span role="alert">{fields[l.clientId].amount}</span>}</label></div>{electricityHint(l)}{billHint(l)}{partQuestion(l)}{countHint(l.lineId)}{l.registrationId&&<div className="r3mo-fields">
        <label>{c.description}<input value={l.note??''} disabled={busy||confirm||uploadsPending} onChange={e=>change(l.clientId,'note',e.target.value)}/></label>
      </div>}<EvidenceField commandEpoch={commandEpoch} evidence={view?.lines.find(row=>row.lineId===l.lineId)?.evidence??[]} versionNo={Number(view?.draftVersion)} leaseId={leaseId} settlementId={view!.settlementId} lineId={l.lineId} canPick={view!.canPickHandover} editable disabled={busy||confirm||uploadsPending||!!conflict} begin={()=>evidenceBegin(l.clientId)} finish={evidenceFinish} attach={evidenceAttach} changeLink={(op,id,request)=>evidenceLink(l.lineId,op,id,request)}/>{l.failed&&<p role="alert">{c.lineFailed}</p>}<div className="r3mo-remove-item"><button className="r3mo-text" type="button" disabled={busy||confirm||uploadsPending||!!conflict} onClick={()=>void removeLine(l)}>{c.removeItem}</button></div></div>):view?.lines.map(l=><div key={l.lineId}><div className="r3mo-kv"><span>{l.category}</span><b>{amount(l.amountMinor)}</b></div>{countHint(l.lineId)}<EvidenceField commandEpoch={commandEpoch} evidence={l.evidence} versionNo={Number(view.draftVersion??view.sentVersion)} leaseId={leaseId} settlementId={view!.settlementId} lineId={l.lineId} canPick={false} editable={false} disabled begin={async()=>null} finish={()=>{}} attach={async()=>false}/></div>)}
      {view?.canEditTerms&&retainedEdits.map((l,i)=><div className="r3mo-line r3mo-failed" key={`${l.clientId}-${i}`}><p>{c.lineFailed}</p><label>{c.category}<input readOnly value={l.category}/></label><label>{c.amount}<input readOnly value={l.amount}/></label></div>)}
      {editable&&<button type="button" disabled={busy||confirm||uploadsPending} onClick={addLine}>{c.add}</button>}
      <h2>{c.settlement}</h2>
      {unrecorded&&<div className="r3mo-banner r3mo-unrecorded" data-testid="r3mo-unrecorded"><p>{c.unrecorded.replace('{金額}',amount(unrecorded))}</p><a className="r3mo-text" href={`/m/leases/${leaseId}/deposit`} onClick={e=>void toDeposit(e)}>{c.unrecordedLink}</a>
        {editable&&<label><input ref={notReceivedBox} type="checkbox" aria-describedby={askDeposit&&!notReceived?'r3mo-ask-deposit':undefined} checked={notReceived} disabled={busy||confirm} onChange={e=>{setNotReceived(e.target.checked);setAskDeposit(false);}}/>{c.unrecordedNone}</label>}{askDeposit&&!notReceived&&<p role="alert" id="r3mo-ask-deposit">{c.unrecordedAsk}</p>}</div>}
      {unrecorded&&!notReceived?null:deposit==='0'&&!paid&&(editable?lines.length:view?.lines.length)===0?<p>{c.empty}</p>:net!==null&&<>{row(c.deposit,amount(deposit!))}{row(c.total,`−${amount(total)}`)}{paid>0&&back>0?<>{row(c.toppedUp,amount(paid.toString()))}{row(c.refundDue,amount(back.toString()))}</>:row(net<0?c.topupDue:c.refundDue,amount((net<0?-net:net).toString()))}{(record||toEntries)&&<p><a className="r3mo-text" data-testid={record?'r3mo-record-topup':'r3mo-see-topups'} href={`/m/leases/${leaseId}/settlement`}>{brandV3TopupCopy('zh-TW')[record?'record':'seeEntries']}</a></p>}{back>0&&<p className="r3mo-muted">{view?.actualDeposit.state==='ready'?view.actualDeposit.keeper==='owner'?c.refundHint:view.actualDeposit.keeper==='company'?c.refundHintCompany:c.refundHintUnknown:c.refundHintUnknown}</p>}</>}
      {editable&&!!Object.keys(fields).length&&<p role="alert">{c.invalidFields}</p>}
      {view?.canEditTerms&&saveFailed&&<div className="r3mo-banner" role="alert">{c.saveFailed}<button type="button" disabled={busy||!!conflict} onClick={retryFailed}>{c.retry}</button></div>}
      {editable&&ownerUnread&&<div className="r3mo-banner" role="alert">{ownerWords.unread}<button type="button" disabled={busy||!!conflict} onClick={retryFailed}>{c.retry}</button></div>}
      {askParts&&ownerReport?.hasOwner===false&&lines.length>0&&<p role="status" data-testid="r3mo-no-owner">{ownerWords.noOwner}</p>}
      {askReplaced&&replaced.map(r=><p role="alert" key={r.line.clientId}>{replacedText(r)}</p>)}
      {editable&&uploadBlocked&&uploadsPending&&<p role="alert">{c.uploading}</p>}
      {editable&&<div className="r3mo-actions"><button className="r3mo-primary" type="button" disabled={busy||confirm} onClick={askSend}>{c.sendAction}</button><button type="button" disabled={busy||confirm||uploadsPending} onClick={()=>void run(false)}>{busy?c.saving:c.draft}</button></div>}
      {!draftActive&&!!view?.sentVersion&&<>{view.canEditTerms&&<button type="button" disabled={busy} onClick={()=>void correction('begin_correction')}>{c.correct}</button>}<p>{c.refundPosition.replace('{a}',amount((back>0?back:BigInt(0)).toString())).replace('{b}',amount(view.totals.refundedMinor))}</p><button type="button" disabled={busy} onClick={()=>setRefund(true)}>{c.refund}</button></>}
      {toast&&<p role="status">{toast}{toast===c.sent&&<><br/>{c.sentTell}</>}</p>}
    </form><aside className="r3mo-card"><h2>{c.sharedVersion}</h2>{row(c.tenant,tenant)}{row(c.owner,owner??'—')}{row(c.version,view?.sentVersion?String(view.sentVersion):c.unpublished)}<p className="r3mo-muted">{c.sharedHint}</p>{view&&view.versions.length>0&&<><h2>{c.history}</h2>{[...view.versions].reverse().map(version=><section key={version.versionNo}><h3>{c.version} {version.versionNo}</h3>{version.lines.map(line=>{const removed=removedInLaterVersion(view,version.versionNo,line.lineId);return <div className="r3mo-kv" key={line.lineId}><span>{removed?<><s>{line.category}</s> <ManagerStatusTag status={c.deleted}>{c.deleted}</ManagerStatusTag></>:line.category}</span>{removed?<s>{amount(line.amountMinor)}</s>:<b>{amount(line.amountMinor)}</b>}</div>;})}</section>)}</>}</aside></div>
    {refund&&view&&<RefundSheet leaseId={leaseId} view={view} context={`${address}・${tenant}`} close={()=>setRefund(false)} saved={async text=>{setRefund(false);setToast(text);await refresh();}}/>}
    {editable&&confirm&&<div className="r3mo-scrim"><section role="dialog" aria-modal="true" aria-labelledby="r3mo-confirm" className="r3mo-card r3mo-dialog"><h2 id="r3mo-confirm">{c.sendTitle}</h2><p className="r3mo-muted">{address}・{tenant}</p>{unrecorded&&<p>{c.unrecordedSend.replace('{零}',amount('0'))}</p>}<p>{c.sendBody}</p>{above.length>0&&<div className="r3mo-banner r3mo-unrecorded">{above.map(l=><p key={l.clientId}>{aboveText(l.registrationId)}</p>)}<label><input type="checkbox" checked={checked} onChange={e=>setCheckedAbove(e.target.checked?aboveKey:'')}/>{c.electricityChecked}</label></div>}<div className="r3mo-actions"><button type="button" onClick={()=>setConfirm(false)}>{c.cancel}</button><button className="r3mo-primary" type="button" disabled={above.length>0&&!checked} onClick={()=>void run(true)}>{c.send}</button></div></section></div>}
    </>}
  </main>;
}
