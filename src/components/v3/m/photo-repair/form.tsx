"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { photoRepairCopy as c } from "../../../../i18n/lanes/brand-v3-photo-repair";
import { confirmSignedTicketPhoto, PhotoUploadError, uploadSignedTicketPhoto, type PhotoConfirmation } from "../../../ticket-photos";
import { preparePhoto } from "../../../../lib/prepare-photo";
import { ImageField } from "../../kit/image-field";
import { buttonClass } from "../../kit/button";
import { Field, ReadOnlyField } from "../../kit/field";

export type PhotoRepairUnit = {
  unitId: string;
  propertyName: string;
  unitLabel: string;
  status: "one" | "vacant" | "multiple";
};

type Blocked = keyof typeof c.blocked;
export type PhotoRepairAttempt = {
  scope: string;
  requestId: string;
  unitId: string;
  description: string;
  ticketId?: string;
  confirmation?: PhotoConfirmation;
};
const STORAGE_KEY = "b074-photo-repair";
const DISCARDED_PHOTO = new Set(["errors.photoLimit", "errors.photoType", "errors.photoSize", "errors.photoStorage", "errors.photoHeic"]);

/** The server refused the create (4xx other than vacant/multiple); no repair exists for this attempt. */
export class PhotoRepairRefused extends Error {
  constructor(public readonly key: string | undefined) { super(key ?? "refused"); }
}

/** One durable create attempt followed by a resumable signed photo upload. */
export async function savePhotoRepair({
  attempt, scope, unitId, description, file, remember,
}: {
  attempt: PhotoRepairAttempt | null;
  scope: string;
  unitId: string;
  description: string;
  file: File | null;
  remember: (next: PhotoRepairAttempt) => void;
}): Promise<{ ticketId: string } | { blocked: Blocked; unitId: string }> {
  let current = attempt;
  const photo = current?.confirmation ? undefined : await preparePhoto(file!);
  if (!current) {
    current = { scope, requestId: crypto.randomUUID(), unitId, description };
  }
  if (!current.ticketId) {
    // Retry persistence too if it failed before the first network call.
    remember(current);
    const response = await fetch("/api/m/photo-repair", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: current.requestId, unitId: current.unitId, description: current.description }),
    });
    const result = await response.json();
    if (result?.ok === false && (result.error === "vacant" || result.error === "multiple")) {
      return { blocked: result.error as Blocked, unitId: current.unitId };
    }
    // A definite refusal (4xx) created nothing: the caller drops this attempt so the fields can be corrected.
    if (!response.ok && response.status >= 400 && response.status < 500) throw new PhotoRepairRefused(typeof result?.error === "string" ? result.error : undefined);
    if (!response.ok || result?.ok !== true || typeof result.ticketId !== "string" || !result.ticketId) throw new Error("Create failed");
    current = { ...current, ticketId: result.ticketId };
    remember(current);
  }
  const ticketId = current.ticketId!;
  if (!current.confirmation) {
    const uploaded = await uploadSignedTicketPhoto(photo!.file, photo!.mime, ticketId);
    current = { ...current, confirmation: { ...uploaded, internal: false } };
    remember(current);
  }
  try {
    await confirmSignedTicketPhoto(current.confirmation!);
  } catch (err) {
    // These explicit server refusals discard the uploaded object. Otherwise
    // replay the same confirmation, whose path is its idempotency key.
    if (err instanceof PhotoUploadError && err.key && DISCARDED_PHOTO.has(err.key)) {
      remember({ ...current, confirmation: undefined });
    }
    throw err;
  }
  return { ticketId };
}

