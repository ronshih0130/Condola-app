"use client";

import React, { createContext, useContext, type ReactNode } from "react";
import { InviteShellV3 } from "../invite/invite-shell";
import { signupV3Copy as c } from "@/i18n/lanes/brand-v3-signup";
const SignupBrandV4 = createContext(false);
/** Brand 4.0 step 0: src/app/signup/layout.tsx passes the site-wide switch; without it the shell is unchanged. */
export function SignupBrandV4Provider({ on, children }: { on: boolean; children: ReactNode }) {
  return <SignupBrandV4.Provider value={on}>{children}</SignupBrandV4.Provider>;
}
export function SignupShell({ step, title, children }: {step?: number; title: string; children: ReactNode}) {
  const v4 = useContext(SignupBrandV4);
  return <div className="signup-v3">
    {/* eslint-disable-next-line @next/next/no-css-tags -- acquisition-lane scoped stylesheet */}
    <link rel="stylesheet" href="/brand/v3/signup.css" />
    <InviteShellV3 brand="租多啦" context={step ? c.step(step) : ""} title={title} v4={v4}>
      {step && <ol className="signup-v3-steps">{c.steps.map((name, i) => <li key={name} aria-current={i + 1 === step ? "step" : undefined}>{name}</li>)}</ol>}
      {children}
    </InviteShellV3>
  </div>;
}
export function SignupUnavailable() {
  return <SignupShell step={3} title={c.firm}><p role="alert">{c.loadFailed}</p><a className="btn" href="/signup/firm">{c.retry}</a></SignupShell>;
}
