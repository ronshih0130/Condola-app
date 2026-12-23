import React from "react";
import Link from "@/components/link";
import { helperExplainCopy } from "@/i18n/lanes/line-helper";

const lines = (texts: readonly string[], className?: string) => texts.map(text => <p key={text} className={className}>{text}</p>);
/** 「小幫手可以幫你做什麼」: explains only. No choice, no button, nothing saved (Ron 2026-12-22). All words live in helperExplainCopy. */
export function HelperExplainPage({ locale }: { locale: "zh-TW" | "en" }) {
  const copy = helperExplainCopy[locale];
  return <section className="v3-tenant-repair" data-testid="helper-explain">
    <h1 className="t-rp-lead">{copy.title}</h1>
    <div className="t-rp-card">
      {lines(copy.say)}
      <ol>{copy.steps.map(step => <li key={step}>{step}</li>)}</ol>
      {lines(copy.danger)}
      {lines(copy.small, "t-rp-muted")}
      <Link className="t-rp-text" href="/privacy">{copy.privacy}</Link>
    </div>
  </section>;
}
