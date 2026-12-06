/**
 * B049 MF-B1 (MGT-57/58/59/61, R2–R6/G3–G5/G7, approved 2026-11-10).
 * Pure TWD target calculation from the exact frozen period/profile/rule facts.
 * This does not choose a rule version, query allocations, post an accrual/reversal,
 * check authority, or implement source-id idempotency. Those are transactional
 * requirements of the future B049 persistence layer.
 */
export type ManagementFeeRule = Readonly<{
  ruleId: string;
  ruleVersionId: string;
  /** Null when the owner has no financial profile yet (MGT-87) and the rule comes from a property override. */
  profileVersionId: string | null;
  propertyOverrideVersionId: string | null;
} & (
  | {kind: "percent"; basis: "collected_rent" | "billed_rent"; rateBasisPoints: bigint}
  | {kind: "fixed"; basis: "flat"; fixedAmountMinor: bigint}
)>;
export type ManagementFeePeriod = Readonly<{
  currency: "TWD";
  periodStart: string;
  periodEnd: string;
  invoiceState: "not_issued" | "issued" | "voided";
  /** Rent only: never deposits, utilities, fees, credits, or whole payment totals. */
  fullPeriodRentMinor: bigint;
  billedPeriodRentMinor: bigint;
  confirmedRentMinor: bigint;
}>;
export type ManagementFeeTarget = Readonly<{
  schema: "b049-management-fee-v1";
  rule: ManagementFeeRule;
  period: ManagementFeePeriod;
  /** Collected basis capped at issued rent in this period; flat uses the period rent ratio. */
  basisAmountMinor: bigint;
  targetAmountMinor: bigint;
}>;
export type ManagementFeeDifference =
  | Readonly<{kind: "none"; amountMinor: bigint}>
  | Readonly<{kind: "accrue"; amountMinor: bigint}>
  | Readonly<{kind: "reverse_billed"; amountMinor: bigint}>
  | Readonly<{kind: "requires_reconciliation"; reason: "target_below_recognized" | "recognized_not_whole_dollar"}>;

// Storage already defines percent_bp 0..100000 and PostgreSQL bigint minor units.
const MAX_AMOUNT_MINOR=BigInt("9223372036854775807");
const MAX_RATE_BP=BigInt("100000");
const WHOLE_TWD_MINOR=BigInt("100");
const requireNonnegative=(value:bigint)=>{
  if(typeof value!=="bigint" || value<BigInt("0"))throw new Error("invalid_fee_amount_minor");
  if (value>MAX_AMOUNT_MINOR) throw new Error("fee_amount_out_of_range");
};
// Same contract as the property-settings resolver: non-empty and already trimmed.
function reference(value:string){
  if(typeof value!=="string" || !value || value.trim()!==value)throw new Error("fee_version_required");
}
function date(value:string){
  if(typeof value!=="string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))throw new Error("invalid_fee_period");
  const parsed=new Date(value+"T00:00:00Z");
  if(!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10)!==value)throw new Error("invalid_fee_period");
}
function freezeRule(input:ManagementFeeRule):ManagementFeeRule{
  reference(input.ruleId);reference(input.ruleVersionId);
  if(input.profileVersionId!==null)reference(input.profileVersionId);
  if(input.propertyOverrideVersionId!==null)reference(input.propertyOverrideVersionId);
  // Provenance needs at least one source version: the owner profile or a property override.
  if(input.profileVersionId===null && input.propertyOverrideVersionId===null)throw new Error("fee_version_required");
  const refs={ruleId:input.ruleId,ruleVersionId:input.ruleVersionId,profileVersionId:input.profileVersionId,propertyOverrideVersionId:input.propertyOverrideVersionId};
  if(input.kind==="percent"){
    if(input.basis!=="collected_rent" && input.basis!=="billed_rent")throw new Error("invalid_fee_basis");
    requireNonnegative(input.rateBasisPoints);
    if(input.rateBasisPoints>MAX_RATE_BP)throw new Error("fee_rate_out_of_range");
    return Object.freeze({...refs,kind:input.kind,basis:input.basis,rateBasisPoints:input.rateBasisPoints});
  }
  if(input.kind==="fixed"){
    if(input.basis!=="flat")throw new Error("invalid_fee_basis");
    requireNonnegative(input.fixedAmountMinor);
    return Object.freeze({...refs,kind:input.kind,basis:input.basis,fixedAmountMinor:input.fixedAmountMinor});
  }
  throw new Error("invalid_fee_rule");
}
function freezePeriod(period:ManagementFeePeriod):ManagementFeePeriod{
  // PR-approved specification uses whole NT-dollar rounding. Other currencies
  // require their own approved rules; do not silently apply a TWD assumption.
  if(period.currency!=="TWD")throw new Error("fee_currency_policy_required");
  date(period.periodStart);date(period.periodEnd);
  if(period.periodEnd<period.periodStart)throw new Error("invalid_fee_period");
  if(!["not_issued","issued","voided"].includes(period.invoiceState))throw new Error("invalid_fee_invoice_state");
  requireNonnegative(period.fullPeriodRentMinor);
  requireNonnegative(period.billedPeriodRentMinor);
  requireNonnegative(period.confirmedRentMinor);
  if(period.billedPeriodRentMinor>period.fullPeriodRentMinor)throw new Error("fee_period_rent_mismatch");
  return Object.freeze({
    currency:period.currency,periodStart:period.periodStart,periodEnd:period.periodEnd,invoiceState:period.invoiceState,
    fullPeriodRentMinor:period.fullPeriodRentMinor,billedPeriodRentMinor:period.billedPeriodRentMinor,confirmedRentMinor:period.confirmedRentMinor,
  });
}
/** Round the rational value in minor units once, half-up to a whole NT dollar. */
function roundDollar(numerator:bigint, denominator:bigint):bigint{
  const unit=WHOLE_TWD_MINOR*denominator;
  const rounded=((numerator+unit/BigInt("2"))/unit)*WHOLE_TWD_MINOR;
  requireNonnegative(rounded);
  return rounded;
}
const min=(a:bigint,b:bigint)=>a<b?a:b;

