"use client";

import { Fragment, useActionState } from "react";
import { payeeStrings } from "@/i18n/payee";
import type { PayeeAccount, PayeeSaveRefusal } from "@/server/payee-rules";
import { PayeeAccountFields } from "./payee-account-fields";
import { isNextRedirect } from "./submit-once";

type Save = (form: FormData) => Promise<PayeeSaveRefusal>;
/** A refused save and what was in the form. It lives in this page only: the server never sends an account number back. */
type Refused = { error: PayeeSaveRefusal["error"]; typed: FormData; attempt: number } | null;

export function useKeptForm(save: Save) {
  return useActionState(async (previous: Refused, form: FormData): Promise<Refused> => {
    // A save that never got an answer keeps the form too. A finished save leaves by redirect.
    const result = await save(form).catch((error: unknown): PayeeSaveRefusal => { if (isNextRedirect(error)) throw error; return { error: "failed" }; });
    return { error: result.error, typed: form, attempt: (previous?.attempt ?? 0) + 1 };
  }, null);
}

function Refusal({ refused, invalid, failed }: { refused: Refused; invalid: string; failed: string }) {
  if (!refused) return null;
  return <div className="alert bad" role="alert" data-testid="payee-refused" key={refused.attempt}>{refused.error === "invalid" ? invalid : failed}</div>;
}

/** Fields start from their default again after each send, so a refused save makes what was typed the default. */
export function typedAccount(typed: FormData, account: PayeeAccount | null): PayeeAccount {
  const text = (name: string) => { const value = typed.get(name); return typeof value === "string" ? value : ""; };
  return {
    id: account?.id ?? "", holder_name: text("holderName"), bank_name: text("bankName"), bank_code: text("bankCode"),
    branch_code: text("branchCode"), account_number: text("accountNumber"), account_last5: null,
    owner_contact_id: text("ownerContactId") || null, is_default_payee: typed.get("isDefault") === "on",
    details: { swift: text("swift"), routing: text("routing") },
  };
}

export function PayeeAccountForm({ locale, country, account, owners, failed, save }: {
  locale: string; country: string; account: PayeeAccount | null; owners: { id: string; display_name: string }[]; failed: string; save: Save;
}) {
  const s = payeeStrings(locale);
  const [refused, action, pending] = useKeptForm(save);
  const shown = refused ? typedAccount(refused.typed, account) : account;
  return (
    <form action={action}>
      <h4>{account ? account.holder_name || account.bank_name || s.company : s.create}</h4>
      {account ? <input type="hidden" name="id" value={account.id} /> : null}
      <Fragment key={refused?.attempt ?? 0}>
        <PayeeAccountFields locale={locale} country={country} account={shown} />
        <label className="fg">
          {s.owner}
          <select name="ownerContactId" defaultValue={shown?.owner_contact_id ?? ""}>
            <option value="">{s.company}</option>
            {owners.map((owner) => <option key={owner.id} value={owner.id}>{owner.display_name}</option>)}
          </select>
        </label>
        <label className="row">
          <input name="isDefault" type="checkbox" defaultChecked={shown?.is_default_payee ?? false} />
          {s.defaultPayee}
        </label>
      </Fragment>
      <Refusal refused={refused} invalid={s.saveRefused} failed={failed} />
      <button className="btn pri" type="submit" disabled={pending}>{s.save}</button>
    </form>
  );
}

export function LeasePayeeForm({ locale, lease, accounts, failed, save }: {
  locale: string; lease: { id: string; label?: string; payee_bank_account_id: string | null };
  accounts: { id: string; label: string }[]; failed: string; save: Save;
}) {
  const s = payeeStrings(locale);
  const [refused, action, pending] = useKeptForm(save);
  const chosen = refused ? refused.typed.get("accountId") : lease.payee_bank_account_id;
  return (
    <form action={action}>
      <label>{s.lease}{locale === "zh-TW" ? "：" : ": "}{lease.label || s.lease}</label>
      <input name="leaseId" type="hidden" value={lease.id} />
      <select key={refused?.attempt ?? 0} name="accountId" defaultValue={typeof chosen === "string" ? chosen : ""}>
        <option value="">{s.inherit}</option>
        {accounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}
      </select>
      <Refusal refused={refused} invalid={s.assignRefused} failed={failed} />
      <button className="btn" type="submit" disabled={pending}>{s.assign}</button>
    </form>
  );
}
