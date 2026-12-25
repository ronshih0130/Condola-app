import type { PaperFailure, PaperRecordResult, PaperStageResult, PaperVoidHistory, PaperVoidResult } from "../../../server/paper-contract-v3";
export const MAX_BYTES = 8 * 1024 * 1024;
export const MAX_FILES = 20;
/** MGT-158-AC13a: all files of one contract together, counted after the photos were made smaller. */
export const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
export { prepareContractFile as prepareFile } from "../../../lib/contract-photo";
export const totalBytes = (files: readonly File[]) => files.reduce((sum, file) => sum + file.size, 0);
/** Rounded up to one decimal, so that a total over the limit never reads 「10 MB」. */
export const megabytes = (bytes: number) => (Math.ceil(bytes / 1024 / 1024 * 10) / 10).toFixed(1);
/** Before the photos are made smaller: a photo may still be too large then, everything else may not. */
export function canPrepare(files: readonly File[]) {
  return files.length > 0 && files.length <= MAX_FILES && files.every(file => file.size > 0 && (/^image\/(jpeg|png|webp|hei[cf])$/.test(file.type)
    || /\.hei[cf]$/i.test(file.name) || (file.type === "application/pdf" && file.size <= MAX_BYTES)));
}
export function validReason(reason: string) {
  return !reason.includes("\u0000") && Array.from(reason).length <= 2000 && /[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/u.test(reason);
}
export function validFiles(files: readonly File[]) {
  return files.length > 0 && files.length <= MAX_FILES && files.every(f => f.size > 0 && f.size <= MAX_BYTES
    && ["application/pdf", "image/jpeg", "image/png", "image/webp"].includes(f.type));
}
/** A refusal of this file that sending it once more can't change: a limit is reached, or the file can't be read. */
export const isFinal = (reason?: PaperFailure) => reason === "limit" || reason === "invalid";
const endpoint = (leaseId: string) => `/api/paper-contract/${encodeURIComponent(leaseId)}`;
async function json<T>(response: Response): Promise<T> {
  if (!response.ok && response.status !== 409) throw new Error("paper request failed");
  return response.json() as Promise<T>;
}
export async function stageFile(leaseId: string, file: File, requestId: string, send = fetch) {
  // Blob body, never multipart. The browser sets Content-Length; JS must not set that forbidden header.
  return json<PaperStageResult>(await send(endpoint(leaseId), { method: "PUT", credentials: "same-origin",
    headers: { "Content-Type": file.type, "x-file-name": encodeURIComponent(file.name), "x-request-id": requestId }, body: file }));
}
export async function paperPost<T>(leaseId: string, body: unknown, suffix = "", send = fetch): Promise<T> {
  return json<T>(await send(endpoint(leaseId) + suffix, { method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}
/**
 * Files wait on the server until 「上傳」, at most 20 for one person and lease. A page that closed halfway leaves its files
 * there, and choosing the same pages again would reach that limit. So the browser keeps their ids and takes them back first.
 */
const waitingKey = (leaseId: string) => `condola-paper-${leaseId}`;
export function waiting(leaseId: string): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(waitingKey(leaseId)) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}
export const remember = (leaseId: string, id: string) => setWaiting(leaseId, [...waiting(leaseId), id]);
/** Only the files that are gone from the server or in the contract; the others still have to be taken back. */
export const forget = (leaseId: string, ids: readonly string[]) => setWaiting(leaseId, waiting(leaseId).filter(id => !ids.includes(id)));
function setWaiting(leaseId: string, ids: readonly string[]) {
  try { if (ids.length) localStorage.setItem(waitingKey(leaseId), JSON.stringify(ids)); else localStorage.removeItem(waitingKey(leaseId)); } catch { /* no storage: nothing to take back */ }
}
export const recordPaper = (leaseId: string, requestId: string, signedOn: string, stagedIds: string[]) =>
  paperPost<PaperRecordResult>(leaseId, { op: "record", requestId, signedOn, stagedIds });
export const voidPaper = (leaseId: string, requestId: string, contractId: string, reason: string) =>
  paperPost<PaperVoidResult>(leaseId, { requestId, contractId, reason }, "/void");
export async function readHistory(leaseId: string, send = fetch): Promise<PaperVoidHistory["items"]> {
  const items: PaperVoidHistory["items"] = [], seen = new Set<string>();
  let suffix = "";
  do {
    const response = await send(endpoint(leaseId) + "/voided?limit=100" + suffix, { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error("history unavailable");
    const page = await response.json() as PaperVoidHistory;
    items.push(...page.items);
    if (!page.next) return items;
    const key = `${page.next.voidedAt}:${page.next.contractId}`;
    if (seen.has(key)) throw new Error("repeated cursor");
    seen.add(key);
    suffix = `&beforeAt=${encodeURIComponent(page.next.voidedAt)}&beforeId=${encodeURIComponent(page.next.contractId)}`;
  } while (true);
}
