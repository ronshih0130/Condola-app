import { keepsLineAddresses, type LineEnv } from "../config";

export const HELPER_WINDOW_MAX_MS = 31 * 24 * 60 * 60 * 1000;
/** The notice that an outside AI service handles the group's messages (Ron 2026-12-22: told, not asked). New meaning = new version, and every group is told again before anything is read. */
export const HELPER_NOTICE_VERSION = "helper-ai-notice-1";
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * The group helper test: the end of its window, or null when it must not run. Staging only (exact name, never by
 * default), and only until HELPER_GROUP_TEST_UNTIL, which must be an ISO time with a zone, in the future and at most
 * 31 days ahead. The company flag `helper_group_test` is checked in the database, for each event.
 */
export function helperWindow(env: LineEnv, now: Date): Date | null {
  if (env.CONDOLA_ENV !== "staging") return null;
  const raw = env.HELPER_GROUP_TEST_UNTIL;
  if (!raw || !ISO_WITH_ZONE.test(raw)) return null;
  const until = Date.parse(raw);
  if (!Number.isFinite(until) || until <= now.getTime() || until > now.getTime() + HELPER_WINDOW_MAX_MS) return null;
  return new Date(until);
}

/** Does the clean-up of what groups leave behind run here? Always on staging. In production only with the Worker setting LINE_GROUP_CLEAN_UP=true, which goes on before the first group there and stays on after the last. */
export const groupCleanUp = (env: LineEnv): boolean => env.CONDOLA_ENV === "staging" || (env.CONDOLA_ENV === "production" && env.LINE_GROUP_CLEAN_UP === "true");
/** Both settings were on and only one still is: LINE tells once who joined and who left, so that is still written down. */
export const groupsEnding = (env: LineEnv): boolean => groupCleanUp(env) || (env.CONDOLA_ENV === "production" && env.OWNER_GROUP_LIVE === "true");
/** Groups of owners in production: the Worker setting OWNER_GROUP_LIVE=true, and never without the clean-up, or the periods the policy names wouldn't be true, nor without the key for LINE addresses, which asking LINE who is in a group needs. Off by default. Which company may start one is
 * decided in the database for each event (app.owner_group_on), and that is the quick way to turn it off. Groups of tenants stay on staging. */
export const ownerGroupsLive = (env: LineEnv): boolean => env.CONDOLA_ENV === "production" && env.OWNER_GROUP_LIVE === "true" && groupCleanUp(env) && keepsLineAddresses(env);
