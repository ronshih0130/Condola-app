import React, { useId } from 'react';
import { settledStaffCopy } from '../../../i18n/lanes/brand-v3-settled-staff';
import { OWNER_PARTS, type DepositHolder, type OwnerPart } from '../../../lib/owner-report-part';

const c = settledStaffCopy('zh-TW');

/** MGT-236-AC3, AC3a: asked at a deduction that staff typed, with nothing chosen. While rent is open on a bill, 「租金」 can't be chosen. */
export function PartQuestion({value,openBill,openRent,problem,disabled,onChange}:{value?:OwnerPart;openBill:boolean;openRent:boolean;problem:'part'|'open_bill'|null;disabled:boolean;onChange:(value:OwnerPart)=>void}) {
  const id=useId();
  return <div className="r3mo-part" data-testid="r3mo-part">{openBill&&<p className="r3mo-note" id={`${id}-open`} role={problem==='open_bill'?'alert':undefined}>{c.openBill}</p>}
    <fieldset disabled={disabled} aria-describedby={problem==='part'?`${id}-ask`:openBill?`${id}-open`:undefined}><legend>{c.belongs}</legend>
      {OWNER_PARTS.map(part=><label key={part} className="r3mo-choice"><input type="radio" name={id} value={part} checked={value===part} disabled={part==='rent'&&openRent} onChange={()=>onChange(part)}/>
        <span><b>{c[part]}</b><small>{c[`${part}Hint`]}</small></span></label>)}</fieldset>
    {problem==='part'&&<p role="alert" id={`${id}-ask`}>{c.choosePart}</p>}</div>;
}

/** MGT-236-AC11: the receipts don't say who holds the deposit. The answer belongs to this settlement alone. */
export function HolderQuestion({value,why,problem,disabled,onChange}:{value:DepositHolder|null;why:'missing'|'different';problem:boolean;disabled:boolean;onChange:(value:DepositHolder)=>void}) {
  const id=useId();
  return <section className="r3mo-card r3mo-part r3mo-holder" data-testid="r3mo-holder"><fieldset disabled={disabled} aria-describedby={problem?`${id}-why ${id}-ask`:`${id}-why`}><legend>{c.holder}</legend>
    <p className="r3mo-muted" id={`${id}-why`}>{c[why]}<br/>{c.holderHint}</p>
    {(['company','owner'] as const).map(holder=><label key={holder} className="r3mo-choice"><input type="radio" name={id} value={holder} checked={value===holder} onChange={()=>onChange(holder)}/><b>{c[holder==='company'?'byCompany':'byOwner']}</b></label>)}</fieldset>
    {problem&&<p role="alert" id={`${id}-ask`}>{c.chooseHolder}</p>}</section>;
}
