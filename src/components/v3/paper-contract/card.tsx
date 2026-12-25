"use client";
import React, { useRef, useState } from "react";
import { EsignCardV3, importedSigningShown, type EsignCardProps } from "../m/leases/esign-card";
import { useRouter } from "next/navigation";
import { actionEsignStep3 } from "../../../server/esign/actions-v3";
import type { PaperContractView, PaperFailure, PaperUnstageResult, PaperVoidHistory } from "../../../server/paper-contract-v3";
import { paperDay, type PaperDateContext } from "./dates";
import { esignCopy } from "../../../i18n/lanes/brand-v3-esign";
import { paperCopy as c } from "./copy";
import { PaperBlocked, PaperCardView, PaperHistory, PaperLimits, PaperUploadError, PaperUploads, VoidFields } from "./views";
import { canPrepare, forget, isFinal, MAX_FILES, MAX_TOTAL_BYTES, paperPost, prepareFile, readHistory, recordPaper, remember, stageFile, totalBytes, validFiles, validReason, voidPaper, waiting } from "./request";

/**
 * `file` is what will be stored: a photo is already smaller here. `sent` is true once the server may have it. `refused`: why
 * the server said no. Such a file stays in the list, so a contract is never recorded without a page that was chosen.
 * `held`: the same, but this page said no, because the file can't be stored or is beyond the 20. It is never sent.
 */
