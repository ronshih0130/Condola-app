/**
 * B-114 (TEN-58-AC5/AC9) upload protocol for one file, as a pure function over an injected transport so every branch
 * is testable. Files go one at a time; the server binds each prepare to the record's latest version at that moment.
 *
 * First attempt: prepare (client-generated intent id) → PUT → finalize.
 * Retry (「重新上傳」, or 送出 again) is the recovery ladder:
 *   0. status `none` (the prepare never reached the server or rolled back): replay prepare with the SAME id and
 *      metadata (idempotent; a committed prepare comes back unchanged), then read the status again.
 *   1. `attached`: done. Covers a finalize that committed but whose response was lost. No re-PUT, no duplicate.
 *   2. `pending` and current: finalize first (it writes nothing when the bytes are missing), else PUT + finalize.
 *   3. `pending` but not current, `expired` or `discarded`: stale. Discard (best effort), new id, first attempt again.
 * `photoLimit` (the shared 8-file cap) is final: a retry cannot succeed.
 */
export type UploadMeta = { fileName: string; mime: string; size: number };
export type IntentStatus = { status: "none" | "pending" | "attached" | "discarded" | "expired"; current: boolean };
export type UploadTransport = {
  prepare(intentId: string, meta: UploadMeta): Promise<{ ok: boolean; reason?: string }>;
  status(intentId: string): Promise<IntentStatus | null>;
  put(intentId: string, file: Blob): Promise<boolean>;
  finalize(intentId: string): Promise<boolean>;
  discard(intentId: string): Promise<boolean>;
  newId(): string;
};
export type UploadItem = { intentId: string; started: boolean };
export type UploadResult = "done" | "failed" | "photoLimit";

export const HANDOVER_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"] as const;
export const HANDOVER_MAX_FILE = 5 * 1024 * 1024;
/** MGT-131-AC7 file rules, checked before anything is sent. */
export function acceptableFile(file: { type: string; size: number; name: string }) {
  return (HANDOVER_TYPES as readonly string[]).includes(file.type) && file.size >= 1 && file.size <= HANDOVER_MAX_FILE && file.name.trim().length > 0;
}
export const metaOf = (file: { name: string; type: string; size: number }): UploadMeta => ({ fileName: file.name, mime: file.type, size: file.size });

async function safe<T>(run: () => Promise<T>, fallback: T): Promise<T> { try { return await run(); } catch { return fallback; } }

async function firstAttempt(item: UploadItem, file: File, t: UploadTransport): Promise<UploadResult> {
  item.started = true;
  const prepared = await safe(() => t.prepare(item.intentId, metaOf(file)), { ok: false });
  if (!prepared.ok) return prepared.reason === "photoLimit" ? "photoLimit" : "failed";
  if (!await safe(() => t.put(item.intentId, file), false)) return "failed";
  return await safe(() => t.finalize(item.intentId), false) ? "done" : "failed";
}

export async function recoverUpload(item: UploadItem, file: File, t: UploadTransport): Promise<UploadResult> {
  let status = await safe(() => t.status(item.intentId), null);
  if (!status) return "failed";
  if (status.status === "none") {
    const prepared = await safe(() => t.prepare(item.intentId, metaOf(file)), { ok: false });
    if (!prepared.ok) return prepared.reason === "photoLimit" ? "photoLimit" : "failed";
    status = await safe(() => t.status(item.intentId), null);
    if (!status) return "failed";
  }
  if (status.status === "attached") return "done";
  if (status.status === "pending" && status.current) {
    if (await safe(() => t.finalize(item.intentId), false)) return "done";
    if (await safe(() => t.put(item.intentId, file), false) && await safe(() => t.finalize(item.intentId), false)) return "done";
    const again = await safe(() => t.status(item.intentId), null);
    return again?.status === "attached" ? "done" : "failed";
  }
  await safe(() => t.discard(item.intentId), false);
  item.intentId = t.newId();
  return firstAttempt(item, file, t);
}

/** One file: the first attempt, or the recovery ladder once any attempt has started. */
export function sendHandoverFile(item: UploadItem, file: File, t: UploadTransport): Promise<UploadResult> {
  return item.started ? recoverUpload(item, file, t) : firstAttempt(item, file, t);
}
