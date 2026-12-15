import { readLineConfig, type LineEnv } from "./config";
import { runLineRentPushes, runV3RentPushes, type LineRecipientResolver } from "./rent-pushes";
import { runLineRepairPushes, type RepairTargetResolver } from "./repair-push";
import { runVendorDispatchPushes, type DispatchRecipientResolver } from "./dispatch-push";
import { runHandoffPushes } from "./handoff-pushes";
import { handoffTransaction } from "./handoff-policy";
import { liveLineTransportReady, selectLineTransport } from "./live-transport";
import { createLineRecipientResolver } from "./recipient";
import type { LineTransport } from "./transport";
export { resolveLineRecipient } from "./recipient";
import { reminderClock, type ReminderClock } from "../reminder-foundation";

/** Explicit null resolver for tests. */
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
type SkipReason = "platform_off" | "guard_not_ready" | "allowlist_required" | "flag_off" | "not_in_scope" | "origin_unset" | "budget_exhausted";
type RunnerResult =
  | { runner: RunnerName; skipped: SkipReason }
  | { runner: RunnerName; orgs: number; processed: number; sent: number; noRecipient: number };
export type LinePushRun = {
  claimed: number;
  processed: number;
  sent: number;
  noRecipient: number;
  runners: RunnerResult[];
};

export type LinePushRunOptions = {
  env: LineEnv;
  /** Tests only. Production uses selectLineTransport(env), which is live only behind every switch. */
  transport?: Pick<LineTransport, "push">;
  /** Tests only. Production uses the B-137 option A resolver (createLineRecipientResolver). */
  resolver?: LineRecipientResolver;
  now?: ReminderClock;
  /** Origin for B-039 legacy vendor job links. https only; otherwise the dispatch lane is skipped. */
  origin?: string;
  limits?: { maxClaimsPerRunner?: number; wallClockMs?: number };
};

/** Lanes and their existing per-org SQL gates (app.b037_enabled, app.b038_repair_enabled,
 * app.b039_dispatch_push_enabled). Each already requires line_platform, line_push and notification_delivery_v2
 * (app.b033_push_enabled) plus the lane flag (line_rent_push / line_repair_push / line_dispatch_push), its
 * allowlist and B-120's legacy scope. */
type Lane = "legacyRent" | "repair" | "dispatch";

/** Orgs on the line_push allowlist, with each lane's gate evaluated by its own SQL function. */
async function enabledOrgs(env: LineEnv): Promise<Record<Lane, string[]>> {
  const rows = await handoffTransaction(env)(null, async c => (await c.query<{ org_id: string } & Record<Lane, boolean | null>>(
    `SELECT o.id::text AS org_id, app.b037_enabled(o.id) AS "legacyRent", app.b038_repair_enabled(o.id) AS repair,
       app.b039_dispatch_push_enabled(o.id) AS dispatch
     FROM public.organizations o JOIN public.platform_settings f ON f.key='line_push'
     WHERE o.environment='live' AND (f.value->'enabled'='true'::jsonb) IS TRUE
       AND (jsonb_typeof(f.value->'allowed_org_ids')='array') IS TRUE
       AND (f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) IS TRUE
     ORDER BY o.id`)).rows);
  const pick = (lane: Lane) => rows.filter(row => row[lane] === true).map(row => row.org_id);
  return { legacyRent: pick("legacyRent"), repair: pick("repair"), dispatch: pick("dispatch") };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Required recipient allowlist (CoS 12/15): platform_settings `line_push` `allowed_contact_ids` must be a
 * non-empty array of contact UUIDs. Unset, empty or malformed (any non-UUID element) returns null, and
 * runLinePushes then refuses the whole run. Read only.
 */
async function contactAllowlist(env: LineEnv): Promise<Set<string> | null> {
  const raw = await handoffTransaction(env)(null, async c => (await c.query<{ ids: unknown }>(
    "SELECT f.value->'allowed_contact_ids' AS ids FROM public.platform_settings f WHERE f.key='line_push'")).rows[0]?.ids);
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every(id => typeof id === "string" && UUID.test(id))) return null;
  return new Set(raw.map(id => (id as string).toLowerCase()));
}

/**
 * Adapts the B-137 resolver to the repair (no link id) and dispatch (no contact id) lane shapes and
 * applies the contact allowlist. A contact that is not listed resolves to "no recipient".
 */
