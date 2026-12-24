import { buildLiffUrl, linePushEntryOn, type LiffMode } from "./liff-url";
import { realEmailLaneEnabled } from "../real-email-lane";
import { handoffTransaction, legacyLineAllowed } from "./handoff-policy";
import { svc } from "../db";
import { lineRentPushStatusLabel, linePaymentPushText, type RentPushKind } from "@/i18n/line-rent-push";
import { b120OpenCopy } from "@/i18n/b120-handoff";
import { RENT_REMINDER_SENTENCES } from "../b129-reminder-copy";
import { rentReminderDates } from "../b136-rent-mail";
import { rentReminderPath } from "@/lib/pay-link";
import { handoffLiffUrl } from "./handoff-pushes";
import type { Locale } from "@/i18n";
import type { Client } from "pg";
import { readLineConfig, type LineEnv } from "./config";
import { dispatchLinePush } from "./quota";
import { FIRST_RELEASE_LINE_DENIED, isFirstReleaseLineEvent, suppressFirstReleaseLineClaim } from "./first-release-events";
import type { LineTransport } from "./transport";
import { reminderClock, type ReminderClock } from "../reminder-foundation";

/** B-124: a fixed Date keeps one instant (tests); a clock is read again at every SQL decision. Null when invalid. */
function clockOrNull(at: ReminderClock): (() => Date) | null {
 const now = reminderClock(at);
 try { now(); return now; } catch { return null; }
}

/** Transient trusted service input. The address is hash-checked by B-033 and never stored or logged. */
export type LineRecipientResolver = (input: { orgId: string; channelId: string; linkId: string; contactId: string })
 => Promise<{ to: string; identityPepper: string } | null>;
type Prepared = { liffMode?: LiffMode; state: string; reason: string | null; notification_id: string | null; channel_id: string | null;
 link_id: string | null; recipient_contact_id: string | null; kind: RentPushKind | null; locale: string | null; company: string | null;
 amount_minor: string | null; currency: string | null; due_date: string | null; period_start?: string | null; path?: string | null; liff_id: string | null; line_reason: string | null };
export type RentPushResult = { claimId: string; outcome: "sent" | "fallback" | "suppressed" | "retry" | "busy" | "disabled" | "unavailable" | "no_recipient"; reason?: string };
/** B-137: `skipWithoutRecipient` (runLinePushes only) leaves a claim with no resolvable recipient
 * untouched by the dispatcher: no reservation, no LINE call and no fallback row. Default callers are unchanged. */
type DispatchOptions = { timeoutMs?: number; skipWithoutRecipient?: boolean };

const ZERO = BigInt(0), HALF = BigInt(50), HUNDRED = BigInt(100);
/** Exact minor-unit arithmetic with BigInt only (no floating point). */
export function rentPushAmount(minor: string | null, currency: string | null, locale: Locale) {
 const raw = /^-?[0-9]{1,30}$/.test(minor ?? "") ? BigInt(minor!) : ZERO;
 const value = raw < ZERO ? ZERO : raw;
 const code = (currency ?? "TWD").trim().toUpperCase() || "TWD";
 const group = new Intl.NumberFormat(locale === "en" ? "en-US" : "zh-Hant-TW", { maximumFractionDigits: 0 });
 // TWD is shown in whole dollars, rounding half up on the minor unit.
 if (code === "TWD") return `NT$${group.format((value + HALF) / HUNDRED)}`;
 return `${code} ${group.format(value / HUNDRED)}.${(value % HUNDRED).toString().padStart(2, "0")}`;
}
/** LIFF deep link only: no invite/flow/session token, contact or claim id. /t/liff re-authenticates
 * and the tenant portal rechecks bill/lease permission after login. `path`: the bill of a 3.0 reminder (TEN-68-AC1). */
