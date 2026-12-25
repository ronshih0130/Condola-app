"use client";

import React, { useState } from "react";
import type { Locale } from "../../i18n";
import { makeT } from "../../i18n";
import { reportRepliesCopy } from "../../i18n/owner-finance-replies";
import { OwnerReportReplies, type RepliesPanelView, type ReplyDrawing } from "../owner-report-replies";

/** 報表確認與回覆: OwnerReportReplies' own states and actions; the question opens below its button. */
export function OwnerRepliesV4({ view, locale, staff = false }: { view: RepliesPanelView; locale: Locale; /** Staff read what the owner asked without opening anything. */ staff?: boolean }) {
  return <OwnerReportReplies view={view} locale={locale} draw={reply => <Reply reply={reply} locale={locale} staff={staff} />} />;
}
function Reply({ reply, locale, staff }: { reply: ReplyDrawing; locale: Locale; staff: boolean }) {
  const t = reportRepliesCopy(locale), [asking, setAsking] = useState(false), open = asking || reply.retrying === "dispute";
  return <section className="b4-owner-reply" data-testid="owner-report-replies"><h2 className="b4-h2">{t.repliesTitle}</h2>
    <p data-testid="owner-report-confirm-state">{reply.said}</p>
    {reply.stale ? <p className="b4-note" role="status">{reply.stale}</p> : null}
    {reply.canReply ? <div className="b4-acts">
      {reply.confirmed ? null : <button type="button" className="b4-btn wide" disabled={reply.sending} onClick={reply.confirm}>{reply.retrying === "confirm" ? t.retry : t.confirm}</button>}
      {open ? <form className="b4-form" onSubmit={event => { event.preventDefault(); reply.dispute(); }}>
        <label className="b4-f">{t.disputeLabel}<textarea className="b4-inp" rows={3} maxLength={1000} value={reply.body} disabled={reply.sending || reply.retrying === "dispute"} onChange={event => reply.setBody(event.target.value)} /></label>
        <div className="b4-acts"><button type="submit" className="b4-btn wide" disabled={reply.sending}>{reply.retrying === "dispute" ? t.retry : t.dispute}</button>
          <button type="button" className="b4-lk" disabled={reply.sending || reply.retrying === "dispute"} onClick={() => setAsking(false)}>{makeT(locale)("i_cancel")}</button></div>
      </form> : <button type="button" className="b4-lk" onClick={() => setAsking(true)}>{t.dispute}</button>}
    </div> : null}
    {reply.sending ? <p role="status" className="b4-m">{t.loading}</p> : null}
    {reply.error ? <p role="alert" className="b4-err">{reply.error}</p> : null}
    {reply.sent ? <p role="status">{reply.sent}</p> : null}
    {reply.late ? <p role="status">{reply.late}</p> : null}
    {!reply.history.length ? null : staff ? <ul className="b4-list" aria-label={t.history} data-testid="owner-report-history">{reply.history.map((line, index) => <li key={index}>{line}</li>)}</ul>
      : <details className="b4-fold"><summary>{t.history}</summary><ul className="b4-list">{reply.history.map((line, index) => <li key={index}>{line}</li>)}</ul></details>}
  </section>;
}
