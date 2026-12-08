"use client";

import React, { useEffect, useRef, useState } from "react";
import { b086Copy as c } from "../../../i18n/lanes/brand-v3-b086";
import { PhotoPickError, preparePhoto } from "../../../lib/prepare-photo";
import { buttonClass } from "./button";
import { fieldIds } from "./field";
import { KitIcon } from "./icons";

export type ConfirmedImage = { fileName: string; previewUrl?: string };
export type ImageFieldProps = {
  id: string;
  label: string;
  /** Pass the approved required/optional suffix separately, so the thumbnail uses just the label. */
  mark?: string;
  help?: React.ReactNode;
  file: File | null;
  /** Receives only a validated (and, if necessary, converted) file. A caller may upload it now or on save. */
  onChange: (file: File) => void;
  onPreparingChange?: (preparing: boolean) => void;
  confirmed?: ConfirmedImage;
  locked?: boolean;
  pickerButtonRef?: React.Ref<HTMLButtonElement>;
};

export function ImageField({ id, label, mark, help, file, onChange, onPreparingChange, confirmed, locked, pickerButtonRef }: ImageFieldProps) {
  const ids = fieldIds(id);
  const picker = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const picking = useRef(false);
  const [preparing, setPreparing] = useState(false);
  const [problem, setProblem] = useState<"type" | "size" | null>(null);
  const [preview, setPreview] = useState<{ file: File; url: string } | null>(null);
  useEffect(() => () => { generation.current++; }, []);
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);

  async function pick(event: React.ChangeEvent<HTMLInputElement>) {
    const chosen = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!chosen || locked || confirmed || picking.current) return;
    picking.current = true;
    const current = ++generation.current;
    setPreparing(true);
    onPreparingChange?.(true);
    try {
      const prepared = await preparePhoto(chosen);
      if (current !== generation.current) return;
      setProblem(null);
      onChange(prepared.file);
    } catch (err) {
      if (current === generation.current) setProblem(err instanceof PhotoPickError ? err.problem : "type");
    } finally {
      if (current === generation.current) {
        picking.current = false;
        setPreparing(false);
        onPreparingChange?.(false);
      }
    }
  }

  const fileName = confirmed?.fileName ?? file?.name;
  const localUrl = preview && preview.file === file ? preview.url : undefined;
  const url = confirmed ? confirmed.previewUrl ?? (file?.name === confirmed.fileName ? localUrl : undefined) : localUrl;
  const error = !confirmed && problem ? c[problem] : undefined;
  const describedBy = error ? ids.error : help ? ids.help : undefined;
  const action = !confirmed && <button ref={pickerButtonRef} type="button"
    className={buttonClass({ variant: file ? "text" : "outline", className: "v3k-image-action" })}
    aria-disabled={locked || preparing || undefined} aria-busy={preparing || undefined}
    data-invalid={error ? true : undefined} aria-describedby={describedBy}
    onBlur={event => event.currentTarget.removeAttribute("data-programmatic-focus")}
    onClick={() => { if (!locked && !picking.current) picker.current?.click(); }}>
    {file ? c.replace : c.choose}
  </button>;

  return <div className="v3k v3k-field v3k-image-field" data-kit-field={id}>
    {confirmed ? <span className="v3k-field-label" id={ids.label}>{label}{mark && <span className="v3k-field-mark">{mark}</span>}</span>
      : <label className="v3k-field-label" id={ids.label} htmlFor={id}>{label}{mark && <span className="v3k-field-mark">{mark}</span>}</label>}
    {!confirmed && <input ref={picker} id={id} type="file" hidden
      accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif"
      disabled={locked || preparing} aria-invalid={error ? true : undefined} aria-describedby={describedBy} onChange={pick} />}
    {fileName ? <div className="v3k-image-value">
      {/* eslint-disable-next-line @next/next/no-img-element -- object URL for a local file */}
      {url && <img className="v3k-image-thumbnail" src={url} alt={label} />}
      {!confirmed || !url ? <span className="v3k-image-name">{fileName}</span> : null}
      {action}
    </div> : action}
    {error ? <p role="alert" className="v3k-field-error" id={ids.error}><KitIcon name="i-alert" />{error}</p>
      : help ? <p className="v3k-field-help" id={ids.help}>{help}</p> : null}
  </div>;
}
