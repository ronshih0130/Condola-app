import React from "react";
import type { Locale } from "@/i18n";
import { mgt226Copy } from "@/i18n/lanes/brand-v3-mgt226";
import type { WaitingReportRow } from "@/server/waiting-report-rows";

/** MGT-226-AC1, AC2: before money is recorded by hand, the reports of this lease that still wait. */
export function WaitingReports({ locale, reports, onOther }: { locale: Locale; reports: readonly WaitingReportRow[]; onOther: () => void }) {
  const c = mgt226Copy(locale), one = reports.length === 1 ? reports[0] : null;
  return <div className="waiting-reports" data-testid="waiting-reports" role="group" aria-live="polite">
    <p>{one ? c.waitingOne(one.tenant, one.amount, one.date) : c.waitingMany(reports.length)}</p>
    {one ? <a className="btn pri" data-testid="view-report" href={one.href}>{c.view}</a> : <ul>{reports.map(report => <li key={report.id}>
      <span>{report.tenant}<br />{c.transferred(report.amount, report.date)}</span>
      <a className="btn o" data-testid="view-report" href={report.href}>{c.view}</a>
    </li>)}</ul>}
    <button className="btn txt" type="button" data-testid="other-payment" onClick={onOther}>{c.other}</button>
  </div>;
}

/** String 3, above the button that saves. */
export const StillWaiting = ({ locale }: { locale: Locale }) => <p data-testid="still-waiting">{mgt226Copy(locale).stillWaiting}</p>;
