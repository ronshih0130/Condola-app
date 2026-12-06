import assert from "node:assert/strict";
import test from "node:test";
import {FINANCIAL_FIELDS,resolvePropertyFinancialSettings,type FinancialScope,type OwnerFinancialVersion,type PropertyFinancialOverrideVersion} from "./b049-property-financial-settings";

const scope:FinancialScope={orgId:"org-A",ownerContactId:"owner-A",ownerProfileId:"profile-A",propertyId:"property-A"};
const ownerScope={orgId:scope.orgId,ownerContactId:scope.ownerContactId,ownerProfileId:"profile-A"};
const propertyScope={orgId:scope.orgId,ownerContactId:scope.ownerContactId,propertyId:scope.propertyId};
const oldOwner:OwnerFinancialVersion={...ownerScope,versionId:"owner-v1",effectiveFrom:"2026-11-01",effectiveTo:"2026-12-01",fields:{
  rentCollector:"owner",depositCustodian:"owner",managementFeeRuleVersionId:"fee-v1",electricityRuleVersionId:"electricity-v1",payoutMethodVersionId:"payout-v1",
}};
const newOwner:OwnerFinancialVersion={...oldOwner,versionId:"owner-v2",effectiveFrom:"2026-12-01",effectiveTo:null,fields:{
  ...oldOwner.fields,payoutMethodVersionId:"payout-v2",electricityRuleVersionId:"electricity-v2",managementFeeRuleVersionId:"fee-v2",
}};
const override:PropertyFinancialOverrideVersion={...propertyScope,versionId:"property-v1",effectiveFrom:"2026-12-01",effectiveTo:"2027-01-01",overrides:{
  managementFeeRuleVersionId:"property-fee-v1",depositCustodian:"company",
}};
const reset:PropertyFinancialOverrideVersion={...override,versionId:"property-v2",effectiveFrom:"2027-01-01",effectiveTo:null,overrides:{}};
const resolve=(on:string,owners:readonly OwnerFinancialVersion[]=[oldOwner,newOwner],props:readonly PropertyFinancialOverrideVersion[]=[override,reset],ctx=scope)=>resolvePropertyFinancialSettings(owners,props,ctx,on);
const field=(source:"owner"|"property",sourceVersionId:string,value:string)=>({state:"configured",source,sourceVersionId,value});

