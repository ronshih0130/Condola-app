import assert from "node:assert/strict";
import test from "node:test";
import {managementFeeDifference,managementFeeTarget,type ManagementFeePeriod,type ManagementFeeRule} from "./b049-management-fee-rules";

const refs={ruleId:"rule",ruleVersionId:"v1",profileVersionId:"profile-v1",propertyOverrideVersionId:null};
const collected:ManagementFeeRule={...refs,kind:"percent",basis:"collected_rent",rateBasisPoints:BigInt("1000")};
const billed:ManagementFeeRule={...refs,kind:"percent",basis:"billed_rent",rateBasisPoints:BigInt("1000")};
const fixed:ManagementFeeRule={...refs,kind:"fixed",basis:"flat",fixedAmountMinor:BigInt("150000")};
const full:ManagementFeePeriod={currency:"TWD",periodStart:"2026-11-01",periodEnd:"2026-11-30",invoiceState:"issued",fullPeriodRentMinor:BigInt("2200000"),billedPeriodRentMinor:BigInt("2200000"),confirmedRentMinor:BigInt("0")};
const on=(rule:ManagementFeeRule,period:Partial<ManagementFeePeriod>)=>managementFeeTarget(rule,{...full,...period});

test("MGT-59-AC1/2: 10% of NT$22,000 confirmed rent; partial NT$10,000 then difference; never exceed issued period rent",()=>{
  assert.equal(on(collected,{}).targetAmountMinor,BigInt("0"));
  const first=on(collected,{confirmedRentMinor:BigInt("1000000")});
  assert.equal(first.targetAmountMinor,BigInt("100000"));
  assert.deepEqual(managementFeeDifference(first,BigInt("0")),{kind:"accrue",amountMinor:BigInt("100000")});
  // Pure recognized-total difference only; same-allocation UNIQUE and concurrency are DB work.
  assert.deepEqual(managementFeeDifference(first,BigInt("100000")),{kind:"none",amountMinor:BigInt("0")});
  const final=on(collected,{confirmedRentMinor:BigInt("2200000")});
  assert.equal(final.targetAmountMinor,BigInt("220000"));
  assert.deepEqual(managementFeeDifference(final,BigInt("100000")),{kind:"accrue",amountMinor:BigInt("120000")});
  assert.equal(on(collected,{confirmedRentMinor:BigInt("2500000")}).targetAmountMinor,BigInt("220000"));
});
test("R4/MGT-59-AC2: cumulative whole-dollar rounding telescopes across very small payments, rather than double rounding",()=>{
  const rule:ManagementFeeRule={...collected,rateBasisPoints:BigInt("5000")};
  const period={fullPeriodRentMinor:BigInt("200"),billedPeriodRentMinor:BigInt("200")};
  const a=on(rule,{...period,confirmedRentMinor:BigInt("100")});
  const b=on(rule,{...period,confirmedRentMinor:BigInt("200")});
  assert.equal(a.targetAmountMinor,BigInt("100"));
  assert.equal(b.targetAmountMinor,BigInt("100"));
  assert.deepEqual(managementFeeDifference(b,a.targetAmountMinor),{kind:"none",amountMinor:BigInt("0")});
});
test("MGT-59-AC3: billed basis starts only with issued bill, ignores payment timing, and void reverses recognized billed fee",()=>{
  assert.equal(on(billed,{invoiceState:"not_issued"}).targetAmountMinor,BigInt("0"));
  const issued=on(billed,{});
  assert.equal(issued.targetAmountMinor,BigInt("220000"));
  assert.equal(on(billed,{confirmedRentMinor:BigInt("2000000")}).targetAmountMinor,issued.targetAmountMinor);
  const voided=on(billed,{invoiceState:"voided"});
  assert.equal(voided.targetAmountMinor,BigInt("0"));
  assert.deepEqual(managementFeeDifference(voided,issued.targetAmountMinor),{kind:"reverse_billed",amountMinor:BigInt("220000")});
  assert.deepEqual(managementFeeDifference(voided,BigInt("0")),{kind:"none",amountMinor:BigInt("0")});
});
test("MGT-59-AC4: fixed NT$1,500 prorated by actual issued rent ratio; percent naturally follows same period rent",()=>{
  const half={billedPeriodRentMinor:BigInt("1100000")};
  assert.equal(on(fixed,half).targetAmountMinor,BigInt("75000"));
  assert.equal(on(billed,half).targetAmountMinor,BigInt("110000"));
  assert.equal(on(collected,{...half,confirmedRentMinor:BigInt("2000000")}).targetAmountMinor,BigInt("110000"));
  assert.equal(on(fixed,{fullPeriodRentMinor:BigInt("300"),billedPeriodRentMinor:BigInt("100")}).targetAmountMinor,BigInt("50000"));
  const oneDollar:ManagementFeeRule={...fixed,fixedAmountMinor:BigInt("100")};
  assert.equal(on(oneDollar,{fullPeriodRentMinor:BigInt("200"),billedPeriodRentMinor:BigInt("100")}).targetAmountMinor,BigInt("100"));
  assert.equal(on(oneDollar,{fullPeriodRentMinor:BigInt("300"),billedPeriodRentMinor:BigInt("100")}).targetAmountMinor,BigInt("0"));
  assert.equal(on(fixed,{fullPeriodRentMinor:BigInt("0"),billedPeriodRentMinor:BigInt("0")}).targetAmountMinor,BigInt("0"));
  assert.equal(on(fixed,{invoiceState:"not_issued"}).targetAmountMinor,BigInt("0"));
});
test("Rounding/AC6: half up once to whole TWD; zero target creates no proposed fee; exact large bigint",()=>{
  const rate:ManagementFeeRule={...billed,rateBasisPoints:BigInt("10000")};
  for(const [amount,wanted] of [[BigInt("0"),BigInt("0")],[BigInt("49"),BigInt("0")],[BigInt("50"),BigInt("100")],[BigInt("149"),BigInt("100")],[BigInt("150"),BigInt("200")]]){
    const target=on(rate,{fullPeriodRentMinor:amount,billedPeriodRentMinor:amount});
    assert.equal(target.targetAmountMinor,wanted);
    assert.equal(managementFeeDifference(target,BigInt("0")).kind,wanted===BigInt("0")?"none":"accrue");
  }
  const huge=BigInt("9007199254740993");
  assert.equal(on(rate,{fullPeriodRentMinor:huge,billedPeriodRentMinor:huge}).targetAmountMinor,BigInt("9007199254741000"));
});
test("MGT-58/61: old target is immutable and retains exact version refs, new period uses a different explicit snapshot",()=>{
  const prior=managementFeeTarget(billed,full);
  const changed:ManagementFeeRule={...billed,ruleVersionId:"v2",profileVersionId:"profile-v2",propertyOverrideVersionId:"property-v2",rateBasisPoints:BigInt("800")};
  const next=on(changed,{periodStart:"2026-12-01",periodEnd:"2026-12-31"});
  assert.equal(prior.targetAmountMinor,BigInt("220000"));
  assert.equal(next.targetAmountMinor,BigInt("176000"));
  assert.equal(prior.rule.ruleVersionId,"v1");
  assert.equal(next.rule.propertyOverrideVersionId,"property-v2");
  assert.ok(Object.isFrozen(prior)&&Object.isFrozen(prior.rule)&&Object.isFrozen(prior.period));
});
test("Do not guess a collected correction/refund or non-void reduction; reject an altered target",()=>{
  const prior=on(collected,{confirmedRentMinor:BigInt("1000000")});
  const now=on(collected,{confirmedRentMinor:BigInt("500000")});
  assert.deepEqual(managementFeeDifference(now,prior.targetAmountMinor),{kind:"requires_reconciliation",reason:"target_below_recognized"});
  assert.deepEqual(managementFeeDifference(on(collected,{invoiceState:"voided"}),prior.targetAmountMinor),{kind:"requires_reconciliation",reason:"target_below_recognized"});
  assert.deepEqual(managementFeeDifference(on(fixed,{invoiceState:"voided"}),fixed.fixedAmountMinor),{kind:"requires_reconciliation",reason:"target_below_recognized"});
  assert.throws(()=>managementFeeDifference({...now,targetAmountMinor:BigInt("99")},BigInt("0")),/invalid_fee_target/);
  assert.deepEqual(managementFeeDifference(on(billed,{billedPeriodRentMinor:BigInt("1000000")}),BigInt("220000")),{kind:"requires_reconciliation",reason:"target_below_recognized"});
  assert.deepEqual(managementFeeDifference(on(billed,{invoiceState:"not_issued"}),BigInt("220000")),{kind:"requires_reconciliation",reason:"target_below_recognized"});
  assert.deepEqual(managementFeeDifference(on(billed,{}),BigInt("100050")),{kind:"requires_reconciliation",reason:"recognized_not_whole_dollar"});
  assert.deepEqual(managementFeeDifference(on(billed,{invoiceState:"voided"}),BigInt("100050")),{kind:"requires_reconciliation",reason:"recognized_not_whole_dollar"});
  assert.throws(()=>managementFeeDifference({...now,schema:"legacy"} as unknown as typeof now,BigInt("0")),/invalid_fee_target/);
  assert.throws(()=>managementFeeDifference(null as unknown as typeof now,BigInt("0")),/invalid_fee_target/);
});
test("Explicit exact facts: invalid values, dates, rule/basis, missing versions and other currency fail rather than default",()=>{
  assert.throws(()=>on(billed,{currency:"USD" as "TWD"}),/fee_currency_policy_required/);
  assert.throws(()=>on(billed,{periodStart:"2026-02-30"}),/invalid_fee_period/);
  assert.throws(()=>on(billed,{periodEnd:"2026-10-31"}),/invalid_fee_period/);
  assert.throws(()=>on(billed,{fullPeriodRentMinor:-BigInt("1")}),/invalid_fee_amount_minor/);
  assert.throws(()=>on(billed,{billedPeriodRentMinor:BigInt("2200001")}),/fee_period_rent_mismatch/);
  assert.throws(()=>on(billed,{confirmedRentMinor:1 as unknown as bigint}),/invalid_fee_amount_minor/);
  assert.throws(()=>on({...collected,rateBasisPoints:-BigInt("1")},{}),/invalid_fee_amount_minor/);
  assert.throws(()=>on({...collected,basis:"flat"} as unknown as ManagementFeeRule,{}),/invalid_fee_basis/);
  assert.throws(()=>on({...fixed,kind:"hybrid"} as unknown as ManagementFeeRule,{}),/invalid_fee_rule/);
  assert.throws(()=>on({...fixed,ruleVersionId:""},{}),/fee_version_required/);
  assert.throws(()=>on({...fixed,propertyOverrideVersionId:" "},{}),/fee_version_required/);
  // MGT-87: an owner with no financial profile yet, fee rule from a property override (Gemini R1 finding).
  const overrideOnly=on({...fixed,profileVersionId:null,propertyOverrideVersionId:"property-v1"},{});
  assert.equal(overrideOnly.rule.profileVersionId,null);
  assert.equal(overrideOnly.rule.propertyOverrideVersionId,"property-v1");
  assert.throws(()=>on({...fixed,profileVersionId:null,propertyOverrideVersionId:null},{}),/fee_version_required/);
  // Identifiers must already be trimmed, as in the property-settings resolver.
  assert.throws(()=>on({...fixed,ruleVersionId:" v1"},{}),/fee_version_required/);
  assert.throws(()=>on({...fixed,profileVersionId:"profile-v1 "},{}),/fee_version_required/);
  assert.throws(()=>on({...fixed,basis:"collected_rent"} as unknown as ManagementFeeRule,{}),/invalid_fee_basis/);
  assert.throws(()=>on(billed,{invoiceState:"draft" as "issued"}),/invalid_fee_invoice_state/);
  assert.throws(()=>on({...collected,rateBasisPoints:BigInt("100001")},{}),/fee_rate_out_of_range/);
  assert.equal(on({...billed,rateBasisPoints:BigInt("100000")},{fullPeriodRentMinor:BigInt("100"),billedPeriodRentMinor:BigInt("100")}).targetAmountMinor,BigInt("1000"));
  assert.throws(()=>on(billed,{fullPeriodRentMinor:BigInt("9223372036854775808"),billedPeriodRentMinor:BigInt("0")}),/fee_amount_out_of_range/);
  assert.throws(()=>on({...billed,rateBasisPoints:BigInt("100000")},{fullPeriodRentMinor:BigInt("9223372036854775807"),billedPeriodRentMinor:BigInt("9223372036854775807")}),/fee_amount_out_of_range/);
  assert.throws(()=>managementFeeDifference(on(billed,{}),-BigInt("1")),/invalid_fee_amount_minor/);
});
