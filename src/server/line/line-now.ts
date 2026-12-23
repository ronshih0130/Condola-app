import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { enrichHandoffContext } from "../b129-handoff-context";
import { portalInviteOrigin } from "../portal-invite";
import { lineSwitchOn } from "../tx-settings";
import { vendorJobUrl } from "../vendor-repair";
import { hashVendorToken } from "../vendor-repair-rules";
import { readLineConfig, type LineEnv } from "./config";
import { isFirstReleaseLineEvent } from "./first-release-events";
import { handoffContent, handoffLiffUrl, handoffLineText, type HandoffContext } from "./handoff-pushes";
import { handoffTransaction } from "./handoff-policy";
import { linePushEntryOn, type LiffMode } from "./liff-url";
import { createLiveLineTransport, liveLineTransportReady } from "./live-transport";
import { LINE_TRANSPORT_TIMEOUT_MS } from "./quota";
import { createLineRecipientResolver } from "./recipient";
import type { LineRecipientResolver } from "./rent-pushes";
import { openRequest, sealRequest } from "./sealed-request";
import { resolveLineAccessToken } from "./secrets";
import type { LineAnswer, LineTransport, PushRequest } from "./transport";
import { vendorScopeOn } from "./vendor-scope";

/**
 * PLT-55: the LINE messages somebody is waiting for. The save starts them (send-now.ts), a run every 15 minutes asks again
 * and writes the ends down, the daily run does the same work once more. All rules stand in the database (app.line_now_*):
 * when a message is over, whether it may go out, which place it takes, and what LINE's answer means. This file makes the
 * text, asks LINE and hands the answer back. No database transaction is open while LINE is asked.
 */
export type LineNowSource = "payment" | "vendor_job" | "visit";
export type LineNowDeps = {
  env?: LineEnv;
  /** Tests only. Production asks LINE through the live transport, which checks every switch again itself. */
  transport?: Pick<LineTransport, "push" | "ask">;
  resolver?: LineRecipientResolver;
  /** Epoch milliseconds: no message is started from then on. */
  deadline?: number;
  timeoutMs?: number;
};
/** What became of one message in this run. */
type Result = "accepted" | "refused" | "unclear" | "limited" | "no_place" | "held" | "ended" | "later" | "error";
type Outcome = { claimId: string; result: Result; asked: boolean; reason?: string; channelId?: string };

const ORIGIN = /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/;
/** The run: at most 200 ends, 25 requests, 3 requests in a row without an answer, 3 account-wide "too many" in a row. */
export const LINE_NOW_LIMITS = { close: 200, requests: 25, silent: 3, account: 3, wallClockMs: 60_000 } as const;

/** The link's address comes from the server's own settings, never from a request. */
export function lineNowOrigin(): string | null {
  const origin = portalInviteOrigin("");
  return ORIGIN.test(origin) ? origin : null;
}
/** Why the app can't send now: a switch of ours is off, or a setting is missing or can't be read. */
export function lineNowHold(env: LineEnv): "switch" | "settings" | null {
  if (!lineSwitchOn(env)) return "switch";
  return liveLineTransportReady(env) && lineNowOrigin() ? null : "settings";
}

type Prepared = { state: string; org_id: string; recipient_id: string; kind: string; persona: "tenant" | "owner" | "vendor";
  contact_id: string; link_id: string | null; channel_id: string | null; sealed: string | null };
type Ready = { row: Prepared & { link_id: string; channel_id: string }; text?: string; entry?: { liffId: string; mode: LiffMode }; path?: string };

/** The message as it would go out now, or why it doesn't. */
async function prepare(c: Client, claimId: string, envV2: boolean, origin: string): Promise<Ready | Outcome> {
  const stop = (result: Result, reason?: string): Outcome => ({ claimId, result, asked: false, ...(reason ? { reason } : {}) });
  const row = (await c.query<Prepared>("SELECT * FROM app.line_now_prepare($1,$2)", [claimId, envV2])).rows[0];
  if (!row || row.state === "ended") return stop("ended");
  if (row.state === "held") return stop("held");
  if (row.state !== "first" && row.state !== "again") return stop("later");
  if (!row.link_id || !row.channel_id || !isFirstReleaseLineEvent(row.kind, row.persona)) return stop("held", "settings");
  const target = { ...row, link_id: row.link_id, channel_id: row.channel_id };
  if (row.state === "again") return { row: target };
  const context = (await c.query<{ context: HandoffContext | null }>(
    "SELECT app.b120_context($1,$2,$3) AS context", [row.org_id, row.recipient_id, envV2])).rows[0]?.context;
  const ctx = context && context.claimId === claimId && context.kind === row.kind && context.persona === row.persona ? await enrichHandoffContext(c, row.org_id, context, envV2) : null;
  const content = ctx && handoffContent(ctx);
  if (!ctx || !content) {
    // No adopted sentence fits, for example a payment over several months. The database writes that end down.
    await c.query("SELECT app.b120_withhold($1,$2,$3)", [row.org_id, row.recipient_id, envV2]);
    return stop("ended");
  }
  if (!ctx.liffId || ctx.linkId !== row.link_id || ctx.channelId !== row.channel_id) return stop("held", "settings");
  const mode = ctx.liffMode ?? "legacy";
  const url = row.persona === "vendor" && mode !== "unified" ? vendorJobUrl(origin, content.path.slice(3))
    : handoffLiffUrl(ctx.liffId, row.org_id, content.path, row.persona, mode);
  return { row: target, text: handoffLineText(content.text, ctx.locale, url), entry: { liffId: ctx.liffId, mode }, path: content.path };
}

