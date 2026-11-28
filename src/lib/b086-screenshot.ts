/** TEN-53-AC2: UX only; b086-storage validates metadata AND bytes on the server. */
export function screenshotProblem(file: { type: string; size: number }): "type" | "size" | null {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return "type";
  if (file.size > 5 * 1024 * 1024) return "size";
  return null;
}
export async function uploadReportScreenshot(file: File, leaseId: string, requestId: string, signal: AbortSignal) {
  const prepared = await fetch("/api/payment-report-screenshots", { method: "POST", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ leaseId, requestId, mime: file.type, size: file.size }) });
  if (!prepared.ok) throw new Error("prepare");
  const intent = await prepared.json();
  if (intent.status !== "prepared" || typeof intent.intentId !== "string" || !/^[a-f0-9-]{36}$/i.test(intent.intentId)) throw new Error("prepare");
  const uploaded = await fetch(`/api/payment-report-screenshots/${intent.intentId}`, { method: "PUT", body: file, signal });
  if (!uploaded.ok) throw new Error("upload");
  const result = await uploaded.json();
  if (result.status !== "verified" || result.intentId !== intent.intentId) throw new Error("upload");
  return intent.intentId as string;
}
