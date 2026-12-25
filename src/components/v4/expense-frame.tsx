import React, { type ReactNode } from "react";
import Link from "@/components/link";

/** The page around 新增支出 and 更正支出 (hub wave6 `po-new*`): the way back, the title, one column. */
export function ExpenseFrameV4({ backHref, back, title, testId, children }: { backHref: string; back: string; title: string; testId: string; children: ReactNode }) {
  return <div className="b4"><div className="b4-region"><section className="b4-record" data-testid={testId}>
    <Link className="b4-back" href={backHref}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{back}</Link>
    <h1 className="b4-h1">{title}</h1>{children}
  </section></div></div>;
}
