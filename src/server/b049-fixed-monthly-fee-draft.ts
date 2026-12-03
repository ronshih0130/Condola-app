/**
 * B049 MGT-92/93: pure fixed-monthly-fee lease-draft value model.
 * No persistence, authorization, user draft reader, fee-rule write, or invoice
 * creation. An admitted adapter supplies the exact property version and scope.
 * Amounts are canonical decimal minor-unit strings, not floating point.
 */
export type FixedFeeDraftScope = Readonly<{orgId:string; userId:string; propertyId:string; draftId:string}>;
export type PropertyFixedFeeSnapshot = Readonly<{
  orgId:string; propertyId:string; currency:"TWD"; versionId:string|null;
  items:readonly Readonly<{itemId:string; name:string; monthlyAmountMinor:string}>[];
}>;
type FeeSource =
  | Readonly<{kind:"property"; versionId:string; itemId:string; originalName:string; originalMonthlyAmountMinor:string}>
  | Readonly<{kind:"lease"}>;
export type FixedFeeDraftItem = Readonly<{id:string;name:string;monthlyAmountMinor:string;source:FeeSource;removed:boolean}>;
export type FixedFeeDraft = Readonly<{
  schema:"b049-fixed-monthly-draft-v1";scope:FixedFeeDraftScope;currency:"TWD";
  propertyVersionId:string|null;items:readonly FixedFeeDraftItem[];
}>;
export type FixedFeeEdit =
  | {kind:"add";id:string;name:string;monthlyAmountMinor:string}
  | {kind:"set_amount";id:string;monthlyAmountMinor:string}
  | {kind:"remove";id:string};

const MAX_MINOR=BigInt("9223372036854775807"), DOLLAR=BigInt("100");
function bad():never{throw new Error("invalid_fixed_fee_draft");}
function ref(value:unknown):string{
  if(typeof value!=="string" || !value || value.trim()!==value)bad();
  return value;
}
function name(value:unknown):string{
  if(typeof value!=="string" || !value.trim())throw new Error("fixed_fee_name_required");
  return value;
}
function amount(value:unknown):string{
  if(typeof value!=="string" || !/^[1-9]\d{0,18}$/.test(value))throw new Error("invalid_fixed_fee_amount");
  const n=BigInt(value);
  if(n>MAX_MINOR || n%DOLLAR!==BigInt("0"))throw new Error("invalid_fixed_fee_amount");
  return value;
}
function record(value:unknown, keys:readonly string[]):Record<string,unknown>{
  if(!value || typeof value!=="object" || Array.isArray(value))bad();
  const r=value as Record<string,unknown>;
  const proto=Object.getPrototypeOf(r);
  if((proto!==Object.prototype && proto!==null) || Object.getOwnPropertySymbols(r).length)bad();
  const actual=Object.getOwnPropertyNames(r).sort(), expected=[...keys].sort();
  if(actual.length!==expected.length || actual.some((k,i)=>k!==expected[i]))bad();
  if(actual.some(k=>!("value" in Object.getOwnPropertyDescriptor(r,k)!)))bad();
  return r;
}
function list(value:unknown):unknown[]{
  if(!Array.isArray(value))bad();
  const rows:unknown[]=[];
  for(let i=0;i<value.length;i++){
    const d=Object.getOwnPropertyDescriptor(value,String(i));
    if(!d || !("value" in d))bad();
    rows.push(d.value);
  }
  return rows;
}
function scopeOf(value:unknown):FixedFeeDraftScope{
  const r=record(value,["orgId","userId","propertyId","draftId"]);
  return Object.freeze({orgId:ref(r.orgId),userId:ref(r.userId),propertyId:ref(r.propertyId),draftId:ref(r.draftId)});
}
function sameScope(a:FixedFeeDraftScope,b:FixedFeeDraftScope){
  return a.orgId===b.orgId && a.userId===b.userId && a.propertyId===b.propertyId && a.draftId===b.draftId;
}
function sum(items:readonly FixedFeeDraftItem[]){
  let total=BigInt("0");
  for(const row of items)if(!row.removed){total+=BigInt(row.monthlyAmountMinor);if(total>MAX_MINOR)throw new Error("fixed_fee_total_out_of_range");}
  return total.toString();
}
function validatedDraft(value:unknown, expectedScope?:FixedFeeDraftScope):FixedFeeDraft{
  const r=record(value,["schema","scope","currency","propertyVersionId","items"]);
  if(r.schema!=="b049-fixed-monthly-draft-v1" || r.currency!=="TWD" || !Array.isArray(r.items))bad();
  const scope=scopeOf(r.scope);
  if(expectedScope && !sameScope(scope,scopeOf(expectedScope)))throw new Error("fixed_fee_draft_scope_mismatch");
  const propertyVersionId=r.propertyVersionId===null?null:ref(r.propertyVersionId);
  const seen=new Set<string>();
  const items=list(r.items).map((input):FixedFeeDraftItem=>{
    const row=record(input,["id","name","monthlyAmountMinor","source","removed"]);
    const id=ref(row.id), label=name(row.name), monthly=amount(row.monthlyAmountMinor);
    if(seen.has(id) || typeof row.removed!=="boolean")bad();
    seen.add(id);
    if(!row.source || typeof row.source!=="object" || Array.isArray(row.source))bad();
    const kind=Object.getOwnPropertyDescriptor(row.source,"kind")?.value;
    let source:FeeSource;
    if(kind==="property"){
      const p=record(row.source,["kind","versionId","itemId","originalName","originalMonthlyAmountMinor"]);
      const versionId=ref(p.versionId),itemId=ref(p.itemId),originalName=name(p.originalName),originalAmount=amount(p.originalMonthlyAmountMinor);
      if(versionId!==propertyVersionId || itemId!==id || originalName!==label)bad();
      source=Object.freeze({kind:"property",versionId,itemId,originalName,originalMonthlyAmountMinor:originalAmount});
    }else if(kind==="lease"){
      record(row.source,["kind"]);source=Object.freeze({kind:"lease"});
    }else bad();
    return Object.freeze({id,name:label,monthlyAmountMinor:monthly,source,removed:row.removed});
  });
  sum(items);
  return Object.freeze({schema:"b049-fixed-monthly-draft-v1",scope,currency:"TWD",propertyVersionId,items:Object.freeze(items)});
}

