import React from "react";
import Link from "@/components/link";
import { helperExplainCopy as copy } from "@/i18n/lanes/line-helper";

/** 「AI 如何協助你」: explains only. No choice, no button, nothing saved (Ron 2026-12-22). All words live in helperExplainCopy. */
export function HelperExplainPage() {
  return <section className="v3-tenant-repair" data-testid="helper-explain">
    <h1 className="t-rp-lead">{copy.title}</h1>
    <div className="t-rp-card">
      {copy.sections.map((section, index) => <React.Fragment key={index}>
        {section.heading && <h2>{section.heading}</h2>}
        {section.lines.map(line => <p key={line}>{line}</p>)}
      </React.Fragment>)}
      <Link className="t-rp-text" href="/privacy">{copy.privacy}</Link>
    </div>
  </section>;
}
