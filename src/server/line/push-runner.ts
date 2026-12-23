import { readLineConfig, type LineEnv } from "./config";
import { runLineRentPushes, runV3RentPushes, type LineRecipientResolver } from "./rent-pushes";
import { runLineRepairPushes, type RepairTargetResolver } from "./repair-push";
import { runVendorDispatchPushes, type DispatchRecipientResolver } from "./dispatch-push";
import { P01_HANDOFF_KINDS, runHandoffPushes, runHandoffsNow, type HandoffSource } from "./handoff-pushes";
import { handoffTransaction } from "./handoff-policy";
import { bindFirstReleaseLinePolicy } from "./first-release-events";
import { liveLineTransportReady, selectLineTransport } from "./live-transport";
import { createLineRecipientResolver } from "./recipient";
import type { LineTransport } from "./transport";
export { resolveLineRecipient } from "./recipient";
import { reminderClock, type ReminderClock } from "../reminder-foundation";
import { portalInviteOrigin } from "../portal-invite";
import { runOwnerPaymentReminderPushes } from "./owner-payment-reminder-pushes";
import { ownerReportKickOrigin } from "./owner-report-kick";
import { sendNowOrigin } from "./send-now";
import { svc } from "../db";

/** Explicit null resolver for tests. */
export const noRecipientResolver: LineRecipientResolver = async () => null;

// Fixed order; explicit references also allow no-call assertions against every lane.
export const linePushRunners = {
  legacyRent: runLineRentPushes,
  v3Rent: runV3RentPushes,
  repair: runLineRepairPushes,
  dispatch: runVendorDispatchPushes,
  handoff: runHandoffPushes,
  ownerPaymentReminder: runOwnerPaymentReminderPushes,
};

type RunnerName = keyof typeof linePushRunners;
type SkipReason = "platform_off" | "guard_not_ready" | "allowlist_required" | "flag_off" | "origin_unset" | "budget_exhausted" | "lane_error";
type RunnerResult =
  | { runner: RunnerName; skipped: SkipReason }
  | { runner: RunnerName; orgs: number; processed: number; sent: number; noRecipient: number; outcomes: Record<string, number> };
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
  transport?: Pick<LineTransport, "push" | "preparePush">;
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
 * allowlist and B-120's legacy scope. The P0.1 lanes (v3Rent, handoff) use granted 3.0 reads; see enabledOrgs. */
type Lane = RunnerName;
type OtherLane = Exclude<Lane, "ownerPaymentReminder">;

/** Orgs on the line_push allowlist, with OPR's due lookup deferred to its lane. */
async function enabledOrgs(env: LineEnv, instant: Date): Promise<Record<Lane, string[]>> {
  const rows = await handoffTransaction(env)(null, async c => {
    await bindFirstReleaseLinePolicy(c);
    return (await c.query<{ org_id: string } & Record<OtherLane, boolean | null>>(
    `SELECT o.id::text AS org_id, app.b037_enabled(o.id) AS "legacyRent", app.b038_repair_enabled(o.id) AS repair,
       app.b039_dispatch_push_enabled(o.id) AS dispatch,
       -- B-137 P0.1 (3.0 rent, B-136): the gate helpers are not granted to service_role (no migration
       -- allowed), so use the granted read b136_pending_line, which applies the same gate as
       -- b136_claim_line (v3 + line_push + notification_delivery_v2 + line_rent_push + tenant portal).
       -- "flag_off" for this lane therefore also covers "nothing admitted".
       EXISTS(SELECT 1 FROM app.b136_pending_line(o.id,$1::timestamptz,1)) AS "v3Rent",
       -- P0.1 discovery must be read-only. The legacy pending function also updates opted-out deliveries.
       (app.b033_push_enabled(o.id) IS TRUE AND EXISTS(SELECT 1 FROM app.f14_b120_pending(o.id,$2::boolean,1))) AS handoff
     FROM public.organizations o JOIN public.platform_settings f ON f.key='line_push'
     WHERE o.environment='live' AND (f.value->'enabled'='true'::jsonb) IS TRUE
       AND (jsonb_typeof(f.value->'allowed_org_ids')='array') IS TRUE
       AND (f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) IS TRUE
     ORDER BY o.id`, [instant.toISOString(), env.BRAND_V2 === "true"])).rows;
  });
  const pick = (lane: OtherLane) => rows.filter(row => row[lane] === true).map(row => row.org_id);
  return { legacyRent: pick("legacyRent"), v3Rent: pick("v3Rent"), repair: pick("repair"),
    dispatch: pick("dispatch"), handoff: pick("handoff"), ownerPaymentReminder: rows.map(row => row.org_id) };
}

/** Isolate OPR discovery from the shared discovery transaction and run it
 * after the other lanes. The due gateway also admits expired/closed holds. */
