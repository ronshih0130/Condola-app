"use client";
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { makeT } from '@/i18n';
import { ownerNetLedgerCopy } from '@/i18n/owner-net-ledger';
import { correctAndRedeliverAction, recordReportDeliveryAction, recordStatementVersionAction } from '@/server/owner-net-ledger-actions';
import type { LedgerPanelView } from '@/server/owner-net-ledger-presentation';

type RecoveryView = { statementId: string; canRecord: true; recoveryOnly: true };
type DeliveryAttempt = { requestId: string; versionId: string | null };
type CorrectionAttempt = DeliveryAttempt & { combined: boolean };

export function OwnerNetLedgerPanel({ view, locale, negativeLabel }: { view: LedgerPanelView | RecoveryView; locale: string; negativeLabel: string }) {
  const t = ownerNetLedgerCopy(locale), router = useRouter();
  // TODO(NEEDS-DESIGN): English translations for the approved statement copy.
  const copy = makeT(locale === 'zh-TW' ? 'zh-TW' : 'en');
  const [reason, setReason] = useState('');
  const [correctionAttempt, setCorrectionAttempt] = useState<CorrectionAttempt | null>(null);
  const [deliveryAttempt, setDeliveryAttempt] = useState<DeliveryAttempt | null>(null);
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [pending, start] = useTransition();
  const ledger = "recoveryOnly" in view ? null : view;
  const latest = ledger?.latest;
  const outcome = ledger?.currentDeliveryResult;
  const delivered = outcome === 'accepted' || outcome === 'delivered';
  const combined = Boolean(ledger?.deliveries && (delivered || ledger.openingState === 'changed'));
  const canCorrect = correctionAttempt ? !correctionAttempt.combined : !delivered;
  const canCorrectAndRedeliver = correctionAttempt ? correctionAttempt.combined : combined;
  const canDeliver = view.canRecord && Boolean(ledger?.deliveries &&
    (deliveryAttempt || !combined || (outcome && !delivered)));
  function record(e: React.FormEvent) {
    e.preventDefault();
    if (!reason || reason.length > 500 || reason !== reason.trim()) { setError(t.invalid); return; }
    const submitter = (e.nativeEvent as SubmitEvent).submitter;
    const attempt = correctionAttempt ?? {
      requestId: crypto.randomUUID(), versionId: ledger?.latestVersionId ?? null,
      combined: submitter instanceof HTMLButtonElement ? submitter.value === 'redeliver' : !canCorrect,
    };
    setCorrectionAttempt(attempt); setError(''); setNotice('');
    start(async () => {
      try {
        const input = { statementId: view.statementId, requestId: attempt.requestId, reason };
        const r = attempt.combined
          ? await correctAndRedeliverAction({ ...input, expectedVersionId: attempt.versionId })
          : await recordStatementVersionAction(input);
        if (r.state === 'recorded') {
          setCorrectionAttempt(null); setReason('');
          // TODO(NEEDS-DESIGN): combined success copy. Show the persisted delivery result.
          if (!attempt.combined) setNotice(t.recorded);
          router.refresh();
        } else if (r.state === 'preview_changed' || r.state === 'invalid') {
          setCorrectionAttempt(null);
          setError(r.state === 'invalid' ? t.invalid : copy('i_stmt_preview_changed'));
          if (r.state === 'preview_changed') router.refresh();
        } else setError(attempt.combined ? copy('i_stmt_unavailable') : t.unavailable);
      } catch { setError(attempt.combined ? copy('i_stmt_unavailable') : t.unavailable); }
    });
  }
  function deliver() {
    if (!ledger?.deliveries) return;
    const attempt = deliveryAttempt ?? { requestId: crypto.randomUUID(), versionId: ledger.latestVersionId };
    setDeliveryAttempt(attempt); setError(''); setNotice('');
    start(async () => {
      try {
        const r = await recordReportDeliveryAction({ statementId: view.statementId, ...attempt });
        if (r.state === 'recorded') { setDeliveryAttempt(null); router.refresh(); } else setError(t.unavailable);
      } catch { setError(t.unavailable); }
    });
  }
  return (
    <section className="card pad" data-testid="owner-net-ledger">
      <h2>{t.title}</h2>
      {ledger && (latest ? (
        <>
          <h3>{t.latest}{locale === "zh-TW" ? "：" : ": "}{t.version(latest.versionNo)}</h3>
          <table className="tbl">
            <tbody>
              {latest.lines.map((line) => (
                <tr key={line.key} className={line.affectsBalance ? undefined : 'muted'}>
                  <td>{line.label ?? t.lines[line.key] ?? line.key}</td>
                  <td className="num">{line.amount}</td>
                </tr>
              ))}
              {latest.net !== null && <tr><td>{latest.negative ? negativeLabel : t.net}</td><td className="num">{latest.net}</td></tr>}
            </tbody>
          </table>
          {latest.negative && <p className="small" data-testid="owner-net-negative-note">{t.negativeNote}</p>}
          {latest.hasDirectRent && <p className="small muted">{t.directNote}</p>}
          <p className="small muted">{t.transferNote} {t.depositNote}</p>
          {latest.reconciles && <p className="small muted">{t.reconciles}</p>}
        </>
      ) : <p>{t.none}</p>)}
      {ledger && <>
        <h3>{t.history}</h3>
        <table className="tbl">
          <thead><tr><th>{t.versionLabel}</th><th>{t.at}</th><th>{t.actor}</th><th>{t.reason}</th></tr></thead>
          <tbody>
            {ledger.versions.map((v) => (
              <tr key={v.versionNo}>
                <td>{v.versionNo === 1 ? t.original : t.version(v.versionNo)}</td><td>{v.createdAt}</td><td>{v.actor ?? t.staffActor}</td>
                <td>{v.reason ?? '—'}{v.breakdown && (
                  <details><summary>{t.breakdown}</summary>
                    <ul>{v.breakdown.lines.map((line) => <li key={line.key}>{line.label ?? t.lines[line.key] ?? line.key}{locale === "zh-TW" ? "：" : ": "}{line.amount}</li>)}
                      {v.deposit && <li>{v.deposit}</li>}
                      {v.items?.map((item, index) => <li key={index}>{item.label}{locale === "zh-TW" ? "：" : ": "}{item.amount}</li>)}
                      {v.breakdown.net !== null && <li>{v.breakdown.negative ? negativeLabel : t.net}{locale === "zh-TW" ? "：" : ": "}{v.breakdown.net}</li>}</ul>
                  </details>)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </>}
      {view.canRecord && (canCorrect || canCorrectAndRedeliver) && (
        <form id="statement-correction" onSubmit={record}>
          <label>{t.reason}<input className="inp" value={reason} maxLength={500} disabled={pending || !!correctionAttempt} onChange={(e) => setReason(e.target.value)} required /></label>
          {canCorrect && <button type="submit" className="btn pri" disabled={pending || !!deliveryAttempt}>
            {correctionAttempt ? t.retry : t.record}
          </button>}
          {canCorrectAndRedeliver && <button type="submit" value="redeliver" className={canCorrect ? 'btn' : 'btn pri'} disabled={pending || !!deliveryAttempt}
            data-testid="stmt-correct-redeliver" lang={correctionAttempt ? undefined : 'zh-TW'}>
            {correctionAttempt ? t.retry : copy('i_stmt_correct_redeliver')}
          </button>}
        </form>
      )}
      {ledger?.deliveries && (
        <>
          <h3>{t.deliveries}</h3>
          <p className="small muted">{t.deliveryNote}</p>
          {outcome && <p data-testid="stmt-delivery-result">{t.result[outcome]}</p>}
          {ledger.deliveries.length === 0 ? <p>{t.noDeliveries}</p> : (
            <ul>{ledger.deliveries.map((d) => <li key={d.id}>{d.versionNo === 1 ? t.original : t.version(d.versionNo)} · {t.result[d.result] ?? d.result} · {d.createdAt}</li>)}</ul>
          )}
          {canDeliver && <button type="button" className={combined ? 'btn' : 'btn pri'} disabled={pending || !!correctionAttempt}
            onClick={deliver} data-testid="stmt-deliver">{deliveryAttempt || outcome ? t.retry : t.deliver}</button>}
        </>
      )}
      {pending && <p role="status">{t.loading}</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