export function rentPushLiffUrl(liffId: string, orgId: string, mode: LiffMode = "legacy", path?: string | null) {
 if (path) {
  try { return liffId ? handoffLiffUrl(liffId, orgId, path, "tenant", mode) : ""; } catch { return ""; }
 }
 if (mode === "unified") {
  try { return liffId ? buildLiffUrl({ liffId, orgId, portal: "tenant" }) : ""; } catch { return ""; }
 }
 return `https://liff.line.me/${encodeURIComponent(liffId)}?org=${encodeURIComponent(orgId)}`;
}
export function rentPushMessage(p: Pick<Prepared, "kind" | "locale" | "company" | "amount_minor" | "currency" | "due_date" | "period_start" | "path" | "liff_id" | "liffMode">, orgId: string) {
 const locale: Locale = p.locale === "en" ? "en" : "zh-TW";
 const company = p.company ?? "", amount = rentPushAmount(p.amount_minor, p.currency, locale), url = rentPushLiffUrl(p.liff_id ?? "", orgId, p.liffMode, p.path);
 if (p.kind !== "rent_due" && p.kind !== "rent_overdue") return linePaymentPushText(p.kind!, locale, { company, amount, url });
 if (!p.due_date) throw new Error("Rent reminder facts unavailable");
 const vars: Record<string, string> = { "{company}": company, "NT${amount}": amount, ...Object.fromEntries(
  Object.entries(rentReminderDates(locale, p.period_start ?? null, p.due_date)).map(([key, value]) => [`{${key}}`, value])) };
 // One pass, so that a company name with braces adds nothing.
 const sentence = RENT_REMINDER_SENTENCES[locale][p.kind].replace(/NT\$\{amount\}|\{(?:company|month|due)\}/g, key => vars[key]);
 return rentPushLink(sentence, locale, url);
}
/** The last lines of the message, as in the other LINE messages. */
function rentPushLink(sentence: string, locale: Locale, url: string) {
 return `${sentence}\n${b120OpenCopy(locale)}\n${url}`;
}

function limitOf(value: number | undefined) {
 return Number.isSafeInteger(value) && value! >= 1 && value! <= 200 ? value! : 200;
}
/** Claims committed B-010 events. Environment OFF performs no database access at all. */
export async function claimRentPushes(at: ReminderClock, env: LineEnv = process.env, options: { limit?: number } = {}) {
 if (!readLineConfig(env).platformEnabled) return 0;
 const now = clockOrNull(at);
 if (!now) return 0;
 const limit = limitOf(options.limit);
 // Events that produced no claim are marked evaluated, so discovery pages past them.
 const pending = await svc(null, async c => (await c.query<{ org_id: string; event_id: string }>(
  "SELECT org_id::text,event_id::text FROM app.b037_pending($1,$2)", [now().toISOString(), limit])).rows);
 let claimed = 0;
 for (const item of pending) {
  if (!await legacyLineAllowed(item.org_id, env)) continue;
  try {
   claimed += await svc(null, async c => (await c.query("SELECT * FROM app.b037_claim($1,$2,$3)",
    [item.org_id, item.event_id, now().toISOString()])).rowCount ?? 0);
  } catch { /* lock contention or a concurrent claimer: the next run retries */ }
 }
 return claimed;
}

async function terminal(orgId: string, claimId: string, transaction = svc) {
 return transaction(null, async c => (await c.query<{ state: string }>("SELECT app.b037_mark($1,$2) AS state", [orgId, claimId])).rows[0].state);
}

/** Dispatches one claim. Reminder and recipient eligibility are rechecked first. */
export async function dispatchRentPush(orgId: string, claimId: string, at: ReminderClock, transport: Pick<LineTransport, "push">,
 resolveRecipient: LineRecipientResolver, env: LineEnv = process.env, options: DispatchOptions = {}): Promise<RentPushResult> {
 return dispatchRentPushCore(orgId, claimId, at, transport, resolveRecipient, env, options, false);
}

const isRent = (kind: RentPushKind | null) => kind === "rent_due" || kind === "rent_overdue";
type RentBill = { period_start: string | null; amount_minor: string; currency: string; due_date: string | null; lease_id: string; invoice_id: string };
async function rentBillOn(c: Client, orgId: string, claimId: string) {
 return (await c.query<RentBill>("SELECT period_start,amount_minor::text,currency,due_date,lease_id::text,invoice_id::text FROM app.line_rent_bill($1,$2)", [orgId, claimId])).rows[0] ?? null;
}

