"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { TenantHandoverCopy } from "../../../i18n/lanes/brand-v3-tenant-handover";
import { prepareTenantHandoverUploadAction, replyTenantHandoverAction, tenantHandoverIntentAction } from "../../../server/b114-tenant-handover-actions";
import { acceptableFile, sendHandoverFile, type UploadItem, type UploadResult, type UploadTransport } from "./handover-upload";

type Props = { leaseId: string; phase: "move_in" | "move_out"; shownVersionId: string; photoCount: number; copy: TenantHandoverCopy };
type Row = { key: string; file: File; item: UploadItem; state: "queued" | "sending" | "done" | "failed" | "full" };
const newId = () => crypto.randomUUID();

/**
 * The real transport: the two v3 actions (brand_v3-gated), today's /api/handover PUT and finalize (they already bind the
 * intent to this session), and the v3 session-bound discard route. PUT and finalize carry the page's AbortSignal, so
 * leaving the page aborts them; the discard is sent with `keepalive` and no signal, so it outlives the page.
 */
export function handoverTransport(leaseId: string, phase: string, shownVersionId: string, signal: () => AbortSignal | undefined = () => undefined): UploadTransport {
  const base = `/api/handover/${encodeURIComponent(leaseId)}`;
  const json = { "Content-Type": "application/json" };
  return {
    prepare: async (intentId, meta) => {
      const result = await prepareTenantHandoverUploadAction(leaseId, phase, shownVersionId, intentId, meta);
      return { ok: result.ok, reason: "reason" in result ? result.reason : undefined };
    },
    status: async intentId => { const r = await tenantHandoverIntentAction(leaseId, intentId); return r.ok ? { status: r.status, current: r.current } : null; },
    put: async (intentId, file) => (await fetch(`${base}?intent=${encodeURIComponent(intentId)}`, { method: "PUT", body: file, headers: { "Content-Type": file.type }, signal: signal() })).ok,
    finalize: async intentId => (await fetch(base, { method: "POST", headers: json, body: JSON.stringify({ operation: "finalize", intentId }), signal: signal() })).ok,
    discard: async intentId => (await fetch(`${base}/discard`, { method: "POST", headers: json, body: JSON.stringify({ intentId }), keepalive: true })).ok,
    newId,
  };
}

/**
 * RT-HO buttons, RT-HO-DIS and 補照片 (TEN-58-AC2…AC5, AC7, AC9). One send at a time; typed text and chosen files are
 * kept after a failure, with 「再試一次」 / 「重新上傳」.
 */
