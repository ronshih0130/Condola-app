"use client";

import React, { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { TenantHandoverCopy } from "../../../i18n/lanes/brand-v3-tenant-handover";
import { prepareTenantHandoverUploadAction, replyTenantHandoverAction, tenantHandoverIntentAction } from "../../../server/b114-tenant-handover-actions";
import { acceptableFile, sendHandoverFile, type UploadItem, type UploadResult, type UploadTransport } from "./handover-upload";

type Props = { leaseId: string; phase: "move_in" | "move_out"; shownVersionId: string; photoCount: number; copy: TenantHandoverCopy };
type Row = { key: string; file: File; item: UploadItem; state: "queued" | "sending" | "done" | "failed" | "full" };
const newId = () => crypto.randomUUID();

/** The real transport: the two v3 actions (brand_v3-gated) plus today's /api/handover PUT, finalize and discard. */
export function handoverTransport(leaseId: string, phase: string, shownVersionId: string): UploadTransport {
  const base = `/api/handover/${encodeURIComponent(leaseId)}`;
  const post = async (body: Record<string, unknown>) => (await fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).ok;
  return {
    prepare: async (intentId, meta) => {
      const result = await prepareTenantHandoverUploadAction(leaseId, phase, shownVersionId, intentId, meta);
      return { ok: result.ok, reason: "reason" in result ? result.reason : undefined };
    },
    status: async intentId => { const r = await tenantHandoverIntentAction(leaseId, intentId); return r.ok ? { status: r.status, current: r.current } : null; },
    put: async (intentId, file) => (await fetch(`${base}?intent=${encodeURIComponent(intentId)}`, { method: "PUT", body: file, headers: { "Content-Type": file.type } })).ok,
    finalize: intentId => post({ operation: "finalize", intentId }),
    discard: intentId => post({ operation: "discard", intentId }),
    newId,
  };
}

/**
 * RT-HO buttons, RT-HO-DIS and 補照片 (TEN-58-AC2…AC5, AC7, AC9). One send at a time; typed text and chosen files are
 * kept after a failure, with 「再試一次」 / 「重新上傳」.
 */
export function HandoverControls({ leaseId, phase, shownVersionId, photoCount, copy, transport }: Props & { transport?: UploadTransport }) {
  const router = useRouter();
  const t = useRef<UploadTransport>(transport ?? handoverTransport(leaseId, phase, shownVersionId)).current;
  const [mode, setMode] = useState<"buttons" | "disagree">("buttons");
  const [rows, setRows] = useState<Row[]>([]);
  const [note, setNote] = useState("");
  const [noteInvalid, setNoteInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [capHit, setCapHit] = useState(false);
  const [tried, setTried] = useState(false);
  const confirmRequest = useRef(newId());
  const disagreeRequest = useRef(newId());
  const picker = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const replace = useRef<string | null>(null);
  const done = rows.filter(r => r.state === "done").length;
  const atCap = capHit || photoCount + done >= 8;

  const update = (key: string, state: Row["state"]) => setRows(list => list.map(r => r.key === key ? { ...r, state } : r));
  /** Runs the rows in order; stops at the first plain failure; a full cap marks the rest full without sending. */
  async function runRows(list: Row[]): Promise<"ok" | "failed"> {
    let capped = false;
    for (const row of list) {
      if (row.state === "done" || row.state === "full") continue;
      if (capped) { update(row.key, "full"); continue; }
      if (!acceptableFile(row.file)) { update(row.key, "failed"); return "failed"; }
      update(row.key, "sending");
      const result: UploadResult = await sendHandoverFile(row.item, row.file, t);
      if (result === "photoLimit") { capped = true; setCapHit(true); update(row.key, "full"); continue; }
      update(row.key, result === "done" ? "done" : "failed");
      row.state = result === "done" ? "done" : "failed";
      if (result !== "done") return "failed";
    }
    return "ok";
  }
  function addFiles(files: FileList | null) {
    if (!files?.length) return [];
    const added: Row[] = [...files].map(file => ({ key: newId(), file, item: { intentId: newId(), started: false }, state: "queued" }));
    const key = replace.current; replace.current = null;
    let next: Row[] = [];
    setRows(list => { next = key ? [...list.filter(r => r.key !== key), ...added] : [...list, ...added]; return next; });
    return added;
  }
  async function photosOnly(added: Row[]) {
    if (busy || !added.length) return;
    setBusy(true);
    try { if (await runRows(added) === "ok" && added.some(r => r.state === "done")) router.refresh(); }
    finally { setBusy(false); }
  }
  async function retryRow(row: Row) {
    if (busy) return;
    if (!acceptableFile(row.file)) { replace.current = row.key; picker.current?.click(); return; }
    setBusy(true);
    try { if (await runRows([row]) === "ok" && mode === "buttons") router.refresh(); }
    finally { setBusy(false); }
  }
  async function reply(response: "confirm" | "disagree") {
    if (busy) return;
    if (response === "disagree" && !note.trim()) { setNoteInvalid(true); noteRef.current?.focus(); return; }
    setBusy(true); setFailed(false);
    try {
      if (response === "disagree" && await runRows(rows) !== "ok") { setFailed(true); return; }
      const request = response === "confirm" ? confirmRequest.current : disagreeRequest.current;
      const result = await replyTenantHandoverAction(leaseId, phase, shownVersionId, request, response, response === "disagree" ? note : "").catch(() => ({ ok: false }));
      if (!result.ok) { setFailed(true); return; }
      router.refresh();
    } finally { setBusy(false); }
  }

  const fileInput = <input ref={picker} type="file" hidden multiple accept="image/jpeg,image/png,image/webp,application/pdf" data-testid="tenant-handover-picker"
    onChange={event => { const added = addFiles(event.currentTarget.files); event.currentTarget.value = ""; if (mode === "buttons") void photosOnly(added); }} />;
  const fullLine = <p className="t-ho-alert" role="alert" data-testid="tenant-handover-full">{copy.photoFull}</p>;
  const rowList = rows.length > 0 ? <ul className="t-ho-files" data-testid="tenant-handover-uploads">{rows.map(row => <li key={row.key} data-state={row.state}>
    <span>{row.file.name}</span>
    {row.state === "failed" ? <button type="button" className="t-ho-text" onClick={() => void retryRow(row)} disabled={busy}>{copy.reupload}</button> : null}
  </li>)}</ul> : null;
  // TEN-58-AC9: the line shows when the tenant tries to add more (or the server refused at the cap); nothing is uploaded.
  const showFull = rows.some(r => r.state === "full") || (tried && atCap);

  if (mode === "disagree") return <form className="t-ho-form" data-testid="tenant-handover-disagree" noValidate onSubmit={event => { event.preventDefault(); void reply("disagree"); }}>
    <h2>{copy.disagree}</h2>
    <label className="t-ho-field"><span>{copy.note} <span className="t-ho-badge">{copy.required}</span></span>
      <textarea ref={noteRef} name="note" required maxLength={2000} rows={5} value={note} aria-invalid={noteInvalid || undefined}
        onChange={event => { setNote(event.currentTarget.value); if (event.currentTarget.value.trim()) setNoteInvalid(false); }} />
    </label>
    {atCap ? fullLine : <div className="t-ho-field"><span>{copy.photosOptional}</span>
      <button type="button" className="t-ho-text" onClick={() => picker.current?.click()} disabled={busy}>{copy.addPhotos}</button></div>}
    {fileInput}{rowList}
    <button type="submit" className="t-ho-solid" disabled={busy} aria-busy={busy || undefined} data-testid="tenant-handover-send">{failed ? copy.retry : copy.send}</button>
    <button type="button" className="t-ho-text" disabled={busy} onClick={() => {
      for (const row of rows) if (row.item.started && row.state !== "done") void t.discard(row.item.intentId).catch(() => false);
      setRows([]); setMode("buttons"); setFailed(false); setNoteInvalid(false);
    }}>{copy.cancel}</button>
  </form>;

  return <div className="t-ho-actions" data-testid="tenant-handover-actions">
    <button type="button" className="t-ho-solid" disabled={busy} aria-busy={busy || undefined} data-testid="tenant-handover-confirm" onClick={() => void reply("confirm")}>{failed ? copy.retry : copy.confirm}</button>
    <button type="button" className="t-ho-outline" disabled={busy} data-testid="tenant-handover-open-disagree" onClick={() => { disagreeRequest.current = newId(); setFailed(false); setMode("disagree"); }}>{copy.disagree}</button>
    <button type="button" className="t-ho-text" disabled={busy} data-testid="tenant-handover-add" onClick={() => { if (atCap) { setTried(true); return; } picker.current?.click(); }}>{copy.addPhotos}</button>
    {fileInput}
    {showFull ? fullLine : null}
    {rowList}
    <p className="t-ho-fine">{copy.disclaimer}</p>
  </div>;
}