async function ownerReminderDueOrgs(env: LineEnv, orgIds: string[]): Promise<string[]> {
  return svc(null, async c => {
    await c.query("SELECT set_config('app.b120_env_v2',$1,true)", [String(env.BRAND_V2 === "true")]);
    return (await c.query<{ org_id: string }>(
      `SELECT org_id::text AS org_id FROM unnest($1::uuid[]) AS allowed(org_id)
       WHERE EXISTS(SELECT 1 FROM app.owner_payment_reminder_line_due(org_id,1)) ORDER BY org_id`, [orgIds])).rows.map(row => row.org_id);
  }, { errorLog: "caller" });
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

/** OPR-AC1_REPORT_TIME: no discovery, reconciliation or shared lanes. */
export async function runOwnerReportKick(orgId: string, reportId: string, deadline: number) {
  const env = process.env;
  const origin = ownerReportKickOrigin();
  if (!origin || !UUID.test(orgId) || !UUID.test(reportId) || !Number.isFinite(deadline) || Date.now() >= deadline) return;
  const allowed = await contactAllowlist(env);
  if (!allowed || Date.now() >= deadline || !liveLineTransportReady(env)) return;
  const resolver = createLineRecipientResolver(env);
  const result = await linePushRunners.ownerPaymentReminder(orgId, {
    env, origin, reportId, deadline, transport: selectLineTransport(env),
    resolveRecipient: laneResolvers(env, resolver, allowed).rent,
  });
  return result.results[0];
}

/** The waiting messages of one saved thing (send-now.ts). The same gates as runLinePushes, but no discovery: the SQL
 * gate checks the company of that one thing. */
export async function runLineSendNow(source: HandoffSource, id: string, deadline: number): Promise<string[]> {
  const env = process.env;
  const origin = sendNowOrigin();
  if (!origin || !UUID.test(id) || !Number.isFinite(deadline) || Date.now() >= deadline) return [];
  const allowed = await contactAllowlist(env);
  if (!allowed || Date.now() >= deadline || !liveLineTransportReady(env)) return [];
  const results = await runHandoffsNow(source, id, {
    env, origin, deadline, transport: selectLineTransport(env),
    resolveRecipient: laneResolvers(env, createLineRecipientResolver(env), allowed).rent,
  });
  return results.map(result => result.status);
}

const counted = (statuses: string[], processed = statuses.length) => ({
  processed, sent: statuses.filter(s => s === "sent" || s === "accepted").length,
  noRecipient: statuses.filter(s => s === "no_recipient" || s === "skipped_no_recipient").length,
  /** Per-status counts, so e.g. B-038's skipped_no_recipient stays distinguishable from no_recipient. */
  outcomes: statuses.reduce<Record<string, number>>((all, s) => ({ ...all, [s]: (all[s] ?? 0) + 1 }), {}),
});

/**
 * B-137 phase 0 runner for B-037 (legacy rent), B-136 (3.0 rent, P0.1), B-038 (repair progress), B-039 (vendor
 * dispatch), B-120 payment and repair handoffs (P0.1) and owner payment reminders (OPR).
 * The daily reminder cron calls this through the protected LINE push route.
 * Gates in order (the first two precede any DB access or HTTP):
 *   1. LINE_PLATFORM_ENABLED, else nothing (zero DB).
 *   2. liveLineTransportReady: B137_LINE_PUSH_ENABLED, LINE_LIVE_TRANSPORT, quota guard and an explicit LINE_PUSH_MONTHLY_LIMIT, else nothing.
 *   3. line_push `allowed_contact_ids` must be a non-empty list of contact UUIDs (read only), else nothing.
 *   4. Per org and lane, the lane's SQL gate (line_push + notification_delivery_v2 + lane flag + allowlists).
 * Each runner rechecks its gates in its reservation transaction. A recipient that
 * cannot be resolved (or is not on the allowlist) is skipped: no reservation, LINE call or fallback.
 * OPR runs last, using the 3A private schedule, B-137 resolver, O-PAY admission
 * and shared B-033 quota counters. F14 still governs its LINE events.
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
  const ownerPaymentOrigin = portalInviteOrigin(options.origin ?? "");
  const orgs = await enabledOrgs(env, now());
  const run: LinePushRun = { claimed: 0, processed: 0, sent: 0, noRecipient: 0, runners: [] };

  for (const runner of names) {
    const lane = runner as Lane;
    let laneOrgs = orgs[lane];
    if (lane === "ownerPaymentReminder" && laneOrgs.length > 0) {
      if (Date.now() >= deadline) { run.runners.push({ runner, skipped: "budget_exhausted" }); continue; }
      try { laneOrgs = await ownerReminderDueOrgs(env, laneOrgs); }
      catch {
        console.warn("owner_payment_reminder_due_query_failed");
        run.runners.push({ runner, skipped: "lane_error" });
        continue;
      }
    }
    if (laneOrgs.length === 0) { run.runners.push({ runner, skipped: "flag_off" }); continue; }
    if ((lane === "dispatch" && !origin) || (lane === "ownerPaymentReminder" && !ownerPaymentOrigin.startsWith("https://"))) {
      run.runners.push({ runner, skipped: "origin_unset" }); continue;
    }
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
      for (const orgId of laneOrgs) {
        if (Date.now() >= deadline) break;
        visited++;
        if (lane === "ownerPaymentReminder") {
          try {
            const result = await linePushRunners.ownerPaymentReminder(orgId, { env, transport,
              resolveRecipient: resolvers.rent, origin: ownerPaymentOrigin, limit, deadline });
            run.claimed += result.claimed;
            statuses.push(...result.results);
          } catch {
            console.warn("owner_payment_reminder_runner_failed");
            statuses.push("error");
          }
        } else if (lane === "handoff") {
          // B-137 P0.1: B-120 payment and approved repair handoffs, LINE only: no expiry run.
          const result = await linePushRunners.handoff(orgId, { transport, resolveRecipient: resolvers.rent, env, limit, origin: origin ?? undefined, lineOnlyKinds: P01_HANDOFF_KINDS });
          statuses.push(...result.filter(r => r.status !== "not_in_scope").map(r => r.status));
        } else if (lane === "v3Rent") {
          // B-137 P0.1: 3.0 rent (B-136). No Email fallback exists on this lane; no recipient leaves the claim open.
          const result = await linePushRunners.v3Rent(orgId, now, transport, resolvers.rent, env, { limit, skipWithoutRecipient: true });
          statuses.push(...result.map(r => r.outcome));
        } else if (lane === "repair") {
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
