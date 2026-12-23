import { rentMailHasText, renderB136RentMail, type B136MailContext } from "./b136-rent-mail";
import { prepareInvitationMail } from "./b129-invitation-mail";
import { eventMail, repairTextWithheld } from "./b129-email-copy";
import { enrichHandoffContext } from "./b129-handoff-context";
import { publicSiteOrigin } from "./signup-gotrue";
import { handoffContent, isLegacyHandoverEmail, type HandoffContext } from "./line/handoff-pushes";
import type { LineEnv } from "./line/config";
import type { Client } from "pg";
import { svc } from "./db";
import { sqlStateForLog } from "./errors";
import { readLineConfig } from "./line/config";
import { bindFirstReleaseLinePolicy, FIRST_RELEASE_LINE_DENIED, isFirstReleaseLineEvent, isLineOrEmailEvent, suppressFirstReleaseLineExpiry } from "./line/first-release-events";

export type DeliveryChannel = "email" | "line";
export type DeliveryStatus = "queued" | "claimed" | "captured" | "accepted" | "failed" | "unknown" | "skipped";
export type DeliveryResult = {
  result: "captured" | "accepted" | "failed" | "unknown";
  providerRef?: string;
  failureCode?: string;
};
export type RentMailKind = "rent_due" | "rent_overdue";
export type DeliveryRequest = {
  attemptId: string;
  sourceKind: string;
  sourceId: string;
  recipientKey: string;
  attempt: number;
  /** Set for source kind b136_rent only: which of the two rent reminders this is. */
  rentKind?: RentMailKind;
  /** B-120 renderer output, never persisted/logged; the adapter sends this exact approved text. */
  message?: { to: string; text: string; path: string; subject?: string; html?: string; replyTo?: string };
};
export interface DeliveryAdapter {
  channel: DeliveryChannel;
  deliver(req: DeliveryRequest): Promise<DeliveryResult>;
}

/** Local preparation only; this adapter has no transport. */
export function createCaptureAdapter(channel: DeliveryChannel): DeliveryAdapter & { captures: DeliveryRequest[] } {
  const captures: DeliveryRequest[] = [];
  return {
    channel,
    captures,
    async deliver(req) {
      captures.push({ ...req });
      return { result: "captured" };
    },
  };
}

function deliverySvc<T>(orgId: string, fn: (client: Client) => Promise<T>) {
  return svc(null, async (client) => {
    await client.query("SELECT set_config('app.active_org_id',$1,true)", [orgId]);
    return fn(client);
  });
}

/** Service entry points: callers authorize the selected organization first. */
export async function enqueueDelivery(orgId: string, sourceKind: string, sourceId: string, recipientKey: string, channel: DeliveryChannel): Promise<string> {
  return deliverySvc(orgId, async (client) => (await client.query<{ id: string }>(
    "SELECT app.b028_delivery_enqueue($1,$2,$3,$4,$5) AS id",
    [orgId, sourceKind, sourceId, recipientKey, channel],
  )).rows[0].id);
}

type Claim = { attempt_id: string; token: string; source_kind: string; source_id: string; recipient_key: string; attempt: number };

/** B-028 automatic Email recipients. For a separately enqueued scheduled
 * reminder, pass the claimed key only after f14_email_fallback_scope has
 * verified the linked B-010 Email claim. A bill kind alone grants nothing. */
export function isLegacyEventEmail(kind: string, persona: string, verifiedRecipientKey?: string): boolean {
  if (kind === "rent_due" || kind === "rent_overdue") {
    const recipient = /^(tenant|staff):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(verifiedRecipientKey ?? "");
    return recipient?.[1] === persona && (persona === "tenant" || (persona === "staff" && kind === "rent_overdue"));
  }
  if (kind === "invite_issued") return persona === "tenant" || persona === "owner";
  if (["payment_confirmed", "payment_rejected", "payment_reversed", "handover_published"].includes(kind)) return persona === "tenant";
  if (["report_version_recorded", "repair_emergency_notice"].includes(kind)) return persona === "owner";
  return kind === "repair_decision_recorded" && persona === "staff";
}
/** Claim lease; the adapter call is bounded to half of it so ownership holds for the whole dispatch. */
export const DELIVERY_CLAIM_TTL_SECONDS = 120;
export const DELIVERY_ADAPTER_TIMEOUT_MS = (DELIVERY_CLAIM_TTL_SECONDS * 1000) / 2;

/** AC11 final check for claims admitted before a signing acquired the invitation. */
export async function genericSigningInviteSuppressed(client: Pick<Client, "query">, orgId: string,
  channel: DeliveryChannel, sourceKind: string, sourceId: string): Promise<boolean> {
  if (channel !== "email" || !["b028_event", "invitation"].includes(sourceKind)) return false;
  const row = await client.query<{ suppressed: boolean }>(
    "SELECT app.b001s3a_generic_invite_suppressed($1,$2,$3) AS suppressed", [orgId, sourceKind, sourceId]);
  return row.rows[0]?.suppressed === true;
}