function laneResolvers(env: LineEnv, base: LineRecipientResolver, allowed: Set<string>) {
  async function lookup(orgId: string, sql: string, args: unknown[]) {
    return handoffTransaction(env)(null, async c => (await c.query<{ link_id: string | null; contact_id: string | null }>(
      `SELECT l.link_id::text, l.contact_id::text FROM (${sql}) l`, [orgId, ...args])).rows[0]);
  }
  async function resolve(orgId: string, channelId: string, row: Awaited<ReturnType<typeof lookup>> | undefined) {
    if (!row?.link_id || !row.contact_id || !allowed.has(row.contact_id.toLowerCase())) return null;
    return base({ orgId, channelId, linkId: row.link_id, contactId: row.contact_id });
  }
  const rent: LineRecipientResolver = async input => resolve(input.orgId, input.channelId, await lookup(input.orgId,
    "SELECT a.id AS link_id, a.contact_id FROM public.line_account_links a WHERE a.org_id=$1 AND a.id=$2 AND a.contact_id=$3",
    [input.linkId, input.contactId]));
  const repair: RepairTargetResolver = async input => resolve(input.orgId, input.channelId, await lookup(input.orgId,
    `SELECT a.id AS link_id, a.contact_id FROM public.line_account_links a WHERE a.org_id=$1 AND a.contact_id=$2
       AND a.line_channel_id=$3 AND (a.persona=$4 OR a.persona IS NULL) AND a.status='linked' AND a.unlinked_at IS NULL
     ORDER BY (a.persona IS NULL), a.linked_at DESC, a.id LIMIT 1`, [input.contactId, input.channelId, input.persona]));
  const dispatch: DispatchRecipientResolver = async input => resolve(input.orgId, input.channelId, await lookup(input.orgId,
    "SELECT a.id AS link_id, a.contact_id FROM public.line_account_links a WHERE a.org_id=$1 AND a.id=$2", [input.linkId]));
  return { rent, repair, dispatch };
}

const counted = (statuses: string[], processed = statuses.length) => ({
  processed, sent: statuses.filter(s => s === "sent" || s === "accepted").length,
  noRecipient: statuses.filter(s => s === "no_recipient" || s === "skipped_no_recipient").length,
});

/**
 * B-137 phase 0 runner for B-037 (legacy rent), B-038 (repair progress) and B-039 (vendor dispatch).
 * Gates, in order, before any DB access or HTTP:
 *   1. LINE_PLATFORM_ENABLED, else nothing (zero DB).
 *   2. liveLineTransportReady: LINE_LIVE_TRANSPORT, quota guard and an explicit LINE_PUSH_MONTHLY_LIMIT, else nothing.
 *   3. line_push `allowed_contact_ids` must be a non-empty list of contact UUIDs (read only), else nothing.
 *   4. Per org and lane, the lane's SQL gate (line_push + notification_delivery_v2 + lane flag + allowlists).
 * Each runner rechecks its gates again inside the dispatcher's decision transaction. A recipient that
 * cannot be resolved (or is not on the allowlist) is skipped: no reservation, LINE call or fallback.
 * B-136 v3 rent and B-120 handoff stay out of scope. No cron trigger calls this; see the route.
 */
export async function runLinePushes(options: LinePushRunOptions): Promise<LinePushRun> {
  const { env } = options;
  const names = Object.keys(linePushRunners) as RunnerName[];
  const all = (skipped: SkipReason): LinePushRun => ({ claimed: 0, processed: 0, sent: 0, noRecipient: 0, runners: names.map(runner => ({ runner, skipped })) });
  if (!readLineConfig(env).platformEnabled) return all("platform_off");
  if (!liveLineTransportReady(env)) return all("guard_not_ready");
  const allowed = await contactAllowlist(env);
  if (!allowed) return all("allowlist_required");

  const transport = options.transport ?? selectLineTransport(env);
  const resolvers = laneResolvers(env, options.resolver ?? createLineRecipientResolver(env), allowed);
  const now = reminderClock(options.now ?? (() => new Date()));
  const limit = Math.max(1, Math.min(options.limits?.maxClaimsPerRunner ?? 25, 100));
  const deadline = Date.now() + Math.max(1, Math.min(options.limits?.wallClockMs ?? 20_000, 25_000));
  const origin = options.origin && /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(options.origin) ? options.origin : null;
  const orgs = await enabledOrgs(env);
  const run: LinePushRun = { claimed: 0, processed: 0, sent: 0, noRecipient: 0, runners: [] };

  for (const runner of names) {
    if (runner === "v3Rent" || runner === "handoff") { run.runners.push({ runner, skipped: "not_in_scope" }); continue; }
    const lane = runner as Lane;
    if (orgs[lane].length === 0) { run.runners.push({ runner, skipped: "flag_off" }); continue; }
    if (lane === "dispatch" && !origin) { run.runners.push({ runner, skipped: "origin_unset" }); continue; }
    if (Date.now() >= deadline) { run.runners.push({ runner, skipped: "budget_exhausted" }); continue; }
    const statuses: string[] = [];
    let visited = 0;
    if (lane === "legacyRent") {
      // Global discovery; app.b037_pending/b037_open/b037_claim admit only orgs whose gate is on.
      const result = await linePushRunners.legacyRent(now, transport, resolvers.rent, env, { limit, skipWithoutRecipient: true });
      run.claimed += result.claimed;
      statuses.push(...result.results.map(r => r.outcome));
      visited = orgs.legacyRent.length;
    } else {
      for (const orgId of orgs[lane]) {
        if (Date.now() >= deadline) break;
        visited++;
        if (lane === "repair") {
          const result = await linePushRunners.repair(orgId, { transport, resolveTarget: resolvers.repair, env, limit, skipWithoutRecipient: true });
          statuses.push(...result.results.map(r => r.status));
        } else {
          const result = await linePushRunners.dispatch(orgId, { transport, origin: origin!, resolveRecipient: resolvers.dispatch, env, limit, skipWithoutRecipient: true });
          statuses.push(...result.map(r => r.status));
        }
      }
    }
    const summary = counted(statuses);
    run.processed += summary.processed; run.sent += summary.sent; run.noRecipient += summary.noRecipient;
    run.runners.push({ runner, orgs: visited, ...summary });
  }
  return run;
}
