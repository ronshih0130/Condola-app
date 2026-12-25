import { payeeStrings } from "@/i18n/payee";
import type { PayeeAccount } from "@/server/payee-rules";

/** The existing B-003 bank-account form fields, shared by Round 46's add-account sheet. */
export function PayeeAccountFields({ locale, country, account }: { locale: string; country: string; account?: PayeeAccount | null }) {
  const s=payeeStrings(locale);
  const fields = [
    ["holderName", s.holder, account?.holder_name, true],
    ["bankName", s.bank, account?.bank_name, country !== "TW"],
    ...(country === "TW" ? [
      ["bankCode", s.bankCode, account?.bank_code, true],
      ["branchCode", s.branchCode, account?.branch_code, true],
    ] : [
      ["swift", s.swift, account?.details.swift, false],
      ["routing", s.routing, account?.details.routing, false],
    ]),
    ["accountNumber", s.number, account?.account_number, true],
  ] as const;
  return <>{(fields as unknown as ReadonlyArray<readonly [string,string,string|null|undefined,boolean]>).map(([name,label,value,required])=>
    <label className="fg" key={name}>{label}<input className="inp" name={name} defaultValue={value ?? ""} required={required} />{name === "branchCode" ? <span className="hint" style={{ display: "block", marginBottom: 8 }}>{s.branchCodeHelp}</span> : null}</label>)}</>;
}
