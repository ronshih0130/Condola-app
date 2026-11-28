import React from "react";
import { signupV3Copy as c } from "@/i18n/lanes/brand-v3-signup";
import { SignupShell } from "./signup-shell";
/** Props are the server's narrow, already masked status DTO. */
export function WaitingV3({name,email}:{name:string;email:string}) {
  return <SignupShell title={c.waiting}><p>{c.waitingBody}</p><dl className="signup-v3-waiting"><dt>{c.company}</dt><dd>{name}</dd><dt>{c.email}</dt><dd>{email}</dd></dl><a href="mailto:service@condola.app">{c.support}</a></SignupShell>;
}
