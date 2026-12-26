"use client";
import React, { useRef, useState } from 'react';
import { R3MO_COPY as c } from '../../../i18n/lanes/brand-v3-r3mo';
import { refundInAll, editableLines, mergeLatest, validateLines, conflictBanner, type EditableLine, type R3moRead, type R3moView } from '../../../lib/r3mo-ui';
import { parseR3moAmount } from '../../../lib/r3mo-amount';
import { topupMoney } from '../../../lib/deposit-topup';
import { byHandReason, electricityPlaces, linesAboveRegistered, blockedLines } from '../../../lib/r3mo-electricity';
import { type EvidenceTarget } from './evidence';
import { leaseEndCopy } from '../../../i18n/lanes/b124-lease-end';
import { recordMoneyCopy } from '../../../i18n/lanes/brand-v3-record-money';
import type { UnpaidBill } from '../../../server/b011-r3mo-projection';
import { expenseCorrectStaffCopy } from '../../../i18n/lanes/brand-v3-expense-correct-staff';
import { settledStaffCopy } from '../../../i18n/lanes/brand-v3-settled-staff';
import { partProblem, partsAsked, typedByHand, type DepositHolder } from '../../../lib/owner-report-part';
import { settleAttempt, DefinitiveReplyError } from '../../../lib/r3mo-attempt';
import { r3moPost } from '../../../lib/r3mo-files';
import type { R3moCommand, R3moResult } from '../../../server/b011-r3mo';


type RemoveLineCommand = {action:'edit';form:Extract<Extract<R3moCommand,{action:'edit'}>['form'],{op:'remove_line'}>};
type AddElectricityCommand=Extract<R3moCommand,{action:'addElectricity'}>;
type AddBillCommand=Extract<R3moCommand,{action:'addBill'}>;
type FailedAttempt =
 | {kind:'addBill';invoiceId:string;command?:AddBillCommand}
 | {kind:'add';registrationId:string;command?:AddElectricityCommand}
 | {kind:'remove';lineId:string;command?:RemoveLineCommand}
 | {kind:'correction';op:'begin_correction'|'cancel_correction';command?:R3moCommand}
 | {kind:'run';send:boolean};
/** Resolve retries from exactly one failed action; a vanished line is a refresh, never a no-op. */
export function dispatchFailedAttempt(attempt:FailedAttempt|null,lines:EditableLine[],handlers:{
 add:(id:string,command?:AddElectricityCommand)=>void;
 remove:(line:EditableLine,command?:RemoveLineCommand)=>void;
 correction:(op:'begin_correction'|'cancel_correction',command?:R3moCommand)=>void;
 run:(send:boolean)=>void;
 refresh:()=>void;
 addBill?:(id:string,command?:AddBillCommand)=>void;
}){
 if(attempt?.kind==='correction')handlers.correction(attempt.op,attempt.command);
 else if(attempt?.kind==='remove'){
  const line=lines.find(l=>l.lineId===attempt.lineId);
  if(line)handlers.remove(line,attempt.command);
  else handlers.refresh();
 }else if(attempt?.kind==='add')handlers.add(attempt.registrationId,attempt.command);
 else if(attempt?.kind==='addBill')handlers.addBill?.(attempt.invoiceId,attempt.command);
 else if(attempt?.kind==='run')handlers.run(attempt.send);
 else handlers.refresh();
}
type SaveResult = {ok:boolean;reason?:string;settlementId?:string;revision?:string;lastEditorName?:string;problem?:'unread'|'keeper'|'lines';lines?:{lineId:string;problem:string}[];rows?:{clientId:string;result:R3moResult}[]};
const endpoint='/api/settlement-r3mo';
async function post(command:R3moCommand):Promise<SaveResult> {
  const response=await fetch(command.action==='addElectricity'?endpoint+'?action=addElectricity':endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(command)});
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
export const billWords=leaseEndCopy('zh-TW'), ownerWords=settledStaffCopy('zh-TW'), collectWords=expenseCorrectStaffCopy('zh-TW');
export const billTitle=(bill:UnpaidBill)=>(bill.charge==='rent'?billWords.billRent:bill.charge==='utility'?billWords.billUtility:billWords.billOther).replace('{month}',String(Number(bill.month.slice(5))));
/** MGT-168-AC10, in the words already used where a bill changed meanwhile and where a payment report waits. */
export const billProblem=(problem:'changed'|'reported')=>problem==='changed'?billWords.ineligible:recordMoneyCopy.errors['errors.paymentReportWaiting'];
const startOf=(r:R3moRead)=>r.state==='none'||r.state==='ready'?r.start??null:null;
/** Shift the decimal point with strings, including fractional minor-unit rates. */
function exactRate(minor:string,unit:number) {
 const [whole,fraction='']=minor.split('.');
 const digits=(whole+fraction).padStart(unit+fraction.length+1,'0');
 const scale=unit+fraction.length;
 const left=(scale?digits.slice(0,-scale):digits).replace(/^0+(?=\d)/,'');
 const right=scale?digits.slice(-scale).replace(/0+$/,''):'';
 return left+(right?'.'+right:'');
}
export type ElectricityRow=NonNullable<R3moView['postLeaseElectricity']>[number];

