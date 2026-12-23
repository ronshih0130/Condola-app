// MGT-182: what 月結 says about an owner report. Plain values, shared by the check and the page.
export type ReportProblem = {
  /** earlier: an earlier month with money and no report. missing: this month's, which this person may not make. fee: this month's waits for the
   * fee setting. mixed: properties in two currencies. payment, transfer, opening: the report was made and no longer fits. unreadable: nobody can tell;
   * when somebody can correct it, that makes it readable again. */
  kind: "earlier" | "missing" | "fee" | "mixed" | "payment" | "transfer" | "opening" | "unreadable";
  /** Who can put it right in the app. */
  by: "me" | "colleague" | "admin" | "nobody";
  /** Why nobody can correct it: corrections are switched off, or the corrected amounts can't be worked out. */
  why?: "off" | "amounts";
  ownerId: string; owner: string; month: string; statementId: string | null;
  /** unreadable, and nobody can correct it: the month being closed (YYYY-MM), when its report is missing because it would start from this one. */
  missing?: string;
};

/** CoS 2026-12-23: a month waits as long as somebody in the company can put it right in the app. When nobody can, it is only a warning. */
export const holdsClose = (problem: ReportProblem) => problem.by !== "nobody";
export const unreadKey = ({ ownerId, month }: { ownerId: string; month: string }) => `${ownerId}:${month}`;
export const missingKey = ({ ownerId, month, missing }: Pick<ReportProblem, "ownerId" | "month" | "missing">) => `${ownerId}:${month}:${missing}`;
/** What the person who closes the month confirms, each kind with a tick of its own. */
export function toConfirm(problems: ReportProblem[]) {
  const unread = problems.filter(problem => problem.kind === "unreadable" && !holdsClose(problem));
  return { unread, missing: unread.filter(problem => problem.missing) };
}
