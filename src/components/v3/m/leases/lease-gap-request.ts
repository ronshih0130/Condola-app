import type { LeaseGapSave } from "../../../../server/b3-lease-panel";

/**
 * B-057 S3 (Codex S3 r1): the request id a 補這筆資料 field sends next. B-015 records a terminal rejection under its
 * request id and refuses a changed payload under that id (request_mismatch), so after a confirmed terminal rejection
 * (the email is taken, or invalid) the corrected value gets a fresh id. An uncertain outcome (failed / busy, or a
 * thrown call) keeps the same id, so a retry of the same value replays the recorded result instead of writing twice.
 */
export function nextLeaseGapRequestId(current: string, result: LeaseGapSave | "thrown", fresh: () => string): string {
  if (result !== "thrown" && !result.ok && (result.reason === "exists" || result.reason === "invalid")) return fresh();
  return current;
}
