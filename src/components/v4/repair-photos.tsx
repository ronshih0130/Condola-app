import type { ReactNode } from "react";
import type { Locale, T } from "@/i18n";
import { uploadRecoveryCopy } from "@/i18n/upload-recovery";
import type { UploadRecoveryView } from "@/lib/upload-recovery-types";
import { TicketPhotoBatchUpload } from "../ticket-photo-batch";
import { TicketPhotoUpload } from "../ticket-photos";

type Photo = { id: string; name: string; /** Only staff see it. */ internal?: boolean };

/** The repair's photos as squares; each opens the picture itself. The caller passes only what the reader may see. */
export function RepairPhotosV4({ photos, t }: { photos: readonly Photo[]; t: T }): ReactNode {
  return photos.length ? <div className="b4-pics" data-testid="repair-photos">
    {photos.map((photo, index) => <a key={photo.id} href={`/api/tickets/photos/${photo.id}`} target="_blank" rel="noreferrer">
      {/* The browser follows a short-lived signed URL. The image optimizer would re-encode the file on the server. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={`/api/tickets/photos/${photo.id}`} alt={t("i_repair_photo_alt", { n: index + 1 })} data-testid="repair-photo-preview" />
      {photo.internal ? <span className="b4-m">{t("i_repair_internal")}</span> : null}
    </a>)}
  </div> : null;
}

/** The app's own uploaders with the same words as in RepairThread: several photos, or one while upload_recovery is off. */
export function RepairUploadV4({ ticketId, t, locale, allowInternal, recovery }: { ticketId: string; t: T; locale: Locale; allowInternal: boolean; recovery: UploadRecoveryView }) {
  const words = {
    ticketId, allowInternal, label: t("i_repair_photo_add"), chooseLabel: t("i_repair_photo_choose"), hint: t("i_repair_photo_hint"),
  }, messages = {
    size: t("i_photo_size"), type: t("i_photo_type"), heic: t("i_photo_heic"), storage: t("i_photo_storage"), limit: t("i_photo_limit"),
    generic: t("i_generic"), internal: t("i_repair_internal"), internalHint: t("i_repair_internal_hint"),
  };
  return <div className="b4-keep b4-photo-up">{recovery
    ? <TicketPhotoBatchUpload {...words} messages={messages} copy={uploadRecoveryCopy(locale)} draft={recovery.draft} />
    : <TicketPhotoUpload {...words} messages={{ ...messages, wait: t("i_repair_upload_wait"), failed: t("i_repair_photo_failed") }} />}</div>;
}