/**
 * Cumulative target, not the fee for this one payment: incremental rounded
 * differences telescope to the whole-period amount, including many partial
 * payments. A draft/void source never creates a new fee.
 */
export function managementFeeTarget(providedRule:ManagementFeeRule, providedPeriod:ManagementFeePeriod):ManagementFeeTarget{
  const rule=freezeRule(providedRule),period=freezePeriod(providedPeriod);
  const issued=period.invoiceState==="issued";
  let basisAmountMinor=BigInt("0"),targetAmountMinor=BigInt("0");
  if(issued){
    if(rule.kind==="percent"){
      basisAmountMinor=rule.basis==="collected_rent"
        ? min(period.confirmedRentMinor,period.billedPeriodRentMinor)
        : period.billedPeriodRentMinor;
      targetAmountMinor=roundDollar(basisAmountMinor*rule.rateBasisPoints,BigInt("10000"));
    }else{
      basisAmountMinor=period.billedPeriodRentMinor;
      if(period.fullPeriodRentMinor>BigInt("0")){
        targetAmountMinor=roundDollar(rule.fixedAmountMinor*basisAmountMinor,period.fullPeriodRentMinor);
      }
    }
  }
  return Object.freeze({schema:"b049-management-fee-v1",rule,period,basisAmountMinor,targetAmountMinor});
}

/**
 * Non-writing difference against a caller-supplied immutable recognized total.
 * Billed-basis invoice void has the approved reversal target; reductions of other
 * kinds are detected, not guessed or auto-offset. No source allocation or
 * concurrency/idempotency guarantee is provided by pure math.
 */
export function managementFeeDifference(target:ManagementFeeTarget, recognizedMinor:bigint):ManagementFeeDifference{
  requireNonnegative(recognizedMinor);
  if(!target || typeof target!=="object" || target.schema!=="b049-management-fee-v1" || !target.rule || typeof target.rule!=="object" || !target.period || typeof target.period!=="object")throw new Error("invalid_fee_target");
  // Recompute from explicit facts so a modified passed-in target cannot drive a decision.
  const checked=managementFeeTarget(target.rule,target.period);
  if(checked.targetAmountMinor!==target.targetAmountMinor || checked.basisAmountMinor!==target.basisAmountMinor)throw new Error("invalid_fee_target");
  if(recognizedMinor%WHOLE_TWD_MINOR!==BigInt("0"))return Object.freeze({kind:"requires_reconciliation",reason:"recognized_not_whole_dollar"});
  const change=checked.targetAmountMinor-recognizedMinor;
  if(change===BigInt("0"))return Object.freeze({kind:"none",amountMinor:BigInt("0")});
  if(change>BigInt("0"))return Object.freeze({kind:"accrue",amountMinor:change});
  if(checked.period.invoiceState==="voided" && checked.rule.basis==="billed_rent"){
    return Object.freeze({kind:"reverse_billed",amountMinor:-change});
  }
  // Collected-basis corrections/refunds, changed rent and inconsistent snapshots
  // need a source-backed reconciliation contract, not an automatic negative fee.
  return Object.freeze({kind:"requires_reconciliation",reason:"target_below_recognized"});
}
