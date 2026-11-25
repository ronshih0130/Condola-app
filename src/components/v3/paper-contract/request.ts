import type { PaperRecordResult, PaperStageResult, PaperVoidHistory, PaperVoidResult } from "../../../server/paper-contract-v3";
export const MAX_BYTES = 8 * 1024 * 1024;
export const MAX_FILES = 20;
export function validReason(reason: string) {
  return !reason.includes("\u0000") && Array.from(reason).length <= 2000 && /[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/u.test(reason);
}
export function validFiles(files: readonly File[]) {
  return files.length > 0 && files.length <= MAX_FILES && files.every(f => f.size > 0 && f.size <= MAX_BYTES
    && ["application/pdf", "image/jpeg", "image/png", "image/webp"].includes(f.type));
}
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
