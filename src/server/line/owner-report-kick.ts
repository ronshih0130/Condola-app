import { tryScheduleAfterResponse } from "../after-response";
import { portalInviteOrigin } from "../portal-invite";
import { isUuid } from "../repair-rules";
import type { Session } from "../types";
import { readLineConfig } from "./config";
import { ownerReceiptRequestAllowed } from "./quota";
import { liveLineTransportReady } from "./live-transport";

const START_WINDOW_MS = 8_000;

/** Server configuration only. Never derive the payment link from a form or redirect. */
export function ownerReportKickOrigin(): string | null {
  const env = process.env;
  if (!readLineConfig(env).platformEnabled || !liveLineTransportReady(env)
      || !ownerReceiptRequestAllowed()) return null;
  const origin = portalInviteOrigin("");
  return origin.startsWith("https://") ? origin : null;
}

async function kick(orgId: string, reportId: string, deadline: number) {
  try {
    const { runOwnerReportKick } = await import("./push-runner");
    const outcome = await runOwnerReportKick(orgId, reportId, deadline);
    if (outcome === "retry") console.warn("owner_payment_reminder_kick_retry");
    if (outcome === "unknown") console.warn("owner_payment_reminder_kick_unknown");
  } catch {
    console.warn("owner_payment_reminder_kick_failed");
  }
}

/** Called only after a fresh tenant report commits. Keep the session out of the task. */
export function scheduleOwnerReportKick(session: Session, reportId: string): void {
  try {
    const { orgId } = session;
    if (session.kind !== "tenant" || session.environment !== "live" || session.liveOrgId !== orgId
        || !isUuid(orgId) || !isUuid(reportId) || !ownerReportKickOrigin()) return;
    const deadline = Date.now() + START_WINDOW_MS;
    if (!tryScheduleAfterResponse(() => kick(orgId, reportId, deadline))) {
      console.warn("owner_payment_reminder_kick_unavailable");
    }
  } catch {
    console.warn("owner_payment_reminder_kick_failed");
  }
}
