"use client";

import React, { Fragment, useState, type FormEvent } from "react";
import { useLocale, useT } from "@/components/locale";
import { typedAccount, useKeptForm } from "@/components/payee-forms";
import { PendingSubmit } from "@/components/pending-submit";
import { brandV3OwnViewCopy } from "@/i18n/lanes/brand-v3-r5-ownview";
import { brandV4SettingsCopy } from "@/i18n/lanes/brand-v4-settings";
import { payeeStrings } from "@/i18n/payee";
import { actionOrgMail } from "@/server/auth-actions";
import type { OwnerPrivacy } from "@/server/privacy";
import { actionSavePayee, actionSetLeasePayee } from "@/server/payee-actions";
import type { PayeeAccount } from "@/server/payee-rules";
import type { Locale } from "@/i18n";
import { OwnerViewSwitches } from "../v3/m/settings/owner-view-switches";

/** One account. The fields and the save are today's; a refused save keeps what was typed. */
export function PayeeFormV4({ country, account, owners, first }: { country: string; account: PayeeAccount | null; owners: { id: string; display_name: string }[]; /** The company has no account of its own yet. */ first: boolean }) {
  const locale = useLocale(), t = useT(), s = payeeStrings(locale), c = brandV4SettingsCopy(locale);
  const [refused, action, pending] = useKeptForm(actionSavePayee), shown = refused ? typedAccount(refused.typed, account) : account, taiwan = country === "TW";
  // An owner's account can't be the company's default: the server refuses it, so the tick isn't offered while an owner is chosen.
  // The company's default stays the company's: handing it to an owner would leave every lease that follows it without an account. Make another one the default first.
  const keeps = !!account?.is_default_payee;
  const [picked, pick] = useState<string | null>(null), [ticked, tick] = useState<boolean | null>(null), ofOwner = !!(picked ?? shown?.owner_contact_id);
  const field = (name: string, label: string, value: string | null | undefined, required: boolean, number = false) => <label className="b4-f">{label}
    <input className="b4-inp" name={name} defaultValue={value ?? ""} required={required} inputMode={number ? "numeric" : undefined} aria-describedby={name === "branchCode" ? "set-branch-help" : undefined} /></label>;
  return <form className="b4-form" action={action} data-testid="payee-form">
    {account ? <input type="hidden" name="id" value={account.id} /> : null}
    <Fragment key={refused?.attempt ?? 0}>
      {!keeps && (owners.length || shown?.owner_contact_id) ? <label className="b4-f">{c.kind}<select className="b4-inp" name="ownerContactId" defaultValue={shown?.owner_contact_id ?? ""} onChange={event => pick(event.target.value)}><option value="">{s.company}</option>
        {owners.map(owner => <option key={owner.id} value={owner.id}>{`${s.owner}${c.separator}${owner.display_name}`}</option>)}</select></label> : null}
      {field("holderName", s.holder, shown?.holder_name, true)}{field("bankName", s.bank, shown?.bank_name, !taiwan)}
      {taiwan ? <div><div className="b4-set-two">{field("bankCode", s.bankCode, shown?.bank_code, true, true)}{field("branchCode", s.branchCode, shown?.branch_code, true, true)}</div><p className="b4-help" id="set-branch-help">{s.branchCodeHelp}</p></div>
        : <>{field("swift", s.swift, shown?.details.swift, false)}{field("routing", s.routing, shown?.details.routing, false)}</>}
      {field("accountNumber", s.number, shown?.account_number, true, taiwan)}
      {ofOwner ? <p className="b4-help" data-testid="payee-owner-no-default">{c.ownerNoDefault}</p>
        : <div><label className="b4-ck"><input aria-describedby="set-default-help" type="checkbox" name="isDefault" defaultChecked={ticked ?? (shown ? shown.is_default_payee : first)} onChange={event => tick(event.target.checked)} /><span>{s.defaultPayee}</span></label><p className="b4-help" id="set-default-help">{c.defaultMeans}</p></div>}
    </Fragment>
    {refused ? <p className="b4-err" role="alert" data-testid="payee-refused" key={`e${refused.attempt}`}>{refused.error === "invalid" ? s.saveRefused : t("i_generic")}</p> : null}
    <button className="b4-btn pri wide" type="submit" disabled={pending}>{s.save}</button>
  </form>;
}