export function HandoverControls({ leaseId, phase, shownVersionId, photoCount, copy, transport, reloadPage }: Props & { transport?: UploadTransport; reloadPage?: () => void }) {
  const router = useRouter();
  // Leaving the page (pagehide, or unmount on client navigation) stops the queue: `alive` is checked before every
  // transport step and before a reply, and in-flight PUT / finalize requests are aborted (Codex code r2 BLOCKING 1).
  const alive = useRef(true);
  const aborter = useRef<AbortController | null>(null);
  const t = useRef<UploadTransport>(transport ?? handoverTransport(leaseId, phase, shownVersionId, () => aborter.current?.signal)).current;
  const stop = () => !alive.current;
  /** The queue run in progress, if any (the bfcache restore waits for it to settle before reloading). */
  const running = useRef<Promise<unknown> | null>(null);
  // A ref, so a new prop identity never re-runs the lifecycle effect (which would end the queue). Tests inject it.
  const reload = useRef<() => void>(() => window.location.reload());
  reload.current = reloadPage ?? (() => window.location.reload());
  const [mode, setMode] = useState<"buttons" | "disagree">("buttons");
  const [rows, setRows] = useState<Row[]>([]);
  // The queue's source of truth (state is its render copy): every step reads the latest rows, never a stale closure.
  const rowsRef = useRef<Row[]>([]);
  const commit = (next: Row[]) => { rowsRef.current = next; setRows(next); };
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
  // Rows uploaded since the last server count. After router.refresh() the new photoCount already includes them, so
  // they are dropped then (Codex code r1 BLOCKING 1: no double count). They show in the record's photo grid instead.
  const done = rows.filter(r => r.state === "done").length;
  const atCap = capHit || photoCount + done >= 8;
  useEffect(() => {
    if (rowsRef.current.some(r => r.state === "done")) commit(rowsRef.current.filter(r => r.state !== "done"));
    setCapHit(false);
  }, [photoCount]);
  // Leaving the page (or this version) discards this session's own unfinished intents, best effort, so they do not hold
  // a place in the shared 8-file cap until they expire (design note "Abandoning"; Codex code r1 SHOULD 3).
  useEffect(() => {
    alive.current = true; aborter.current = new AbortController();
    const leave = () => {
      if (!alive.current) return;
      alive.current = false; aborter.current?.abort();
      for (const row of rowsRef.current) if (row.item.started && row.state !== "done") void t.discard(row.item.intentId).catch(() => false);
    };
    // Back from the back-forward cache (PENDING-RON PR-054 (a), Codex code r3): never revive abandoned work. `alive`
    // stays false, so a step that was still pending ends as `cancelled` and discards its stray intent; once that run
    // has settled (at most 5 s) the page reloads, re-reads the server state, and the tenant re-picks unsent files.
    const back = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const settled = (running.current ?? Promise.resolve()).catch(() => undefined);
      void Promise.race([settled, new Promise(resolve => setTimeout(resolve, 5000))]).then(() => reload.current());
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", back);
    return () => { window.removeEventListener("pagehide", leave); window.removeEventListener("pageshow", back); leave(); };
  }, [t]);

  const update = (key: string, state: Row["state"]) => commit(rowsRef.current.map(r => r.key === key ? { ...r, state } : r));
  /**
   * Runs the whole queue in order, reading the latest rows each step: a retry of a failed file resumes the files after
   * it (Codex code r1 BLOCKING 2). Stops at the first plain failure; a full cap marks the rest full without sending.
   */
  function runRows(): Promise<"ok" | "failed"> {
    const run = runQueue();
    running.current = run;
    return run;
  }
  async function runQueue(): Promise<"ok" | "failed"> {
    let capped = false;
    for (const key of rowsRef.current.map(r => r.key)) {
      const row = rowsRef.current.find(r => r.key === key);
      if (stop()) return "failed";
      if (!row || row.state === "done" || row.state === "full") continue;
      if (capped) { update(key, "full"); continue; }
      if (!acceptableFile(row.file)) { update(key, "failed"); return "failed"; }
      update(key, "sending");
      const result: UploadResult = await sendHandoverFile(row.item, row.file, t, stop);
      if (result === "cancelled" || stop()) return "failed";
      if (result === "photoLimit") { capped = true; setCapHit(true); update(key, "full"); continue; }
      update(key, result === "done" ? "done" : "failed");
      if (result !== "done") return "failed";
    }
    return "ok";
  }
  function addFiles(files: FileList | null) {
    if (!files?.length) return 0;
    const added: Row[] = [...files].map(file => ({ key: newId(), file, item: { intentId: newId(), started: false }, state: "queued" }));
    const key = replace.current; replace.current = null;
    commit(key ? rowsRef.current.flatMap(r => r.key === key ? added : [r]) : [...rowsRef.current, ...added]);
    return added.length;
  }
  /** 補照片 outside the form: send the queue; refresh once something new is on the record. */
  async function sendQueue() {
    if (busy) return;
    setBusy(true);
    try { await runRows(); if (!stop() && rowsRef.current.some(r => r.state === "done")) router.refresh(); }
    finally { setBusy(false); }
  }
  async function retryRow(row: Row) {
    if (busy) return;
    if (!acceptableFile(row.file)) { replace.current = row.key; picker.current?.click(); return; }
    if (mode === "buttons") { await sendQueue(); return; }
    setBusy(true);
    try { await runRows(); } finally { setBusy(false); }
  }
  async function reply(response: "confirm" | "disagree") {
    if (busy) return;
    if (response === "disagree" && !note.trim()) { setNoteInvalid(true); noteRef.current?.focus(); return; }
    setBusy(true); setFailed(false);
    try {
      if (response === "disagree" && await runRows() !== "ok") { if (!stop()) setFailed(true); return; }
      if (stop()) return;
      const request = response === "confirm" ? confirmRequest.current : disagreeRequest.current;
      const result = await replyTenantHandoverAction(leaseId, phase, shownVersionId, request, response, response === "disagree" ? note : "").catch(() => ({ ok: false }));
      if (!result.ok) { setFailed(true); return; }
      router.refresh();
    } finally { setBusy(false); }
  }

  const fileInput = <input ref={picker} type="file" hidden multiple accept="image/jpeg,image/png,image/webp,application/pdf" data-testid="tenant-handover-picker"
    onChange={event => { const added = addFiles(event.currentTarget.files); event.currentTarget.value = ""; if (added && mode === "buttons") void sendQueue(); }} />;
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
      for (const row of rowsRef.current) if (row.item.started && row.state !== "done") void t.discard(row.item.intentId).catch(() => false);
      commit([]); setMode("buttons"); setFailed(false); setNoteInvalid(false);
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
