"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";
import { PHOTO_LIMIT, PHOTO_MIMES } from "../../server/repair-rules";
import { preparedFile } from "../ticket-photo-batch";
import { confirmSignedTicketPhoto, PhotoUploadError, uploadSignedTicketPhoto, type PhotoConfirmation } from "../ticket-photos";

export type ReportPhotoWords = { add: string; remove: string; uploading: string; sent: string; retry: string; view: string; size: string; type: string; heic: string; storage: string; limit: string };
type Photo = { key: string; name: string; file?: File; mime?: string; error?: string; done?: boolean };

/** Photos chosen before the repair exists. They are sent one after another once it does, by the same routes, checks and limit as on
 * the repair's page and in the helper's sheet. One that fails keeps its place; the repair is never made again. */
export function useReportPhotos(words: ReportPhotoWords | undefined) {
  const [photos, setPhotos] = useState<Photo[]>([]), [note, setNote] = useState(""), [preparing, setPreparing] = useState(false), [uploading, setUploading] = useState(false);
  const list = useRef<Photo[]>([]);
  /** Stored but not yet confirmed: only the confirmation is sent again. */
  const stored = useRef(new Map<string, PhotoConfirmation>());
  const change = (next: Photo[]) => { list.current = next; setPhotos(next); };

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []), free = PHOTO_LIMIT - list.current.length; event.target.value = "";
    if (!words || !files.length) return;
    setPreparing(true); setNote(files.length > free ? words.limit : "");
    try {
      for (const file of files.slice(0, free)) {
        // A file that cannot be read (left in the cloud, for example) keeps its line, and the others go on.
        const checked = await preparedFile(file, words).catch(() => ({ error: words.type })), key = crypto.randomUUID();
        change([...list.current, "error" in checked ? { key, name: file.name, error: checked.error } : { key, name: checked.file.name, ...checked }]);
      }
    } finally { setPreparing(false); }
  }
  const remove = (key: string) => { change(list.current.filter(photo => photo.key !== key)); setNote(""); };
  const waiting = () => list.current.filter(photo => photo.file && !photo.done);

  /** true when nothing is left to send. */
  async function upload(ticketId: string): Promise<boolean> {
    if (!words) return true;
    setUploading(true);
    for (const photo of waiting()) {
      let patch: Partial<Photo> = { done: true, error: undefined };
      try {
        const payload = stored.current.get(photo.key) ?? { ...await uploadSignedTicketPhoto(photo.file!, photo.mime!, ticketId), internal: false };
        stored.current.set(photo.key, payload); await confirmSignedTicketPhoto(payload);
      } catch (failure) {
        // Refused: the next try signs a new upload. No answer: the same confirmation is sent again.
        if (failure instanceof PhotoUploadError) stored.current.delete(photo.key);
        const key = failure instanceof PhotoUploadError ? failure.key : undefined;
        patch = { error: key === "errors.photoLimit" ? words.limit : key === "errors.photoSize" ? words.size : key === "errors.photoType" ? words.type : words.storage };
      }
      change(list.current.map(item => item.key === photo.key ? { ...item, ...patch } : item));
    }
    setUploading(false);
    return !waiting().length;
  }
  return { photos, note, preparing, uploading, choose, remove, waiting, upload };
}
type Controls = ReturnType<typeof useReportPhotos>;

const noChange = () => () => {};
/** The chosen photos with 「移除」, and 「新增照片（選填）」 while there is room. */
export function ReportPhotosV4({ control, words, disabled }: { control: Controls; words: ReportPhotoWords; disabled: boolean }) {
  const { photos, note, preparing, choose, remove } = control, input = useRef<HTMLInputElement>(null);
  // Before the page's script runs nobody would notice a chosen file.
  const ready = useSyncExternalStore(noChange, () => true, () => false);
  return <div className="b4-report-photos" data-testid="repair-new-photos">
    <ul className="b4-list" aria-live="polite">{photos.map(photo => <li key={photo.key}>
      <div>{photo.name}{photo.error ? <p className="b4-err">{photo.error}</p> : null}</div>
      <button type="button" className="b4-lk" aria-label={`${words.remove} ${photo.name}`} disabled={disabled} onClick={() => { remove(photo.key); requestAnimationFrame(() => input.current?.focus()); }}>{words.remove}</button></li>)}</ul>
    {photos.length < PHOTO_LIMIT ? <label className="b4-up"><b>{words.add}</b>
      <input ref={input} type="file" multiple accept={`${PHOTO_MIMES.join(",")},.heic,.heif,image/heic,image/heif`} disabled={disabled || preparing || !ready} onChange={choose} /></label> : null}
    {note ? <p className="b4-err" role="alert">{note}</p> : null}
  </div>;
}

/** After 「送出報修」: the repair exists, whatever happens to its photos. When all are in, the repair's own page opens. */
export function ReportSentV4({ control, words, sent }: { control: Controls; words: ReportPhotoWords; sent: { id: string; href: string } }) {
  const { photos, uploading, upload } = control, started = useRef(false), here = useRef(false), said = useRef<HTMLParagraphElement>(null), [ended, setEnded] = useState(false);
  // Somebody who went to another page meanwhile stays there.
  const run = async () => { said.current?.focus(); const all = await upload(sent.id); if (!here.current) return; if (all) window.location.replace(sent.href); else setEnded(true); };
  const first = useRef(run), href = useRef(sent.href);
  useEffect(() => {
    here.current = true;
    // From here on the address is the repair's own: a reload shows it, never an empty new form.
    if (!started.current) { started.current = true; window.history.replaceState(null, "", href.current); void first.current(); }
    return () => { here.current = false; };
  }, []);
  const left = photos.filter(photo => photo.file && !photo.done);
  return <div className="b4-report-sent" data-testid="repair-new-sent">
    <p className="b4-say" role="status" tabIndex={-1} ref={said}>{words.sent}</p>
    {ended && !uploading ? <><div className="b4-note danger" role="alert">{left.map(photo => <p key={photo.key}><b>{photo.name}</b><br />{photo.error}</p>)}
      <button type="button" className="b4-btn" data-testid="repair-new-photos-retry" onClick={() => void run()}>{words.retry}</button></div>
      <a className="b4-lk" href={sent.href}>{words.view}</a></> : <p className="b4-m" role="status">{words.uploading}</p>}
  </div>;
}
