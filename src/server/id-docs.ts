import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { assertCustomAuthorityOn } from "./b017-custom-role-governance";
import { can } from "./perms";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { makeT, isLocale } from "@/i18n";
import { idWatermarkText, taipeiViewStamp, watermarkObjectPath, watermarkSlot } from "@/lib/id-watermark";
import {
  PRIVATE_BUCKET,
  SAMPLE_JPEG_BASE64,
  SIGNED_URL_TTL_SECONDS,
  isIdDocType,
  isIdSlot,
  isValidIdNumber,
  maskIdNumber,
  requiredSlots,
  type IdDocType,
  type IdReviewStatus,
  type IdSlot,
} from "@/lib/idv";
import { acceptIdJpeg, acceptIdPng, sniffIdImage, stripJpegMetadata } from "@/lib/jpeg-size";
import { ID_NOTICE_PATH, ID_NOTICE_SHA256, resolveFirmContact, type IdNoticeAcceptance } from "@/lib/id-notice";
import { writeAudit } from "./audit";
import { maybe, svc, withClient } from "./db";
import { runIdPurge } from "../../id-purge-cron.mjs";
import { assertIdPurgeTarget } from "./id-purge-guard";
import { FlowError, logServerError } from "./errors";
import { copySlotCiphertext, readCiphertext, writeCiphertext, writeUploadSlot } from "./id-bytes";
import {
  ENCRYPTION_KEY_REF,
  createIdNoticeAcceptance,
  matchesIdNoticeAcceptance,
  acceptUploadBytes,
  decryptBytes,
  encryptBytes,
  hashIdNumber,
  hashIdNumberSubtle,
  readPhotoToken,
  sha256Hex,
  sha256HexBytes,
  signPhotoToken,
} from "./id-crypto";
import { burnFixedIdCopy } from "./id-watermark-image";
import { allowIdUpload } from "./id-upload-guard";
import { identityCollectionSetting } from "./id-sign-gate";
import { assertStaff, type Session } from "./types";
import { recordAudit, svcAuditScope } from "./audit-write";

export { loadLeaseIdCheck } from "./id-docs-reader";

const SAMPLE_JPEG = Buffer.from(SAMPLE_JPEG_BASE64, "base64");

async function storeWatermarkedCopy(
  client: Client,
  input: { orgId: string; documentId: string; slot: string; storagePath: string; plain: Buffer; firm: string },
) {
  let burned: Buffer;
  try {
    burned = burnFixedIdCopy(input.plain, input.firm);
  } catch (error) {
    logServerError("id-watermark", error);
    throw new FlowError("errors.idPhoto");
  }
  if (burned.equals(input.plain)) throw new FlowError("errors.idPhoto");
  const ciphertext = await encryptBytes(burned, {
    orgId: input.orgId,
    documentId: input.documentId,
    slot: watermarkSlot(input.slot),
  });
  await writeCiphertext(
    client,
    {
      bucket: PRIVATE_BUCKET,
      path: watermarkObjectPath(input.storagePath),
      mime: "image/jpeg",
      sha256: sha256Hex(ciphertext),
      ciphertext,
    },
    "watermark",
  );
  return burned;
}

export function canReviewId(session: Session) {
  return session.kind === "staff" && (session.role === "admin" || session.role === "manager") && (!session.customRole || can(session, "leases.edit"));
}

/** Shown to the staff member after a view. The audit row stores ids, not this sentence. */
export function staffViewAuditReason(tenantName: string) {
  return `查看租客 ${tenantName} 的身分證件照片`;
}

export async function loadFirmNoticeContact(session: Session) {
  session = await guardEffectiveSession(session, "leases.edit");
  // The tenant role cannot read the billing owner's profile. service_role
  // returns the same phone and email that submit hashes into the consent row.
  return svc(session.userId, (client) => firmNoticeContact(client, session.orgId));
}

async function firmNoticeContact(client: Client, orgId: string) {
  const row = await maybe<{
    name: string;
    contact_phone: string | null;
    contact_email: string | null;
    billing_phone: string | null;
    billing_email: string | null;
  }>(
    client,
    `SELECT o.name,
            o.contact_phone,
            o.contact_email::text AS contact_email,
            p.phone_e164 AS billing_phone,
            p.email::text AS billing_email
       FROM organizations o
       LEFT JOIN org_members m ON m.org_id = o.id AND m.is_billing_owner AND m.status = 'active'
       LEFT JOIN profiles p ON p.id = m.user_id
      WHERE o.id = $1`,
    [orgId],
  );
  return {
    name: row?.name ?? "",
    contact: resolveFirmContact({
      orgPhone: row?.contact_phone,
      orgEmail: row?.contact_email,
      billingPhone: row?.billing_phone,
      billingEmail: row?.billing_email,
    }),
  };
}

/**
 * A lease can be signed only after the ID photo and the selfie are stored.
 * A card also needs the back. A passport needs the photo page and the selfie.
 * TODO(LIFF): a check collected before the lease exists has a null lease_id and still counts.
 */
export async function leaseIdentityReady(client: Client, leaseId: string) {
  const row = await maybe<{ ok: boolean }>(
    client,
    `SELECT EXISTS (
       SELECT 1
         FROM identity_documents d
         JOIN lease_parties lp ON lp.contact_id = d.contact_id AND lp.lease_id = $1 AND lp.role = 'primary'
        WHERE d.deleted_at IS NULL
          AND d.review_status IN ('pending_review', 'checked')
          AND (d.lease_id = $1 OR d.lease_id IS NULL)
          AND EXISTS (SELECT 1 FROM identity_document_photos p WHERE p.document_id = d.id AND p.slot = 'front')
          AND EXISTS (SELECT 1 FROM identity_document_photos p WHERE p.document_id = d.id AND p.slot = 'selfie')
          AND (
            d.doc_type = 'passport'
            OR EXISTS (SELECT 1 FROM identity_document_photos p WHERE p.document_id = d.id AND p.slot = 'back')
          )
     ) AS ok`,
    [leaseId],
  );
  return Boolean(row?.ok);
}

export async function saveIdCheck(
  client: Client,
  input: {
    orgId: string;
    contactId: string;
    leaseId: string | null;
    createdBy: string;
    docType: IdDocType;
    number: string;
    photos: { slot: IdSlot; bytes: Buffer; mime: string }[];
    isSample?: boolean;
    noticeSha?: string | null;
    fullTextSha?: string | null;
    uploadTextSha?: string | null;
  },
) {
  try {
    return await insertIdCheck(client, input);
  } catch (error) {
    if (!(error instanceof FlowError)) logServerError("saveIdCheck", error);
    throw error;
  }
}