test("MGT-83-AC1: no override applicable in period, each field comes from exact owner version with no guessed value",()=>{
  const result=resolve("2026-11-30");
  assert.equal(result.hasPropertyOverride,false);
  assert.equal(result.propertyOverrideVersionId,null);
  assert.deepEqual(result.missingFields,[]);
  for(const key of FINANCIAL_FIELDS) assert.deepEqual(result.fields[key],field("owner","owner-v1",oldOwner.fields[key]!));
});
test("MGT-83-AC2/3: explicit per-field override next period; all other fields follow latest owner",()=>{
  const result=resolve("2026-12-01");
  assert.equal(result.ownerProfileVersionId,"owner-v2");
  assert.equal(result.propertyOverrideVersionId,"property-v1");
  assert.equal(result.hasPropertyOverride,true);
  assert.deepEqual(result.fields.managementFeeRuleVersionId,field("property","property-v1","property-fee-v1"));
  assert.deepEqual(result.fields.depositCustodian,field("property","property-v1","company"));
  assert.deepEqual(result.fields.electricityRuleVersionId,field("owner","owner-v2","electricity-v2"));
  assert.deepEqual(result.fields.payoutMethodVersionId,field("owner","owner-v2","payout-v2"));
  assert.deepEqual(result.fields.rentCollector,field("owner","owner-v2","owner"));
});
test("MGT-83-AC4/AC6: empty reset applies at next effective date; frozen historical custody/value provenance unaffected",()=>{
  const historical=resolve("2026-12-31");
  const future=resolve("2027-01-01");
  assert.equal(future.propertyOverrideVersionId,"property-v2");
  assert.equal(future.hasPropertyOverride,false);
  assert.deepEqual(future.fields.depositCustodian,field("owner","owner-v2","owner"));
  assert.deepEqual(historical.fields.depositCustodian,field("property","property-v1","company"));
  assert.deepEqual(resolve("2026-11-30").fields.depositCustodian,field("owner","owner-v1","owner"));
  assert.deepEqual(historical.fields.managementFeeRuleVersionId,field("property","property-v1","property-fee-v1"));
  assert.deepEqual(future.fields.managementFeeRuleVersionId,field("owner","owner-v2","fee-v2"));
  assert.ok(Object.isFrozen(historical)&&Object.isFrozen(historical.fields)&&Object.isFrozen(historical.fields.depositCustodian)&&Object.isFrozen(historical.missingFields)&&Object.isFrozen(historical.scope)&&Object.isFrozen(FINANCIAL_FIELDS));
});
test("Existing source fields missing: explicit property setting may fill one, all missing remain unresolved; never invent zero or defaults",()=>{
  const result=resolve("2026-12-01",[],[override],{...scope,ownerProfileId:null});
  assert.equal(result.ownerProfileVersionId,null);
  assert.deepEqual(result.fields.depositCustodian,field("property","property-v1","company"));
  assert.deepEqual(result.fields.rentCollector,{state:"missing"});
  assert.deepEqual(result.missingFields,["rentCollector","electricityRuleVersionId","payoutMethodVersionId"]);
  const allMissing=resolve("2026-12-01",[],[]);
  assert.deepEqual(allMissing.missingFields,FINANCIAL_FIELDS);
  assert.equal(allMissing.hasPropertyOverride,false);
  // An owner profile can be added after property setup; the already-selected override survives.
  const ownerCreated=resolve("2026-12-01",[newOwner],[override]);
  assert.deepEqual(ownerCreated.fields.managementFeeRuleVersionId,field("property","property-v1","property-fee-v1"));
  assert.deepEqual(ownerCreated.fields.electricityRuleVersionId,field("owner","owner-v2","electricity-v2"));
});
test("Only exact admitted scope candidates are selected; different owner, profile, property or org does not fill missing fields",()=>{
  const owners=[{...newOwner,orgId:"org-B"},{...newOwner,ownerContactId:"owner-B"},{...newOwner,ownerProfileId:"profile-B"}];
  const props=[{...override,propertyId:"property-B"},{...override,ownerContactId:"owner-B"},{...override,orgId:"org-B"}];
  const result=resolve("2026-12-01",owners,props);
  assert.equal(result.ownerProfileVersionId,null);
  assert.equal(result.propertyOverrideVersionId,null);
  assert.deepEqual(result.missingFields,FINANCIAL_FIELDS);
});
test("Historical effective gaps, inverted/overlapping intervals and reused version IDs are distinguished",()=>{
  const gap=resolve("2026-12-01",[oldOwner,{...newOwner,effectiveFrom:"2026-12-02"}],[]);
  assert.equal(gap.ownerProfileVersionId,null);
  assert.deepEqual(gap.missingFields,FINANCIAL_FIELDS);
  assert.throws(()=>resolve("2026-11-30",[oldOwner,{...newOwner,effectiveFrom:"2026-11-30"}]),/overlapping_financial_periods/);
  assert.throws(()=>resolve("2026-12-01",[oldOwner,{...newOwner,versionId:"owner-v1"}]),/duplicate_financial_version/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,effectiveTo:"2026-12-01"}]),/invalid_financial_effective_period/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[override,{...reset,effectiveFrom:"2026-12-31"}]),/overlapping_financial_periods/);
  assert.throws(()=>resolve("2026-12-01",[{...oldOwner,effectiveTo:null},newOwner],[]),/overlapping_financial_periods/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,effectiveTo:"2026-11-30"}]),/invalid_financial_effective_period/);
  const owners=[newOwner,oldOwner],props=[reset,override];
  assert.deepEqual(resolve("2026-12-01",owners,props),resolve("2026-12-01"));
  assert.equal(owners[0].versionId,"owner-v2");assert.equal(props[0].versionId,"property-v2");
});
test("Malformed field data, unknown fields and explicit blank override fail rather than be read as inheritance",()=>{
  assert.throws(()=>resolve("2026-12-01",[{...newOwner,fields:{rentCollector:"unknown"} as unknown as OwnerFinancialVersion["fields"]}],[]),/invalid_financial_party/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,overrides:{managementFeeRuleVersionId:" "}}]),/financial_reference_required/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,overrides:{managementFeeRuleVersionId:null} as unknown as PropertyFinancialOverrideVersion["overrides"]}]),/financial_reference_required/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,overrides:{fee:"wrong"} as unknown as PropertyFinancialOverrideVersion["overrides"]}]),/unknown_financial_field/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,overrides:Object.create({rentCollector:"company"})}]),/invalid_financial_fields/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,overrides:{managementFeeRuleVersionId:undefined}}]),/financial_reference_required/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,overrides:{get rentCollector(): "owner" {return "owner";}}}]),/invalid_financial_fields/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,overrides:{[Symbol("unknown")]:1}}]),/invalid_financial_fields/);
  assert.throws(()=>resolve("2026-12-01",[newOwner],[{...override,versionId:" v1"}]),/financial_reference_required/);
  assert.throws(()=>resolve("2026-02-30"),/invalid_financial_effective_date/);
  assert.throws(()=>resolve("2026-12-01",[],[],{...scope,ownerProfileId:" "}),/financial_reference_required/);
});
test("Snapshots copy admitted values and scope: later in-memory changes do not change earlier facts",()=>{
  const mutable={...newOwner,fields:{...newOwner.fields}};
  const ctx={...scope};
  const first=resolve("2026-12-01",[mutable],[],ctx);
  mutable.fields.managementFeeRuleVersionId="new-rule";
  ctx.propertyId="property-B";
  assert.deepEqual(first.fields.managementFeeRuleVersionId,field("owner","owner-v2","fee-v2"));
  assert.equal(first.scope.propertyId,"property-A");
});

test("MGT-83 AC2: every approved field independently accepts an explicit override, without requiring an owner profile",()=>{
  const values={rentCollector:"company",depositCustodian:"company",managementFeeRuleVersionId:"fee-own",electricityRuleVersionId:"electricity-own",payoutMethodVersionId:"payout-own"} as const;
  for(const key of FINANCIAL_FIELDS){
    const setting={...override,overrides:{[key]:values[key]}};
    const result=resolve("2026-12-01",[newOwner],[setting]);
    assert.deepEqual(result.fields[key],field("property","property-v1",values[key]));
    for(const inherited of FINANCIAL_FIELDS.filter(k=>k!==key))assert.deepEqual(result.fields[inherited],field("owner","owner-v2",newOwner.fields[inherited]!));
  }
  const result=resolve("2026-12-01",[],[{...override,overrides:values}],{...scope,ownerProfileId:null});
  assert.deepEqual(result.missingFields,[]);
  for(const key of FINANCIAL_FIELDS)assert.deepEqual(result.fields[key],field("property","property-v1",values[key]));
});