/** 退租結算 as staff fill it in: what was typed, every request and every figure. The pages of 3.0 and 4.0 draw from it, so there is one set of rules. */
export function useSettlement({leaseId,initial,readSaved}:{leaseId:string;initial:R3moRead;/** Read the page again after every saved draft: 4.0 saves each deduction by itself, and the rows of electricity and bills have to know it. */readSaved?:boolean}) {
  const [view,setView]=useState<R3moView|null>(initial.state==='ready'?initial.view:null);
  const [lines,setLines]=useState<EditableLine[]>(initial.state==='ready'?editableLines(initial.view):[]);
  // MGT-193-AC4: nobody is leaving and nothing was entered. 「開始退租結算」 only shows the settlement; it saves nothing.
  const [start,setStart]=useState(startOf(initial)), [begun,setBegun]=useState(false);
  const [loading,setLoading]=useState(false);
  const [noPermission,setNoPermission]=useState(initial.state==='none'&&!initial.start&&initial.canEditTerms!==true);
  const [error,setError]=useState(initial.state!=='ready'&&!(initial.state==='none'&&(initial.start||initial.canEditTerms!==true)));
  const [busy,setBusy]=useState(false), [saveFailed,setSaveFailed]=useState(false), [conflict,setConflict]=useState<string|null>(null);
  const [fields,setFields]=useState<ReturnType<typeof validateLines>['fields']>({});
  const [confirm,setConfirm]=useState(false), [toast,setToast]=useState('');
  const [uploadsPending,setUploadsPending]=useState(false), [uploadBlocked,setUploadBlocked]=useState(false), [refund,setRefund]=useState(false);
  const linkCommands=useRef(new Map<string,Extract<R3moCommand,{action:'evidenceLink'}>>());
  const attachCommands=useRef(new Map<string,Extract<R3moCommand,{action:'attach'}>>());
  const evidenceRevision=useRef('');
  const lastFailed=useRef<FailedAttempt|null>(null);
  const [sent,setSent]=useState(false), [commandEpoch,setCommandEpoch]=useState(0);
  const [retainedEdits,setRetainedEdits]=useState<EditableLine[]>([]);
  const [checkedAbove,setCheckedAbove]=useState('');
  const [notReceived,setNotReceived]=useState(false), [askDeposit,setAskDeposit]=useState(false), [askReplaced,setAskReplaced]=useState(false), notReceivedBox=useRef<HTMLInputElement>(null);
  // MGT-236-AC3, AC10, AC11: who holds the deposit as chosen here and not saved yet; what is still asked; the send that couldn't read the report.
  const [heldChoice,setHeldChoice]=useState<DepositHolder|null>(null), [askOwner,setAskOwner]=useState(false), [ownerUnread,setOwnerUnread]=useState(false);
  const lock=useRef(false), openId=useRef(''), sendId=useRef(''), holderId=useRef('');
  async function refresh() {
    if(lock.current)return; lock.current=true;setLoading(true);setError(false);setNoPermission(false);
    try {
      const next=await read(leaseId);
      setStart(startOf(next));
      if(next.state==='none'&&next.start)return;
      if(next.state==='none'&&next.canEditTerms!==true){setNoPermission(true);return;}
      if(next.state!=='ready')throw Error('read failed');
      setView(next.view);setLines(editableLines(next.view));setSent(false);
    } catch {setError(true);} finally {setLoading(false);lock.current=false;}
  }
  /** MGT-193-AC4: the draft is created here, with the first line or on 「先存草稿」, never by opening the tab. The request
   * id is kept until an answer arrives, so a retry after a lost reply can't create a second one. */
  async function savedView(current:R3moView):Promise<R3moView|null> {
    if(!current.unsaved)return current;
    openId.current ||= uid();
    const result=await post({action:'open',form:{requestId:openId.current,leaseId}});
    openId.current='';
    let next:R3moView|null=null;
    if(result.ok||result.reason==='exists'){
      // Show what was saved, not what was previewed: the deposit may have changed since. If this read fails, the page stays
      // unsaved and the retry finds the draft. Someone else may have begun it first: an empty draft is the same empty page;
      // anything more goes through 「查看最新內容」. The typed lines stay either way.
      const fresh=await read(leaseId);
      if(fresh.state!=='ready'||fresh.view.unsaved)throw Error('read failed');
      if(fresh.view.draftVersion===1&&!fresh.view.sentVersion&&!fresh.view.lines.length)next=fresh.view;
      else setConflict(conflictBanner(result));
    }
    if(!next){setSaveFailed(true);return null;}
    setView(next);return next;
  }
  const unit=Number(view?.minorUnit??0), currency=String(view?.currency??'');
  const amount=(n:string)=>topupMoney(n,currency,unit);
  const draftActive=!!view&&view.draftVersion!=null&&!sent;
  // Split by duty: pay.record staff without leases.edit read the saved terms; money keeps its existing lifecycle.
  const editable=view?.canEditTerms===true&&draftActive;
  // MGT-170-AC8: the lines as they stand here, and those of more than was registered. The tick counts for exactly these amounts.
  const minorOf=(value:string)=>{const parsed=parseR3moAmount(value,unit);return parsed.ok?parsed.amountMinor:null;};
  const held=(editable||!view?lines:editableLines(view)).map(l=>({clientId:l.clientId,lineId:l.lineId,amount:l.amount,edited:!!l.dirty&&!view?.lines.some(v=>v.lineId===l.lineId&&v.amountMinor===minorOf(l.amount)),registrationId:l.registrationId,sourceElectricityRegistrationId:l.registrationId,category:l.category,amountMinor:minorOf(l.amount),
    saved:!!l.lineId,known:!!l.lineId&&!!view?.lines.some(v=>v.lineId===l.lineId&&(l.dirty||v.amountMinor===minorOf(l.amount)))}));
  const above=editable?linesAboveRegistered(held,view?.postLeaseElectricity):[], aboveKey=above.map(l=>`${l.clientId}:${l.amountMinor}`).join(), checked=!!aboveKey&&checkedAbove===aboveKey;
  const wholeOf=(registrationId?:string|null)=>view?.postLeaseElectricity?.find(p=>p.registrationId===registrationId);
  const electricity=electricityPlaces(view?.postLeaseElectricity??[],held), replaced=editable?blockedLines(held,view?.postLeaseElectricity,view?.replacedElectricity):[];
  const deposit=view?(editable?view.actualDeposit.state==='ready'?view.actualDeposit.amountMinor:null:view.totals.depositMinor):null;
  // MGT-168-AC11: an agreed deposit and nothing recorded as received: said on the page, and answered before sending.
  const unrecorded=draftActive&&deposit==='0'&&BigInt(view?.agreedDepositMinor??'0')>0?view!.agreedDepositMinor!:null;
  const total=editable?validateLines(lines,unit).total:view?.totals.totalMinor??'0';
  const net=deposit===null?null:BigInt(deposit)-BigInt(total);
  const ownerReport=view?.ownerReport, holderChanged=!!ownerReport?.ask&&heldChoice!==null&&heldChoice!==ownerReport.answer;
  const holder=ownerReport?ownerReport.ask?heldChoice??ownerReport.answer??null:ownerReport.keeper??null:null;
  const askParts=editable&&!!ownerReport&&deposit!==null&&partsAsked(holder,total,deposit);
  const ownerOpen=editable&&!!ownerReport&&(holder===null||askParts&&lines.some(l=>partProblem(l,ownerReport)));
  // The months are the server's figures for what is saved, so they stand there only while nothing else is typed.
  const countsShown=!!ownerReport&&!holderChanged&&(!editable||!lines.some(l=>l.dirty));
  // What goes back in all, with what the tenant paid on top: the server's figure, less deductions typed here and not saved yet.
  const paid=BigInt(view?.totals.toppedUpMinor??'0'), back=view&&net!==null?refundInAll(view.totals)+BigInt(view.totals.totalMinor??'0')-BigInt(total):BigInt(0);
  const unavailable=error||(!loading&&(!view||deposit===null|| (editable&&view.totals.depositMinor!==deposit)));
  /** What was typed is saved before the page is left; a failed save stays here and says so. */
  async function toDeposit(event:React.MouseEvent<HTMLAnchorElement>) {
    if(event.metaKey||event.ctrlKey||event.shiftKey||!holderChanged&&!lines.some(l=>l.dirty&&(l.lineId||l.category.trim()||l.amount.trim())))return;
    const {href}=event.currentTarget;event.preventDefault();
    if(uploadsPending){setUploadBlocked(true);return;}
    if(lock.current||busy||conflict)return;
    lastFailed.current=null;lock.current=true;setBusy(true);setSaveFailed(false);setToast('');
    try{if(await save())window.location.assign(href);else lastFailed.current={kind:'run',send:false};}
    catch{lastFailed.current={kind:'run',send:false};setSaveFailed(true);}finally{setBusy(false);lock.current=false;}
  }
  /** Every way to send passes here, the retry of a failed one as well. */
  function unanswered(){if(replaced.length){setConfirm(false);setAskReplaced(true);return true;}if(ownerOpen){setConfirm(false);setAskOwner(true);return true;}if(!unrecorded||notReceived)return false;setConfirm(false);setAskDeposit(true);notReceivedBox.current?.focus();return true;}
  function change(id:string,key:'category'|'amount'|'note'|'ownerPart',value:string){lastFailed.current=null;setOwnerUnread(false);setSaveFailed(false);sendId.current='';setLines(ls=>ls.map(l=>l.clientId===id?{...l,[key]:value,dirty:true,requestId:undefined}:l));setToast('');}
  function validate(){const v=validateLines(lines,unit);setFields(v.fields);return Object.keys(v.fields).length===0;}
  function chooseHolder(value:DepositHolder){lastFailed.current=null;setSaveFailed(false);setOwnerUnread(false);setToast('');sendId.current='';holderId.current='';setHeldChoice(value);}
  type Saved={settlementId:string;revision:string;lines:EditableLine[]};
  /** MGT-236-AC11: saved with the draft, after its lines. The request id stays until an answer arrives, so a retry can't save it twice. */
  async function saveHolder(at:Saved):Promise<Saved|null> {
    if(!holderChanged)return at;
    holderId.current ||= uid();
    const result=await post({action:'edit',form:{op:'set_keeper',keeper:heldChoice!,requestId:holderId.current,leaseId,settlementId:at.settlementId,expectedRevision:at.revision}});
    holderId.current='';
    if(!result.ok){if(result.reason==='stale'||result.reason==='conflict'||result.reason==='invalid')setConflict(conflictBanner(result));setSaveFailed(true);return null;}
    const revision=result.revision??at.revision;
    setView(v=>v&&{...v,revision,ownerReport:v.ownerReport&&{...v.ownerReport,answer:heldChoice!,keeper:heldChoice!}});
    return {...at,revision};
  }
  async function save(skipClientId?:string):Promise<Saved|null> {
    if(!view||deposit===null||conflict)return null;
    const validation=validateLines(lines.filter(l=>l.clientId!==skipClientId),unit);setFields(validation.fields);
    if(Object.keys(validation.fields).length)return null;
    const dirty=lines.filter(l=>l.dirty&&l.clientId!==skipClientId);
    const base=await savedView(view);if(!base)return null;
    if(!dirty.length)return saveHolder({settlementId:base.settlementId,revision:base.revision,lines});
    const prepared=lines.map(l=>l.dirty&&l.clientId!==skipClientId?{...l,requestId:l.requestId??uid()}:l);
    setLines(prepared);
    const rows=prepared.filter(l=>l.dirty&&l.clientId!==skipClientId).map(l=>{
      const parsed=parseR3moAmount(l.amount,unit);
      if(!parsed.ok)throw Error('invalid');
      return {clientId:l.clientId,form:{op:'save_line' as const,requestId:l.requestId!,leaseId,settlementId:base.settlementId,expectedRevision:base.revision,lineId:l.lineId??null,category:l.category.trim(),amountMinor:parsed.amountMinor,note:l.note,...(l.ownerPart&&typedByHand(l)?{ownerPart:l.ownerPart}:{}),...(l.registrationId&&!l.lineId?{registrationId:l.registrationId}:{})}};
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
    const revision=result.revision??base.revision;setView({...base,revision});
    if(stale||result.reason==='stale'||result.reason==='conflict')setConflict(stale??conflictBanner(result));
    if(!result.ok||updated.some(l=>l.dirty&&l.clientId!==skipClientId)){setSaveFailed(true);return null;}
    return saveHolder({settlementId:base.settlementId,revision,lines:updated});
  }
  function addElectricity(registrationId:string,frozen?:AddElectricityCommand) {
    return take<AddElectricityCommand>((target)=>({action:'addElectricity',form:{...target,registrationId}}),command=>({kind:'add',registrationId,command}),frozen);
  }
  /** MGT-157-AC9: one deduction with what is still owed on this bill. The server reads the bill itself. */
  function addBill(invoiceId:string,frozen?:AddBillCommand) {
    return take<AddBillCommand>((target)=>({action:'addBill',form:{...target,invoiceId}}),command=>({kind:'addBill',invoiceId,command}),frozen);
  }
  /** 「從押金扣」: what was typed is saved first, then the server adds the line. */
  async function take<C extends AddElectricityCommand|AddBillCommand>(command:(target:{requestId:string;leaseId:string;settlementId:string;expectedRevision:string})=>C,attempted:(command?:C)=>FailedAttempt,frozen?:C) {
    if(lock.current||busy||confirm||uploadsPending||conflict||!view||!editable||unavailable)return;
    lastFailed.current=null;
    lock.current=true;setBusy(true);setSaveFailed(false);setToast('');sendId.current='';
    const attempt={current:frozen??null};
    const failed=()=>{lastFailed.current=attempted(attempt.current??undefined);setSaveFailed(true);};
    try {
      const saved=await save();if(!saved){lastFailed.current=attempted();return;}
      const {result}=await settleAttempt<C,SaveResult>(attempt,()=>command({requestId:uid(),leaseId,settlementId:saved.settlementId,expectedRevision:saved.revision}),post);
      if(!result.ok&&result.reason==='electricity_replaced')setAskReplaced(true);
      else if(!result.ok){if(result.reason==='stale'||result.reason==='conflict')setConflict(conflictBanner(result));failed();return;}
      try{const next=await read(leaseId);if(next.state!=='ready')throw Error('read failed');setView(next.view);setLines(editableLines(next.view));}catch{setError(true);}
    }catch{failed();}finally{setBusy(false);lock.current=false;}
  }
  async function removeLine(line:EditableLine,frozen?:RemoveLineCommand) {
    if(lock.current||busy||confirm||uploadsPending||conflict||!view||!editable)return;
    lastFailed.current=null;setSaveFailed(false);sendId.current='';setToast('');
    if(!line.lineId){
      setLines(ls=>ls.filter(l=>l.clientId!==line.clientId));
      setFields(fs=>Object.fromEntries(Object.entries(fs).filter(([id])=>id!==line.clientId)));
      return;
    }
    const lineId=line.lineId;
    const attempt={current:frozen??null};
    const failed=()=>{lastFailed.current={kind:'remove',lineId,command:attempt.current??undefined};setSaveFailed(true);};
    lock.current=true;setBusy(true);
    try {
      const saved=await save(line.clientId);if(!saved){lastFailed.current={kind:'remove',lineId};return;}
      const {result}=await settleAttempt<RemoveLineCommand,SaveResult>(attempt,()=>({action:'edit',form:{op:'remove_line',requestId:uid(),leaseId,settlementId:saved.settlementId,lineId,expectedRevision:saved.revision}}),post);
      if(!result.ok){if(result.reason==='stale'||result.reason==='conflict')setConflict(conflictBanner(result));failed();return;}
      try{const next=await read(leaseId);if(next.state!=='ready')throw Error('read failed');setView(next.view);setLines(editableLines(next.view));}catch{setError(true);}
    }catch{failed();}finally{setBusy(false);lock.current=false;}
  }
  /** Answers true once a draft is saved, for a panel that closes then. */
  async function run(send:boolean,retry=false):Promise<true|undefined> {
    if(uploadsPending){setUploadBlocked(true);return;}
    if(lock.current||conflict||!view||unavailable||!editable||send&&unanswered()||!validate())return;
    if(send&&aboveKey&&!checked){setConfirm(true);return;}
    lastFailed.current=null;if(!retry)sendId.current='';
    lock.current=true;setBusy(true);setToast('');setSaveFailed(false);setOwnerUnread(false);setConfirm(false);
    try {
      const saved=await save();if(!saved){lastFailed.current={kind:'run',send};return;}
      if(!send){
        setToast(c.draftSaved);
        // MGT-236-AC8: the months of what was just saved. The draft is safe already, so a failed read only leaves them out.
        if(ownerReport||readSaved){const next=await read(leaseId).catch(()=>null);if(next?.state==='ready'&&next.view.revision===saved.revision){setView(next.view);setLines(editableLines(next.view));}
          // Without it, an electricity row would still count as open and hold the send back: 4.0 says so and offers to read again.
          else if(readSaved&&next?.state!=='ready')setConflict(c.readFailed);}
        return true;
      }
      sendId.current ||= uid();
      const result=await post({action:'send',uploadsPending,...(unrecorded?{notReceived}:{}),...(aboveKey?{electricityChecked:above.map(a=>({lineId:saved.lines.find(l=>l.clientId===a.clientId)?.lineId??'',amountMinor:a.amountMinor!}))}:{}),form:{requestId:sendId.current,leaseId,settlementId:saved.settlementId,expectedRevision:saved.revision,expectedDepositMinor:deposit!,expectedTotalDeductionMinor:total,expectedLineCount:saved.lines.length,expectedReceiptSourceRevision:view.receiptSourceRevision==null?undefined:String(view.receiptSourceRevision)}});
      sendId.current='';
      // The agreed deposit came after this page was loaded: say so, and let the newer page ask.
      if(!result.ok&&result.reason==='deposit_unrecorded'){setConflict(c.unrecordedAsk);return;}
      // MGT-168-AC10: nothing was sent and the draft stays; 「查看最新內容」 marks the deductions concerned.
      if(!result.ok&&result.reason==='bills'){setConflict(billProblem(result.lines?.some(l=>l.problem==='changed')?'changed':'reported'));return;}
      // MGT-236: nothing was sent. The newer page asks what is still open; AC10 has only its sentence, and the same send again.
      if(!result.ok&&result.reason==='owner_report'){
        if(result.problem==='unread'){lastFailed.current={kind:'run',send};setOwnerUnread(true);return;}
        const next=await read(leaseId);if(next.state!=='ready')throw Error('read failed');setView(next.view);setLines(editableLines(next.view));setHeldChoice(null);setAskOwner(true);return;
      }
      // The registration was corrected after this page was loaded: show the newer rows, with the sentence at its line.
      if(!result.ok&&result.reason==='electricity_replaced'){const next=await read(leaseId);if(next.state!=='ready')throw Error('read failed');setView(next.view);setLines(editableLines(next.view));setAskReplaced(true);return;}
      if(!result.ok){if(result.reason==='stale'||result.reason==='conflict'||result.reason==='electricity_unchecked')setConflict(conflictBanner(result));lastFailed.current={kind:'run',send};setSaveFailed(true);return;}
      setNotReceived(false);setAskOwner(false);setHeldChoice(null);
      // The accepted send is not a fresh read. Keep the old draft off-screen until the server returns the authoritative view.
      setSent(true);setLoading(true);setToast(c.sent);
      try {const latest=await read(leaseId);if(latest.state==='ready'){setView(latest.view);setLines(editableLines(latest.view));setSent(false);}else setError(true);}catch{setError(true);}finally{setLoading(false);}
    }catch{lastFailed.current={kind:'run',send};setSaveFailed(true);}finally{setBusy(false);lock.current=false;}
  }
  /** Answers true once the newer content stands here. */
  async function latest():Promise<true|undefined>{
    if(lock.current||uploadsPending)return;lock.current=true;setBusy(true);
    // Explicit latest-content recovery abandons frozen retries in both parent and evidence fields.
    lastFailed.current=null;linkCommands.current.clear();attachCommands.current.clear();
    sendId.current='';openId.current='';evidenceRevision.current='';setCommandEpoch(n=>n+1);
    try{const fresh=await read(leaseId);if(fresh.state!=='ready')throw Error('read failed');
      // Before the first save there is no settlement id to compare: what was typed joins the first draft while it is open.
      // Once that draft was sent (no draft, or a correction), the typed lines are kept below for recovery.
      const replaced=fresh.view.draftVersion!==view?.draftVersion||!view?.unsaved&&(fresh.view.settlementId!==view?.settlementId
        || lines.some(l=>l.dirty&&l.lineId&&(!fresh.view.lines.some(f=>f.lineId===l.lineId)
          || fresh.view.lines.some(f=>f.lineId===l.lineId&&view?.lines.some(old=>old.lineId===l.lineId&&(old.category!==f.category||old.amountMinor!==f.amountMinor||old.note!==f.note))))));
      // Old line IDs must never be sent into a replacement draft. Keep their values visible for recovery.
      // A colleague added the same period meanwhile: it can't be deducted twice, so what was typed for it is kept below.
      const twice=lines.filter(l=>!l.lineId&&l.registrationId&&fresh.view.lines.some(f=>f.sourceElectricityRegistrationId===l.registrationId));
      if(!replaced&&twice.length)setRetainedEdits(ls=>[...ls,...twice]);
      if(replaced){setRetainedEdits(ls=>[...ls,...lines.filter(l=>l.dirty).map(l=>({...l,requestId:undefined}))]);setLines(editableLines(fresh.view));}
      else setLines(mergeLatest(fresh.view,lines.filter(l=>!twice.includes(l))).map(l=>({...l,requestId:undefined})));
      setView(fresh.view);setSent(false);setConflict(null);setSaveFailed(false);setOwnerUnread(false);setError(false);setFields({});setConfirm(false);return true;
    }catch{setSaveFailed(true);if(readSaved)setConflict(c.readFailed);}finally{setBusy(false);lock.current=false;}
  }
  async function evidenceBegin(clientId:string):Promise<EvidenceTarget|null>{
    if(lock.current||conflict||!view)return null;
    lastFailed.current=null;
    lock.current=true;setUploadsPending(true);setSaveFailed(false);
    try{const saved=await save();if(!saved){lastFailed.current={kind:'run',send:false};return null;}const line=saved.lines.find(l=>l.clientId===clientId);if(!line?.lineId)return null;
      evidenceRevision.current=saved.revision;return {leaseId,settlementId:saved.settlementId,lineId:line.lineId,expectedRevision:saved.revision};
    }catch{lastFailed.current={kind:'run',send:false};setSaveFailed(true);return null;}
  }
  /** After 「記錄已收取」: only what is still open is read again, so typed deductions stay. */
  async function openRentAgain(){
    try{const next=await read(leaseId);if(next.state!=='ready')throw Error('read failed');const report=next.view.ownerReport;setView(v=>v&&v.ownerReport&&report?{...v,ownerReport:{...v.ownerReport,open:report.open,collected:report.collected}}:v);}catch{setError(true);}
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
    lastFailed.current=null;setSaveFailed(false);lock.current=true;setBusy(true);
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
  async function correction(op:'begin_correction'|'cancel_correction',frozen?:R3moCommand){
    if(lock.current||!view||conflict)return;lastFailed.current=null;lock.current=true;setBusy(true);setSaveFailed(false);setOwnerUnread(false);setAskOwner(false);setHeldChoice(null);
    const attempt={current:frozen??null};
    const failed=()=>{lastFailed.current={kind:'correction',op,command:attempt.current??undefined};setSaveFailed(true);};
    try{
      const {result}=await settleAttempt(attempt,()=>({action:'edit',form:{op,leaseId,settlementId:view.settlementId,expectedRevision:view.revision,requestId:uid()}} as R3moCommand),post);
      if(!result.ok){if(result.reason==='stale'||result.reason==='conflict')setConflict(conflictBanner(result));failed();return;}
      try{const next=await read(leaseId);if(next.state!=='ready')throw Error('read failed');setView(next.view);setLines(editableLines(next.view));setSent(false);sendId.current='';}catch{setError(true);}
    }catch{failed();}finally{lock.current=false;setBusy(false);}
  }
  function retryFailed(){
    dispatchFailedAttempt(lastFailed.current,lines,{
      correction:(op,command)=>void correction(op,command),
      remove:(line,command)=>void removeLine(line,command),
      add:(id,command)=>void addElectricity(id,command),
      addBill:(id,command)=>void addBill(id,command),
      run:send=>void run(send,true),
      refresh:()=>{lastFailed.current=null;void latest();},
    });
  }
  /** MGT-170-AC8: a line for this period, saved with the draft like every other line. The amount is left to staff. */
  function addByHand(registrationId:string,note:string):string|null{if(replaced.some(r=>r.row?.registrationId===registrationId)){setAskReplaced(true);return null;}const clientId=uid();lastFailed.current=null;setSaveFailed(false);sendId.current='';setToast('');setLines(ls=>[...ls,{clientId,category:c.electricityCategory,amount:'',note,dirty:true,registrationId}]);return clientId;}
  /** Both answer with the new line, for a page that opens it. */
  function addLine():string{const clientId=uid();lastFailed.current=null;setSaveFailed(false);sendId.current='';setLines(ls=>[...ls,{clientId,category:'',amount:'',note:null,dirty:true}]);return clientId;}
  /** 取消 in the panel of a new line that was never saved: it is only here, so it goes also while a colleague's change waits to be looked at. */
  function dropNew(clientId:string){lastFailed.current=null;setSaveFailed(false);sendId.current='';setLines(ls=>ls.filter(l=>l.clientId!==clientId||!!l.lineId));setFields(fs=>Object.fromEntries(Object.entries(fs).filter(([id])=>id!==clientId)));}
  /** 取消 in a panel over one line: what stood there before. `saved`: the draft was saved meanwhile, so the older values are typed ones again. */
  function putBack(before:EditableLine,saved:boolean){lastFailed.current=null;setSaveFailed(false);sendId.current='';setFields(fs=>Object.fromEntries(Object.entries(fs).filter(([id])=>id!==before.clientId)));
    setLines(ls=>ls.map(l=>l.clientId!==before.clientId?l:saved?{...l,category:before.category,amount:before.amount,note:before.note,ownerPart:before.ownerPart,dirty:true,requestId:undefined}:before));}
  /** After a top-up was recorded or voided on this page. Voiding raises the settlement's revision: with something typed, the new one counts only
   * while nobody changed the deductions or who holds the deposit meanwhile; otherwise the next save says so, as always. The page waits for it,
   * so that nothing is typed or sent on what is about to be replaced. */
  async function moneyAgain(){
    if(lock.current){setConflict(c.readFailed);return;}
    lock.current=true;setBusy(true);
    try{const next=await read(leaseId);if(next.state!=='ready')throw Error('read failed');const fresh=next.view;
      if(!holderChanged&&!lines.some(l=>l.dirty)){setView(fresh);setLines(editableLines(fresh));return;}
      const {refundedMinor,toppedUpMinor,remainingRefundMinor,remainingTopupMinor}=fresh.totals;
      setView(v=>{if(!v)return v;const same=v.draftVersion===fresh.draftVersion&&v.sentVersion===fresh.sentVersion&&JSON.stringify(v.lines)===JSON.stringify(fresh.lines)
          &&v.ownerReport?.answer===fresh.ownerReport?.answer&&v.ownerReport?.keeper===fresh.ownerReport?.keeper;
        return {...v,revision:same?fresh.revision:v.revision,publishedPosition:fresh.publishedPosition,totals:{...v.totals,refundedMinor,toppedUpMinor,remainingRefundMinor,remainingTopupMinor}};});
    // What was typed stays: 「查看最新內容」 reads again and keeps it.
    }catch{setConflict(c.readFailed);}finally{setBusy(false);lock.current=false;}
  }
  /** 「送出給租客與屋主」: what is still open is asked first, then the question before sending. */
  function askSend(){if(uploadsPending){setUploadBlocked(true);return;}if(unanswered())return;if(!conflict&&validate()){lastFailed.current=null;setSaveFailed(false);setCheckedAbove('');setConfirm(true);}}
  const wholeAmount=(registrationId?:string)=>{const p=wholeOf(registrationId);return p?amount(p.amountMinor):'';};
  const aboveText=(registrationId?:string)=>(wholeOf(registrationId)?.ownShare?c.electricityAboveOwnPart:c.electricityAbove).replace('{金額}',wholeAmount(registrationId));
  const shortDate=(date:string)=>date.slice(5).split('-').map(part=>part.replace(/^0/, '')).join('/');
  const reasonOf=(p:ElectricityRow)=>byHandReason(p,!!view?.canEditTerms);
  // The sentence names the button that the period has now: one press, by hand, or none when nothing is left for this tenant.
  const replacedText=({line,kind,byHand,periodStart,periodEnd,row:p}:(typeof replaced)[number])=>{
    const text=kind==='changed'?reasonOf(p!)==='correct'?c.electricityChanged:c.electricityChangedRemove
      :!p?byHand?c.electricityReplacedLeft:c.electricityEarlierLeft:p.byHand?byHand?c.electricityReplacedByHand:c.electricityEarlierByHand:byHand?c.electricityReplaced:c.electricityEarlier;
    return text.replace('{起}',shortDate(periodStart)).replace('{迄}',shortDate(periodEnd)).replace('{金額}',line.amountMinor===null?line.amount:amount(line.amountMinor))
      .replace('{按鈕}',c.electricityAddByHand).replace('{分攤金額}',p?amount(p.amountMinor):'');};
  /** One period without a bill: its days, what it costs and how that was worked out, and whether it still waits. */
  function periodText(p:ElectricityRow,at:number){const place=electricity.places[at];
        const period=c.electricityPeriod.replace('{起}',shortDate(p.periodStart)).replace('{迄}',shortDate(p.periodEnd));
        const rowUnit=p.currency===currency?unit:2;
        const price=p.rateMinor===null?null:exactRate(p.rateMinor,rowUnit);
        const value=topupMoney(p.amountMinor,p.currency,rowUnit);
        const amounts=p.shared?`${value}・${c.electricityShared}`:p.kwh!==null&&price!==null&&p.currency==='TWD'
          ?c.electricityCalculation.replace('{金額}',value.slice(3)).replace('{n}',p.kwh).replace('{單價}',price):value;
        const details=p.byHand?(p.ownShare?c.electricityRegistered:c.electricityWhole).replace('{金額}',amounts):amounts, open=place!=='addedByHand'&&(p.state==='unbilled'||p.state==='sent_locked');
    return {place,period,details,open,rowUnit};
  }
  const byHandText=(p:ElectricityRow)=>({correct:c.electricityCorrect,unsigned:c.electricityUnsigned.replace('{房間}',p.space??'').replaceAll('{起租日}',p.nextLeaseStart?shortDate(p.nextLeaseStart):'').replace('{迄}',shortDate(p.periodEnd)),
    settled:p.shared?c.electricitySettledDays:c.electricitySettledMeter,ask:p.shared?c.electricityAskDays:c.electricityAskMeter,other:p.shared?c.electricityOtherDays:c.electricityOtherMeter})[reasonOf(p)];
  // MGT-151-AC7: the way to record what the tenant pays afterwards, while the settlement sent last leaves something open.
  const owes=BigInt(view?.publishedPosition?.remainingTopupMinor??'0')>0, record=net!==null&&net<0&&owes;
  // MGT-236-AC14: with nothing to record, the same page is still the way to an entry that was a mistake. Voided entries aren't in the sum.
  const toEntries=!record&&BigInt(view?.publishedPosition?.toppedUpMinor??'0')>0;
  return {view,lines,start,begun,setBegun,loading,noPermission,error,busy,saveFailed,conflict,fields,confirm,setConfirm,toast,setToast,uploadsPending,uploadBlocked,refund,setRefund,commandEpoch,retainedEdits,setCheckedAbove,notReceived,setNotReceived,askDeposit,setAskDeposit,askReplaced,notReceivedBox,askOwner,ownerUnread,refresh,currency,amount,draftActive,editable,minorOf,above,aboveKey,checked,wholeOf,electricity,replaced,deposit,unrecorded,total,net,ownerReport,holder,askParts,countsShown,paid,back,unavailable,toDeposit,change,chooseHolder,addElectricity,addBill,removeLine,run,latest,evidenceBegin,openRentAgain,evidenceFinish,evidenceAttach,evidenceLink,correction,retryFailed,addByHand,addLine,putBack,dropNew,moneyAgain,askSend,wholeAmount,aboveText,shortDate,reasonOf,replacedText,periodText,byHandText,record,toEntries};
}
export type SettlementState=ReturnType<typeof useSettlement>;
