"use client";
import React, { useRef, useState } from "react";
import { EsignCardV3, importedSigningShown, type EsignCardProps } from "../m/leases/esign-card";
import { useRouter } from "next/navigation";
import { actionEsignStep3 } from "../../../server/esign/actions-v3";
import type { PaperContractView, PaperFailure, PaperVoidHistory } from "../../../server/paper-contract-v3";
import { paperDay, type PaperDateContext } from "./dates";
import { esignCopy } from "../../../i18n/lanes/brand-v3-esign";
import { paperCopy as c } from "./copy";
import { PaperBlocked, PaperCardView, PaperHistory, PaperUploadError, VoidFields } from "./views";
import { paperPost, readHistory, recordPaper, stageFile, validFiles, validReason, voidPaper } from "./request";

type Upload = { file: File; requestId: string; stagedId?: string };
export type PaperCardProps = {
  electronic?: EsignCardProps;
  dates: PaperDateContext; subtitle: string;
  leaseId: string; view: PaperContractView; role: "admin" | "manager"; today: string; canUpload: boolean; canVoid: boolean;
  online: { caseId: string; versionId: string; halted: boolean; canVoid: boolean } | null;
  /** MGT-158-AC26: 匯入日 (org-local YYYY-MM-DD) of an imported lease with no paper recorded; else null/absent. */
  imported?: string | null;
};
export function PaperCard(props: PaperCardProps) {
  const { leaseId, view, role, today, canUpload, canVoid, online } = props;
  const router = useRouter();
  const signing = esignCopy(props.dates.locale);
  const uploadDialog = useRef<HTMLDialogElement>(null), voidDialog = useRef<HTMLDialogElement>(null), historyDialog = useRef<HTMLDialogElement>(null);
  const [uploads, setUploads] = useState<Upload[]>([]), [signedOn, setSignedOn] = useState("");
  const [busy, setBusy] = useState(false), lock = useRef(false);
  const [error, setError] = useState<"" | PaperFailure | "save" | "read">("");
  const [reason, setReason] = useState(""), [voidOnline, setVoidOnline] = useState(false);
  const [onlineVoided, setOnlineVoided] = useState(false);
  const [history, setHistory] = useState<PaperVoidHistory["items"]>([]);
  const recordId = useRef<string | null>(null), voidId = useRef<string | null>(null);
  const blocked = !!online && !onlineVoided;
  const canSwitch = canUpload || (role === "admin" && online?.halted && online.canVoid);
  function begin() { if (lock.current) return false; lock.current = true; setBusy(true); setError(""); return true; }
  function end() { lock.current = false; setBusy(false); }
  function startVoid(isOnline: boolean) {
    if (lock.current) return;
    setVoidOnline(isOnline); setReason(isOnline && online?.halted ? c.haltReason : ""); setError(""); voidId.current = null;
    uploadDialog.current?.close(); voidDialog.current?.showModal();
  }
  function openUpload() {
    if (online?.halted && !onlineVoided && role === "admin" && online.canVoid) { startVoid(true); return; }
    setError(""); uploadDialog.current?.showModal();
  }
  async function stage(items: Upload[]) {
    if (!begin()) return;
    try {
      for (const item of items) {
        if (item.stagedId) continue;
        const result = await stageFile(leaseId, item.file, item.requestId);
        if (!result.ok) { setUploads(items.filter(x => x !== item)); setError(result.reason); return; }
        item.stagedId = result.stagedId;
        setUploads([...items]);
      }
    } catch { setError("save"); } finally { end(); }
  }
  function choose(files: FileList | null) {
    if (!files || lock.current || recordId.current) return;
    const items = [...uploads, ...Array.from(files).map(file => ({ file, requestId: crypto.randomUUID() }))];
    if (!validFiles(items.map(item => item.file))) { setError("limit"); return; }
    setUploads(items); void stage(items);
  }
  async function remove(index: number) {
    if (recordId.current || !begin()) return;
    try {
      const item = uploads[index];
      // Retry an uncertain stage with the same id, then discard it. Never abandon a possibly successful upload.
      const staged = item.stagedId ? { ok: true as const, stagedId: item.stagedId } : await stageFile(leaseId, item.file, item.requestId);
      if (!staged.ok) { setUploads(uploads.filter((_, i) => i !== index)); setError("save"); return; }
      const result = await paperPost<{ ok: boolean }>(leaseId, { op: "unstage", stagedId: staged.stagedId });
      if (!result.ok) { setError("save"); return; }
      setUploads(uploads.filter((_, i) => i !== index));
    } catch { setError("save"); } finally { end(); }
  }
  async function record() {
    if (!signedOn || signedOn > today || !uploads.length || uploads.some(x => !x.stagedId) || !begin()) return;
    recordId.current ??= crypto.randomUUID();
    try {
      const result = await recordPaper(leaseId, recordId.current, signedOn, uploads.map(x => x.stagedId!));
      if (!result.ok) { recordId.current = null; setError(result.reason); return; }
      // A replay may report a record already voided; refresh rather than painting success locally.
      uploadDialog.current?.close(); setUploads([]); setSignedOn(""); recordId.current = null; router.refresh();
    } catch { setError("save"); } finally { end(); }
  }
  async function confirmVoid() {
    if (!validReason(reason) || !begin()) return;
    voidId.current ??= crypto.randomUUID();
    try {
      if (voidOnline && online) {
        const form = new FormData();
        for (const [key, value] of Object.entries({ caseId: online.caseId, versionId: online.versionId, step: "void", reason })) form.set(key, value);
        const result = await actionEsignStep3(form);
        if (!result.ok) { setError("save"); return; }
        setOnlineVoided(true); voidDialog.current?.close(); uploadDialog.current?.showModal(); router.refresh();
      } else if (view.contract) {
        const result = await voidPaper(leaseId, voidId.current, view.contract.id, reason);
        if (!result.ok) { voidId.current = null; setError("save"); return; }
        voidDialog.current?.close(); router.refresh();
      }
    } catch { setError("save"); } finally { end(); }
  }
  async function openHistory() {
    if (!begin()) return;
    setHistory([]); historyDialog.current?.showModal();
    try { setHistory(await readHistory(leaseId)); } catch { setError("read"); } finally { end(); }
  }
  // R25-LEASE-IMPORTED: the imported card replaces the send form (no 送出簽署); an already-open online signing keeps its card.
  const imported = props.imported && !online && importedSigningShown(props.electronic?.view) ? props.imported : null;
  const electronic = props.electronic && (!imported || props.electronic.data.depositHeld) && !view.contract && !view.legacy.length ? <EsignCardV3 key={JSON.stringify(props.electronic.view)} {...props.electronic} imported={imported}
    paperEntry={canUpload ? <button type="button" className="btn txt" onClick={openUpload}>{props.electronic.data.depositHeld ? signing.uploadPaper : signing.paper}</button> : undefined}
    onPaper={canSwitch ? () => { setOnlineVoided(true); setError(""); uploadDialog.current?.showModal(); } : undefined} /> : undefined;
  return <PaperCardView {...props} imported={imported} electronic={electronic} halted={online?.halted && !onlineVoided} onUpload={openUpload} onVoid={() => startVoid(false)} onHistory={() => void openHistory()}>
    {canSwitch && <dialog ref={uploadDialog} className="v3-paper-dialog" aria-label={signing.uploadPaper} onCancel={e => { if (busy) e.preventDefault(); }}>
      <h2>{signing.uploadPaper}</h2>{!blocked && <p>{props.subtitle}</p>}
      {blocked ? <PaperBlocked admin={role === "admin"} canVoid={online!.canVoid} onVoid={() => startVoid(true)} onCancel={() => uploadDialog.current?.close()} /> : <form onSubmit={e => { e.preventDefault(); void record(); }} aria-busy={busy}>
        <label className="v3-paper-upload"><span>{c.choose}</span><input type="file" multiple accept="application/pdf,image/jpeg,image/png,image/webp"
          disabled={busy || !!recordId.current} onChange={e => { choose(e.target.files); e.target.value = ""; }} /></label>
        <p>{c.limits}</p>
        {uploads.map((item, i) => <div className="v3-paper-file" key={item.requestId}><span><b>{item.file.name}</b>{item.stagedId && <small>{c.uploaded}</small>}</span>
          <button type="button" className="btn txt" disabled={busy || !!recordId.current} onClick={() => void remove(i)}>{c.remove}</button></div>)}
        <label className="v3-paper-field"><span>{c.date}</span><input type="date" required max={today} value={signedOn} disabled={busy || !!recordId.current} onChange={e => setSignedOn(e.target.value)} /><small>{c.dateHint}</small></label>
        <p>{c.visibility}</p>
        {error && <PaperUploadError reason={error} locale={props.dates.locale} />}
        {uploads.some(x => !x.stagedId) && <button className="btn txt" type="button" disabled={busy} onClick={() => void stage(uploads)}>{c.retry}</button>}
        <div className="v3-paper-actions"><button type="button" className="btn txt" disabled={busy} onClick={() => uploadDialog.current?.close()}>{c.cancel}</button>
          <button type="submit" className="btn pri" disabled={busy || !signedOn || signedOn > today || !uploads.length || uploads.some(x => !x.stagedId)}>{c.upload}</button></div>
      </form>}
    </dialog>}
    {(canVoid || (role === "admin" && online?.canVoid)) && <dialog ref={voidDialog} className="v3-paper-dialog" aria-label={voidOnline ? c.onlineVoidTitle : c.voidTitle} onCancel={e => { if (busy) e.preventDefault(); }}>
      <VoidFields subtitle={!voidOnline && view.contract ? `${props.subtitle}・${c.uploadedOn} ${paperDay(view.contract.uploadedAt, props.dates)}` : undefined} online={voidOnline} reason={reason} busy={busy} onReason={value => { if (!voidId.current) setReason(value); }} onCancel={() => voidDialog.current?.close()}
        onSubmit={() => void confirmVoid()} valid={validReason(reason)} error={error === "save"} />
    </dialog>}
    {!!view.voidedCount && <dialog ref={historyDialog} className="v3-paper-dialog" aria-label={c.history} aria-busy={busy}>
      <h2>{c.history}</h2><p>{props.subtitle}</p>{busy ? <div className="v3-paper-history-skeleton" aria-hidden="true">&nbsp;</div> : <PaperHistory leaseId={leaseId} items={history} dates={props.dates} />}
      {error === "read" && <><p role="alert">{c.readFailed}</p><button className="btn txt" disabled={busy} onClick={() => void openHistory()}>{c.retry}</button></>}
      <div className="v3-paper-actions"><button className="btn pri" onClick={() => historyDialog.current?.close()}>{c.close}</button></div>
    </dialog>}
  </PaperCardView>;
}
