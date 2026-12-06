/**
 * B049 / MGT-83 AC1–AC6 (approved 2026-11-11): five financial fields,
 * property override > owner setting, individual inheritance, next-period
 * versions. Pure resolver only. No fee or payment writes, authorization,
 * default creation, effective-date calculation, or custody restamping.
 *
 * Rule/method values are opaque already-admitted version references, not
 * guesses at electricity/payout policy or account identifiers. The future
 * persistence adapter must bind them to authoritative scoped rows.
 */
export type FinancialFields = Readonly<{
  rentCollector: "owner" | "company";
  depositCustodian: "owner" | "company";
  managementFeeRuleVersionId: string;
  electricityRuleVersionId: string;
  payoutMethodVersionId: string;
}>;
export const FINANCIAL_FIELDS = Object.freeze([
  "rentCollector", "depositCustodian", "managementFeeRuleVersionId", "electricityRuleVersionId", "payoutMethodVersionId",
] as const satisfies readonly (keyof FinancialFields)[]);
export type FinancialField = keyof FinancialFields;
export type FinancialScope = Readonly<{ orgId: string; ownerContactId: string; ownerProfileId: string | null; propertyId: string }>;
type EffectiveVersion = Readonly<{
  orgId: string; ownerContactId: string; versionId: string;
  /** [effectiveFrom, effectiveTo), dates supplied by the PE-approved period/version writer. */
  effectiveFrom: string; effectiveTo: string | null;
}>;
export type OwnerFinancialVersion = EffectiveVersion & Readonly<{ ownerProfileId: string; fields: Partial<FinancialFields> }>;
export type PropertyFinancialOverrideVersion = EffectiveVersion & Readonly<{
  propertyId: string;
  /** Only explicitly overridden fields are present. Empty = restore all to inherit at this version date. */
  overrides: Partial<FinancialFields>;
}>;
export type FieldResolution<K extends FinancialField> =
  | Readonly<{ state: "configured"; source: "owner" | "property"; sourceVersionId: string; value: FinancialFields[K] }>
  | Readonly<{ state: "missing" }>;
export type FinancialResolution = Readonly<{
  schema: "b049-property-financial-v1";
  scope: FinancialScope;
  effectiveOn: string;
  ownerProfileVersionId: string | null;
  propertyOverrideVersionId: string | null;
  fields: Readonly<{ [K in FinancialField]: FieldResolution<K> }>;
  missingFields: readonly FinancialField[];
  hasPropertyOverride: boolean;
}>;

const fieldNames: ReadonlySet<string> = new Set(FINANCIAL_FIELDS);
const own = (map: object, field: string) => Object.prototype.hasOwnProperty.call(map, field);
function reference(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.trim()!==value) throw new Error("financial_reference_required");
}
function day(value: string) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("invalid_financial_effective_date");
  const date = new Date(value + "T00:00:00Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10)!==value) throw new Error("invalid_financial_effective_date");
}
function fieldsValid(values: Partial<FinancialFields>) {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("invalid_financial_fields");
  // Future persisted adapter supplies a plain value map; reject exotic objects/extra keys.
  const prototype=Object.getPrototypeOf(values);
  if((prototype!==Object.prototype && prototype!==null) || Object.getOwnPropertySymbols(values).length)throw new Error("invalid_financial_fields");
  for (const key of Object.getOwnPropertyNames(values)) {
    if (!fieldNames.has(key)) throw new Error("unknown_financial_field");
    const descriptor=Object.getOwnPropertyDescriptor(values,key);
    if(!descriptor || !("value" in descriptor))throw new Error("invalid_financial_fields");
    const value = values[key as FinancialField];
    if (key === "rentCollector" || key === "depositCustodian") {
      if (value !== "owner" && value !== "company") throw new Error("invalid_financial_party");
    } else reference(value);
  }
}
function select<T extends EffectiveVersion>(versions: readonly T[], on: string, validate: (version: T) => void): T | null {
  for (const row of versions) {
    reference(row.versionId);
    day(row.effectiveFrom);
    if (row.effectiveTo !== null) {
      day(row.effectiveTo);
      if (row.effectiveTo <= row.effectiveFrom) throw new Error("invalid_financial_effective_period");
    }
    validate(row);
  }
  const ordered = [...versions].sort((a,b) => a.effectiveFrom<b.effectiveFrom ? -1 : a.effectiveFrom>b.effectiveFrom ? 1 : 0);
  const seen = new Set<string>();
  for (let i=0;i<ordered.length;i++) {
    const row = ordered[i], previous = ordered[i-1];
    if (seen.has(row.versionId)) throw new Error("duplicate_financial_version");
    seen.add(row.versionId);
    if(previous && (previous.effectiveTo===null || previous.effectiveTo>row.effectiveFrom)) {
      throw new Error("overlapping_financial_periods");
    }
  }
  return ordered.find(row => row.effectiveFrom<=on && (row.effectiveTo===null || on<row.effectiveTo)) ?? null;
}