async function boundedDeliver(adapter: DeliveryAdapter, req: DeliveryRequest, timeoutMs: number): Promise<DeliveryResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      adapter.deliver(req),
      new Promise<DeliveryResult>((resolve) => { timer = setTimeout(() => resolve({ result: "unknown", failureCode: "adapter_timeout" }), timeoutMs); }),
    ]);
  } catch {
    return { result: "failed", failureCode: "adapter_error" };
  } finally { if (timer) clearTimeout(timer); }
}

/** The longest one database step of a timed run may take, connecting included. */
export const DELIVERY_DB_STEP_MS = 10_000;
/** What keeps a run inside its time. It is asked again after the claim, because connecting and claiming take time too. */
export type DeliveryRun = {
  mayClaim: () => boolean;
  /** "No" ends the run and gives the claimed row back. */
  mayStart: () => boolean;
  /** Time for the mail itself, asked right before it is handed over. */
  mailMs: () => number;
  /** A mail went to the provider with this result. Told before the result is written down. */
  handedOver: (outcome: DeliveryResult) => void;
  /** This claim was never handed to the provider. The caller returns it with app.rent_reminder_mail_release. */
  giveBack: (attemptId: string, token: string, error?: unknown) => void;
};
export class DeliveryKindRefused extends Error {
  constructor() { super("Delivery kind refused"); }
}

