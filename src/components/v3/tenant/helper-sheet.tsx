"use client";

import React, { useEffect, useRef, useState } from "react";
import { helperSheetCopy } from "../../../i18n/lanes/line-helper";
import type { HelperSheetResult } from "../../../server/helper-sheet-action";
import { confirmSignedTicketPhoto, PhotoUploadError, uploadSignedTicketPhoto, type PhotoConfirmation } from "../../ticket-photos";
import { preparedFile } from "../../ticket-photo-batch";
import { PHOTO_LIMIT, PHOTO_MIMES } from "../../../server/repair-rules";

type Photo = { key: string; name: string; file?: File; mime?: string; error?: string; done?: boolean };
export type HelperSheetProps = {
  locale: "zh-TW" | "en"; group: string; card: string | null; text: string; slots: readonly string[]; company: string; requestId: string;
  action: (formData: FormData) => Promise<HelperSheetResult>;
  /** Closes the LIFF window; null outside LINE, where there is no window to close. */
  back: string | null;
  messages: { required: string; failed: string; changed: string; retry: string; size: string; type: string; heic: string; storage: string; limit: string; uploading: string };
};

/** The sheet of 「修改或加照片」 and 「建立報修」 (PLT-78-AC4): what is broken, the times, photos, one button. Photos are sent after the repair exists. */
export function HelperSheet({ locale, group, card, text, slots, company, requestId, action, back, messages }: HelperSheetProps) {
  const copy = helperSheetCopy[locale], form = useRef<HTMLFormElement>(null), sending = useRef(false);
  const [photos, setPhotos] = useState<Photo[]>([]), [error, setError] = useState(""), [busy, setBusy] = useState(false), [ticket, setTicket] = useState("");
  // Until the page can send for itself the browser would, with the person's words in the address.
  const [ready, setReady] = useState(false); useEffect(() => setReady(true), []);
  // No answer came: the repair may exist. The next try sends exactly the same, so the page never says that other words or times were sent.
  const unsure = useRef<FormData | null>(null), [locked, setLocked] = useState(false);
  /** Photos that are stored but not yet confirmed: only the confirmation is sent again. */
  const stored = useRef(new Map<string, PhotoConfirmation>());

  async function choose(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []); event.target.value = "";
    const added: Photo[] = [];
    for (const file of files.slice(0, PHOTO_LIMIT - photos.length)) {
      const checked = await preparedFile(file, messages);
      added.push("error" in checked ? { key: crypto.randomUUID(), name: file.name, error: checked.error } : { key: crypto.randomUUID(), name: checked.file.name, ...checked });
    }
    setError(files.length > PHOTO_LIMIT - photos.length ? messages.limit : "");
    setPhotos(current => [...current, ...added]);
  }

  /** One after another; one that fails keeps its place and can be tried again. The repair is never made twice. */
  async function upload(ticketId: string, queue: Photo[]) {
    for (const photo of queue) {
      if (!photo.file || !photo.mime) continue;
      let patch: Partial<Photo> = { done: true, error: undefined };
      try {
        const payload = stored.current.get(photo.key) ?? { ...await uploadSignedTicketPhoto(photo.file, photo.mime, ticketId), internal: false };
        stored.current.set(photo.key, payload); await confirmSignedTicketPhoto(payload);
      } catch (failure) {
        if (failure instanceof PhotoUploadError) stored.current.delete(photo.key);
        const key = failure instanceof PhotoUploadError ? failure.key : undefined;
        patch = { error: key === "errors.photoLimit" ? messages.limit : key === "errors.photoSize" ? messages.size : key === "errors.photoType" ? messages.type : messages.storage };
      }
      setPhotos(current => current.map(item => item.key === photo.key ? { ...item, ...patch } : item));
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (sending.current || ticket || !form.current) return;
    const data = unsure.current ?? new FormData(form.current);
    if (!String(data.get("what") ?? "").trim() || !data.getAll("slots").length) { setError(messages.required); return; }
    sending.current = true; setBusy(true); setError("");
    try {
      const result = await action(data);
      unsure.current = null; setLocked(false);
      if ("error" in result) { setError(result.error === "errors.required" ? messages.required : ["errors.helperDraftChanged", "errors.notFound"].includes(result.error) ? messages.changed : messages.failed); return; }
      // Said at once: the repair exists, whatever happens to its photos.
      setTicket(result.ticketId); await upload(result.ticketId, photos.filter(photo => photo.file));
    } catch { unsure.current = data; setLocked(true); setError(messages.failed); } finally { sending.current = false; setBusy(false); }
  }
  async function again() {
    setBusy(true);
    try { await upload(ticket, photos.filter(photo => photo.file && !photo.done)); } finally { setBusy(false); }
  }

  const list = (shown: Photo[], removable: boolean) => shown.length ? <ul className="t-sh-photos" aria-live="polite">{shown.map(photo => <li key={photo.key}>
    <span>{photo.name}{photo.error ? `：${photo.error}` : ""}</span>
    {removable ? <button type="button" className="t-rp-text" disabled={busy} aria-label={`✕ ${photo.name}`} onClick={() => setPhotos(current => current.filter(item => item.key !== photo.key))}>✕</button> : null}
  </li>)}</ul> : null;

  if (ticket) {
    const left = photos.filter(photo => photo.file && !photo.done);
    return <section className="v3-tenant-repair t-sh" data-testid="helper-sheet-sent">
      <h1 className="t-rp-lead">{copy.title}</h1>
      <p className="t-sh-big" role="status">{copy.sent}</p>
      <p>{copy.progress}</p>
      {left.length && busy ? <p className="t-rp-muted" role="status">{messages.uploading}</p> : null}
      {left.length && !busy ? <div className="alert bad" role="alert">{list(left, false)}<button type="button" className="t-rp-outline" onClick={again}>{messages.retry}</button></div> : null}
      {back && !(left.length && busy) ? <a className="btn pri block" href={back}>{copy.back}</a> : null}
      {left.length && busy ? null : <a className="t-rp-text" href={`/t/repair?id=${ticket}`}>{copy.view}</a>}
    </section>;
  }
  return <form ref={form} className="v3-tenant-repair t-sh" onSubmit={submit} noValidate data-testid="helper-sheet">
    <h1 className="t-rp-lead">{copy.title}</h1>
    <input type="hidden" name="group" value={group} />
    {card ? <input type="hidden" name="card" value={card} /> : null}
    <input type="hidden" name="requestId" value={requestId} />
    <div className="fg">
      <label className="f" htmlFor="sheet-what">{copy.what}{text ? <small> {copy.arranged}</small> : null}</label>
      <textarea className="inp" id="sheet-what" name="what" rows={3} maxLength={1000} placeholder={copy.example} defaultValue={text} required disabled={busy || locked} />
    </div>
    <fieldset className="fg t-rp-visit">
      <legend className="f">{copy.times}</legend>
      <div className="t-rp-pills">{(Object.keys(copy.slots) as (keyof typeof copy.slots)[]).map(slot => <label key={slot} className="t-rp-pill">
        <input type="checkbox" name="slots" value={slot} defaultChecked={slots.includes(slot)} disabled={busy || locked} /> {copy.slots[slot]}
      </label>)}</div>
      <p className="t-rp-muted">{copy.away.replace("{company}", company)}</p>
    </fieldset>
    {list(photos, true)}
    {photos.length < PHOTO_LIMIT ? <label className="t-rp-outline t-sh-add">＋ {copy.photos}
      <input className="ticket-photo-file" type="file" multiple accept={`${PHOTO_MIMES.join(",")},.heic,.heif,image/heic,image/heif`} disabled={busy} onChange={choose} />
    </label> : null}
    {error ? <p className="alert bad" role="alert">{error}</p> : null}
    <button className="btn pri block" type="submit" disabled={busy || !ready}>{copy.send}</button>
  </form>;
}