export function resolvePropertyFinancialSettings(
  ownerVersions: readonly OwnerFinancialVersion[],
  propertyVersions: readonly PropertyFinancialOverrideVersion[],
  scope: FinancialScope,
  effectiveOn: string,
): FinancialResolution {
  reference(scope.orgId); reference(scope.ownerContactId); if(scope.ownerProfileId!==null)reference(scope.ownerProfileId); reference(scope.propertyId);
  day(effectiveOn);
  const ownerScope = (row: EffectiveVersion) =>
    row.orgId===scope.orgId && row.ownerContactId===scope.ownerContactId;
  // Scope all candidate timelines before selection. An unrelated org/owner/profile/property
  // is never a fallback for a missing or expired value.
  const owner = select(ownerVersions.filter(row=>ownerScope(row) && scope.ownerProfileId!==null && row.ownerProfileId===scope.ownerProfileId), effectiveOn, row => fieldsValid(row.fields));
  // MGT-83 / MGT-87: a linked owner can have no profile yet while explicit property settings exist.
  // Creating/replacing that owner profile must not erase overrides on the same property + owner.
  const property = select(propertyVersions.filter(row => ownerScope(row) && row.propertyId===scope.propertyId), effectiveOn, row=>fieldsValid(row.overrides));
  const resolveField = <K extends FinancialField>(field: K): FieldResolution<K> => {
    if(property && own(property.overrides,field)) {
      return Object.freeze({state:"configured",source:"property",sourceVersionId:property.versionId,value:property.overrides[field]!});
    }
    if(owner && own(owner.fields,field)) {
      return Object.freeze({state:"configured",source:"owner",sourceVersionId:owner.versionId,value:owner.fields[field]!});
    }
    return Object.freeze({state:"missing"});
  };
  const fields = Object.freeze({
    rentCollector: resolveField("rentCollector"), depositCustodian: resolveField("depositCustodian"),
    managementFeeRuleVersionId: resolveField("managementFeeRuleVersionId"), electricityRuleVersionId: resolveField("electricityRuleVersionId"),
    payoutMethodVersionId: resolveField("payoutMethodVersionId"),
  });
  const missingFields=Object.freeze(FINANCIAL_FIELDS.filter(key=>fields[key].state==="missing"));
  const hasPropertyOverride=FINANCIAL_FIELDS.some(key=>{const value=fields[key];return value.state==="configured"&&value.source==="property";});
  return Object.freeze({
    schema:"b049-property-financial-v1",scope:Object.freeze({orgId:scope.orgId,ownerContactId:scope.ownerContactId,ownerProfileId:scope.ownerProfileId,propertyId:scope.propertyId}),effectiveOn,
    ownerProfileVersionId:owner?.versionId??null,propertyOverrideVersionId:property?.versionId??null,
    fields,missingFields,hasPropertyOverride,
  });
}
