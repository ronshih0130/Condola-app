import React from "react";
import Link from "next/link";
import zh from "@/i18n/zh-TW.json";
import type { ReportIssue } from "@/server/statement-money";
import { statementIssueCopy } from "@/i18n/lanes/brand-v3-close";

// Round 55 has approved zh-TW strings only. Same fallback as StatementChangedChip.
export function StatementIssues({ issues, month, canGenerate = true, showView = false }: {
  issues?: ReportIssue[]; month: string; canGenerate?: boolean; showView?: boolean;
}) {
  return issues?.map(issue => {
    const copy = statementIssueCopy(issue.month, month);
    const href = !canGenerate && !showView ? null : issue.action === "generate"
      ? `/m/statements/preview?owner=${issue.owner}&month=${issue.month}`
      : issue.action && issue.id ? `/m/statements/${issue.id}${canGenerate ? "#" + issue.action : ""}` : null;
    return <p key={`${issue.owner}-${issue.currency}-${issue.month}-${issue.kind}`} lang="zh-TW"
      data-report-issue={issue.kind} data-blocking={issue.action !== null}>
      <strong>{issue.name} · {issue.month} · {issue.currency}</strong>{" "}
      <span className="chip warn" style={{ whiteSpace: "normal" }}>
        {issue.kind === "opening" && !issue.redeliver ? zh.i_stmt_opening : copy[issue.kind]}
      </span>{" "}
      {issue.reason && issue.kind !== "unavailable" && <span>{copy[issue.reason]} </span>}
      {href && <Link className="btn" href={href}>{!canGenerate ? copy.view : issue.kind === "gap" ? copy.go :
        issue.action === "correct" ? copy.correct : issue.action === "deliver" ? copy.view : copy.make}</Link>}
    </p>;
  });
}
