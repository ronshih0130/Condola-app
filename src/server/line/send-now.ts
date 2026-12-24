import { tryScheduleAfterResponse } from "../after-response";
import { isUuid } from "../repair-rules";
import { lineSwitchOn } from "../tx-settings";
import type { Session } from "../types";
import type { LineNowSource } from "./line-now";

/** Cloudflare cancels work that is still running 30 seconds after the response. A message is only started in the first
 * 8 of them, so that LINE's answer (10 seconds at most) can still be written down. */
export const SEND_NOW_START_WINDOW_MS = 8_000;

async function send(source: LineNowSource, id: string, deadline: number) {
  try {
    const { runLineNowFor } = await import("./line-now");
    const results = await runLineNowFor(source, id, { deadline });
    for (const result of ["unclear", "held", "no_place", "limited", "error"] as const) {
      if (results.includes(result)) console.warn(`line_send_now_${result}`);
    }
  } catch {
    console.warn("line_send_now_failed");
  }
}

/**
 * Sends the LINE messages somebody is waiting for right after the save, instead of with the next run. Call it only after
 * the save has committed. It never waits, never throws and never changes the person's answer. The message itself was
 * written in the save's own transaction, so whatever isn't sent here is picked up by the run every 15 minutes.
 * With our switch off nothing starts. With the switch on and a setting missing, only the note that the message is held
 * back is written, so that staff read it at once.
 * `session` is left out where the vendor's link is the only identity: the company comes from the message.
 */
export function scheduleLineSend(source: LineNowSource, id: string | null | undefined, session?: Session): void {
  try {
    if (!id || !isUuid(id) || !lineSwitchOn()) return;
    if (session && (session.environment !== "live" || session.liveOrgId !== session.orgId)) return;
    const deadline = Date.now() + SEND_NOW_START_WINDOW_MS;
    if (!tryScheduleAfterResponse(() => send(source, id, deadline))) console.warn("line_send_now_not_scheduled");
  } catch {
    console.warn("line_send_now_failed");
  }
}
