"use client";
import React, { useActionState, useEffect, useRef, useState } from "react";
import { actionConfirmSupabase, actionConfirmSupabaseHash, actionConfirmToken } from "@/server/signup-actions";
import { signupV3Copy as c } from "@/i18n/lanes/brand-v3-signup";
import { resendSignupV3 } from "@/server/signup-v3";
import { SignupShell } from "./signup-shell";
export function ConfirmV3({token="",tokenHash="",type="signup",expired=false}: {token?:string;tokenHash?:string;type?:"signup"|"email";expired?:boolean}) {
  const credential=useRef(""); const [hasFragment,setHasFragment]=useState(false),[pending,setPending]=useState(false);
  useEffect(()=>{
    const access=new URLSearchParams(window.location.hash.slice(1)).get("access_token");
    if(access){credential.current=access;window.history.replaceState(window.history.state,"",window.location.pathname+window.location.search);setHasFragment(true);}
    // The ref is discarded on unmount; do not erase it in StrictMode effect replay.
  },[]);
  return <SignupShell step={2} title={c.confirm}>{!expired && <p>{c.confirmHint}</p>}
    {expired ? <ExpiredV3 /> : <form action={async()=>{
      if(pending)return;setPending(true);
      try {if(hasFragment) await actionConfirmSupabase(credential.current);
      else {const form=new FormData();if(tokenHash){form.set("token_hash",tokenHash);form.set("type",type);await actionConfirmSupabaseHash(form);}else{form.set("token",token);await actionConfirmToken(form);}}}
      finally {setPending(false);}
    }}><button className="btn pri" disabled={pending || !(hasFragment||token||tokenHash)}>{c.confirm}</button></form>}
  </SignupShell>;
}
/** The link is old or used: sign in, or get a new mail. The answer is the same for every address. */
function ExpiredV3() {
  const [email, setEmail] = useState("");
  const [resent, resend, resending] = useActionState(resendSignupV3, "");
  return <div className="col signup-v3-expired">
    <p role="alert" data-testid="signup-expired">{c.expired}</p>
    <p>{c.expiredNext}</p>
    <form action={resend}>
      <label>{c.email}<input name="email" type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} data-testid="expired-email" /></label>
      {resent === "ack" && <p role="status">{c.acknowledgement}</p>}
      {resent === "load" && <p role="alert">{c.loadFailed}</p>}
      <button className="btn pri" disabled={resending} data-testid="signup-resend">{c.resend}</button>
    </form>
    <a href="/login">{c.signIn}</a>
  </div>;
}
