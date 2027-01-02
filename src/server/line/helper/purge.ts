import { svc } from "../../db";
import { logServerError } from "../../errors";
import { groupCleanUp } from "./config";

/** How the AI money for owners' groups stands in the month it is in Taiwan. */
export type AiMonth = { month: string; share: number; full: boolean };
/** THE LINES for the daily look at the logs, each with the month and the share: from half of this month's AI money for owners' groups on, from four fifths, and when it is used up and the helper sends only its buttons until the next month. Twice a day. Nothing else is in them. */
export async function aiMonth(ask: () => Promise<AiMonth> = () => svc(null, async c => (await c.query<{ now: AiMonth }>("SELECT app.helper_ai_owners_month() AS now")).rows[0].now), log: (line: string) => void = line => { console.warn("helper_ai", line); }): Promise<void> {
  const { month, share, full } = await ask();
  if (full) log(`owner_group_limit_reached ${month} ${share}% buttons_only`);
  else if (share >= 50) log(`owner_group_month_${share >= 80 ? "four_fifths" : "half"} ${month} ${share}%`);
}
const sql = (text: string) => () => svc(null, c => c.query(text));
/**
 * Twice a day (03:00 and 09:00 in Taiwan). First, and on their own, the words of drafts that would be a day old before the next
 * run; then expired group links and replay keys, start buttons of owners' groups that nobody pressed within 24 hours (with the group's name), owners' groups that ended long ago, whom LINE has never shown in one, and what is left of unfinished or ended LINE connections of staff. Last, how much of the month's AI money is gone.
 * In production only with LINE_GROUP_CLEAN_UP=true. Each is tried twice. Never throws.
 */
export async function purgeHelper(env: Record<string, string | undefined> = process.env,
  steps: readonly (() => Promise<unknown>)[] = [sql("SELECT app.helper_words_expire()"), sql("SELECT app.helper_purge()"), sql("SELECT app.owner_group_purge()"), sql("SELECT app.owner_group_forget()"), sql("SELECT app.staff_line_purge()"), () => aiMonth()]): Promise<void> {
  if (!groupCleanUp(env)) return;
  for (const run of steps) {
    try { await run().catch(run); } catch (error) { logServerError("helper_purge", error); }
  }
}
