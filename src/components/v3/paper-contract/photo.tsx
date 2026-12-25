"use client";
import React, { useEffect, useRef, useState } from "react";

/** MGT-158-AC13a: one photo of a paper contract before 「上傳」. The picture is the file that will be stored, not the one chosen. */
export function PaperPhoto({ file, words, about, remove, disabled, onRetake }: {
  file: File; words: { enlarge: string; retake: string; close: string }; about: React.ReactNode; remove: React.ReactNode;
  disabled: boolean; onRetake?: (file: File) => void;
}) {
  const [url, setUrl] = useState("");
  const view = useRef<HTMLDialogElement>(null), camera = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const made = URL.createObjectURL(file); setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file]);
  const title = file.name.replace(/\.[^.]+$/, "");
  // eslint-disable-next-line @next/next/no-img-element -- an object URL of a file on this device
  const picture = (alt: string) => url && <img src={url} alt={alt} />;
  const retake = (className: string) => onRetake && <button type="button" className={className} disabled={disabled} onClick={() => camera.current?.click()}>{words.retake}</button>;
  return <div className="v3-paper-row">
    <button type="button" className="v3-paper-thumb" aria-label={words.enlarge} onClick={() => view.current?.showModal()}>{picture("")}</button>
    {about}
    <span className="v3-paper-row-actions">{retake("btn txt")}{remove}</span>
    {/* As in the ID photo steps: on a phone 「重拍」 opens the camera. */}
    {onRetake && <input ref={camera} type="file" hidden accept="image/jpeg,image/png,image/webp" capture="environment" aria-label={words.retake} disabled={disabled} onChange={event => {
      const chosen = event.currentTarget.files?.[0]; event.currentTarget.value = "";
      if (chosen) { view.current?.close(); onRetake?.(chosen); }
    }} />}
    <dialog ref={view} className="v3-paper-dialog v3-paper-view" aria-label={title}>
      <h2>{title}</h2>
      {/* Larger than a phone's screen on purpose, so small print is readable; it scrolls both ways. */}
      <div className="v3-paper-page" tabIndex={0} role="group" aria-label={title}>{picture(title)}</div>
      <div className="v3-paper-actions"><button type="button" className="btn txt" onClick={() => view.current?.close()}>{words.close}</button>{retake("btn sec")}</div>
    </dialog>
  </div>;
}