export function PhotoRepairForm({ units, initialUnitId, cancelHref, storageScope = cancelHref }: {
  units: readonly PhotoRepairUnit[];
  initialUnitId?: string;
  cancelHref: string;
  storageScope?: string;
}) {
  const router = useRouter();
  const prefilled = units.some(unit => unit.unitId === initialUnitId);
  const [unitId, setUnitId] = useState(() => prefilled ? initialUnitId! : units[0]?.unitId ?? "");
  const [description, setDescription] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [attempt, setAttempt] = useState<PhotoRepairAttempt | null>(null);
  const [readStorage, setReadStorage] = useState(false);
  const [saving, setSaving] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const pickerButton = useRef<HTMLButtonElement>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState(false);
  const [blockedByServer, setBlockedByServer] = useState<{ unitId: string; reason: Blocked } | null>(null);
  const inFlight = useRef(false);
  const alertRef = useRef<HTMLParagraphElement>(null);

  // File inputs cannot be restored by the browser after a reload. The user may
  // reselect the photo; the create body and ID (and completed PUT) are restored.
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as PhotoRepairAttempt;
        if (saved.scope === storageScope && typeof saved.requestId === "string" && typeof saved.unitId === "string" && typeof saved.description === "string") {
          setAttempt(saved);
          setUnitId(saved.unitId);
          setDescription(saved.description);
          setError(true);
        }
      }
    } catch { /* Storage unavailable/malformed: do not send until persistence succeeds. */ }
    finally { setReadStorage(true); }
  }, [storageScope]);
  useEffect(() => {
    if (error) { alertRef.current?.scrollIntoView?.({ block: "center" }); alertRef.current?.focus({ preventScroll: true }); }
  }, [error]);

  const selected = units.find(unit => unit.unitId === unitId);
  // Once a repair exists (or the create result is uncertain), finish that exact
  // attempt even if the choices changed since it began.
  const blocked = attempt ? undefined : blockedByServer?.unitId === unitId ? blockedByServer.reason
    : selected && selected.status !== "one" ? selected.status : undefined;
  const missingPhoto = !file && !attempt?.confirmation;
  const locked = !readStorage || saving || done;
  const disabled = locked || preparing || (!selected && !attempt) || !!blocked || missingPhoto;
  function focusMissingPhoto() {
    const button = pickerButton.current;
    if (missingPhoto && !locked && !preparing && button) {
      button.setAttribute("data-programmatic-focus", "");
      button.focus();
    }
  }
  const groups = new Map<string, PhotoRepairUnit[]>();
  for (const unit of units) {
    const group = groups.get(unit.propertyName) ?? [];
    group.push(unit);
    groups.set(unit.propertyName, group);
  }

  function remember(next: PhotoRepairAttempt) {
    // Store first: if storage throws, the attempt is not adopted and nothing is sent.
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    setAttempt(next);
  }
  function forget() {
    sessionStorage.removeItem(STORAGE_KEY);
    setAttempt(null);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || inFlight.current) { focusMissingPhoto(); return; }
    inFlight.current = true;
    setSaving(true);
    setError(false);
    try {
      const result = await savePhotoRepair({ attempt, scope: storageScope, unitId, description, file, remember });
      forget();
      if ("blocked" in result) {
        setBlockedByServer({ unitId: result.unitId, reason: result.blocked });
        return;
      }
      setDone(true);
      router.push(`/m/tickets/${result.ticketId}`);
    } catch (caught) {
      if (caught instanceof PhotoRepairRefused) forget();
      setError(true);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return <>
    <link rel="stylesheet" href="/brand/v3/components.css" />
    <link rel="stylesheet" href="/brand/v3/photo-repair.css" />
    <form className="v3-photo-repair v3k-region" onSubmit={submit}>
      <h1>{c.lead}</h1>
      <fieldset className="v3-photo-fields" disabled={saving || done || !readStorage}>
        <ImageField id="photo-repair-image" label={c.photo} mark={attempt?.confirmation ? undefined : `（${c.required}）`}
          file={file} onChange={setFile} onPreparingChange={setPreparing}
          confirmed={attempt?.confirmation} pickerButtonRef={pickerButton} locked={locked} />
        {attempt ? <ReadOnlyField id="photo-repair-unit" label={c.unit}>
          {selected ? `${selected.propertyName} ${selected.unitLabel}` : unitId}
        </ReadOnlyField> : <Field id="photo-repair-unit" label={c.unit} mark={`（${c.required}）`}
          help={prefilled && unitId === initialUnitId ? c.prefill : undefined}
          select={{ required: true, value: unitId, onChange: event => {
            setUnitId(event.target.value); setError(false);
          }, children: <>
            {Array.from(groups, ([property, group]) => <optgroup key={property} label={property}>
              {group.map(unit => <option key={unit.unitId} value={unit.unitId}>{unit.propertyName} {unit.unitLabel}</option>)}
            </optgroup>)}
          </> }} />}
        {blocked && <p role="alert">{c.blocked[blocked]}</p>}
        {attempt ? (attempt.description ? <ReadOnlyField id="photo-repair-description" label={c.description}>{attempt.description}</ReadOnlyField> : null)
          : <Field id="photo-repair-description" label={c.description}
            input={{ type: "text", maxLength: 200, value: description, onChange: event => setDescription(event.target.value) }} />}
      </fieldset>
      <button className={buttonClass({ block: true })} type="submit" aria-disabled={disabled || undefined}
        aria-busy={saving || undefined} onClick={event => {
          if (disabled || inFlight.current) { event.preventDefault(); focusMissingPhoto(); }
        }}>{c.submit}</button>
      {/* One action on failure (CoS 2026-12-06): 「建立報修」 retries with the same request id. */}
      {error && <p role="alert" ref={alertRef} tabIndex={-1}>{c.fallback}</p>}
      <a className="v3-photo-link" href={cancelHref}>{c.cancel}</a>
    </form>
  </>;
}
