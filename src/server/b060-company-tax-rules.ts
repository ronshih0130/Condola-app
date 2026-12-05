import { validateTaiwanTaxId } from "./vendor-onboarding-rules";

/** Approved MGT-119-AC3–AC6. This is an advisory format check, not
 * confirmation of a company's registration, ownership, or authority.
 * Never infer a country from a missing/unsupported code. */
export type CompanyTaxReview = {
  raw: string;
  country: string | null;
  result: "empty" | "unchecked" | "format_ok" | "needs_review";
  blocksSave: false;
};

const validators: Readonly<Record<string, (value:string)=>boolean>> = Object.freeze({
  TW: validateTaiwanTaxId,
});
export function companyTaxReview(raw:string,countryCode:string|null|undefined):CompanyTaxReview{
 const country=countryCode?.trim().toUpperCase()||null;
 const value=raw.trim();
 const validator=country&&Object.hasOwn(validators,country)?validators[country]:undefined;
 const result=!value?"empty":!validator?"unchecked":validator(value)?"format_ok":"needs_review";
 // Keep the supplied value; neither an unchecked country nor failed
 // checksum is a required-field gate. No registry lookup or write.
 return {raw,country,result,blocksSave:false};
}