/** Rejects when the work takes longer. The work itself isn't stopped, so it must be safe if it still finishes later. */
export async function within<T>(ms: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Database step took too long")), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}
/** Lock or statement timeout: the database rolled the step back. */
export const isBusy = (error: unknown) => ["55P03", "57014"].includes(sqlStateForLog(error) ?? "");
export const pause = () => new Promise<void>(resolve => { setTimeout(resolve, 500); });

/**
 * Claims ONE attempt at a time immediately before dispatching it (never a batch whose later
 * items could expire while earlier ones run), so a claim cannot be re-taken by another worker
 * while its adapter call is in flight. `attemptId` is stable across retries: transports use it
 * as their idempotency key. A timed-out adapter is recorded as `unknown` and is never
 * automatically retried (the provider may still accept it); it needs reconciliation first.
 * Never pass claim tokens to adapters or log invitation links.
 * `only` claims that one kind and leaves every other row alone. The real mail connection always sets it.
 * `run` keeps such a run inside its time, see DeliveryRun.
 */
export async function runDeliveryAttempts(orgId: string, adapter: DeliveryAdapter, limit: number,
  options: { adapterTimeoutMs?: number; env?: LineEnv; origin?: string; only?: "b136_rent"; run?: DeliveryRun } = {}): Promise<number> {
  const timeoutMs = Math.min(options.adapterTimeoutMs ?? DELIVERY_ADAPTER_TIMEOUT_MS, DELIVERY_ADAPTER_TIMEOUT_MS);
  // OFF keeps the original B-028 query sequence. Maintenance has its own bounded
  // transaction: a failure rolls it back, leaves deadlines retryable, and never
  // prevents unrelated Email claims. Log only a classified SQLSTATE, never DB text.
  if (adapter.channel === "email" && !options.only && readLineConfig().platformEnabled) {
    let maintenanceCode: string | undefined;
    // Each pass gets a separate bounded transaction so expiry contention cannot
    // undo a committed suppression batch. Both passes fail closed independently.
    const maintenance = <T>(fn: (client: Client) => Promise<T>) => deliverySvc(orgId, async client => {
      try {
        await client.query("SET LOCAL statement_timeout='750ms'");
        if (options.env) await client.query("SELECT set_config('app.b120_env_v2',$1,true)", [String(options.env.BRAND_V2 === "true")]);
        return await fn(client);
      } catch (error) {
        maintenanceCode = (error as { code?: string })?.code;
        throw error;
      }
    });
    try {
      const installed = await maintenance(async client => {
        const installed = (await client.query("SELECT to_regprocedure('app.b033_push_expire(uuid)') IS NOT NULL AS installed")).rows[0].installed;
        if (installed) await suppressFirstReleaseLineExpiry(client, orgId);
        return installed;
      });
      if (installed) await maintenance(async client => {
        await bindFirstReleaseLinePolicy(client);
        await client.query("SELECT app.b033_push_expire($1)", [orgId]);
      });
    } catch (error) {
      const code = maintenanceCode ?? (error as { code?: string })?.code;
      console.error("b033_expiry_retry_pending", { code: typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "unknown" });
    }
  }
  const run = options.run;
  const db = <T>(fn: (client: Client) => Promise<T>) => run ? within(DELIVERY_DB_STEP_MS, () => deliverySvc(orgId, fn)) : deliverySvc(orgId, fn);
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    if (run && !run.mayClaim()) break;
    const claim = (await db(async (client) => {
      if (options.env) await client.query("SELECT set_config('app.b120_env_v2',$1,true)", [String(options.env.BRAND_V2 === "true")]);
      if (options.only) return (await client.query<Claim>(
        "SELECT * FROM app.rent_reminder_mail_claim($1,$2)", [orgId, DELIVERY_CLAIM_TTL_SECONDS])).rows;
      return (await client.query<Claim>(
      "SELECT * FROM app.b028_delivery_claim($1,$2,1,$3)", [orgId, adapter.channel, DELIVERY_CLAIM_TTL_SECONDS],
    )).rows; }))[0];
    if (!claim) break;
    if (options.only && claim.source_kind !== options.only) throw new DeliveryKindRefused();
    // Generic adapter claims lack a verified notification kind and recipient persona.
    // Approved LINE events use the dedicated push workers and shared dispatcher.
    if (adapter.channel === "line" && !isFirstReleaseLineEvent(claim.source_kind, null)) {
      await deliverySvc(orgId, c => c.query("SELECT app.f14_suppress_delivery_attempt($1,$2,$3,$4)",
        [orgId, claim.attempt_id, claim.token, FIRST_RELEASE_LINE_DENIED]));
      processed++;
      continue;
    }
    if (adapter.channel === "email" && ["line_notification", "b120_handoff", "b028_event"].includes(claim.source_kind)) {
      // Check the persisted event and recipient before B-120's ownership gate:
      // suppressing its delivery must not restore an in-app-only legacy Email.
      // Independent B-028 and B-120 Email retain their own admission. The LINE
      // policy applies only to a LINE-derived fallback, not a legacy event.
      const scope = await deliverySvc(orgId, async c => {
        if (claim.source_kind === "line_notification") await bindFirstReleaseLinePolicy(c);
        return (await c.query<{ kind: string; personas: string[]; preference_suppressed: boolean }>(
          "SELECT * FROM app.f14_email_fallback_scope($1,$2,$3)", [orgId, claim.attempt_id, claim.token])).rows[0];
      });
      const emailAllowed = scope?.personas?.some(persona => {
        if (claim.source_kind === "b028_event") return isLegacyEventEmail(scope.kind, persona, claim.recipient_key);
        if (claim.source_kind === "b120_handoff" && (persona === "staff" || isLegacyHandoverEmail(scope.kind, persona))) return true;
        return isLineOrEmailEvent(scope.kind, persona);
      });
      if (!emailAllowed || scope?.preference_suppressed) {
        const reason = emailAllowed ? "preference" : FIRST_RELEASE_LINE_DENIED;
        await deliverySvc(orgId, c => c.query("SELECT app.f14_suppress_delivery_attempt($1,$2,$3,$4)",
          [orgId, claim.attempt_id, claim.token, reason]));
        processed++;
        continue;
      }
    }
    if (claim.source_kind === "line_notification" || claim.source_kind === "b028_event") {
      const allowed = await deliverySvc(orgId, async c => (await c.query<{ ok: boolean }>(
        "SELECT app.b120_legacy_email_allowed($1,$2,$3) AS ok", [orgId, claim.attempt_id, (options.env ?? process.env).BRAND_V2 === "true"],
      )).rows[0]?.ok === true);
      if (!allowed) {
        await deliverySvc(orgId, c => c.query("SELECT app.b120_email_cancel($1,$2,$3,$4)", [orgId, claim.attempt_id, claim.token, "b120_policy_denied"]));
        continue;
      }
    }
    let message: DeliveryRequest["message"];
    let rentKind: RentMailKind | undefined;
    if (claim.source_kind === "b120_handoff") {
      const ctx = await deliverySvc(orgId, async c => enrichHandoffContext(c, orgId, (await c.query<{ context: HandoffContext | null }>(
        "SELECT app.b120_email_start($1,$2,$3,$4) AS context", [orgId, claim.attempt_id, claim.token, (options.env ?? process.env).BRAND_V2 === "true"],
      )).rows[0]?.context, (options.env ?? process.env).BRAND_V2 === "true"));
      const renderMail = (context: HandoffContext) => handoffContent(context) && eventMail({ ...context, name: context.name ?? "", url: new URL(context.destination, publicSiteOrigin(options.origin ?? "")).href });
      const content = ctx && ctx.email && renderMail(ctx);
      if (!ctx || !content || !ctx.email) {
        const reason = ctx?.email && repairTextWithheld(ctx.kind, ctx.vars, vars => renderMail({ ...ctx, vars })) ? "f15_free_text_withheld" : "b120_context_unavailable";
        await deliverySvc(orgId, c => c.query("SELECT app.b120_email_cancel($1,$2,$3,$4)", [orgId, claim.attempt_id, claim.token, reason]));
        continue; // zero provider calls; started fence is never cleared
      }
      message = { to: ctx.email, ...content, path: ctx.destination };
    }
    if (claim.source_kind === "b136_rent") {
      // B136 Email is admitted with the occurrence, never because LINE failed.
      // A committed start fence and current source/policy check precede rendering.
      const start = () => db(async c => {
        if (options.env) await c.query("SELECT set_config('app.b120_env_v2',$1,true)", [String(options.env.BRAND_V2 === "true")]);
        return (await c.query<{ context: B136MailContext | null }>(
          "SELECT app.b136_email_start($1,$2,$3) AS context", [orgId, claim.attempt_id, claim.token])).rows[0]?.context;
      });
      let ctx: B136MailContext | null | undefined;
      if (!run) ctx = await start();
      else {
        if (!run.mayStart()) { run.giveBack(claim.attempt_id, claim.token); break; }
        try {
          ctx = await start().catch(async error => {
            // Someone else held a row, so nothing was started. Only then is a second try safe.
            if (!isBusy(error)) throw error;
            await pause();
            if (!run.mayStart()) throw error;
            return start();
          });
        } catch (error) {
          run.giveBack(claim.attempt_id, claim.token, error);
          continue;
        }
      }
      const prepared = renderB136RentMail(ctx, publicSiteOrigin(options.origin ?? ""));
      if (!prepared) {
        // The row only says that no mail could be made; staff can correct the language of the contact.
        if (ctx && !rentMailHasText(ctx.locale)) console.error("rent_reminder_mail_no_text", { attempt: claim.attempt_id, locale: ctx.locale });
        await db(c => c.query("SELECT app.b136_email_cancel($1,$2,$3)", [orgId, claim.attempt_id, claim.token]));
        continue;
      }
      message = prepared;
      rentKind = ctx?.kind === "rent_due" ? "rent_due" : "rent_overdue"; // The renderer refuses every other kind.
    }
    let invitationFailure: string | undefined;
    if (adapter.channel === "email" && ["invitation", "b028_event"].includes(claim.source_kind)) {
      const prepared = await deliverySvc(orgId, c => prepareInvitationMail(c, {
        orgId, sourceKind: claim.source_kind, sourceId: claim.source_id, origin: options.origin ?? "",
        now: new Date(), envV2: (options.env ?? process.env).BRAND_V2 === "true",
      }));
      if (prepared.state === "ready") message = prepared.message;
      if (prepared.state === "unavailable") invitationFailure = "invitation_context_unavailable";
      if (prepared.state === "suppressed") invitationFailure = "signing_invitation";
    }
    // B001-S3a-mail: a signing email replaces the generic invitation email (runs after B-120's legacy-email gate).
    const suppressed = adapter.channel === "email" && ["b028_event", "invitation"].includes(claim.source_kind)
      && await deliverySvc(orgId, client => genericSigningInviteSuppressed(client, orgId, adapter.channel, claim.source_kind, claim.source_id));
    const mailMs = run ? Math.min(timeoutMs, run.mailMs()) : timeoutMs;
    const outcome: DeliveryResult = run && mailMs < 1000 ? { result: "failed", failureCode: "no_time" } // Never handed over.
      : invitationFailure ? { result: "failed", failureCode: invitationFailure } : suppressed ? { result: "failed", failureCode: "signing_invitation" } : await boundedDeliver(adapter, { ...(message ? { message } : {}), ...(rentKind ? { rentKind } : {}), attemptId: claim.attempt_id, sourceKind: claim.source_kind,
      sourceId: claim.source_id, recipientKey: claim.recipient_key, attempt: claim.attempt }, mailMs);
    if (run && mailMs >= 1000) run.handedOver(outcome);
    await db((client) => client.query(
      "SELECT app.b028_delivery_complete($1,$2,$3,$4,$5)",
      [claim.attempt_id, claim.token, outcome.result, outcome.providerRef ?? null, outcome.failureCode ?? null],
    ));
    processed++;
  }
  return processed;
}

export async function deliveryStatus(orgId: string, sourceKind: string, sourceId: string): Promise<Record<DeliveryStatus, number>> {
  const rows = await deliverySvc(orgId, async (client) => (await client.query<{ status: DeliveryStatus; count: string }>(
    "SELECT * FROM app.b028_delivery_status($1,$2,$3)", [orgId, sourceKind, sourceId],
  )).rows);
  const counts = { queued: 0, claimed: 0, captured: 0, accepted: 0, failed: 0, unknown: 0, skipped: 0 };
  for (const row of rows) counts[row.status] = Number(row.count);
  return counts;
}
