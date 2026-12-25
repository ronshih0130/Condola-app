"use client";
import React, { useRef, useState } from 'react';
import { R3MO_COPY as c } from '../../../i18n/lanes/brand-v3-r3mo';
import { ImplicitSubmitSink, blockImplicitEnter } from '../../form-enter';
import {refundInAll,editableLines, removedInLaterVersion, mergeLatest, validateLines, conflictBanner, type EditableLine, type R3moRead, type R3moView } from '../../../lib/r3mo-ui';
import { parseR3moAmount } from '../../../lib/r3mo-amount';
import { topupMoney } from '../../../lib/deposit-topup';
import { byHandReason, electricityPlaces, linesAboveRegistered, blockedLines } from '../../../lib/r3mo-electricity';
import { EvidenceField, type EvidenceTarget } from './evidence';
import { ManagerStatusTag } from '../m/status-tag';
import { leaseEndCopy } from '../../../i18n/lanes/b124-lease-end';
import { brandV3TopupCopy } from '../../../i18n/lanes/brand-v3-topup';
import { recordMoneyCopy } from '../../../i18n/lanes/brand-v3-record-money';
import type { UnpaidBill } from '../../../server/b011-r3mo-projection';
import { RefundSheet } from './refund';
import { displaySampleName } from '../../../sample-name';
import { SettleCorrection } from '../m/expenses/correct-form';
import { expenseCorrectStaffCopy } from '../../../i18n/lanes/brand-v3-expense-correct-staff';
import { HolderQuestion, PartQuestion } from './owner-report';
import { countLines, openRentText, settledStaffCopy } from '../../../i18n/lanes/brand-v3-settled-staff';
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
const billWords=leaseEndCopy('zh-TW'), ownerWords=settledStaffCopy('zh-TW'), collectWords=expenseCorrectStaffCopy('zh-TW');
const billTitle=(bill:UnpaidBill)=>(bill.charge==='rent'?billWords.billRent:bill.charge==='utility'?billWords.billUtility:billWords.billOther).replace('{month}',String(Number(bill.month.slice(5))));
/** MGT-168-AC10, in the words already used where a bill changed meanwhile and where a payment report waits. */
const billProblem=(problem:'changed'|'reported')=>problem==='changed'?billWords.ineligible:recordMoneyCopy.errors['errors.paymentReportWaiting'];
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
/** MGT-236-AC12: given to those who may record that the owner paid back what is still open. */
export type CollectRent={today:string;action:React.ComponentProps<typeof SettleCorrection>['action']};
export function SettlementEditor({leaseId,address,tenant,owner,initial,collect}:{leaseId:string;address:string;tenant:string;owner:string|null;initial:R3moRead;collect?:CollectRent}) {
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
  async function run(send:boolean,retry=false) {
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
        if(ownerReport){const next=await read(leaseId).catch(()=>null);if(next?.state==='ready'&&next.view.revision===saved.revision){setView(next.view);setLines(editableLines(next.view));}}
        return;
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
  async function latest(){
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
      setView(fresh.view);setSent(false);setConflict(null);setSaveFailed(false);setOwnerUnread(false);setError(false);setFields({});setConfirm(false);
    }catch{setSaveFailed(true);}finally{setBusy(false);lock.current=false;}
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
  function addByHand(registrationId:string,note:string){if(replaced.some(r=>r.row?.registrationId===registrationId)){setAskReplaced(true);return;}lastFailed.current=null;setSaveFailed(false);sendId.current='';setToast('');setLines(ls=>[...ls,{clientId:uid(),category:c.electricityCategory,amount:'',note,dirty:true,registrationId}]);}
  const wholeAmount=(registrationId?:string)=>{const p=wholeOf(registrationId);return p?amount(p.amountMinor):'';};
  const aboveText=(registrationId?:string)=>(wholeOf(registrationId)?.ownShare?c.electricityAboveOwnPart:c.electricityAbove).replace('{金額}',wholeAmount(registrationId));
  const shortDate=(date:string)=>date.slice(5).split('-').map(part=>part.replace(/^0/, '')).join('/');
  type ElectricityRow=NonNullable<R3moView['postLeaseElectricity']>[number];
  const reasonOf=(p:ElectricityRow)=>byHandReason(p,!!view?.canEditTerms);
  const correctLink=(p:ElectricityRow)=>reasonOf(p)==='correct'&&<a className="r3mo-text" href={`/m/rent/utilities?run=${p.runId}`} onClick={e=>void toDeposit(e)}>{c.electricityCorrectLink}</a>;
  // The sentence names the button that the period has now: one press, by hand, or none when nothing is left for this tenant.
  const replacedText=({line,kind,byHand,periodStart,periodEnd,row:p}:(typeof replaced)[number])=>{
    const text=kind==='changed'?reasonOf(p!)==='correct'?c.electricityChanged:c.electricityChangedRemove
      :!p?byHand?c.electricityReplacedLeft:c.electricityEarlierLeft:p.byHand?byHand?c.electricityReplacedByHand:c.electricityEarlierByHand:byHand?c.electricityReplaced:c.electricityEarlier;
    return text.replace('{起}',shortDate(periodStart)).replace('{迄}',shortDate(periodEnd)).replace('{金額}',line.amountMinor===null?line.amount:amount(line.amountMinor))
      .replace('{按鈕}',c.electricityAddByHand).replace('{分攤金額}',p?amount(p.amountMinor):'');};
  const byHandText=(p:ElectricityRow)=>({correct:c.electricityCorrect,unsigned:c.electricityUnsigned.replace('{房間}',p.space??'').replaceAll('{起租日}',p.nextLeaseStart?shortDate(p.nextLeaseStart):'').replace('{迄}',shortDate(p.periodEnd)),
    settled:p.shared?c.electricitySettledDays:c.electricitySettledMeter,ask:p.shared?c.electricityAskDays:c.electricityAskMeter,other:p.shared?c.electricityOtherDays:c.electricityOtherMeter})[reasonOf(p)];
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
  // MGT-151-AC7: the way to record what the tenant pays afterwards, while the settlement sent last leaves something open.
  const owes=BigInt(view?.publishedPosition?.remainingTopupMinor??'0')>0, record=net!==null&&net<0&&owes;
  // MGT-236-AC14: with nothing to record, the same page is still the way to an entry that was a mistake. Voided entries aren't in the sum.
  const toEntries=!record&&BigInt(view?.publishedPosition?.toppedUpMinor??'0')>0;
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
      {view.postLeaseElectricity.map((p,at)=>{const place=electricity.places[at];
        const period=c.electricityPeriod.replace('{起}',shortDate(p.periodStart)).replace('{迄}',shortDate(p.periodEnd));
        const rowUnit=p.currency===currency?unit:2;
        const price=p.rateMinor===null?null:exactRate(p.rateMinor,rowUnit);
        const value=topupMoney(p.amountMinor,p.currency,rowUnit);
        const amounts=p.shared?`${value}・${c.electricityShared}`:p.kwh!==null&&price!==null&&p.currency==='TWD'
          ?c.electricityCalculation.replace('{金額}',value.slice(3)).replace('{n}',p.kwh).replace('{單價}',price):value;
        const details=p.byHand?(p.ownShare?c.electricityRegistered:c.electricityWhole).replace('{金額}',amounts):amounts, open=place!=='addedByHand'&&(p.state==='unbilled'||p.state==='sent_locked');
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
      {editable&&<button type="button" disabled={busy||confirm||uploadsPending} onClick={()=>{lastFailed.current=null;setSaveFailed(false);sendId.current='';setLines(ls=>[...ls,{clientId:uid(),category:'',amount:'',note:null,dirty:true}]);}}>{c.add}</button>}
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
      {editable&&<div className="r3mo-actions"><button className="r3mo-primary" type="button" disabled={busy||confirm} onClick={()=>{if(uploadsPending){setUploadBlocked(true);return;}if(unanswered())return;if(!conflict&&validate()){lastFailed.current=null;setSaveFailed(false);setCheckedAbove('');setConfirm(true);}}}>{c.sendAction}</button><button type="button" disabled={busy||confirm||uploadsPending} onClick={()=>void run(false)}>{busy?c.saving:c.draft}</button></div>}
      {!draftActive&&!!view?.sentVersion&&<>{view.canEditTerms&&<button type="button" disabled={busy} onClick={()=>void correction('begin_correction')}>{c.correct}</button>}<p>{c.refundPosition.replace('{a}',amount((back>0?back:BigInt(0)).toString())).replace('{b}',amount(view.totals.refundedMinor))}</p><button type="button" disabled={busy} onClick={()=>setRefund(true)}>{c.refund}</button></>}
      {toast&&<p role="status">{toast}{toast===c.sent&&<><br/>{c.sentTell}</>}</p>}
    </form><aside className="r3mo-card"><h2>{c.sharedVersion}</h2>{row(c.tenant,tenant)}{row(c.owner,owner??'—')}{row(c.version,view?.sentVersion?String(view.sentVersion):c.unpublished)}<p className="r3mo-muted">{c.sharedHint}</p>{view&&view.versions.length>0&&<><h2>{c.history}</h2>{[...view.versions].reverse().map(version=><section key={version.versionNo}><h3>{c.version} {version.versionNo}</h3>{version.lines.map(line=>{const removed=removedInLaterVersion(view,version.versionNo,line.lineId);return <div className="r3mo-kv" key={line.lineId}><span>{removed?<><s>{line.category}</s> <ManagerStatusTag status={c.deleted}>{c.deleted}</ManagerStatusTag></>:line.category}</span>{removed?<s>{amount(line.amountMinor)}</s>:<b>{amount(line.amountMinor)}</b>}</div>;})}</section>)}</>}</aside></div>
    {refund&&view&&<RefundSheet leaseId={leaseId} view={view} context={`${address}・${tenant}`} close={()=>setRefund(false)} saved={async text=>{setRefund(false);setToast(text);await refresh();}}/>}
    {editable&&confirm&&<div className="r3mo-scrim"><section role="dialog" aria-modal="true" aria-labelledby="r3mo-confirm" className="r3mo-card r3mo-dialog"><h2 id="r3mo-confirm">{c.sendTitle}</h2><p className="r3mo-muted">{address}・{tenant}</p>{unrecorded&&<p>{c.unrecordedSend.replace('{零}',amount('0'))}</p>}<p>{c.sendBody}</p>{above.length>0&&<div className="r3mo-banner r3mo-unrecorded">{above.map(l=><p key={l.clientId}>{aboveText(l.registrationId)}</p>)}<label><input type="checkbox" checked={checked} onChange={e=>setCheckedAbove(e.target.checked?aboveKey:'')}/>{c.electricityChecked}</label></div>}<div className="r3mo-actions"><button type="button" onClick={()=>setConfirm(false)}>{c.cancel}</button><button className="r3mo-primary" type="button" disabled={above.length>0&&!checked} onClick={()=>void run(true)}>{c.send}</button></div></section></div>}
    </>}
  </main>;
}