async function dispatchRentPushCore(orgId: string, claimId: string, at: ReminderClock, transport: Pick<LineTransport, "push">,
 resolveRecipient: LineRecipientResolver, env: LineEnv, { skipWithoutRecipient, ...options }: DispatchOptions, v3: boolean, again = false): Promise<RentPushResult> {
 if (!readLineConfig(env).platformEnabled) return { claimId, outcome: "disabled" };
 const transaction = v3 ? handoffTransaction(env) : svc;
 if (v3) {
  if (!await transaction(null, async c => (await c.query<{ allowed: boolean }>(
   "SELECT app.b136_line_scope($1,$2) AS allowed", [orgId, claimId])).rows[0]?.allowed === true))
   return { claimId, outcome: "disabled" };
 } else if (!await legacyLineAllowed(orgId, env)) return { claimId, outcome: "disabled" };
 // B-124: the prepare decision reads its own instant, never one carried from the claim step.
 const p = await transaction(null, async c => {
  const row = (await c.query<Prepared>("SELECT * FROM app.b037_prepare($1,$2,$3)", [orgId, claimId, reminderClock(at)().toISOString()])).rows[0];
  if (row?.state === "eligible" && isFirstReleaseLineEvent(row.kind, "tenant")) {
   const entry = await linePushEntryOn(c, orgId, "tenant", row.channel_id, row.liff_id);
   row.liffMode = entry.mode; row.liff_id = entry.liffId;
   if (isRent(row.kind)) {
    const bill = await rentBillOn(c, orgId, claimId);
    row.period_start = bill?.period_start ?? null;
    // Only 3.0 has the page that opens one bill; the older lane keeps its link.
    if (v3) row.path = rentReminderPath(bill?.lease_id, bill?.invoice_id);
   }
  }
  return row;
 });
 if (!p || p.state === "disabled") return { claimId, outcome: "disabled" };
 if (p.state === "suppressed") return { claimId, outcome: "suppressed", reason: p.reason ?? undefined };
 if (p.state === "sent") return { claimId, outcome: "sent" };
 if (p.state === "fallback") return { claimId, outcome: "fallback", reason: p.reason ?? undefined };
 if (!isFirstReleaseLineEvent(p.kind, "tenant")) {
  await transaction(null, c => suppressFirstReleaseLineClaim(c, orgId, claimId, p.notification_id));
  return { claimId, outcome: "suppressed", reason: FIRST_RELEASE_LINE_DENIED };
 }
 if (!p.channel_id || !p.notification_id) return { claimId, outcome: "unavailable" };
 // The approved sentence is in NT$, as in the mail. A bill in another currency gets no message.
 if (isRent(p.kind) && p.currency?.trim() !== "TWD") return { claimId, outcome: "unavailable" };
 // B-137 runner: no LINE recipient (unbound/unfollowed/opted out, or unresolvable) leaves the claim open.
 // Only the read-mostly claim resolver runs; never b037_push_fallback, the dispatcher or an Email path.
 const skipNoRecipient = async (): Promise<RentPushResult> => {
  const state = await terminal(orgId, claimId, transaction);
  if (state === "sent" || state === "fallback" || state === "disabled" || state === "suppressed") return { claimId, outcome: state };
  return { claimId, outcome: state === "claimed" ? "no_recipient" : "retry" };
 };
 if (p.line_reason && skipWithoutRecipient) return skipNoRecipient();
 if (p.line_reason) {
  // Serialized terminal LINE outcome. For rent it can never admit Email;
  // the legacy payment-result policy remains separate.
  await transaction(null, c => c.query("SELECT * FROM app.b037_push_fallback($1,$2,$3,$4,$5)",
   [p.channel_id, claimId, orgId, p.notification_id, p.line_reason]));
 } else {
  const address = p.link_id && p.recipient_contact_id
   ? await resolveRecipient({ orgId, channelId: p.channel_id, linkId: p.link_id, contactId: p.recipient_contact_id }).catch(() => null)
   : null;
  if (!address && skipWithoutRecipient) return skipNoRecipient();
  let changed = false;
  // Right before sending: the bill still says what the text says.
  const sameBill = async (c: Client) => {
   if (!isRent(p.kind)) return true;
   const bill = await rentBillOn(c, orgId, claimId);
   changed = !bill || String(p.amount_minor) !== bill.amount_minor || p.currency !== bill.currency || p.due_date !== bill.due_date
    || (p.period_start ?? null) !== bill.period_start;
   return !changed;
  };
  const result = await dispatchLinePush({ orgId, notificationId: p.notification_id, claimId, channelId: p.channel_id, persona: "tenant", entry: { liffId: p.liff_id, mode: p.liffMode ?? "legacy" },
   to: address?.to ?? "", identityPepper: address?.identityPepper ?? "", messages: [{ type: "text", text: rentPushMessage(p, orgId) }] },
  transport, env, { ...options, fallbackGateway: "b037", authorize: async c => {
   if (!readLineConfig(env).platformEnabled) return "off";
   if (v3) {
    const ok = (await c.query<{ ok: boolean }>("SELECT app.b136_line_current($1,$2,$3) AS ok",
     [orgId, claimId, reminderClock(at)().toISOString()])).rows[0]?.ok === true;
    return !ok ? "off" : await sameBill(c) ? "ok" : "defer";
   }
   // B-137: prepare uses b037_enabled and b037_event_reason. Recheck
   // the same legacy/LINE/delivery/rent and source gates before reservation,
   // without rerunning the mutating prepare gateway.
   // Explicit kinds only: an unknown kind fails closed instead of borrowing another source gate.
   const sourceFlag = p.kind === "rent_due" || p.kind === "rent_overdue" ? "rent_reminders_v2"
    : p.kind === "payment_confirmed" || p.kind === "payment_rejected" ? "payment_results_v2" : null;
   if (!sourceFlag) return "off";
   const ok = (await c.query<{ ok: boolean }>(`SELECT app.b037_enabled($1) IS TRUE AND EXISTS(
    SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key=$2
    WHERE o.id=$1 AND o.environment='live' AND (o.feature_flags->f.key='true'::jsonb) IS TRUE
     AND (f.value->'enabled'='true'::jsonb) IS TRUE
     AND (jsonb_typeof(f.value->'allowed_org_ids')='array') IS TRUE
     AND (f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) IS TRUE) AS ok`,
    [orgId, sourceFlag])).rows[0]?.ok === true;
   return !ok ? "off" : await sameBill(c) ? "ok" : "defer";
  } });
  // Nothing was sent or reserved: once more with what the bill says now. If it changes again, the next run sends it.
  if (changed && result.status === "deferred" && !again)
   return dispatchRentPushCore(orgId, claimId, at, transport, resolveRecipient, env, { skipWithoutRecipient, ...options }, v3, true);
  if (result.status === "suppressed") return { claimId, outcome: "suppressed", reason: result.reason ?? FIRST_RELEASE_LINE_DENIED };
  if (result.status === "busy") return { claimId, outcome: "busy" };
  if (result.status === "disabled" || result.status === "fallback_unavailable") return { claimId, outcome: "disabled" };
 }
 const state = await terminal(orgId, claimId, transaction);
 if (state === "sent") return { claimId, outcome: "sent" };
 if (state === "fallback") {
  const reason = await transaction(null, async c => (await c.query<{ reason: string }>(
   "SELECT error AS reason FROM public.deliveries WHERE org_id=$1 AND b033_claim_id=$2 AND channel='line'", [orgId, claimId])).rows[0]?.reason);
  return { claimId, outcome: "fallback", reason };
 }
 if (state === "disabled") return { claimId, outcome: "disabled" };
 if (state === "suppressed") return { claimId, outcome: "suppressed" };
 // Timeout/unknown: the claim stays claimed; the next run reuses the claim id, retry key and reservation.
 return { claimId, outcome: "retry" };
}

