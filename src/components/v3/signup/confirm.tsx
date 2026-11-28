"use client";
import React, { useEffect, useRef, useState } from "react";
import { actionConfirmSupabase, actionConfirmSupabaseHash, actionConfirmToken } from "@/server/signup-actions";
import { signupV3Copy as c } from "@/i18n/lanes/brand-v3-signup";
import { SignupShell } from "./signup-shell";
export function ConfirmV3({token="",tokenHash="",type="signup",expired=false}: {token?:string;tokenHash?:string;type?:"signup"|"email";expired?:boolean}) {
  const credential=useRef(""); const [hasFragment,setHasFragment]=useState(false),[pending,setPending]=useState(false);
  useEffect(()=>{
    const access=new URLSearchParams(window.location.hash.slice(1)).get("access_token");
    if(access){credential.current=access;window.history.replaceState(window.history.state,"",window.location.pathname+window.location.search);setHasFragment(true);}
    // The ref is discarded on unmount; do not erase it in StrictMode effect replay.
  },[]);
  return <SignupShell step={2} title={c.confirm}><p>{c.confirmHint}</p>
    {expired ? <p role="alert">{c.expired}</p> : <form action={async()=>{
      if(pending)return;setPending(true);
      try {if(hasFragment) await actionConfirmSupabase(credential.current);
      else {const form=new FormData();if(tokenHash){form.set("token_hash",tokenHash);form.set("type",type);await actionConfirmSupabaseHash(form);}else{form.set("token",token);await actionConfirmToken(form);}}}
      finally {setPending(false);}
    }}><button className="btn pri" disabled={pending || !(hasFragment||token||tokenHash)}>{c.confirm}</button></form>}
  </SignupShell>;
}