/** First prefill only. Null version is an explicitly admitted uninitialized empty list, not a failed read. */
export function startFixedFeeDraft(snapshot:PropertyFixedFeeSnapshot, scopeInput:FixedFeeDraftScope):FixedFeeDraft{
  const scope=scopeOf(scopeInput);
  const input=record(snapshot,["orgId","propertyId","currency","versionId","items"]);
  if(input.currency!=="TWD")throw new Error("fixed_fee_currency_policy_required");
  if(ref(input.orgId)!==scope.orgId || ref(input.propertyId)!==scope.propertyId)throw new Error("fixed_fee_draft_scope_mismatch");
  const rows=list(input.items);
  if(input.versionId===null && rows.length)bad();
  const propertyVersionId=input.versionId===null?null:ref(input.versionId);
  const items=rows.map(value=>{
    const row=record(value,["itemId","name","monthlyAmountMinor"]);
    const id=ref(row.itemId), label=name(row.name), monthly=amount(row.monthlyAmountMinor);
    return {id,name:label,monthlyAmountMinor:monthly,removed:false,
      source:{kind:"property",versionId:propertyVersionId,itemId:id,originalName:label,originalMonthlyAmountMinor:monthly}};
  });
  return validatedDraft({schema:"b049-fixed-monthly-draft-v1",scope,currency:"TWD",propertyVersionId,items});
}

export function editFixedFeeDraft(input:FixedFeeDraft, edit:FixedFeeEdit):FixedFeeDraft{
  const draft=validatedDraft(input);
  if(!edit || typeof edit!=="object" || Array.isArray(edit))bad();
  const kind=Object.getOwnPropertyDescriptor(edit,"kind")?.value;
  if(kind!=="add" && kind!=="set_amount" && kind!=="remove")bad();
  const rowEdit=record(edit,kind==="add"?["kind","id","name","monthlyAmountMinor"]:kind==="set_amount"?["kind","id","monthlyAmountMinor"]:["kind","id"]);
  const id=ref(rowEdit.id);
  if(kind==="add"){
    if(draft.items.some(r=>r.id===id))throw new Error("duplicate_fixed_fee_item");
    return validatedDraft({...draft,items:[...draft.items,{id,name:name(rowEdit.name),monthlyAmountMinor:amount(rowEdit.monthlyAmountMinor),removed:false,source:{kind:"lease"}}]});
  }
  const row=draft.items.find(r=>r.id===id);
  if(!row || row.removed)throw new Error("fixed_fee_item_unavailable");
  const next=kind==="remove"?{...row,removed:true}:{...row,monthlyAmountMinor:amount(rowEdit.monthlyAmountMinor)};
  // Keep removals as tombstones, so resume cannot accidentally reimport them.
  return validatedDraft({...draft,items:draft.items.map(r=>r.id===id?next:r)});
}

/** Draft storage boundary, not a writer/reader. The admitted scope must be separately enforced by persistence. */
export const encodeFixedFeeDraft=(draft:FixedFeeDraft)=>JSON.stringify(validatedDraft(draft));
export function resumeFixedFeeDraft(serialized:string, expectedScope:FixedFeeDraftScope):FixedFeeDraft{
  const scope=scopeOf(expectedScope);
  if(typeof serialized!=="string")bad();
  let decoded:unknown;
  try{decoded=JSON.parse(serialized);}catch{bad();}
  // Intentionally no current property list argument. Captured draft edits are retained.
  return validatedDraft(decoded,scope);
}

/** Exact active summary for l-confirm and future atomic lease charge snapshot. Never writes property settings. */
export function fixedFeeDraftSummary(input:FixedFeeDraft){
  const draft=validatedDraft(input);
  const items=draft.items.filter(row=>!row.removed).map(row=>Object.freeze({
    id:row.id,name:row.name,monthlyAmountMinor:row.monthlyAmountMinor,source:row.source,
    provenance:row.source.kind==="lease"?"lease_new":row.monthlyAmountMinor===row.source.originalMonthlyAmountMinor?"property":"lease_changed",
  }));
  return Object.freeze({currency:draft.currency,propertyVersionId:draft.propertyVersionId,items:Object.freeze(items),monthlyTotalMinor:sum(draft.items)});
}
