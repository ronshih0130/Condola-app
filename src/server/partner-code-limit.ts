import type { Client } from "pg";
import { attemptKey, attemptLocked, noteAttempt } from "./invite-attempts";
import { PORTAL_IP_ATTEMPT_LIMIT } from "./portal-invite";
import { previewPartnerCode, previewPartnerCodeOn, type PartnerPreview } from "./partners";

// OQ-15: same shared-IP tolerance as invites (20 failures); nextFailure uses
// LOCKOUT_MS (15 minutes). Only failures count, unlike v3 B6's check window.
export const PARTNER_CODE_ATTEMPT_LIMIT = PORTAL_IP_ATTEMPT_LIMIT;

export function partnerCodeAttemptKey(ip: string | null) {
  return `partner-code:${attemptKey(ip)}`;
}

/** Counter writes use independent connections, so a later signup rollback cannot erase failures. */
export async function previewPartnerCodeLimited(raw: string, ip: string | null, client?: Client): Promise<PartnerPreview> {
  if (!raw.trim()) return { state: "empty" };
  const key = partnerCodeAttemptKey(ip);
  if (await attemptLocked(key)) return { state: "invalid", reason: "unknown" };
  const preview = client ? await previewPartnerCodeOn(client, raw) : await previewPartnerCode(raw);
  if (preview.state !== "valid") await noteAttempt(key, PARTNER_CODE_ATTEMPT_LIMIT);
  return preview;
}
