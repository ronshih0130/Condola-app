"use client";
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { reportRepliesCopy } from '@/i18n/owner-finance-replies';
import { recordReportReplyAction } from '@/server/owner-finance-replies-actions';

export type TransferLine = { id: string; kind: 'owner_payout' | 'reversal'; effectiveDate: string; amount: string };
export type RepliesPanelView = {
  statementId: string;
  transfers: TransferLine[] | null;
  replies: { latestVersionId: string | null; latestVersionNo: number; confirmedCurrent: boolean; canReply: boolean; stale: boolean; displayedVersionId: string | null; hadEarlierConfirm: boolean;
    items: Array<{ id: string; versionNo: number | null; kind: string; body: string | null; createdAt: string; byOwner: boolean }> } | null;
};

type ReplyRequest = Parameters<typeof recordReportReplyAction>[0];
type RecordedReply = Extract<Awaited<ReturnType<typeof recordReportReplyAction>>, { state: 'recorded' }>;
type ReplyAcknowledgement = RecordedReply & { body: string | null; refreshDeadline: number };
const REFRESH_TIMEOUT_MS = 10_000;

/** What another drawing of the owner's reply gets: the same states and actions. */
export type ReplyDrawing = {
  confirmed: boolean; said: string; stale: string | null; canReply: boolean; sending: boolean; retrying: 'confirm' | 'dispute' | null;
  body: string; setBody: (body: string) => void; confirm: () => void; dispute: () => void; history: string[]; error: string; sent: string | null; late: string | null;
};
/** staff: the manager page only; owners never see the version-generation instruction (CoS 12/21). */
export function OwnerReportReplies({ view, locale, staff = false, draw }: { view: RepliesPanelView; locale: string; staff?: boolean; draw?: (reply: ReplyDrawing) => ReactNode }) {
  const t = reportRepliesCopy(locale);
  const [body, setBody] = useState(''), [request, setRequest] = useState<ReplyRequest | null>(null);
  const [error, setError] = useState(''), [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const [acknowledgements, setAcknowledgements] = useState<ReplyAcknowledgement[]>([]);
  const [lastRecorded, setLastRecorded] = useState<ReplyAcknowledgement | null>(null);
  const [failedDeadline, setFailedDeadline] = useState<number | null>(null);
  const r = view.replies;
  const retry = request && request.statementId === view.statementId && request.versionId === r?.displayedVersionId ? request : null;
  if (request && !retry) setRequest(null);
  const awaitingReadback = acknowledgements.filter(reply =>
    r && reply.statementId === view.statementId && reply.versionId === r.latestVersionId &&
    (reply.kind === 'confirm' ? !r.confirmedCurrent : !r.items.some(item => item.id === reply.replyId))
  );
  // Once superseded or read back, an acknowledgement cannot reappear on a later render.
  if (awaitingReadback.length !== acknowledgements.length) setAcknowledgements(awaitingReadback);
  const confirmed = r?.confirmedCurrent || awaitingReadback.some(reply => reply.kind === 'confirm');
  const questions = awaitingReadback.filter(reply => reply.kind === 'dispute');
  const deadline = awaitingReadback.at(-1)?.refreshDeadline;
  const refreshFailed = deadline !== undefined && failedDeadline === deadline;
  const sent = r && lastRecorded?.statementId === view.statementId && lastRecorded.versionId === r.latestVersionId;

  useEffect(() => {
    if (deadline === undefined) return;
    const timeout = setTimeout(() => setFailedDeadline(deadline), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timeout);
  }, [deadline]);

  async function send(kind: 'confirm' | 'dispute') {
    if (inFlight.current || !r?.canReply || (kind === 'confirm' && confirmed)) return;
    if (kind === 'dispute' && (!body || body.length > 1000 || body !== body.trim())) { setError(t.invalid); return; }
    const req = retry?.kind === kind ? retry : {
      statementId: view.statementId, versionId: r.displayedVersionId, requestId: crypto.randomUUID(),
      kind, body: kind === 'dispute' ? body : null,
    };
    inFlight.current = true;
    setSending(true);
    setRequest(req); setError(''); setLastRecorded(null);
    try {
      // The write can settle before Next's refreshed tree commits.
      const res = await recordReportReplyAction(req);
      if (res.state !== 'recorded') { setError(t.unavailable); return; }
      const reply = { ...res, body: req.body, refreshDeadline: Date.now() + REFRESH_TIMEOUT_MS };
      setAcknowledgements(prior => [reply, ...prior]);
      setLastRecorded(reply);
      setRequest(null);
      setBody('');
    } catch { setError(t.unavailable); }
    finally {
      inFlight.current = false;
      setSending(false);
    }
  }
  const said = r ? confirmed ? t.confirmed(r.latestVersionNo) : r.hadEarlierConfirm ? t.reconfirm : t.notConfirmed : '';
  const asked = r ? questions.map(reply => `${t.version(r.latestVersionNo)} · ${t.kind.dispute} · ${t.byOwner}：${reply.body}`) : [];
  const answered = r ? r.items.map((i) => `${i.createdAt} · ${t.version(i.versionNo)} · ${t.kind[i.kind] ?? i.kind}${i.byOwner ? ` · ${t.byOwner}` : ''}${i.body ? `：${i.body}` : ''}`) : [];
  if (draw) return r ? draw({ confirmed, said, stale: r.stale ? t.stale : null, canReply: r.canReply, sending, retrying: retry?.kind ?? null, body, setBody,
    confirm: () => void send('confirm'), dispute: () => void send('dispute'), history: [...asked, ...answered], error, sent: sent ? t.sent : null, late: refreshFailed && !error ? t.unavailable : null }) : null;
  return (
    <>
      {view.transfers && (
        <section className="card pad" data-testid="owner-transfer-history">
          <h2>{t.transfersTitle}</h2>
          <p className="small muted">{t.transfersNote}{staff ? <> {t.transfersStaffNote}</> : null}</p>
          {view.transfers.length === 0 ? <p>{t.noTransfers}</p> : (
            <ul>{view.transfers.map((x) => <li key={x.id}>{x.effectiveDate} · {x.kind === 'reversal' ? t.reversal : t.payout} · {x.amount}</li>)}</ul>
          )}
        </section>
      )}
      {r && (
        <section className="card pad" data-testid="owner-report-replies">
          <h2>{t.repliesTitle}</h2>
          <p data-testid="owner-report-confirm-state">{confirmed ? t.confirmed(r.latestVersionNo) : r.hadEarlierConfirm ? t.reconfirm : t.notConfirmed}</p>
          {r.stale && <p className="small" role="status">{t.stale}</p>}
          {r.canReply && (
            <div>
              {!confirmed && <button type="button" className="btn pri" disabled={sending} onClick={() => send('confirm')}>{retry?.kind === 'confirm' ? t.retry : t.confirm}</button>}
              <label>{t.disputeLabel}<textarea className="inp" value={body} maxLength={1000} disabled={sending || retry?.kind === 'dispute'} onChange={(e) => setBody(e.target.value)} /></label>
              <button type="button" className="btn" disabled={sending} onClick={() => send('dispute')}>{retry?.kind === 'dispute' ? t.retry : t.dispute}</button>
            </div>
          )}
          <h3>{t.history}</h3>
          {r.items.length === 0 && questions.length === 0 ? <p>{t.noReplies}</p> : (
            <ul>
              {questions.map(reply => <li key={reply.replyId}>{t.version(r.latestVersionNo)} · {t.kind.dispute} · {t.byOwner}：{reply.body}</li>)}
              {r.items.map((i) => <li key={i.id}>{i.createdAt} · {t.version(i.versionNo)} · {t.kind[i.kind] ?? i.kind}{i.byOwner ? ` · ${t.byOwner}` : ''}{i.body ? `：${i.body}` : ''}</li>)}
            </ul>
          )}
          {sending && <p role="status">{t.loading}</p>}
          {error && <p role="alert">{error}</p>}
          {sent && <p role="status">{t.sent}</p>}
          {refreshFailed && !error && <p role="status">{t.unavailable}</p>}
        </section>
      )}
    </>
  );
}