/** Local worker entry: claim committed events, then dispatch open claims of enabled orgs. */
export async function runLineRentPushes(at: ReminderClock, transport: Pick<LineTransport, "push">, resolveRecipient: LineRecipientResolver,
 env: LineEnv = process.env, options: { timeoutMs?: number; limit?: number; skipWithoutRecipient?: boolean } = {}) {
 if (!readLineConfig(env).platformEnabled) return { claimed: 0, results: [] as RentPushResult[] };
 const now = clockOrNull(at);
 if (!now) return { claimed: 0, results: [] as RentPushResult[] };
 const claimed = await claimRentPushes(now, env, { limit: options.limit });
 const open = await svc(null, async c => (await c.query<{ org_id: string; claim_id: string }>(
  "SELECT org_id::text,claim_id::text FROM app.b037_open($1,$2)", [now().toISOString(), limitOf(options.limit)])).rows);
 const results: RentPushResult[] = [];
 for (const item of open) {
  try { results.push(await dispatchRentPush(item.org_id, item.claim_id, now, transport, resolveRecipient, env, { timeoutMs: options.timeoutMs, skipWithoutRecipient: options.skipWithoutRecipient })); }
  // Never log provider addresses or message text; the durable claim is retried next run.
  catch { console.error("b037_dispatch_retry_pending"); results.push({ claimId: item.claim_id, outcome: "retry" }); }
 }
 return { claimed, results };
}

