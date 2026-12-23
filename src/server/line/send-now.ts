import { tryScheduleAfterResponse } from "../after-response";
import { portalInviteOrigin } from "../portal-invite";
import { isUuid } from "../repair-rules";
import type { Session } from "../types";
import { readLineConfig } from "./config";
import type { HandoffSource } from "./handoff-pushes";
import { liveLineTransportReady } from "./live-transport";

/** Cloudflare cancels work that is still running 30 seconds after the response. A message is only started in the first
 * 8 of them, so that LINE's answer (10 seconds at most) can still be written down. */
export const SEND_NOW_START_WINDOW_MS = 8_000;

/** Null while any switch is off. The link's address comes from the server's own settings, never from a request. */
export function sendNowOrigin(): string | null {
  const env = process.env;
  if (!readLineConfig(env).platformEnabled || !liveLineTransportReady(env)) return null;
  const origin = portalInviteOrigin("");
  return origin.startsWith("https://") ? origin : null;
}

async function send(source: HandoffSource, id: string, deadline: number) {
  try {
    const { runLineSendNow } = await import("./push-runner");
    const outcomes = await runLineSendNow(source, id, deadline);
    for (const outcome of ["unknown", "unavailable", "later"]) {
      if (outcomes.includes(outcome)) console.warn(`line_send_now_${outcome}`);
    }
  } catch {
    console.warn("line_send_now_failed");
  }
}

/**
 * Sends the LINE messages somebody is waiting for right after the save, instead of with the next daily run. Call it
 * only after the save has committed. It never waits, never throws and never changes the person's answer. The message
 * itself was written in the save's own transaction, so whatever isn't sent here is picked up by the daily run.
 * `session` is left out where the vendor's link is the only identity: the company comes from the message.
 */
export function scheduleLineSend(source: HandoffSource, id: string | null | undefined, session?: Session): void {
  try {
    if (!id || !isUuid(id) || !sendNowOrigin()) return;
    if (session && (session.environment !== "live" || session.liveOrgId !== session.orgId)) return;
    const deadline = Date.now() + SEND_NOW_START_WINDOW_MS;
    if (!tryScheduleAfterResponse(() => send(source, id, deadline))) console.warn("line_send_now_not_scheduled");
  } catch {
    console.warn("line_send_now_failed");
  }
}
