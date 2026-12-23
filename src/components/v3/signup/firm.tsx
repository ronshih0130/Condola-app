"use client";
import React, { useActionState, useCallback, useState, useEffect } from "react";
import { useShownTerms } from "@/components/shown-terms";
import { TERMS_CHANGED } from "@/lib/shown-terms";
import type { PartnerTextRefusal } from "@/server/partner-consent";
import { PartnerConsentFields } from "@/components/partner-consent-form";
import type { SelectedPartnerDocument } from "@/server/partner-consent-rules";
import { useT, useLocale } from "@/components/locale";
import { useRouter } from "next/navigation";
import { offeredCountries } from "@/countries";
import { signupV3Copy as c } from "@/i18n/lanes/brand-v3-signup";
import { createFirmV3 } from "@/server/signup-v3";
import { ImplicitSubmitSink, blockImplicitEnter } from "@/components/form-enter";
import { SignupShell } from "./signup-shell";
export function FirmV3({partnerDocuments:served=[],error:opened}:{partnerDocuments?:SelectedPartnerDocument[]|null;error?:string}) {
  const t=useT();const locale=useLocale();
  const [partnerChecked,setPartnerChecked]=useState(false),[partnerAuthority,setPartnerAuthority]=useState(false);
  const router=useRouter();
  const [name,setName]=useState(""),[contact,setContact]=useState(""),[phone,setPhone]=useState("");
  const terms=useShownTerms<PartnerTextRefusal>("",useCallback(()=>{setPartnerChecked(false);setPartnerAuthority(false);},[]));
  const partnerDocuments=terms.current?.documents ?? served;
  const [error,action,pending]=useActionState(async (previous:string,form:FormData)=>await terms.send(()=>createFirmV3(previous,form)) ?? "","");
  const created=error.startsWith("created:");
  useEffect(()=>{
    if(!created)return;
    const timer=setTimeout(()=>router.replace("/signup/waiting"),3000);
    return ()=>clearTimeout(timer);
  },[created,router]);
  return <SignupShell step={3} title={c.firm}><form action={action} ref={terms.ref} onKeyDownCapture={event => {
      // Keep explicit keyboard activation of the primary submit button.
      if (event.target instanceof HTMLButtonElement && event.target.dataset.testid === "signup-primary") return;
      blockImplicitEnter(event);
    }} onSubmit={event => {
      const submitter = (event.nativeEvent as SubmitEvent).submitter;
      if (!(submitter instanceof HTMLButtonElement) || submitter.dataset.testid !== "signup-primary") {
        event.preventDefault();
      }
    }}>
    <ImplicitSubmitSink />
    <label>{c.name}<input name="name" value={name} onChange={e=>setName(e.target.value)} required autoFocus/></label>
    <label>{c.country}<select name="country" defaultValue="TW">{offeredCountries().map(country => <option key={country.code} value={country.code}>{t(country.nameKey)}</option>)}</select></label>
    <label>{c.contact}<input name="contactName" maxLength={200} value={contact} onChange={e=>setContact(e.target.value)} autoComplete="name" required/></label>
    <label>{c.phone}<input name="phone" value={phone} onChange={e=>setPhone(e.target.value)} type="tel" autoComplete="tel" required/></label>
    <p>{c.admin}</p>
    {partnerDocuments === null && <p role="alert">{c.loadFailed}</p>}
    {Boolean(partnerDocuments?.length) && <PartnerConsentFields changed={terms.refusal ? "privacy" : opened === TERMS_CHANGED ? "unknown" : undefined} again={terms.reopened} locale={locale} documents={partnerDocuments!} checked={partnerChecked} authority={partnerAuthority} onChange={setPartnerChecked} onAuthorityChange={setPartnerAuthority}/>}
{error && !created && <p role="alert">{error === "contactName" ? t("i_step_incomplete", { field: c.contact }) : c.saveFailed}</p>}
    {created && <div role="status">{error.includes("duplicate") && <p>{c.duplicate}</p>}{error.includes("lost") && <p>{c.lost}</p>}</div>}
    <button type="submit" data-testid="signup-primary" className="btn pri" disabled={pending || created || partnerDocuments === null || (Boolean(partnerDocuments?.length) && !(partnerChecked && partnerAuthority))}>{error && !created ? c.retry : c.createFirm}</button>
  </form></SignupShell>;
}