/** B136 v3 worker. An admitted LINE occurrence is independent of its Email
 * attempt; no legacy B037 discovery, provider credentials or Email fallback.
 * Transport is explicitly injected; hosted wiring remains a separate gate. */
export async function runV3RentPushes(orgId: string, at: ReminderClock, transport: Pick<LineTransport, "push">,
 resolveRecipient: LineRecipientResolver, env: LineEnv = process.env, options: { timeoutMs?: number; limit?: number; skipWithoutRecipient?: boolean } = {}) {
 if (!readLineConfig(env).platformEnabled) return [] as RentPushResult[];
 const now = clockOrNull(at);
 if (!now) return [] as RentPushResult[];
 const transaction = handoffTransaction(env);
 const admissions = await transaction(null, async c => (await c.query<{ admission_id: string }>(
  "SELECT admission_id::text FROM app.b136_pending_line($1,$2,$3)", [orgId, now().toISOString(), Math.min(limitOf(options.limit), 100)])).rows);
 const results: RentPushResult[] = [];
 for (const row of admissions) {
  let claimId: string | null = null;
  try {
   claimId = await transaction(null, async c => (await c.query<{ id: string | null }>(
    "SELECT app.b136_claim_line($1,$2,$3)::text AS id", [orgId, row.admission_id, now().toISOString()])).rows[0]?.id ?? null);
   if (claimId) results.push(await dispatchRentPushCore(orgId, claimId, now, transport, resolveRecipient, env,
    { timeoutMs: options.timeoutMs, skipWithoutRecipient: options.skipWithoutRecipient }, true));
  } catch {
   console.error("b136_line_retry_pending");
   if (claimId) results.push({ claimId, outcome: "retry" });
  }
 }
 return results;
}

/** Staff/tenant-facing status. Provider acceptance is "sent" (送出); never delivered or read. */
export async function lineRentPushStatus(orgId: string, notificationId: string, locale: Locale = "zh-TW",
 env: LineEnv = process.env, lanes: { realEmailLaneEnabled: typeof realEmailLaneEnabled } = { realEmailLaneEnabled }) {
 const rows = await svc(null, async c => (await c.query<{ channel: string; status: string; error: string | null }>(
  `SELECT channel::text,status::text,error FROM public.deliveries WHERE org_id=$1 AND notification_id=$2 AND b033_claim_id IS NOT NULL`,
  [orgId, notificationId])).rows);
 const line = rows.find(r => r.channel === "line"), email = rows.find(r => r.channel === "email");
 const cancelled = (await svc(null, async c => (await c.query<{ status: string }>(
  "SELECT status::text FROM public.notifications WHERE org_id=$1 AND id=$2", [orgId, notificationId])).rows[0]?.status)) === "cancelled";
 const v3 = await svc(null, async c => (await c.query<{ v3: boolean }>(
  "SELECT app.b120_brand($1,$2) AS v3", [orgId, env.BRAND_V2 === "true"])).rows[0]?.v3 === true);
 const emailQueued = v3 && (await svc(null, async c => (await c.query<{ queued: boolean }>(
  "SELECT app.b129_fallback_email_queued($1,$2) AS queued", [orgId, notificationId])).rows[0]?.queued)) === true;
 const fellBack = emailQueued || !!email || line?.status === "skipped" || (line?.status === "failed" && line.error !== "line_unknown_suppressed");
 const status = line?.status === "sent" ? "sent" as const : cancelled ? "suppressed" as const : fellBack ? "email_fallback" as const : "queued" as const;
 const reason = email?.error ?? line?.error;
 return { status, label: v3 && status === "email_fallback" && !(emailQueued && lanes.realEmailLaneEnabled(orgId, env)) ? "" : lineRentPushStatusLabel(status, locale), ...(status === "email_fallback" && reason ? { reason } : {}) };
}
