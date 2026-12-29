import { svc } from "../../db";
import { logServerError } from "../../errors";
import { groupCleanUp } from "./config";

const sql = (text: string) => () => svc(null, c => c.query(text));
/**
 * Twice a day (03:00 and 09:00 in Taiwan). First, and on their own, the words of drafts that would be a day old before the next
 * run; then expired group links and replay keys, start buttons of owners' groups that nobody pressed within 24 hours (with the group's name), owners' groups that ended long ago, whom LINE has never shown in one, and what is left of unfinished or ended LINE connections of staff.
 * In production only with LINE_GROUP_CLEAN_UP=true. Each is tried twice. Never throws.
 */
export async function purgeHelper(env: Record<string, string | undefined> = process.env,
  steps: readonly (() => Promise<unknown>)[] = [sql("SELECT app.helper_words_expire()"), sql("SELECT app.helper_purge()"), sql("SELECT app.owner_group_purge()"), sql("SELECT app.owner_group_forget()"), sql("SELECT app.staff_line_purge()")]): Promise<void> {
  if (!groupCleanUp(env)) return;
  for (const run of steps) {
    try { await run().catch(run); } catch (error) { logServerError("helper_purge", error); }
  }
}
