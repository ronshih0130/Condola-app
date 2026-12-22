import React from "react";
import Link from "next/link";
import type { Locale } from "@/i18n";
import type { ReportIssue } from "@/server/statement-money";
import { statementIssueCopy } from "@/i18n/lanes/brand-v3-close";

export function StatementIssues({ issues, month, locale = "zh-TW", canGenerate = false }: {
  issues?: ReportIssue[]; month: string; locale?: Locale; canGenerate?: boolean;
}) {
  return issues?.map(issue => {
    const writer = canGenerate && issue.action !== null;
    const copy = statementIssueCopy(issue.month, month, locale, writer && issue.blocking, issue.redeliver);
    const href = !writer ? null : issue.action === "generate"
      ? `/m/statements/preview?owner=${issue.owner}&month=${issue.month}`
      : issue.id ? `/m/statements/${issue.id}#${issue.action}` : null;
    return <p key={`${issue.owner}-${issue.currency}-${issue.month}-${issue.kind}`}
      data-report-issue={issue.kind} data-blocking={issue.blocking}>
      <strong>{issue.name} · {issue.month} · {issue.currency}</strong>{" "}
      <span className="chip warn" style={{ whiteSpace: "normal" }}>{copy[issue.kind]}</span>{" "}
      {issue.reason && issue.kind !== "unavailable" && <span>{copy[issue.reason]} </span>}
      {href && <Link className="btn" href={href}>{issue.kind === "gap" ? copy.go :
        !issue.blocking || issue.action === "deliver" ? copy.view : issue.action === "correct" ? copy.correct : copy.make}</Link>}
    </p>;
  });
}
