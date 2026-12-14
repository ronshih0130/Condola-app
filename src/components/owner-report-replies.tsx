"use client";
import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { reportRepliesCopy } from '@/i18n/owner-finance-replies';
import { recordReportReplyAction } from '@/server/owner-finance-replies-actions';

export type TransferLine = { id: string; kind: 'owner_payout' | 'reversal'; effectiveDate: string; amount: string };
export type RepliesPanelView = {
  statementId: string;
  transfers: TransferLine[] | null;
  replies: { latestVersionId: string | null; latestVersionNo: number; confirmedCurrent: boolean; canReply: boolean; stale: boolean; displayedVersionId: string | null; hadEarlierConfirm: boolean;
    items: Array<{ id: string; versionNo: number | null; kind: string; body: string | null; createdAt: string; byOwner: boolean }> } | null;
};

type RecordedReply = Extract<Awaited<ReturnType<typeof recordReportReplyAction>>, { state: 'recorded' }>;
type ReplyAcknowledgement = RecordedReply & { body: string | null; refreshDeadline: number };
const REFRESH_TIMEOUT_MS = 10_000;

export function OwnerReportReplies({ view, locale }: { view: RepliesPanelView; locale: string }) {
  const t = reportRepliesCopy(locale), router = useRouter();
  const [body, setBody] = useState(''), [requestId, setRequestId] = useState<{ id: string; kind: 'confirm' | 'dispute' } | null>(null);
  const [error, setError] = useState(''), [pending, start] = useTransition();
  const [acknowledgements, setAcknowledgements] = useState<ReplyAcknowledgement[]>([]);
  const [lastRecorded, setLastRecorded] = useState<ReplyAcknowledgement | null>(null);
  const [failedDeadline, setFailedDeadline] = useState<number | null>(null);
  const r = view.replies;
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
    // Commit the acknowledgement to the UI before requesting a fresh server tree.
    if (lastRecorded) router.refresh();
  }, [lastRecorded, router]);

  useEffect(() => {
    if (deadline === undefined) return;
    const timeout = setTimeout(() => setFailedDeadline(deadline), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timeout);
  }, [deadline]);

  function send(kind: 'confirm' | 'dispute') {
    if (!r) return;
    if (kind === 'dispute' && (!body || body.length > 1000 || body !== body.trim())) { setError(t.invalid); return; }
    const req = requestId && requestId.kind === kind ? requestId : { id: crypto.randomUUID(), kind };
    const sentBody = kind === 'dispute' ? body : null;
    setRequestId(req); setError(''); setLastRecorded(null);
    start(async () => {
      try {
        const res = await recordReportReplyAction({ statementId: view.statementId, versionId: r.displayedVersionId, requestId: req.id, kind, body: sentBody });
        if (res.state !== 'recorded') { setError(t.unavailable); return; }
        const reply = { ...res, body: sentBody, refreshDeadline: Date.now() + REFRESH_TIMEOUT_MS };
        setAcknowledgements(prior => [reply, ...prior]);
        setLastRecorded(reply);
        setRequestId(null);
        setBody('');
      } catch { setError(t.unavailable); }
    });
  }
  return (
    <>
      {view.transfers && (
        <section className="card pad" data-testid="owner-transfer-history">
          <h2>{t.transfersTitle}</h2>
          <p className="small muted">{t.transfersNote}</p>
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
              {!confirmed && <button type="button" className="btn pri" disabled={pending} onClick={() => send('confirm')}>{requestId?.kind === 'confirm' ? t.retry : t.confirm}</button>}
              <label>{t.disputeLabel}<textarea className="inp" value={body} maxLength={1000} disabled={pending || requestId?.kind === 'dispute'} onChange={(e) => setBody(e.target.value)} /></label>
              <button type="button" className="btn" disabled={pending} onClick={() => send('dispute')}>{requestId?.kind === 'dispute' ? t.retry : t.dispute}</button>
            </div>
          )}
          <h3>{t.history}</h3>
          {r.items.length === 0 && questions.length === 0 ? <p>{t.noReplies}</p> : (
            <ul>
              {questions.map(reply => <li key={reply.replyId}>{t.version(r.latestVersionNo)} · {t.kind.dispute} · {t.byOwner}：{reply.body}</li>)}
              {r.items.map((i) => <li key={i.id}>{i.createdAt} · {t.version(i.versionNo)} · {t.kind[i.kind] ?? i.kind}{i.byOwner ? ` · ${t.byOwner}` : ''}{i.body ? `：${i.body}` : ''}</li>)}
            </ul>
          )}
          {pending && <p role="status">{t.loading}</p>}
          {error && <p role="alert">{error}</p>}
          {sent && <p role="status">{t.sent}</p>}
          {refreshFailed && !error && <p role="status">{t.unavailable}</p>}
        </section>
      )}
    </>
  );
}
