import React, { type ReactNode } from "react";
import { InviteShellV3 } from "../invite/invite-shell";
import { signupV3Copy as c } from "@/i18n/lanes/brand-v3-signup";
export function SignupShell({ step, title, children }: {step?: number; title: string; children: ReactNode}) {
  return <div className="signup-v3">
    {/* eslint-disable-next-line @next/next/no-css-tags -- acquisition-lane scoped stylesheet */}
    <link rel="stylesheet" href="/brand/v3/signup.css" />
    <InviteShellV3 brand="租多啦" context={step ? c.step(step) : ""} title={title}>
      {step && <ol className="signup-v3-steps">{c.steps.map((name, i) => <li key={name} aria-current={i + 1 === step ? "step" : undefined}>{name}</li>)}</ol>}
      {children}
    </InviteShellV3>
  </div>;
}
export function SignupUnavailable() {
  return <SignupShell step={3} title={c.firm}><p role="alert">{c.loadFailed}</p><a className="btn" href="/signup/firm">{c.retry}</a></SignupShell>;
}
