import type { LineEnv } from "./line/config";

/** Whether this org/environment has an enabled production fallback Email sender. */
export function realEmailLaneEnabled(orgId: string, env: LineEnv): boolean {
  // No production adapter/config registry exists for notification-delivery.ts's
  // runDeliveryAttempts yet (only injected adapters, including capture). When the
  // production lane is wired, read its actual org/environment adapter registry
  // here so callers pick it up automatically; do not introduce a parallel flag.
  void orgId;
  void env;
  return false;
}
