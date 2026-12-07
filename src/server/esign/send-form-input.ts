import type { SendInput3 } from "./v3";

export class InvalidSigningField extends Error {}

/** The same form fields are used by 送出簽署 and the lease-create wizard. */
export function signingFormText(form: FormData, key: string) {
  const value = form.get(key);
  if (typeof value !== "string" || value.length > 50000) throw new InvalidSigningField("Invalid field");
  return value;
}

export async function parseSigningForm(form: FormData): Promise<Omit<SendInput3, "leaseId">> {
  const pdf = form.get("pdf");
  if (!(pdf instanceof File) || pdf.size > 7 * 1024 * 1024) throw new InvalidSigningField("PDF required");
  const pair = signingFormText(form, "pair");
  if (pair !== "company_tenant" && pair !== "owner_tenant") throw new InvalidSigningField("Signing pair required");
  const company = form.get("companySignerId");
  const signBy = form.has("signBy") ? signingFormText(form, "signBy") : undefined;
  return {
    pair, companySignerId: typeof company === "string" && company ? company : undefined,
    pdf: new Uint8Array(await pdf.arrayBuffer()), signBy,
    foreign: form.getAll("foreign").filter((v): v is string => typeof v === "string"),
  };
}