async function insertIdCheck(
  client: Client,
  input: {
    orgId: string;
    contactId: string;
    leaseId: string | null;
    createdBy: string;
    docType: IdDocType;
    number: string;
    photos: { slot: IdSlot; mime: string; bytes: Buffer }[];
    isSample?: boolean;
    noticeSha?: string | null;
    fullTextSha?: string | null;
    uploadTextSha?: string | null;
  },
) {
  const needed = requiredSlots(input.docType);
  const got = new Set(input.photos.map((photo) => photo.slot));
  if (needed.some((slot) => !got.has(slot)) || input.photos.some((photo) => !needed.includes(photo.slot))) {
    throw new FlowError("errors.idPhoto");
  }
  const masked = maskIdNumber(input.number);
  const digest = hashIdNumber(input.number, input.orgId);
  if (input.leaseId) {
    await client.query("SELECT id FROM leases WHERE id = $1 AND org_id = $2 FOR SHARE", [input.leaseId, input.orgId]);
  }
  const existing = await maybe<{ id: string; review_status: IdReviewStatus }>(
    client,
    `SELECT id::text, review_status::text
       FROM identity_documents
      WHERE org_id = $1 AND contact_id = $2
        AND lease_id IS NOT DISTINCT FROM $3::uuid
        AND deleted_at IS NULL
      FOR UPDATE`,
    [input.orgId, input.contactId, input.leaseId],
  );
  if (existing && (existing.review_status === "pending_review" || existing.review_status === "checked")) {
    throw new FlowError("errors.idLocked");
  }
  const documentId = existing?.id ?? randomUUID();
  const frontPath = `${input.orgId}/${documentId}/front`;
  if (!existing) {
    await client.query(
      `INSERT INTO identity_documents (
         id, org_id, contact_id, lease_id, doc_type, number_masked, number_hash,
         storage_bucket, storage_path, encryption_key_ref, sha256_ciphertext,
         review_status, is_sample, consent_accepted_at, consent_notice_sha256,
         consent_full_text_sha256, consent_upload_text_sha256,
         consent_notice_sha, consented_at, created_by
       ) VALUES (
         $1,$2,$3,$4,$5::id_doc_type,$6,$7,$8,$9,$10,'pending','pending_review',$11,now(),$12,$13,$14,$12,
         CASE WHEN $12::text IS NULL THEN NULL ELSE now() END,$15
       )`,
      [
        documentId,
        input.orgId,
        input.contactId,
        input.leaseId,
        input.docType,
        masked,
        digest,
        PRIVATE_BUCKET,
        frontPath,
        ENCRYPTION_KEY_REF,
        Boolean(input.isSample),
        input.noticeSha ?? null,
        input.fullTextSha ?? null,
        input.uploadTextSha ?? null,
        input.createdBy,
      ],
    );
  } else {
    await client.query(`DELETE FROM identity_document_photos WHERE document_id = $1`, [documentId]);
    await client.query(
      `UPDATE identity_documents
          SET doc_type = $2::id_doc_type, number_masked = $3, number_hash = $4, storage_path = $5,
              review_status = 'pending_review', return_reason = NULL, reviewed_by = NULL, reviewed_at = NULL,
              is_sample = $6, retention_legacy_row = false, accepted_upload_at = now(), consent_accepted_at = now(), consent_notice_sha256 = $7,
              consent_full_text_sha256 = $8, consent_upload_text_sha256 = $9,
              consent_notice_sha = $7,
              consented_at = CASE WHEN $7::text IS NULL THEN NULL ELSE now() END,
              created_by = $10
        WHERE id = $1`,
      [
        documentId,
        input.docType,
        masked,
        digest,
        frontPath,
        Boolean(input.isSample),
        input.noticeSha ?? null,
        input.fullTextSha ?? null,
        input.uploadTextSha ?? null,
        input.createdBy,
      ],
    );
  }
  const firm = await maybe<{ name: string }>(client, `SELECT name FROM organizations WHERE id = $1`, [input.orgId]);
  let frontSha = "pending";
  for (const photo of input.photos) {
    let plain: Buffer;
    let mime: "image/jpeg" | "image/png";
    if (photo.mime === "image/jpeg") {
      if (sniffIdImage(photo.bytes) !== "jpeg") throw new FlowError("errors.idPhotoType");
      const stripped = stripJpegMetadata(photo.bytes);
      if (!stripped || !acceptIdJpeg(stripped)) throw new FlowError("errors.idPhoto");
      plain = Buffer.from(stripped);
      mime = "image/jpeg";
    } else if (photo.mime === "image/png") {
      if (sniffIdImage(photo.bytes) !== "png") throw new FlowError("errors.idPhotoType");
      if (!acceptIdPng(photo.bytes)) throw new FlowError("errors.idPhoto");
      plain = Buffer.from(photo.bytes);
      mime = "image/png";
    } else {
      throw new FlowError("errors.idPhotoType");
    }
    const path = `${input.orgId}/${documentId}/${photo.slot}`;
    const ciphertext = await encryptBytes(plain, { orgId: input.orgId, documentId, slot: photo.slot });
    const sha = sha256Hex(ciphertext);
    if (photo.slot === "front") frontSha = sha;
    await client.query(
      `INSERT INTO identity_document_photos (
         org_id, document_id, slot, storage_bucket, storage_path, mime_type, size_bytes, sha256
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [input.orgId, documentId, photo.slot, PRIVATE_BUCKET, path, mime, plain.length, sha],
    );
    await writeCiphertext(client, {
      bucket: PRIVATE_BUCKET,
      path,
      mime,
      sha256: sha,
      ciphertext,
    });
    await storeWatermarkedCopy(client, {
      orgId: input.orgId,
      documentId,
      slot: photo.slot,
      storagePath: path,
      plain,
      firm: firm?.name ?? "",
    });
  }
  await client.query(`UPDATE identity_documents SET sha256_ciphertext = $2 WHERE id = $1`, [documentId, frontSha]);
  return documentId;
}

async function shownNotice(
  firm: { name: string; contact: string },
  scope: { userId: string; orgId: string; contactId: string; leaseId: string },
  submitted: IdNoticeAcceptance,
) {
  const vars = { firmName: firm.name, firmContact: firm.contact, fullNoticeUrl: ID_NOTICE_PATH };
  const rendered = await createIdNoticeAcceptance(scope, vars);
  if (!matchesIdNoticeAcceptance(rendered, submitted)) throw new FlowError("errors.idNoticeStale");
  return { noticeSha: rendered.noticeSha, fullTextSha: rendered.fullTextSha, uploadTextSha: rendered.uploadTextSha };
}

/** Capture the freshly accepted revision while the upload transaction still owns the document. */
async function appendIdConsent(
  client: Client,
  input: { documentId: string; orgId: string; contactId: string; leaseId: string },
) {
  await client.query(`SELECT app.f25_append_id_consent($1,$2,$3,$4)`,
    [input.documentId, input.orgId, input.contactId, input.leaseId]);
}

type TenantIdSubmission = IdNoticeAcceptance & { leaseId: string; docType: string; number: string; consent: boolean };

/** MGT-199-AC1b: a company that doesn't collect photos receives none, whichever entry they come through. Unknown saves nothing either. */
async function requireIdCollection(session: Session) {
  const collected = await identityCollectionSetting(session);
  if (collected === null) throw new FlowError("errors.generic");
  if (!collected) throw new FlowError("errors.forbidden");
}

async function requireIdUploadAcknowledgementOn(client: Client, session: Session, leaseId: string) {
  const acknowledged = await maybe<{ ok: boolean }>(
    client,
    `SELECT true AS ok FROM id_upload_acknowledgements a
       JOIN leases l ON l.id = a.lease_id AND l.org_id = $4
       JOIN lease_parties lp ON lp.lease_id = l.id AND lp.org_id = l.org_id AND lp.role = 'primary'
       JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id AND c.user_id = a.user_id
         AND c.is_tenant AND c.archived_at IS NULL
      WHERE a.user_id = $1 AND a.lease_id = $2 AND a.notice_sha256 = $3
        AND a.acknowledged_at > clock_timestamp() - interval '24 hours'`,
    [session.userId, leaseId, ID_NOTICE_SHA256, session.orgId],
  );
  if (!acknowledged) throw new FlowError("errors.consentRequired");
}

export async function requireIdUploadAcknowledgement(session: Session, leaseId: string) {
  session = await guardEffectiveSession(session, "leases.edit");
  if (session.kind !== "tenant") throw new FlowError("errors.forbidden");
  await requireIdCollection(session);
  await svc(session.userId, (client) => requireIdUploadAcknowledgementOn(client, session, leaseId));
}

export async function acknowledgeIdUpload(
  session: Session,
  input: { leaseId: string; consent: boolean; noticeSha: string },
) {
  session = await guardEffectiveSession(session, "leases.edit");
  if (session.kind !== "tenant") throw new FlowError("errors.forbidden");
  await requireIdCollection(session);
  if (!input.consent) throw new FlowError("errors.consentRequired");
  if (input.noticeSha !== ID_NOTICE_SHA256) throw new FlowError("errors.idNoticeStale");
  await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const party = await maybe<{ org_id: string }>(
      client,
      `SELECT l.org_id::text FROM leases l
         JOIN lease_parties lp ON lp.lease_id = l.id AND lp.org_id = l.org_id AND lp.role = 'primary'
         JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
        WHERE l.id = $1 AND c.user_id = $2 AND l.org_id = $3
          AND c.is_tenant AND c.archived_at IS NULL`,
      [input.leaseId, session.userId, session.orgId],
    );
    if (!party) throw new FlowError("errors.notFound");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${session.userId}:${input.leaseId}`]);
    // Discard any slots from an earlier acknowledgement or the legacy upload path.
    await client.query(`DELETE FROM id_upload_slots WHERE user_id = $1 AND lease_id = $2`, [session.userId, input.leaseId]);
    await client.query(
      `INSERT INTO id_upload_acknowledgements (user_id, lease_id, notice_sha256, acknowledged_at)
       VALUES ($1, $2, $3, clock_timestamp())
       ON CONFLICT (user_id, lease_id) DO UPDATE
         SET notice_sha256 = EXCLUDED.notice_sha256, acknowledged_at = EXCLUDED.acknowledged_at`,
      [session.userId, input.leaseId, input.noticeSha],
    );
  }));
}

