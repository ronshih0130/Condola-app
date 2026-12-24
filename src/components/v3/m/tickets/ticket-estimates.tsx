import { ManagerStatusTag } from "../status-tag";
import React from "react";
import type { Locale } from "../../../../i18n";
import { plt77 } from "../../../../i18n/lanes/brand-v3-plt77";
import { vendorCaseCopy } from "../../../../i18n/lanes/brand-v3-vendor-case";
import { estimateStateCopy, vendorEstimateCopy } from "../../../../i18n/lanes/brand-v3-vendor-estimate";
import { estimateTime, isApproved, isReturned, type ManagerEstimateRow } from "../../../../lib/b066-estimate";
import { formatEstimateAmount } from "../../../../lib/b066-estimate-money";
import type { TicketEstimatesV3 } from "../../../../server/b066-estimate-versions";

/**
 * m-est (R10-MEST-RO; MGT-123-AC1, AC5, AC6, AC7) on the 3.0 repair page. Read only: no button, form or write
 * (the system routes over-threshold estimates to the owner at submission, GS-52). The head line names the current
 * version's vendor with that vendor's own count; cards name the vendor only when versions span several vendor jobs.
 * State words are the one label set shared with the vendor (VEN-19-AC12 / MGT-123-AC7); the reason never shows here.
 */
export function TicketEstimatesV3({ locale, estimates, lineNotes = [] }: { locale: Locale; estimates: TicketEstimatesV3;
  /** PLT-55-AC16c: one line for each owner who didn't get the request by LINE. */
  lineNotes?: readonly string[] }) {
  const est = vendorEstimateCopy(locale);
  const states = estimateStateCopy(locale);
  if (estimates.state === "off") return null;
  if (estimates.state === "unavailable") {
    const copy = vendorCaseCopy(locale);
    return <section className="card stack v3-est" aria-label={est.section} data-testid="ticket-estimates-error">
      <Styles />
      <div role="alert"><p>{copy.readError}</p>
        <a className="btn" href="">{copy.retry}</a></div>
    </section>;
  }
  const rows = [...estimates.rows].sort((a, b) => a.versionNo - b.versionNo);
  const head = rows.find(row => row.isCurrent);
  if (!head) return null;
  const several = new Set(rows.map(row => row.vendorJobId)).size > 1;
  const count = rows.filter(row => row.vendorJobId === head.vendorJobId).length;
  const label = (row: ManagerEstimateRow) => (several ? est.vendorVersion.replace("{vendor}", row.vendorName) : est.version)
    .replace("{n}", String(row.jobVersionNo)) + (row.isCurrent ? est.current : "");
  return <section className="card stack v3-est" aria-label={est.section} data-testid="ticket-estimates">
    <Styles />
    <p className="v3-est-head">{est.headLine.replace("{vendor}", head.vendorName).replace("{n}", String(count))}</p>
    <div className="v3-est-cards">{rows.map(row => <div key={row.versionId} className="v3-est-card" data-current={row.isCurrent}>
      <h3>{label(row)}</h3>
      <dl>
        <div><dt>{est.amount}</dt><dd><span className="v3-est-num">{formatEstimateAmount(row.amountMinor, row.currency, row.minorUnit)}</span></dd></div>
        <div><dt>{est.submittedAt}</dt><dd className="v3-est-num">{estimateTime(row.submittedAt, row.timezone)}</dd></div>
      </dl>
      <p className="v3-est-scope">{row.workScope}</p>
    </div>)}</div>
    <HeadState row={head} states={states} lineNotes={lineNotes} />
  </section>;
}

/** PLT-77: the approval stays as it was given; staff confirm it with the owner again. */
export function EstimateApproverRemoved({ locale }: { locale: Locale }) {
  return <p className="card pad" role="status" data-testid="estimate-approver-removed">{plt77.approverRemoved[locale]}</p>;
}

function HeadState({ row, states, lineNotes }: { row: ManagerEstimateRow; states: ReturnType<typeof estimateStateCopy>; lineNotes: readonly string[] }) {
  if (row.state === "pending_approval") return <>
    <p><ManagerStatusTag status="待屋主核准">{states.pending_approval}</ManagerStatusTag></p>
    {lineNotes.map(note => <p key={note} className="v3-est-note" data-testid="approval-line-note">{note}</p>)}
    <p className="v3-est-warn">{states.pendingLine}</p>
  </>;
  if (isApproved(row.state)) return <p><ManagerStatusTag status="估價已核准">{states.approved}</ManagerStatusTag></p>;
  if (isReturned(row.state)) return <p><ManagerStatusTag status={estimateStateCopy("zh-TW")[row.state as "rejected" | "more_information"]}>{states[row.state as "rejected" | "more_information"]}</ManagerStatusTag></p>;
  return null;
}

function Styles() {
  // eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, like vendor-docs.css on this page
  return <link rel="stylesheet" href="/brand/v3/ticket-estimates.css" />;
}
