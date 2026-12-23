import type { LineEnv } from "./line/config";

/** Whether this org/environment has an enabled production fallback Email sender. */
export function realEmailLaneEnabled(orgId: string, env: LineEnv): boolean {
  // The one real connection (rent-reminder-mail.ts) carries the two rent reminders only. An Email that replaces a LINE
  // message still has no sender, so this stays false. When one exists, read its org/environment setting here so callers
  // pick it up automatically; do not introduce a parallel flag.
  void orgId;
  void env;
  return false;
}