export async function submitTenantId(
  session: Session,
  input: TenantIdSubmission & { photos: Record<string, { mime: string; bytes: Buffer }> },
) {
  session = await guardEffectiveSession(session, "leases.edit");
  if (session.kind !== "tenant") throw new FlowError("errors.forbidden");
  await requireIdCollection(session);
  if (!input.consent) throw new FlowError("errors.consentRequired");
  const docType = input.docType;
  if (!isIdDocType(docType) || !isValidIdNumber(docType, input.number)) throw new FlowError("errors.idNumber");
  const slots = requiredSlots(docType);
  if (Object.keys(input.photos).some((slot) => !isIdSlot(slot) || !slots.includes(slot))) {
    throw new FlowError("errors.idPhoto");
  }
  const photos = slots.map((slot) => {
    const photo = input.photos[slot];
    if (!photo) throw new FlowError("errors.idPhoto");
    return { slot, mime: photo.mime, bytes: photo.bytes };
  });
  await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const party = await maybe<{ contact_id: string; org_id: string }>(
      client,
      `SELECT c.id::text AS contact_id, l.org_id::text
         FROM leases l
         JOIN lease_parties lp ON lp.lease_id = l.id AND lp.org_id = l.org_id AND lp.role = 'primary'
         JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
        WHERE l.id = $1 AND c.user_id = $2 AND l.org_id = $3
          AND c.is_tenant AND c.archived_at IS NULL`,
      [input.leaseId, session.userId, session.orgId],
    );
    if (!party) throw new FlowError("errors.notFound");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${session.userId}:${input.leaseId}`]);
    await requireIdUploadAcknowledgementOn(client, session, input.leaseId);
    const firm = await firmNoticeContact(client, party.org_id);
    const notice = await shownNotice(firm, {
      userId: session.userId, orgId: party.org_id, contactId: party.contact_id, leaseId: input.leaseId,
    }, input);
    const documentId = await saveIdCheck(client, {
      orgId: party.org_id,
      contactId: party.contact_id,
      leaseId: input.leaseId,
      createdBy: session.userId,
      docType,
      number: input.number,
      photos,
      isSample: false,
      ...notice,
    });
    await appendIdConsent(client, {
      documentId, orgId: party.org_id, contactId: party.contact_id, leaseId: input.leaseId,
    });
    await client.query(`DELETE FROM id_upload_acknowledgements WHERE user_id = $1 AND lease_id = $2`, [session.userId, input.leaseId]);
    await client.query(
      `INSERT INTO identity_document_access_log (org_id, document_id, accessed_by, purpose)
       VALUES ($1,$2,$3,'submit')`,
      [party.org_id, documentId, session.userId],
    );
    await recordAudit(
      svcAuditScope({ orgId: party.org_id, actorUserId: session.userId, actorRole: "app" }),
      {
        table: "identity_documents",
        rowId: documentId,
        action: "insert",
        eventType: "id_document_submitted",
        newRow: { documentId, leaseId: input.leaseId, docType, ...notice },
      },
      client,
    );
  }));
}

type LiveIdRow = { id: string; review_status: IdReviewStatus };

async function liveIdDocument(client: Client, orgId: string, contactId: string, leaseId: string) {
  return maybe<LiveIdRow>(
    client,
    `SELECT id::text, review_status::text
       FROM identity_documents
      WHERE org_id = $1 AND contact_id = $2
        AND lease_id IS NOT DISTINCT FROM $3::uuid
        AND deleted_at IS NULL
      FOR UPDATE`,
    [orgId, contactId, leaseId],
  );
}

function idLocked(status: IdReviewStatus | undefined) {
  return status === "pending_review" || status === "checked";
}

/**
 * Encrypt one photo and stage it. A locked document is left untouched so a retry
 * after a committed submit does not write a second row.
 */
export async function storeIdPhoto(
  session: Session,
  input: { leaseId: string; slot: string; mime: string; bytes: Uint8Array },
) {
  session = await guardEffectiveSession(session, "leases.edit");
  if (session.kind !== "tenant") throw new FlowError("errors.forbidden");
  await requireIdCollection(session);
  if (!isIdSlot(input.slot)) throw new FlowError("errors.idPhoto");
  const prepared = acceptUploadBytes(input.bytes, input.mime);
  if (!prepared) {
    const declared = input.mime.split(";")[0]?.trim().toLowerCase() ?? "";
    const sniffed = sniffIdImage(input.bytes);
    const jpegLabel = declared === "image/jpeg" || declared === "image/jpg";
    const typeMismatch =
      (!jpegLabel && declared !== "image/png") ||
      !sniffed ||
      (sniffed === "jpeg" && !jpegLabel) ||
      (sniffed === "png" && declared !== "image/png");
    throw new FlowError(typeMismatch ? "errors.idPhotoType" : "errors.idPhoto");
  }
  await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const party = await maybe<{ contact_id: string; org_id: string }>(
      client,
      `SELECT c.id::text AS contact_id, l.org_id::text
         FROM leases l
         JOIN lease_parties lp ON lp.lease_id = l.id AND lp.org_id = l.org_id AND lp.role = 'primary'
         JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
        WHERE l.id = $1 AND c.user_id = $2 AND l.org_id = $3
          AND c.is_tenant AND c.archived_at IS NULL`,
      [input.leaseId, session.userId, session.orgId],
    );
    if (!party) throw new FlowError("errors.notFound");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${session.userId}:${input.leaseId}`]);
    await requireIdUploadAcknowledgementOn(client, session, input.leaseId);
    const existing = await liveIdDocument(client, party.org_id, party.contact_id, input.leaseId);
    if (idLocked(existing?.review_status)) return;
    let documentId = existing?.id;
    if (documentId) {
      await client.query(`DELETE FROM id_upload_slots WHERE user_id = $1::uuid AND lease_id = $2::uuid AND document_id <> $3::uuid`, [
        session.userId,
        input.leaseId,
        documentId,
      ]);
    } else {
      const staged = await maybe<{ document_id: string }>(
        client,
        `SELECT document_id::text FROM id_upload_slots WHERE user_id = $1::uuid AND lease_id = $2::uuid LIMIT 1`,
        [session.userId, input.leaseId],
      );
      documentId = staged?.document_id ?? randomUUID();
    }
    const ciphertext = await encryptBytes(prepared.bytes, { orgId: party.org_id, documentId, slot: input.slot });
    const sha = await sha256HexBytes(ciphertext);
    await writeUploadSlot(client, {
      userId: session.userId,
      leaseId: input.leaseId,
      documentId,
      slot: input.slot,
      mime: prepared.mime,
      plainSize: prepared.bytes.length,
      sha256: sha,
      ciphertext,
    });
  }));
}

