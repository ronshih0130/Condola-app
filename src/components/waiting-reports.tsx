import React, { useEffect, useRef, useState } from "react";
import type { Locale } from "@/i18n";
import { mgt169Copy } from "@/i18n/lanes/brand-v3-mgt169";
import { mgt226Copy } from "@/i18n/lanes/brand-v3-mgt226";
import type { RecordingQuestion } from "@/server/recording-question";
import { sameAsRecordedAction } from "@/server/recording-question-actions";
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

/** MGT-226-AC10: in place of the button that saves, when money that already counts may be what was typed. */
export function MaybeRecorded({ locale, question, onSame, onOther, ask = sameAsRecordedAction }: { locale: Locale; question: RecordingQuestion; onSame: () => void; onOther: () => void;
  /** MGT-245: asks about bills that don't exist yet. */ ask?: typeof sameAsRecordedAction }) {
  const c = mgt226Copy(locale), [busy, setBusy] = useState(false), [failed, setFailed] = useState<"changed" | "failed" | null>(null);
  // A changed field takes the question away. Its answer, when it comes later, isn't about what stands there by then.
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  async function same() {
    if (busy) return;
    setBusy(true); setFailed(null);
    const result = await ask({ ...question.of, recordedShown: question.shown }).catch(() => ({ ok: false, reason: "failed" }) as const);
    if (!here.current) return;
    setBusy(false);
    if (result.ok) onSame(); else setFailed(result.reason);
  }
  return <div className="waiting-reports" data-testid="maybe-recorded" role="group" aria-live="polite">
    <p>{question.ask}</p>
    <dl><dt>{c.typed}</dt><dd>{question.typed}</dd>
      {question.rows.map(row => <React.Fragment key={row.id}><dt>{row.report ? c.confirmedReport : c.recorded}</dt><dd>{row.text}</dd></React.Fragment>)}</dl>
    {failed && <p role="alert">{failed === "changed" ? c.changed : mgt169Copy(locale).saveFailed}</p>}
    <div className="same-or-other"><button className="btn o" type="button" data-testid="recorded-same" disabled={busy || failed === "changed"} aria-busy={busy || undefined} onClick={same}>{c.same}</button>
      <button className="btn o" type="button" data-testid="recorded-other" disabled={busy} onClick={onOther}>{c.different}</button></div>
  </div>;
}
