"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { heicFileToJpeg } from "@/lib/heic-browser";
import { PHOTO_HEADER_BYTES, PHOTO_MAX_BYTES, PHOTO_MIMES, normalizePhotoMime, sniffHeic, sniffPhotoMime } from "@/server/repair-rules";

type Messages = {
  size: string;
  type: string;
  heic: string;
  storage: string;
  limit: string;
  generic: string;
  internal: string;
  internalHint?: string;
  wait?: string;
  failed?: string;
  /** VEN-29-AC4a: instead of the upload, once the vendor has reported and no more photos can be added. {company} is filled in. */
  over?: string;
};

function photoFailed(messages: Messages, name: string, fallback: string) {
  if (!messages.failed) return fallback;
  return messages.failed.replaceAll("{name}", name);
}

function messageFor(key: string | undefined, messages: Messages) {
  if (key === "errors.photoSize") return messages.size;
  if (key === "errors.photoType") return messages.type;
  if (key === "errors.photoHeic") return messages.heic;
  if (key === "errors.photoStorage") return messages.storage;
  if (key === "errors.photoLimit") return messages.limit;
  return messages.generic;
}

export type PhotoConfirmation = {
  ticketId: string; path: string; fileName: string; mime: string; size: number;
  internal: boolean; uploadToken: string;
};

export class PhotoUploadError extends Error {
  constructor(public readonly key: string | undefined, public readonly company?: string) { super(key ?? "errors.generic"); }
}

/** Shared signed-upload transport. Keeping the confirmation payload lets callers replay
 * a lost confirmation response without signing a second object. */
export async function uploadSignedTicketPhoto(file: File, mime: string, ticketId: string,
  signPath = "/api/tickets/photos/sign", extra?: Record<string, string>,
): Promise<Omit<PhotoConfirmation, "internal">> {
  const signed = await fetch(signPath, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticketId, fileName: file.name, mime, size: file.size, ...extra }),
  });
  const signBody = await signed.json() as { error?: string; company?: string; uploadUrl?: string; token?: string; path?: string; uploadToken?: string };
  if (!signed.ok || !signBody.uploadUrl || !signBody.path || !signBody.uploadToken) throw new PhotoUploadError(signBody.error, signBody.company);
  const headers: Record<string, string> = { "content-type": mime };
  if (signBody.token) headers.authorization = `Bearer ${signBody.token}`;
  const uploaded = await fetch(signBody.uploadUrl, { method: "PUT", headers, body: file });
  if (!uploaded.ok) throw new PhotoUploadError("errors.photoStorage");
  return { ticketId, path: signBody.path, fileName: file.name, mime, size: file.size, uploadToken: signBody.uploadToken };
}

export async function confirmSignedTicketPhoto(payload: PhotoConfirmation, confirmPath = "/api/tickets/photos/confirm", extra?: Record<string, string>) {
  const confirmed = await fetch(confirmPath, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, ...extra }),
  });
  const body = await confirmed.json() as { ok?: boolean; error?: string; company?: string } | null;
  // The same success condition TicketPhotoUpload always had: the HTTP status.
  if (!confirmed.ok) throw new PhotoUploadError(body?.error, body?.company);
}

/**
 * Converts HEIC in the browser, then sends JPEG, PNG, or WEBP to a signed URL.
 */
export function TicketPhotoUpload({
  ticketId,
  label,
  chooseLabel,
  hint,
  allowInternal,
  messages,
  signPath = "/api/tickets/photos/sign",
  confirmPath = "/api/tickets/photos/confirm",
  extra,
  inputTestId = "repair-photo",
}: {
  ticketId: string;
  label: string;
  chooseLabel: string;
  hint: string;
  allowInternal: boolean;
  messages: Messages;
  signPath?: string;
  confirmPath?: string;
  extra?: Record<string, string>;
  inputTestId?: string;
}) {
  const router = useRouter();
  const uploadId = useId();
  const internalRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [over, setOver] = useState("");

  async function onChange(event: React.ChangeEvent<HTMLInputElement>) {
    let file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError("");
    setPending(true);
    try {
      const header = new Uint8Array(await file.slice(0, PHOTO_HEADER_BYTES).arrayBuffer());
      const heic = sniffHeic(header) || /\.(heic|heif)$/i.test(file.name) || /^image\/hei[cf]$/i.test(file.type);
      if (heic) {
        try {
          file = await heicFileToJpeg(file);
          const convertedHeader = new Uint8Array(await file.slice(0, PHOTO_HEADER_BYTES).arrayBuffer());
          if (sniffPhotoMime(convertedHeader) !== "image/jpeg" || file.size <= 0 || file.size > PHOTO_MAX_BYTES) {
            throw new Error("HEIC conversion did not produce an accepted JPEG");
          }
        } catch {
          setError(messages.heic);
          return;
        }
      }
      if (file.size <= 0 || file.size > PHOTO_MAX_BYTES) {
        setError(photoFailed(messages, file.name, messages.size));
        return;
      }
      const uploadHeader = new Uint8Array(await file.slice(0, PHOTO_HEADER_BYTES).arrayBuffer());
      const mime = sniffPhotoMime(uploadHeader);
      const declared = normalizePhotoMime(file.type);
      if (!mime || (file.type !== "" && declared !== mime)) {
        setError(photoFailed(messages, file.name, messages.type));
        return;
      }
      const uploaded = await uploadSignedTicketPhoto(file, mime, ticketId, signPath, extra);
      await confirmSignedTicketPhoto({ ...uploaded, internal: Boolean(allowInternal && internalRef.current?.checked) }, confirmPath, extra);
      if (internalRef.current) internalRef.current.checked = false;
      router.refresh();
    } catch (error) {
      if (messages.over && error instanceof PhotoUploadError && error.key === "errors.vendorPhotosOver") {
        setOver(messages.over.replaceAll("{company}", error.company ?? ""));
        return;
      }
      setError(error instanceof PhotoUploadError ? messageFor(error.key, messages) : messages.generic);
    } finally {
      setPending(false);
    }
  }

  if (over) return <p data-testid="vendor-photos-over" role="alert">{over}</p>;
  return (
    <div>
      <h4 className="ticket-photo-heading">{label}</h4>
      <p className="tiny muted" id={`${uploadId}-hint`}>{hint}</p>
      {allowInternal ? (
        <label className="small">
          <input ref={internalRef} type="checkbox" /> {messages.internal}
          {messages.internalHint ? <div className="tiny muted">{messages.internalHint}</div> : null}
        </label>
      ) : null}
      <label className="btn ticket-photo-choose" aria-disabled={pending}>
        {chooseLabel}
        <input
          className="ticket-photo-file"
          type="file"
          accept={`${PHOTO_MIMES.join(",")},.heic,.heif,image/heic,image/heif`}
          aria-describedby={`${uploadId}-hint`}
          data-testid={inputTestId}
          onChange={onChange}
          disabled={pending}
        />
      </label>
      {pending && messages.wait ? <p className="tiny" role="status">{messages.wait}</p> : null}
      {error ? (
        <div className="alert bad" data-testid="repair-photo-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