/**
 * Drop staged ciphertext for this lease. Objects that already belong to a photo
 * row stay; those are the committed document. A second call deletes nothing.
 */
export async function abandonIdUpload(session: Session, leaseId: string) {
  session = await guardEffectiveSession(session, "leases.edit");
  if (session.kind !== "tenant") throw new FlowError("errors.forbidden");
  if (!leaseId) return;
  await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${session.userId}:${leaseId}`]);
    await client.query(`DELETE FROM id_upload_acknowledgements WHERE user_id = $1 AND lease_id = $2`, [session.userId, leaseId]);
    await client.query(
      `DELETE FROM id_document_objects AS o
        WHERE NOT EXISTS (
          SELECT 1 FROM identity_document_photos AS p
           WHERE p.storage_bucket = o.bucket AND p.storage_path = o.path
        )
          AND EXISTS (
            SELECT 1
              FROM id_upload_slots AS s
              JOIN leases AS l ON l.id = s.lease_id
             WHERE s.user_id = $1::uuid
               AND s.lease_id = $2::uuid
               AND o.path = l.org_id::text || '/' || s.document_id::text || '/' || s.slot
          )`,
      [session.userId, leaseId],
    );
    await client.query(`DELETE FROM id_upload_slots WHERE user_id = $1::uuid AND lease_id = $2::uuid`, [
      session.userId,
      leaseId,
    ]);
  }));
}

/** Copy staged photos onto one document row. A second call after success does not insert another. */
export async function finalizeTenantId(
  session: Session,
  input: TenantIdSubmission,
) {
  session = await guardEffectiveSession(session, "leases.edit");
  try {
    await commitTenantId(session, input);
  } catch (error) {
    logServerError("finalizeTenantId", error);
    if (session.kind === "tenant" && input.leaseId) {
      try {
        await abandonIdUpload(session, input.leaseId);
      } catch (cleanup) {
        logServerError("abandonIdUpload", cleanup);
      }
    }
    throw error;
  }
}

async function commitTenantId(
  session: Session,
  input: TenantIdSubmission,
) {
  if (session.kind !== "tenant") throw new FlowError("errors.forbidden");
  await requireIdCollection(session);
  if (!allowIdUpload(session.userId)) throw new FlowError("errors.forbidden");
  if (!input.consent) throw new FlowError("errors.consentRequired");
  const docType = input.docType;
  if (!isIdDocType(docType) || !isValidIdNumber(docType, input.number)) throw new FlowError("errors.idNumber");
  const slots = requiredSlots(docType);
  await svc(session.userId, async (client) => {
    const party = await maybe<{ contact_id: string; org_id: string }>(
      client,
      `SELECT c.id::text AS contact_id, l.org_id::text
         FROM leases l
         JOIN lease_parties lp ON lp.lease_id = l.id AND lp.org_id = l.org_id AND lp.role = 'primary'
         JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
        WHERE l.id = $1 AND c.user_id = $2 AND l.org_id = $3
          AND c.is_tenant AND c.archived_at IS NULL FOR SHARE OF l`,
      [input.leaseId, session.userId, session.orgId],
    );
    if (!party) throw new FlowError("errors.notFound");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${session.userId}:${input.leaseId}`]);
    const firm = await firmNoticeContact(client, party.org_id);
    const notice = await shownNotice(firm, {
      userId: session.userId, orgId: party.org_id, contactId: party.contact_id, leaseId: input.leaseId,
    }, input);
    const existing = await liveIdDocument(client, party.org_id, party.contact_id, input.leaseId);
    if (idLocked(existing?.review_status)) {
      await client.query(`DELETE FROM id_upload_slots WHERE user_id = $1::uuid AND lease_id = $2::uuid`, [session.userId, input.leaseId]);
      await client.query(`DELETE FROM id_upload_acknowledgements WHERE user_id = $1 AND lease_id = $2`, [session.userId, input.leaseId]);
      return;
    }
    await requireIdUploadAcknowledgementOn(client, session, input.leaseId);
    const staged = await client.query<{ slot: string; document_id: string; sha256: string }>(
      `SELECT slot, document_id::text, sha256
         FROM id_upload_slots
        WHERE user_id = $1::uuid AND lease_id = $2::uuid AND slot = ANY($3::text[])`,
      [session.userId, input.leaseId, slots],
    );
    if (staged.rows.length !== slots.length) throw new FlowError("errors.idPhoto");
    const documentIds = new Set(staged.rows.map((row) => row.document_id));
    if (documentIds.size !== 1) throw new FlowError("errors.idPhoto");
    const documentId = staged.rows[0]?.document_id ?? "";
    if (existing && existing.id !== documentId) throw new FlowError("errors.idPhoto");
    const masked = maskIdNumber(input.number);
    const digest = await hashIdNumberSubtle(input.number, party.org_id);
    const frontPath = `${party.org_id}/${documentId}/front`;
    const frontSha = staged.rows.find((row) => row.slot === "front")?.sha256 ?? "pending";
    if (!existing) {
      await client.query(
        `INSERT INTO identity_documents (
           id, org_id, contact_id, lease_id, doc_type, number_masked, number_hash,
           storage_bucket, storage_path, encryption_key_ref, sha256_ciphertext,
           review_status, is_sample, consent_accepted_at, consent_notice_sha256,
           consent_full_text_sha256, consent_upload_text_sha256,
           consent_notice_sha, consented_at, created_by
         ) VALUES (
           $1,$2,$3,$4,$5::id_doc_type,$6,$7,$8,$9,$10,$11,'pending_review',false,now(),$12,$13,$14,$12,now(),$15
         )`,
        [
          documentId,
          party.org_id,
          party.contact_id,
          input.leaseId,
          docType,
          masked,
          digest,
          PRIVATE_BUCKET,
          frontPath,
          ENCRYPTION_KEY_REF,
          frontSha,
          notice.noticeSha,
          notice.fullTextSha,
          notice.uploadTextSha,
          session.userId,
        ],
      );
    } else {
      await client.query(`DELETE FROM identity_document_photos WHERE document_id = $1`, [documentId]);
      await client.query(
        `UPDATE identity_documents
            SET doc_type = $2::id_doc_type, number_masked = $3, number_hash = $4, storage_path = $5,
                encryption_key_ref = $6, sha256_ciphertext = $7,
                review_status = 'pending_review', return_reason = NULL, reviewed_by = NULL, reviewed_at = NULL,
                is_sample = false, retention_legacy_row = false, accepted_upload_at = now(), consent_accepted_at = now(), consent_notice_sha256 = $8,
                consent_full_text_sha256 = $9, consent_upload_text_sha256 = $10,
                consent_notice_sha = $8, consented_at = now(), created_by = $11
          WHERE id = $1`,
        [
          documentId,
          docType,
          masked,
          digest,
          frontPath,
          ENCRYPTION_KEY_REF,
          frontSha,
          notice.noticeSha,
          notice.fullTextSha,
          notice.uploadTextSha,
          session.userId,
        ],
      );
    }
    await client.query(
      `INSERT INTO identity_document_photos (
         org_id, document_id, slot, storage_bucket, storage_path, mime_type, size_bytes, sha256
       )
       SELECT $1::uuid, $2::uuid, slot, $3, $1::text || '/' || $2::text || '/' || slot, mime_type, plain_size, sha256
         FROM id_upload_slots
        WHERE user_id = $4::uuid AND lease_id = $5::uuid AND document_id = $2::uuid AND slot = ANY($6::text[])`,
      [party.org_id, documentId, PRIVATE_BUCKET, session.userId, input.leaseId, slots],
    );
    for (const slot of slots) {
      await copySlotCiphertext(client, {
        bucket: PRIVATE_BUCKET,
        userId: session.userId,
        leaseId: input.leaseId,
        orgId: party.org_id,
        documentId,
        slot,
      });
      const storagePath = `${party.org_id}/${documentId}/${slot}`;
      const ciphertext = await readCiphertext(client, PRIVATE_BUCKET, storagePath);
      if (!ciphertext) throw new FlowError("errors.idPhoto");
      const plain = await decryptBytes(ciphertext, { orgId: party.org_id, documentId, slot }, ENCRYPTION_KEY_REF);
      await storeWatermarkedCopy(client, {
        orgId: party.org_id,
        documentId,
        slot,
        storagePath,
        plain,
        firm: firm.name,
      });
    }
    await appendIdConsent(client, {
      documentId, orgId: party.org_id, contactId: party.contact_id, leaseId: input.leaseId,
    });
    await client.query(`DELETE FROM id_upload_slots WHERE user_id = $1::uuid AND lease_id = $2::uuid`, [session.userId, input.leaseId]);
    await client.query(`DELETE FROM id_upload_acknowledgements WHERE user_id = $1 AND lease_id = $2`, [session.userId, input.leaseId]);
    await client.query(
      `INSERT INTO identity_document_access_log (org_id, document_id, accessed_by, purpose)
       VALUES ($1,$2,$3,'submit')`,
      [party.org_id, documentId, session.userId],
    );
    await recordAudit(
      svcAuditScope({ orgId: party.org_id, actorUserId: session.userId, actorRole: "app" }),
      {
        table: "identity_documents",
        rowId: documentId,
        action: "insert",
        eventType: "id_document_submitted",
        newRow: { documentId, leaseId: input.leaseId, docType, ...notice },
      },
      client,
    );
  });
}

