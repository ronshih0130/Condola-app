"use client";
import { useState, useTransition, type FormEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { ownerNetLedgerCopy } from '@/i18n/owner-net-ledger';
import { recordReportDeliveryAction, recordStatementVersionAction } from '@/server/owner-net-ledger-actions';
import type { LedgerPanelView } from '@/server/owner-net-ledger-presentation';

type RecoveryView = { statementId: string; canRecord: true; recoveryOnly: true };

/** What another drawing of 「產生新版本」 gets: the same states and the same request. */
export type VersionDrawing = { reason: string; setReason: (reason: string) => void; record: (event: FormEvent) => void; sending: boolean; /** The same request is still open. */ retrying: boolean; notes: string[] | null; error: string; notice: string };

export function OwnerNetLedgerPanel({ view, locale, negativeLabel, draw }: { view: LedgerPanelView | RecoveryView; locale: string; negativeLabel: string; draw?: (drawing: VersionDrawing) => ReactNode }) {
  const t = ownerNetLedgerCopy(locale), router = useRouter();
  const [reason, setReason] = useState(''), [requestId, setRequestId] = useState<string | null>(null);
  const [deliveryId, setDeliveryId] = useState<string | null>(null);
  // MGT-198-AC8k: what this version would deduct too much. The same button then issues it.
  const [tooMuch, setTooMuch] = useState<{ seen: string; notes: string[] } | null>(null);
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [pending, start] = useTransition();
  const ledger = "recoveryOnly" in view ? null : view;
  const latest = ledger?.latest;
  function record(e: React.FormEvent) {
    e.preventDefault();
    if (!reason || reason.length > 500 || reason !== reason.trim()) { setError(t.invalid); return; }
    const id = requestId ?? crypto.randomUUID(); setRequestId(id); setError(''); setNotice('');
    start(async () => {
      try {
        const r = await recordStatementVersionAction({ statementId: view.statementId, requestId: id, reason, ...tooMuch && { seen: tooMuch.seen } });
        if (r.state === 'too_much') { setRequestId(null); setTooMuch({ seen: r.seen, notes: r.notes }); }
        else if (r.state === 'recorded') { setRequestId(null); setTooMuch(null); setReason(''); setNotice(t.recorded); router.refresh(); }
        else { if (r.state === 'invalid') setRequestId(null); setError(r.state === 'invalid' ? t.invalid : t.unavailable); }
      } catch { setError(t.unavailable); }
    });
  }
  function deliver() {
    if (!ledger?.deliveries) return;
    const id = deliveryId ?? crypto.randomUUID(); setDeliveryId(id); setError(''); setNotice('');
    start(async () => {
      try {
        const r = await recordReportDeliveryAction({ statementId: view.statementId, versionId: ledger.latestVersionId, requestId: id });
        if (r.state === 'recorded') { setDeliveryId(null); router.refresh(); } else setError(t.unavailable);
      } catch { setError(t.unavailable); }
    });
  }
  if (draw) return draw({ reason, setReason, record, sending: pending, retrying: !!requestId, notes: tooMuch?.notes ?? null, error, notice });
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
      {view.canRecord && (
        <form onSubmit={record} id="correct">
          <label>{t.reason}<input className="inp" value={reason} maxLength={500} disabled={pending || !!requestId} onChange={(e) => setReason(e.target.value)} required /></label>
          {tooMuch && <div role="alert" data-testid="version-too-much">{tooMuch.notes.map((note) => <p key={note}>{note}</p>)}</div>}
          <button className="btn pri" disabled={pending}>{requestId ? t.retry : t.record}</button>
        </form>
      )}
      {ledger?.deliveries && (
        <>
          <h3>{t.deliveries}</h3>
          <p className="small muted">{t.deliveryNote}</p>
          {ledger.deliveries.length === 0 ? <p>{t.noDeliveries}</p> : (
            <ul>{ledger.deliveries.map((d) => <li key={d.id}>{d.versionNo === 1 ? t.original : t.version(d.versionNo)} · {t.result[d.result] ?? d.result} · {d.createdAt}</li>)}</ul>
          )}
          {view.canRecord && <button type="button" className="btn" disabled={pending} onClick={deliver}>{deliveryId ? t.retry : t.deliver}</button>}
        </>
      )}
      {pending && <p role="status">{t.loading}</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