/** MGT-212-AC4: what the tenant will see is said before saving. */
export function LeaseAccountFormV4({ leaseId, chosen, accounts, byDefault }: { leaseId: string; chosen: string | null; accounts: { id: string; label: string }[]; /** The company has a default account. */ byDefault: boolean }) {
  const locale = useLocale(), t = useT(), s = payeeStrings(locale), c = brandV4SettingsCopy(locale);
  const [refused, action, pending] = useKeptForm(actionSetLeasePayee), typed = refused?.typed.get("accountId"), shown = typeof typed === "string" ? typed : chosen ?? "";
  // Without a default, 「使用公司預設帳戶」 leaves the tenant without an account: then no new one is promised.
  const [picked, pick] = useState<string | null>(null), account = picked ?? shown;
  return <form className="b4-form" action={action} data-testid="lease-account-form"><input type="hidden" name="leaseId" value={leaseId} />
    <label className="b4-f">{c.account}<select className="b4-inp" key={refused?.attempt ?? 0} name="accountId" defaultValue={shown} onChange={event => pick(event.target.value)}><option value="">{s.inherit}</option>{accounts.map(account => <option key={account.id} value={account.id}>{account.label}</option>)}</select></label>
    {account || byDefault ? <p className="b4-note">{c.before}</p> : null}
    {refused ? <p className="b4-err" role="alert" data-testid="payee-refused" key={`e${refused.attempt}`}>{refused.error === "invalid" ? s.assignRefused : t("i_generic")}</p> : null}
    <button className="b4-btn pri wide" type="submit" disabled={pending}>{s.assign}</button>
  </form>;
}

/** The company's Email and phone. The page checks the Email the way the server does, so a mistake doesn't lose the phone number. */
export function ContactFormV4({ email, phone, refused }: { email: string; phone: string; refused: boolean }) {
  const t = useT(), [bad, setBad] = useState(refused);
  const check = (event: FormEvent<HTMLFormElement>) => {
    const typed = String(new FormData(event.currentTarget).get("contactEmail") ?? "").trim(), wrong = !!typed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed);
    setBad(wrong);
    if (wrong) { event.preventDefault(); event.currentTarget.querySelector<HTMLInputElement>("[name=contactEmail]")?.focus(); }
  };
  return <form className="b4-form" action={actionOrgMail} onSubmit={check} noValidate>
    <div><label className="b4-f">{t("i_mail_contact_email")}<input className="b4-inp" type="email" name="contactEmail" defaultValue={email} autoComplete="off" aria-invalid={bad || undefined} aria-describedby={bad ? "set-email-bad set-email-help" : "set-email-help"} data-testid="org-contact-email" /></label>
      {bad ? <p className="b4-err" id="set-email-bad" role="alert">{t("i_email")}</p> : null}<p className="b4-help" id="set-email-help">{t("i_mail_contact_hint")}</p></div>
    <label className="b4-f">{t("i_mail_contact_phone")}<input className="b4-inp" type="tel" name="contactPhone" defaultValue={phone} maxLength={40} autoComplete="off" /></label>
    <PendingSubmit className="b4-btn pri wide" idle={t("i_save")} pending={t("i_portal_working")} />
  </form>;
}

/** What owners can see: a tap saves at once, through the same request as today. */
export function OwnerViewV4({ locale, privacy }: { locale: Locale; privacy: OwnerPrivacy }) {
  const v = brandV3OwnViewCopy(locale), rows = [["showName", v.showName, v.showNameSub], ["showPhone", v.showPhone, v.showPhoneSub]] as const;
  return <OwnerViewSwitches locale={locale} privacy={privacy} draw={(state, toggle) => <div className="b4-set-see" aria-busy={state.saving ? true : undefined} data-testid="owner-view">
    {rows.map(([field, label, sub]) => <label className="b4-ck" key={field}><input type="checkbox" data-field={field} checked={state.shown[field]} aria-disabled={state.saving ? true : undefined} onChange={() => void toggle(field)} />
      <span>{label}<span className="b4-help b4-line">{sub}</span></span></label>)}
    {state.error ? <p className="b4-err" role="alert">{v.saveFailed}</p> : null}
    <p className="b4-m">{brandV4SettingsCopy(locale).ownerLease}</p></div>} />;
}
