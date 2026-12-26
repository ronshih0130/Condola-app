"use client";
import React, { useActionState, useState } from "react";
import { signupV3Copy as c } from "@/i18n/lanes/brand-v3-signup";
import { changeSignupEmailV3, resendSignupV3 } from "@/server/signup-v3";
import { ImplicitSubmitSink, blockImplicitEnter } from "@/components/form-enter";
import { SignupShell } from "./signup-shell";
export function VerifyV3({email,withheld=false,changed=false,error}: {email:string;withheld?:boolean;changed?:boolean;error?:string}) {
  const [nextEmail,setNextEmail]=useState("");
  const [expanded,setExpanded]=useState(false);
  const [resent,resend,resending]=useActionState(resendSignupV3,"");
  const [failure,change,changing]=useActionState(changeSignupEmailV3,"");
  return <SignupShell step={2} title={withheld ? c.withheldTitle : c.verify}>
    <p>{withheld ? c.withheld : resent === "ack" ? c.acknowledgement : error ? null : c.verifyBody(email)}</p>
    {changed && !withheld && <p role="status">{c.changed}</p>}{error && !withheld && !resent && <p role="alert">{error === "wait" ? c.throttle : c.saveFailed}</p>}
    {resent === "load" && <p role="alert">{c.loadFailed}</p>}
    <form action={resend}><input type="hidden" name="email" value={email}/><button className="btn" disabled={resending}>{resent === "load" ? c.retry : c.resend}</button></form>
    <button type="button" className="btn" onClick={()=>setExpanded(true)} disabled={expanded}>{c.change}</button>
    {expanded && <form action={change} onKeyDownCapture={event => {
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
      <input type="hidden" name="email" value={email}/>
      <label>{c.nextEmail}<input name="nextEmail" value={nextEmail} onChange={e=>setNextEmail(e.target.value)} type="email" required autoFocus/></label>
      <label>{c.password}<input name="password" type="password" required autoComplete="current-password"/></label>
      {failure && <p role="alert">{failure === "load" ? c.loadFailed : failure === "wait" ? c.throttle : failure === "mail_limit" ? c.mailLimit : failure === "recipient" ? c.withheld : c.saveFailed}</p>}
      <button type="submit" data-testid="signup-primary" className="btn" disabled={changing}>{failure === "load" ? c.retry : c.resend}</button>
      <button type="button" className="btn" disabled={changing} onClick={()=>setExpanded(false)}>{c.cancel}</button>
    </form>}
  </SignupShell>;
}