type Upload = { id: string; file: File; requestId: string; sent?: boolean; refused?: PaperFailure; held?: boolean; stagedId?: string };
/** The server answers these before it looks whether an earlier, uncertain upload has arrived. */
const UNKNOWN: readonly PaperFailure[] = ["busy", "failed", "disabled", "forbidden"];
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
  const tooLarge = (items: Upload[]) => totalBytes(items.filter(item => !item.held).map(item => item.file)) > MAX_TOTAL_BYTES;
  const over = tooLarge(uploads), held = uploads.some(item => item.held);
  const next = uploads.find(item => !item.stagedId && !item.held); // 「再試一次」 starts with this one.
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
  /** Sends what is not on the server yet and not held, one file at a time. Over 10 MB in all, nothing goes. The caller holds the lock. */
  async function send(items: Upload[]) {
    if (tooLarge(items)) return;
    // Files that an earlier page left behind count towards the 20, so they go first.
    for (const stagedId of waiting(leaseId)) {
      if (!items.some(item => item.stagedId === stagedId)) await unstage(stagedId);
    }
    for (const item of items) {
      if (item.stagedId || item.held) continue;
      const again = item.sent;
      item.sent = true; item.refused = undefined;
      setUploads([...items]);
      const result = await stageFile(leaseId, item.file, item.requestId);
      if (!result.ok) {
        // The files after it wait, and 「上傳」 stays closed, until this one is sent or removed.
        item.refused = result.reason; item.sent = again && UNKNOWN.includes(result.reason);
        // Its row says that it wasn't saved; under the form stands only a reason that says more.
        setUploads([...items]); setError(["signed", "open", "limit"].includes(result.reason) ? result.reason : ""); return;
      }
      item.stagedId = result.stagedId; remember(leaseId, item.stagedId);
      setUploads([...items]);
    }
  }
  /** Takes one file back from the server; true when it is no longer there. */
  async function unstage(stagedId: string) {
    const result = await paperPost<PaperUnstageResult>(leaseId, { op: "unstage", stagedId });
    if (!result.ok && result.reason !== "not_found") return false;
    forget(leaseId, [stagedId]);
    return true;
  }
  async function stage(items: Upload[]) {
    if (!begin()) return;
    try { await send(items); } catch { setError("save"); } finally { end(); }
  }
  async function choose(files: FileList | null) {
    // The input is emptied right after this call, so the list is copied first.
    const chosen = Array.from(files ?? []);
    if (!chosen.length || recordId.current || !begin()) return;
    try {
      let items = uploads;
      for (const original of chosen) {
        const fits = items.filter(item => !item.held).length < MAX_FILES;
        const file = fits && canPrepare([original]) ? await prepareFile(original) : original;
        const refused: PaperFailure | undefined = !fits ? "limit" : validFiles([file]) ? undefined : "invalid";
        items = [...items, { id: crypto.randomUUID(), file, requestId: crypto.randomUUID(), refused, held: !!refused }];
        setUploads(items);
      }
      await send(items);
    } catch { setError("save"); } finally { end(); }
  }
  /** Takes a file back from the server. A file that was never sent needs nothing. */
  async function discard(item: Upload): Promise<boolean> {
    if (!item.sent) return true;
    // Retry an uncertain stage with the same id, then discard it. Never abandon a possibly successful upload.
    const staged = item.stagedId ? { ok: true as const, stagedId: item.stagedId } : await stageFile(leaseId, item.file, item.requestId);
    if (!staged.ok && !UNKNOWN.includes(staged.reason)) return true;
    if (staged.ok && await unstage(staged.stagedId)) return true;
    setError("save"); return false;
  }
  async function remove(item: Upload) {
    if (recordId.current || !begin()) return;
    try {
      if (!await discard(item)) return;
      const items = uploads.filter(x => x !== item);
      setUploads(items);
      await send(items);
    } catch { setError("save"); } finally { end(); }
  }
  /** MGT-158-AC13a 「重拍」: the new picture takes the place of the old one. */
  async function retake(item: Upload, file: File) {
    if (recordId.current || !begin()) return;
    try {
      const next = { id: item.id, file: await prepareFile(file), requestId: crypto.randomUUID() };
      if (!validFiles([next.file])) { setError("limit"); return; }
      if (!await discard(item)) return;
      const items = uploads.map(x => x === item ? next : x);
      setUploads(items);
      await send(items);
    } catch { setError("save"); } finally { end(); }
  }
  async function record() {
    if (!signedOn || signedOn > today || !uploads.length || uploads.some(x => !x.stagedId) || !begin()) return;
    recordId.current ??= crypto.randomUUID();
    try {
      const result = await recordPaper(leaseId, recordId.current, signedOn, uploads.map(x => x.stagedId!));
      if (!result.ok) { recordId.current = null; setError(result.reason); return; }
      // A replay may report a record already voided; refresh rather than painting success locally.
      uploadDialog.current?.close(); forget(leaseId, uploads.map(x => x.stagedId!)); setUploads([]); setSignedOn(""); recordId.current = null; router.refresh();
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
  const electronic = props.electronic && !imported && !view.contract && !view.legacy.length ? <EsignCardV3 key={JSON.stringify(props.electronic.view)} {...props.electronic}
    paperEntry={canUpload ? <button type="button" className="btn txt" onClick={openUpload}>{props.electronic.data.depositHeld ? signing.uploadPaper : signing.paper}</button> : undefined}
    onPaper={canSwitch ? () => { setOnlineVoided(true); setError(""); uploadDialog.current?.showModal(); } : undefined} /> : undefined;
  return <PaperCardView {...props} imported={imported} electronic={electronic} halted={online?.halted && !onlineVoided} onUpload={openUpload} onVoid={() => startVoid(false)} onHistory={() => void openHistory()}>
    {canSwitch && <dialog ref={uploadDialog} className="v3-paper-dialog" aria-label={signing.uploadPaper} onCancel={e => { if (busy) e.preventDefault(); }}>
      <h2>{signing.uploadPaper}</h2>{!blocked && <p>{props.subtitle}</p>}
      {blocked ? <PaperBlocked admin={role === "admin"} canVoid={online!.canVoid} onVoid={() => startVoid(true)} onCancel={() => uploadDialog.current?.close()} /> : <form onSubmit={e => { e.preventDefault(); void record(); }} aria-busy={busy}>
        <label className="v3-paper-upload"><span>{c.choose}</span><input type="file" multiple accept="application/pdf,image/jpeg,image/png,image/webp"
          disabled={busy || !!recordId.current} onChange={e => { void choose(e.target.files); e.target.value = ""; }} /></label>
        <PaperLimits locale={props.dates.locale} />
        <PaperUploads items={uploads} over={over} locale={props.dates.locale} disabled={busy || !!recordId.current} onRemove={item => void remove(item)} onRetake={(item, file) => void retake(item, file)} />
        <label className="v3-paper-field"><span>{c.date}</span><input type="date" required max={today} value={signedOn} disabled={busy || !!recordId.current} onChange={e => setSignedOn(e.target.value)} /><small>{c.dateHint}</small></label>
        <p>{c.visibility}</p>
        {(error || held) && <PaperUploadError reason={error || "limit"} locale={props.dates.locale} />}
        {!busy && !over && next && !isFinal(next.refused) && <button className="btn txt" type="button" onClick={() => void stage(uploads)}>{c.retry}</button>}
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
