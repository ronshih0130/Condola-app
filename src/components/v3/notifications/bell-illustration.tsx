import React from "react";

/**
 * PLT-43-AC7 (Round 10 batch 2): drawing 16 (bell) for the owner, vendor and tenant notification lists, ported from
 * hub 07-brand/brand-3.0-1113/illustrations/16-bell.svg with its colours as theme tokens. Same frame and attributes as
 * the shared Illustration (src/components/v3/illustrations.tsx, which stays byte-for-byte as B-090 pins it).
 */
export function BellIllustration() {
  return <svg className="v3-illustration" data-v3-illustration="16" viewBox="0 0 176 120" fill="none" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path stroke="var(--c-border)" d="M20 106h136"/><path stroke="var(--c-primary)" d="M88 26v-6"/><path stroke="var(--c-primary)" fill="var(--c-surface)" d="M88 26a24 24 0 0 1 24 24v20l9 14H55l9-14V50a24 24 0 0 1 24-24z"/><path stroke="var(--c-primary)" d="M79 90a9 9 0 0 0 18 0"/><circle stroke="var(--c-brand)" fill="var(--c-surface)" cx="114" cy="34" r="6"/><circle stroke="var(--c-border-strong)" cx="30" cy="52" r="4"/>
  </svg>;
}