async function ask(transport: Pick<LineTransport, "push" | "ask">, request: PushRequest, timeoutMs: number): Promise<LineAnswer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = async (): Promise<LineAnswer> => {
    if (transport.ask) return transport.ask(request);
    const { status } = await transport.push(request);
    return status === "accepted" || status === "duplicateAccepted" ? "accepted" : status === "failed" ? "refused" : "unclear";
  };
  try {
    return await Promise.race([answer(), new Promise<LineAnswer>(resolve => { timer = setTimeout(() => resolve("unclear"), timeoutMs); })]);
  } catch { return "unclear"; }
  finally { if (timer) clearTimeout(timer); }
}

async function hold(env: LineEnv, claimIds: string[], reason: string) {
  if (claimIds.length > 0) await handoffTransaction(env)(null, c => c.query("SELECT app.line_now_hold($1::uuid[],$2)", [claimIds, reason]));
}

/** One message: look, make the text, take a place, ask LINE, write the answer down. Never throws. */
async function sendOne(claimId: string, deps: LineNowDeps, origin: string): Promise<Outcome> {
  const env = deps.env ?? process.env, transaction = handoffTransaction(env), envV2 = env.BRAND_V2 === "true";
  const late = () => deps.deadline !== undefined && Date.now() >= deps.deadline;
  const done = (result: Result, more: Partial<Outcome> = {}): Outcome => ({ claimId, result, asked: false, ...more });
  let asked = false, channelId: string | undefined;
  try {
    const ready = await transaction(null, c => prepare(c, claimId, envV2, origin));
    if ("result" in ready) {
      if (ready.reason) await hold(env, [claimId], ready.reason);
      return ready;
    }
    const { row } = ready;
    channelId = row.channel_id;
    let request: { to: string; text: string } | null, sealed: string | null = null;
    if (row.state === "again") {
      request = await openRequest(claimId, row.sealed ?? "", env);
      if (!request) {
        // What was sent can't be read any more, so it can't be asked again: LINE may have it.
        await transaction(null, c => c.query("SELECT app.line_now_unreadable($1)", [claimId]));
        return done("ended", { channelId });
      }
    } else {
      const target = await (deps.resolver ?? createLineRecipientResolver(env))({ orgId: row.org_id, channelId: row.channel_id,
        linkId: row.link_id, contactId: row.contact_id }).catch(() => null);
      request = target?.to && ready.text ? { to: target.to, text: ready.text } : null;
      sealed = request && await sealRequest(claimId, request, env);
      if (!request || !sealed) { await hold(env, [claimId], "settings"); return done("held", { channelId }); }
    }
    if (late()) return done("later", { channelId });
    const token = randomUUID(), limit = readLineConfig(env).monthlyLimit;
    const state = await transaction(null, async c => {
      if (ready.entry) {
        // PLT-34-AC4: never send a link that was built for another page setup. The next run builds it again.
        const now = await linePushEntryOn(c, row.org_id, row.persona, row.channel_id, ready.entry.liffId);
        if (now.mode !== ready.entry.mode || now.liffId !== ready.entry.liffId) return "later";
        if (row.persona === "vendor") await vendorScopeOn(c, hashVendorToken(ready.path!.slice(3)), row.org_id, true);
      }
      return (await c.query<{ state: string }>("SELECT app.line_now_start($1,$2,$3,$4,$5,$6) AS state",
        [claimId, token, limit, envV2, row.link_id, sealed])).rows[0].state;
    });
    if (state === "month_limit" || state === "day_limit" || state === "budget") return done("no_place", { reason: state, channelId });
    if (state !== "go") return done(state === "ended" || state === "held" ? state : "later", { channelId });
    asked = true;
    const transport = deps.transport ?? createLiveLineTransport({ env, fetchImpl: globalThis.fetch.bind(globalThis),
      resolveAccessToken: id => resolveLineAccessToken(id, { env }) });
    const answer = await ask(transport, { channelId: row.channel_id, to: request.to, messages: [{ type: "text", text: request.text }],
      headers: { "X-Line-Retry-Key": claimId } }, Math.min(deps.timeoutMs ?? LINE_TRANSPORT_TIMEOUT_MS, LINE_TRANSPORT_TIMEOUT_MS));
    await transaction(null, c => c.query("SELECT app.line_now_answer($1,$2,$3)", [claimId, token, answer]));
    const result: Result = answer === "accepted" || answer === "refused" || answer === "unclear" ? answer
      : answer === "switch" || answer === "settings" ? "held" : "limited";
    return done(result, { asked: result !== "held", reason: answer, channelId });
  } catch {
    // Never the error itself: it can hold a name or an address. The next run goes on from what the database has.
    console.error("line_now_skip");
    return done("error", { asked, channelId });
  }
}