async function notifyTenant(
  client: Client,
  input: { orgId: string; leaseId: string; documentId: string; actorId: string; event: string; body: string },
) {
  const contact = await maybe<{ id: string; user_id: string | null; locale: string }>(
    client,
    `SELECT c.id::text, c.user_id::text, c.locale
       FROM lease_parties lp
       JOIN contacts c ON c.id = lp.contact_id
      WHERE lp.lease_id = $1 AND lp.role = 'primary'
      LIMIT 1`,
    [input.leaseId],
  );
  if (!contact) return;
  const member = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM org_members WHERE org_id = $1 AND user_id = $2 AND status = 'active'`,
    [input.orgId, input.actorId],
  );
  const lease = await maybe<{ property_id: string; thread_id: string | null }>(
    client,
    `SELECT l.property_id::text,
            (SELECT t.id::text FROM message_threads t WHERE t.lease_id = l.id AND t.kind = 'lease' LIMIT 1) AS thread_id
       FROM leases l WHERE l.id = $1`,
    [input.leaseId],
  );
  let threadId = lease?.thread_id ?? null;
  if (!threadId && lease) {
    const thread = await maybe<{ id: string }>(
      client,
      `INSERT INTO message_threads (org_id, kind, lease_id, property_id) VALUES ($1,'lease',$2,$3) RETURNING id::text`,
      [input.orgId, input.leaseId, lease.property_id],
    );
    threadId = thread?.id ?? null;
    if (threadId) {
      await client.query(`INSERT INTO thread_participants (org_id, thread_id, contact_id) VALUES ($1,$2,$3)`, [
        input.orgId,
        threadId,
        contact.id,
      ]);
      if (member) {
        await client.query(`INSERT INTO thread_participants (org_id, thread_id, member_id) VALUES ($1,$2,$3)`, [
          input.orgId,
          threadId,
          member.id,
        ]);
      }
    }
  }
  if (threadId && member) {
    await client.query(
      `INSERT INTO messages (org_id, thread_id, sender_user_id, sender_member_id, body, inbound_channel)
       VALUES ($1,$2,$3,$4,$5,'in_app')`,
      [input.orgId, threadId, input.actorId, member.id, input.body],
    );
  }
  const locale = isLocale(contact.locale) ? contact.locale : "zh-TW";
  const dedupe = `${input.event}:${input.documentId}:${randomUUID()}`;
  const notice = await maybe<{ id: string }>(
    client,
    `INSERT INTO notifications (
       org_id, event_type, template_key, recipient_contact_id, recipient_user_id, lease_id, locale, payload, dedupe_key, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'queued')
     RETURNING id::text`,
    [
      input.orgId,
      input.event,
      `idv.${input.event}`,
      contact.id,
      contact.user_id,
      input.leaseId,
      locale,
      JSON.stringify({ documentId: input.documentId }),
      dedupe,
    ],
  );
  if (!notice) return;
  await client.query(
    `INSERT INTO deliveries (org_id, notification_id, channel, recipient_contact_id, recipient_user_id, status, provider, counts_toward_quota, error, sent_at)
     VALUES ($1,$2,'line',$3,$4,'skipped',NULL,false,'line_not_connected',NULL)`,
    [input.orgId, notice.id, contact.id, contact.user_id],
  );
}

export async function reviewIdCheck(session: Session, documentId: string, action: "checked" | "returned", reason?: string) {
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  const note = reason?.trim() ?? "";
  if (action === "returned" && !note) throw new FlowError("errors.required");
  const reviewed = await svc(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await assertCustomAuthorityOn(client,session,"leases.edit");
    const doc = await maybe<{ id: string; org_id: string; contact_id: string; lease_id: string | null; locale: string }>(
      client,
      `SELECT d.id::text, d.org_id::text, d.contact_id::text, d.lease_id::text, c.locale
         FROM identity_documents d
         JOIN contacts c ON c.id = d.contact_id
        WHERE d.id = $1 AND d.org_id = $2 AND d.deleted_at IS NULL`,
      [documentId, session.orgId],
    );
    if (!doc?.lease_id) throw new FlowError("errors.notFound");
    if (action === "checked") {
      await client.query(
        `UPDATE identity_documents
            SET review_status = 'checked', reviewed_by = $2, reviewed_at = now(), return_reason = NULL
          WHERE id = $1`,
        [documentId, session.userId],
      );
    } else {
      await client.query(
        `UPDATE identity_documents
            SET review_status = 'returned', return_reason = $3, reviewed_by = $2, reviewed_at = now()
          WHERE id = $1`,
        [documentId, session.userId, note],
      );
    }
    const t = makeT(isLocale(doc.locale) ? doc.locale : "zh-TW");
    const body = action === "checked" ? t("idv_ten_ok") : t("idv_ten_returned", { r: note });
    await notifyTenant(client, {
      orgId: doc.org_id,
      leaseId: doc.lease_id,
      documentId,
      actorId: session.userId,
      event: action === "checked" ? "id_document_checked" : "id_document_returned",
      body,
    });
    return doc;
  }));
  await writeAudit(session.orgId, session.userId, action === "checked" ? "id_document_checked" : "id_document_returned", {
    documentId,
    contactId: reviewed.contact_id,
  });
}

function assertPhotoViewer(session: Session) {
  if (session.kind === "owner" || session.role === "accountant" || session.role === "maintenance") {
    throw new FlowError("errors.forbidden");
  }
  if (session.kind === "staff" && !canReviewId(session)) throw new FlowError("errors.forbidden");
  if (session.kind !== "staff" && session.kind !== "tenant") throw new FlowError("errors.forbidden");
}

type PhotoCaller = {
  tokenHash: string | null;
  userId: string | null;
  preferredOrg: string | null;
  env: string | null;
};

type GateRow = {
  user_id: string;
  viewer_name: string;
  email: string;
  firm_name: string;
  tenant_name: string;
  contact_id: string;
  org_id: string;
  document_id: string;
  kind: string;
  encryption_key_ref: string;
  slots: string[] | null;
};

export type PhotoTiming = { db: number; decrypt: number; watermark: number; total: number };

export type ServedPhoto = { mime: string; bytes: Buffer; firmName: string; timing: PhotoTiming };

function photoBytes(value: Buffer | string) {
  if (Buffer.isBuffer(value)) return value;
  if (value.startsWith("\\x")) return Buffer.from(value.slice(2), "hex");
  return Buffer.from(value);
}

/**
 * One `id_photo_gate` call. The access log and audit row commit together
 * in an awaited autocommit statement before signing URLs. The function
 * is SECURITY DEFINER and is not granted to anon or authenticated.
 */
async function issuePhotoUrlsForCaller(caller: PhotoCaller, documentId: string) {
  const exp = Date.now() + SIGNED_URL_TTL_SECONDS * 1000;
  const row = await withClient(async (client) => {
    const found = await maybe<GateRow>(
      client,
      `SELECT user_id::text, viewer_name, email, firm_name, tenant_name,
              contact_id::text, org_id::text, document_id::text, kind,
              encryption_key_ref, slots
         FROM id_photo_gate($1::text, $2::uuid, $3::uuid, $4::text, $5::text)`,
      [caller.tokenHash, caller.userId, documentId, caller.preferredOrg, caller.env],
    );
    if (!found || (found.kind !== "staff" && found.kind !== "tenant")) return null;
    const purpose = found.kind === "staff" ? "staff_view" : "self_view";
    await client.query(`SELECT id_photo_record($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz, $6, $7::uuid)`, [
      found.org_id,
      found.document_id,
      found.user_id,
      purpose,
      new Date(exp).toISOString(),
      null,
      found.contact_id,
    ]);
    return found;
  });
  if (!row) throw new FlowError("errors.forbidden");
  const watermark = idWatermarkText(row.firm_name, row.viewer_name, taipeiViewStamp());
  const logged = row.kind === "staff" ? staffViewAuditReason(row.tenant_name) : "租客查看自己的身分證件照片";
  const shots = (row.slots ?? [])
    .filter((slot): slot is IdSlot => slot === "front" || slot === "back" || slot === "selfie")
    .map((slot) => ({
      slot,
      url: `/api/id-documents/photo?token=${encodeURIComponent(
        signPhotoToken({ documentId: row.document_id, slot, userId: row.user_id, exp }),
      )}`,
      watermark,
    }));
  return { shots, watermark, logged };
}

export async function issuePhotoUrls(session: Session, documentId: string) {
  session = await guardEffectiveSession(session, "leases.edit");
  assertPhotoViewer(session);
  return issuePhotoUrlsForCaller(
    {
      tokenHash: null,
      userId: session.userId,
      preferredOrg: session.liveOrgId,
      env: session.environment,
    },
    documentId,
  );
}

/** Cookie session, one gate query. Used by the view-photos action. */
export async function issuePhotoUrlsForToken(caller: PhotoCaller, documentId: string) {
  return issuePhotoUrlsForCaller(caller, documentId);
}

function isJpeg(bytes: Buffer) {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
}

type WatermarkInput = { orgId: string; documentId: string; slot: string; storagePath: string; firm: string; keyRef: string };

/** Photo delivery owns this transaction. Backfill already runs inside svc(). */
async function materializeWatermark(client: Client, input: WatermarkInput) {
  await client.query("BEGIN");
  try {
    const made = await materializeWatermarkInTransaction(client, input);
    // A handled image or storage failure returns null, possibly after a partial write.
    await client.query(made ? "COMMIT" : "ROLLBACK");
    return made;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Build the watermarked copy when a row has none. The original is decrypted
 * only as input to the burn. A failure returns null and never the original.
 */
async function materializeWatermarkInTransaction(client: Client, input: WatermarkInput): Promise<Buffer | null> {
  const lockKey = `${input.documentId}:${input.slot}:wm`;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [lockKey]);
  const existing = await readCiphertext(client, PRIVATE_BUCKET, watermarkObjectPath(input.storagePath), "watermark");
  if (existing) {
    try {
      return await decryptBytes(
        existing,
        { orgId: input.orgId, documentId: input.documentId, slot: watermarkSlot(input.slot) },
        input.keyRef,
      );
    } catch (error) {
      logServerError("id-watermark", error);
      return null;
    }
  }
  const original = await readCiphertext(client, PRIVATE_BUCKET, input.storagePath);
  if (!original) return null;
  let plain: Buffer;
  try {
    plain = await decryptBytes(original, { orgId: input.orgId, documentId: input.documentId, slot: input.slot }, input.keyRef);
  } catch (error) {
    logServerError("id-watermark", error);
    return null;
  }
  try {
    return await storeWatermarkedCopy(client, { ...input, plain });
  } catch (error) {
    logServerError("id-watermark", error);
    return null;
  }
}

/**
 * One `id_photo_open` call returns the watermarked ciphertext. Decrypt and the
 * on-screen sentence run after that. A missing copy is burned here and stored;
 * the original is never the response. The download audit commits before delivery.
 * `db` includes connect. `total` runs until this function returns.
 */
export async function serveSignedPhoto(input: PhotoCaller & { documentId: string; slot: string }, authorize?: (client: Client) => Promise<void>): Promise<ServedPhoto | null> {
  const started = performance.now();
  let db = 0;
  const opened = await withClient(async (client) => {
    await authorize?.(client);
    const result = await client.query<{
      user_id: string;
      viewer_name: string;
      firm_name: string;
      contact_id: string;
      org_id: string;
      mime_type: string;
      encryption_key_ref: string;
      total_bytes: number;
      seq: number;
      chunk: Buffer | string;
    }>(
      `SELECT user_id::text, viewer_name, firm_name, contact_id::text, org_id::text,
              mime_type, encryption_key_ref, total_bytes, seq, chunk
         FROM id_photo_open($1::text, $2::uuid, $3::uuid, $4::text, $5::text, $6::text)
        ORDER BY seq`,
      [input.tokenHash, input.userId, input.documentId, input.slot, input.preferredOrg, input.env],
    );
    db = performance.now() - started;
    const first = result.rows[0];
    if (!first) return null;
    const total = Number(first.total_bytes);
    let bytes: Buffer;
    let decrypt = 0;
    let watermark = 0;
    if (total > 0) {
      const ciphertext = Buffer.concat(result.rows.map((row) => photoBytes(row.chunk)));
      if (ciphertext.length !== total) return null;
      const decryptStarted = performance.now();
      try {
        bytes = await decryptBytes(
          ciphertext,
          { orgId: first.org_id, documentId: input.documentId, slot: watermarkSlot(input.slot) },
          first.encryption_key_ref,
        );
      } catch (error) {
        logServerError("id-watermark", error);
        return null;
      }
      decrypt = performance.now() - decryptStarted;
      const watermarkStarted = performance.now();
      idWatermarkText(first.firm_name, first.viewer_name, taipeiViewStamp());
      watermark = performance.now() - watermarkStarted;
    } else {
      const photo = await maybe<{ storage_path: string }>(
        client,
        `SELECT storage_path FROM identity_document_photos WHERE document_id = $1 AND slot = $2`,
        [input.documentId, input.slot],
      );
      if (!photo) return null;
      const watermarkStarted = performance.now();
      const made = await materializeWatermark(client, {
        orgId: first.org_id,
        documentId: input.documentId,
        slot: input.slot,
        storagePath: photo.storage_path,
        firm: first.firm_name,
        keyRef: first.encryption_key_ref,
      });
      watermark = performance.now() - watermarkStarted;
      if (!made) return null;
      bytes = made;
    }
    if (!isJpeg(bytes)) return null;
    await client.query(`SELECT id_photo_record($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz, $6, $7::uuid)`, [
      first.org_id,
      input.documentId,
      first.user_id,
      "download",
      null,
      input.slot,
      first.contact_id,
    ]);
    return {
      mime: "image/jpeg",
      bytes,
      firmName: first.firm_name,
      timing: { db, decrypt, watermark, total: 0 },
    };
  });
  if (!opened) return null;
  opened.timing.total = performance.now() - started;
  return opened;
}

export async function openSignedPhoto(session: Session, token: string) {
  session = await guardEffectiveSession(session, "leases.edit");
  const parsed = readPhotoToken(token);
  if (!parsed || parsed.u !== session.userId) throw new FlowError("errors.forbidden");
  assertPhotoViewer(session);
  const opened = await serveSignedPhoto({
    tokenHash: null,
    userId: session.userId,
    documentId: parsed.d,
    slot: parsed.s,
    preferredOrg: session.liveOrgId,
    env: session.environment,
  });
  if (!opened) throw new FlowError("errors.forbidden");
  return opened;
}

export async function attachSampleId(actorId: string, leaseId: string) {
  await svc(actorId, async (client) => {
    const party = await maybe<{ org_id: string; contact_id: string; user_id: string | null }>(
      client,
      `SELECT l.org_id::text, c.id::text AS contact_id, c.user_id::text
         FROM leases l
         JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary'
         JOIN contacts c ON c.id = lp.contact_id
         JOIN org_members m ON m.org_id = l.org_id AND m.user_id = $2 AND m.status = 'active'
        WHERE l.id = $1
          AND m.role IN ('admin', 'manager')`,
      [leaseId, actorId],
    );
    if (!party) throw new FlowError("errors.notFound");
    const ready = await leaseIdentityReady(client, leaseId);
    if (ready) return;
    const photo = { bytes: SAMPLE_JPEG, mime: "image/jpeg" };
    await saveIdCheck(client, {
      orgId: party.org_id,
      contactId: party.contact_id,
      leaseId,
      createdBy: party.user_id ?? actorId,
      docType: "tw_national_id",
      number: "A000000901",
      isSample: true,
      photos: [
        { slot: "front", ...photo },
        { slot: "back", ...photo },
        { slot: "selfie", ...photo },
      ],
    });
  });
}

export async function seedSampleCheck(
  client: Client,
  input: { orgId: string; contactId: string; leaseId: string; createdBy: string },
) {
  const photo = { bytes: SAMPLE_JPEG, mime: "image/jpeg" };
  return saveIdCheck(client, {
    orgId: input.orgId,
    contactId: input.contactId,
    leaseId: input.leaseId,
    createdBy: input.createdBy,
    docType: "tw_national_id",
    number: "A000000001",
    isSample: true,
    photos: [
      { slot: "front", ...photo },
      { slot: "back", ...photo },
      { slot: "selfie", ...photo },
    ],
  });
}

/** Purge one bounded document batch and temporary upload slots older than 24 hours. */
export async function purgeDueIdDocuments(limit = 500): Promise<number> {
  return purgeDueIdDocumentsUntilDone(limit, 1);
}

/**
 * Burn a watermarked copy for live photos that do not have one yet.
 * Logs the document id and slot. Image bytes stay in the database.
 */
export async function backfillIdWatermarks(limit = 50) {
  return svc(null, async (client) => {
    const missing = await client.query<{
      org_id: string;
      document_id: string;
      slot: string;
      storage_path: string;
      firm_name: string;
      encryption_key_ref: string;
    }>(
      `SELECT d.org_id::text, p.document_id::text, p.slot, p.storage_path,
              o.name AS firm_name, d.encryption_key_ref
         FROM identity_document_photos p
         JOIN identity_documents d ON d.id = p.document_id
         JOIN organizations o ON o.id = d.org_id
         LEFT JOIN id_document_wm_objects w
           ON w.bucket = p.storage_bucket AND w.path = p.storage_path || '.wm'
        WHERE w.path IS NULL AND d.deleted_at IS NULL
        ORDER BY p.document_id, p.slot
        LIMIT $1`,
      [limit],
    );
    let burned = 0;
    let failed = 0;
    for (const row of missing.rows) {
      const made = await materializeWatermarkInTransaction(client, {
        orgId: row.org_id,
        documentId: row.document_id,
        slot: row.slot,
        storagePath: row.storage_path,
        firm: row.firm_name,
        keyRef: row.encryption_key_ref,
      });
      if (made) burned += 1;
      else failed += 1;
      console.log(`id-watermark ${made ? "ok" : "skip"} ${row.document_id} ${row.slot}`);
    }
    return { burned, failed, scanned: missing.rows.length };
  });
}

/** Shared scheduled/manual entry. The runner reads the global DB kill switch. */
export async function runDueIdDocuments(limit = 500, maxBatches = 40, dryRun = false) {
  return runIdPurge(
    (batch) => svc(null, (client) => batch(client)),
    { limit, maxBatches, dryRun, assertTarget: assertIdPurgeTarget },
  );
}

/** Each batch uses svc; OFF returns zero without a summary or cleanup. */
export async function purgeDueIdDocumentsUntilDone(
  limit = 500,
  maxBatches = 40,
): Promise<number> {
  const result = await runDueIdDocuments(limit, maxBatches);
  return result.documents;
}

/** Preview one bounded batch and expired upload slots without deleting either. */
export async function previewDueIdDocuments(limit = 500, maxBatches = 40) {
  const result = await runDueIdDocuments(limit, maxBatches, true);
  return {
    disabled: result.disabled,
    mode: result.mode,
    dryRun: result.dryRun,
    wouldDelete: result.wouldDelete,
    byBucket: result.byBucket,
    uploadSlotsWouldDelete: result.uploadSlotsWouldDelete,
  };
}
