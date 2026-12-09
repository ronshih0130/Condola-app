import { readLineConfig, type LineEnv } from "./config";
import { runLineRentPushes, runV3RentPushes, type LineRecipientResolver } from "./rent-pushes";
import { runLineRepairPushes } from "./repair-push";
import { runVendorDispatchPushes } from "./dispatch-push";
import { runHandoffPushes } from "./handoff-pushes";
import type { LineTransport } from "./transport";
export { resolveLineRecipient } from "./recipient";
import type { ReminderClock } from "../reminder-foundation";

/** Explicit null resolver for phase-0 regression tests. */
export const noRecipientResolver: LineRecipientResolver = async () => null;

// Fixed order; explicit references also allow no-call assertions against every lane.
export const linePushRunners = {
  legacyRent: runLineRentPushes,
  v3Rent: runV3RentPushes,
  repair: runLineRepairPushes,
  dispatch: runVendorDispatchPushes,
  handoff: runHandoffPushes,
};

type RunnerName = keyof typeof linePushRunners;
type RunnerResult = { runner: RunnerName; skipped: "platform_off" | "activation_pending" };
export type LinePushRun = {
  claimed: number;
  processed: number;
  runners: RunnerResult[];
};

export type LinePushRunOptions = {
  env: LineEnv;
  transport?: Pick<LineTransport, "push">;
  resolver?: LineRecipientResolver;
  now?: ReminderClock;
  limits?: { maxClaimsPerRunner?: number; wallClockMs?: number };
};

/**
 * B-137 P0 is build-only. All five existing runners can terminally consume a
 * missing recipient (including independent v3 rent), or enqueue Email. Skip
 * BEFORE discovery/claims, including per-org discovery and expiry. Phase 0
 * therefore has a hard budget of zero DB claims and no asynchronous work.
 * Neither test injection nor any env switch may enable dispatch in this slice.
 * Ron option A resolves recipients separately. Each lane still requires
 * separate activation approval, transport selection, and a bounded run budget.
 */
export async function runLinePushes({ env }: LinePushRunOptions): Promise<LinePushRun> {
  const skipped = readLineConfig(env).platformEnabled ? "activation_pending" : "platform_off";
  return {
    claimed: 0,
    processed: 0,
    runners: (Object.keys(linePushRunners) as RunnerName[]).map(runner => ({ runner, skipped })),
  };
}