/** Right after a save, for that one thing only. What isn't started before the deadline waits for the next run. */
export async function runLineNowFor(source: LineNowSource, id: string, deps: LineNowDeps & { deadline: number }): Promise<Result[]> {
  const env = deps.env ?? process.env, reason = lineNowHold(env);
  if (reason === "switch" || Date.now() >= deps.deadline) return [];
  const claims = await handoffTransaction(env)(null, async c =>
    (await c.query<{ claim_id: string }>("SELECT claim_id::text FROM app.line_now_of($1,$2)", [source, id])).rows.map(row => row.claim_id));
  if (reason) { await hold(env, claims, reason); return claims.map(() => "held"); }
  const results: Result[] = [];
  for (const claimId of claims) {
    results.push(Date.now() >= deps.deadline ? "later" : (await sendOne(claimId, deps, lineNowOrigin()!)).result);
  }
  return results;
}

type Next = { claim_id: string; org_id: string; contact_id: string; channel_id: string | null; needs_place: boolean };
export type LineNowRun = { due: boolean; closed: number; asked: number; outcomes: Record<string, number> };

/** The run every 15 minutes, and once a day with the other LINE lanes. Closing needs no switch and never sends. */
export async function runLineNow(deps: LineNowDeps = {}): Promise<LineNowRun> {
  const env = deps.env ?? process.env, transaction = handoffTransaction(env);
  const run: LineNowRun = { due: false, closed: 0, asked: 0, outcomes: {} };
  run.due = await transaction(null, async c => (await c.query<{ due: boolean }>("SELECT app.line_now_due() AS due")).rows[0].due);
  if (!run.due) return run;
  const reason = lineNowHold(env);
  run.closed = await transaction(null, async c =>
    (await c.query<{ n: number }>("SELECT app.line_now_close($1,$2) AS n", [LINE_NOW_LIMITS.close, reason])).rows[0].n);
  if (reason) return run;
  const rows = await transaction(null, async c => (await c.query<Next>(
    "SELECT claim_id::text,org_id::text,contact_id::text,channel_id::text,needs_place FROM app.line_now_next($1)", [LINE_NOW_LIMITS.close])).rows);
  const deadline = Math.min(deps.deadline ?? Infinity, Date.now() + LINE_NOW_LIMITS.wallClockMs), origin = lineNowOrigin()!;
  const noPlace = new Map<string, string>(), leftAccounts = new Map<string, string>(), accountLimits = new Map<string, number>(), people = new Set<string>();
  const heldBack = new Map<string, string[]>();
  const note = (claimId: string, why: string) => { heldBack.set(why, [...heldBack.get(why) ?? [], claimId]); };
  let silent = 0;
  for (const row of rows) {
    if (run.asked >= LINE_NOW_LIMITS.requests || silent >= LINE_NOW_LIMITS.silent || Date.now() >= deadline) break;
    const account = row.channel_id ?? "", person = `${row.org_id}:${row.contact_id}`;
    // The month's and the day's limit are the account's, the budget is the company's.
    const full = row.needs_place ? noPlace.get(account) ?? noPlace.get(`${row.org_id}:${account}`) : undefined;
    const why = full ?? leftAccounts.get(account) ?? (people.has(person) ? "line_person" : undefined);
    if (why) { note(row.claim_id, why); continue; }
    const outcome = await sendOne(row.claim_id, { ...deps, deadline }, origin);
    run.outcomes[outcome.result] = (run.outcomes[outcome.result] ?? 0) + 1;
    if (outcome.result === "no_place") noPlace.set(outcome.reason === "budget" ? `${row.org_id}:${account}` : account, outcome.reason!);
    if (!outcome.asked) continue;
    run.asked++;
    silent = outcome.result === "unclear" || outcome.result === "error" ? silent + 1 : 0;
    if (outcome.reason === "line_person") people.add(person);
    else if (outcome.reason === "line_month" || outcome.reason === "line_rate") {
      const times = (accountLimits.get(account) ?? 0) + 1;
      accountLimits.set(account, times);
      if (times >= LINE_NOW_LIMITS.account) leftAccounts.set(account, outcome.reason);
    } else accountLimits.set(account, 0);
  }
  for (const [why, claimIds] of heldBack) await hold(env, claimIds, why);
  return run;
}
