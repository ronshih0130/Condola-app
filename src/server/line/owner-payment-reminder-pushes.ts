import { b120Copy } from "@/i18n/b120-handoff";
import { ownerPaymentReminderCopy } from "@/i18n/lanes/owner-payment-reminders";
import { svc } from "../db";
import type { Client } from "pg";
import { portalInviteOrigin } from "../portal-invite";
import { readLineConfig, type LineEnv } from "./config";
import { FIRST_RELEASE_LINE_DENIED, isFirstReleaseLineEvent } from "./first-release-events";
import { providerUserHash } from "./identity-hash";
import { liveLineTransportReady } from "./live-transport";
import { submitOwnerReminderPush } from "./quota";
import type { LineRecipientResolver } from "./rent-pushes";
import type { LineTransport, PushRequest } from "./transport";

// Match O-PAY's paymentHref(id) in src/components/v3/owner/payment.tsx.
// Unify the helpers when both branches have landed.
const OWNER_PAYMENT_PATH = "/o?payment=";
type Stage = keyof typeof ownerPaymentReminderCopy["zh-TW"];
type Claim = { stage_id: string; payment_id: string; owner_contact_id: string; stage: Stage; claim_id: string };
type Context =
  | { status: "suppressed" | "no_recipient" | "retry" }
  | { status: "ready"; contactId: string; stage: Stage; channelId: string; linkId: string;
      providerId: string; providerHash: string; propertyLabel: string; month: number; amountMinor: string };
type Outcome = "delivered" | "pre_send_failure" | "suppressed" | "unknown";
type Status = "sent" | "no_recipient" | "suppressed" | "retry" | "unknown";
type Admission = "reserved" | "suppressed" | "no_recipient" | "retry";
type Ready = Extract<Context, { status: "ready" }>;

/** F15: the property display label is the only free-text substitution. Refuse
 * personal-data patterns, including fullwidth and formatted phone digits.
 * The address, payer name and other descriptive fields are never inputs. */
export function ownerReminderPropertyLabel(label: string): string | null {
  if (typeof label !== "string") return null;
  const normalized = label.normalize("NFKC");
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff{}]|https?:\/\//i.test(normalized)
      || /\d{6,}|[A-Z][12]\d{8}|[^\s@]@[^\s@]|(?:\d[ .()+-]*){6}/i.test(normalized)
      || (/[路街段巷弄號樓]/.test(normalized) && /\d/.test(normalized))) return null;
  return label.trim() || null;
}

function reminderMessage(context: Ready, property: string, paymentId: string, origin: string): string | null {
  // Render substitutions once so braces cannot add tokens.
  if (!/^[1-9][0-9]{0,19}$/.test(context.amountMinor)
      || !Number.isInteger(context.month) || context.month < 1 || context.month > 12) return null;
  const template = ownerPaymentReminderCopy["zh-TW"][context.stage];
  if (!template) return null;
  const vars = {
    property,
    month: String(context.month),
    amount: new Intl.NumberFormat("zh-TW").format((BigInt(context.amountMinor) + BigInt(50)) / BigInt(100)),
  };
  const sentence = template.replace(/\{(property|month|amount)\}/g, (_, key: keyof typeof vars) => vars[key]);
  return `${sentence}\n${b120Copy.open}\n${origin}${OWNER_PAYMENT_PATH}${encodeURIComponent(paymentId)}`;
}

type Options = {
  env: LineEnv;
  origin: string;
  transport: Pick<LineTransport, "push" | "preparePush">;
  resolveRecipient: LineRecipientResolver;
  limit: number;
  deadline: number;
};

/** OPR-AC1–AC6: B-137 LINE-only delivery for one admitted live organization.
 * The committed 3A claim precedes all recipient work. The reservation gateway
 * repeats authorization and both shared quota checks just before transport.
 * Unknown provider outcomes retain the claim and hold for reconciliation.
 */
export async function runOwnerPaymentReminderPushes(orgId: string, options: Options) {
  const { env, transport, resolveRecipient, limit, deadline } = options;
  const origin = portalInviteOrigin(options.origin);
  const results: Status[] = [];
  if (!liveLineTransportReady(env) || !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(origin)) {
    return { claimed: 0, results };
  }
  // Same trusted environment half as handoffTransaction, with caller-owned
  // error reporting so unexpected SQL diagnostics cannot leak reminder data.
  const transaction = <T>(fn: (client: Client) => Promise<T>) => svc(null, async c => {
    await c.query("SELECT set_config('app.b120_env_v2',$1,true)", [String(env.BRAND_V2 === "true")]);
    return fn(c);
  }, { errorLog: "caller" });
  const due = await transaction(async c => (await c.query<{ id: string }>(
    "SELECT app.owner_payment_reminder_line_due($1,$2) AS id", [orgId, limit])).rows);
  let claimed = 0;

  for (const { id } of due) {
    if (Date.now() >= deadline || !liveLineTransportReady(env)) break;
    let claim: Claim | undefined;
    let attempted = false;
    const settlement: { requested?: { outcome: Outcome; status: Status } } = {};
    const close = async (outcome: Outcome, status: Status) => {
      // Keep a known terminal refusal/acceptance sticky even when its
      // database settlement fails. A missing recipient must never become
      // a retry simply because recording suppression failed.
      settlement.requested = { outcome, status };
      if (!claim) return;
      const ok = await transaction(async c => (await c.query<{ ok: boolean }>(
        "SELECT app.owner_payment_reminder_finish($1,$2,$3,$4) AS ok",
        [orgId, claim!.stage_id, claim!.claim_id, outcome])).rows[0]?.ok === true);
      results.push(ok || outcome === "suppressed" ? status : "unknown");
    };
    const finishRefusal = (status: Exclude<Admission, "reserved">) =>
      close(status === "retry" ? "pre_send_failure" : "suppressed", status);
    try {
      // The due gateway also admits expired/closed holds. Reconciliation
      // locks and rechecks the same stage before releasing both counters.
      const next = await transaction(async c => {
        const reconciled = (await c.query<{ done: boolean }>(
          "SELECT app.owner_payment_reminder_line_reconcile($1,$2) AS done", [orgId, id])).rows[0]?.done === true;
        if (reconciled) return { status: "reconciled" } as const;
        const candidate = (await c.query<Claim>(
          "SELECT * FROM app.owner_payment_reminder_claim($1,$2)", [orgId, id])).rows[0];
        if (!candidate) return;
        // The persisted 3A stage determines the candidate, never a caller or a
        // copy key. Both provisional owner events are currently disabled by F14.
        const eventKind = candidate.stage === "reported" ? "owner_receipt_confirmation_requested"
          : candidate.stage === "day3" ? "owner_receipt_confirmation_reminder" : null;
        if (!isFirstReleaseLineEvent(eventKind, "owner")) {
          // Commit the denial with the claim so a failed settlement cannot
          // strand a stage or leave it eligible for recipient work.
          const closed = await c.query<{ ok: boolean }>("SELECT app.owner_payment_reminder_finish($1,$2,$3,$4) AS ok",
            [orgId, candidate.stage_id, candidate.claim_id, FIRST_RELEASE_LINE_DENIED]);
          if (closed.rows[0]?.ok !== true) throw new Error("owner_payment_reminder_denial_failed");
          return { status: "denied" } as const;
        }
        return { status: "admitted", claim: candidate, eventKind } as const;
      });
      if (!next) continue;
      if (next.status !== "reconciled") claimed++;
      if (next.status !== "admitted") {
        results.push("suppressed");
        continue;
      }
      claim = next.claim;
      const args = [orgId, claim.stage_id, claim.payment_id, claim.claim_id];
      const context = await transaction(async c => (await c.query<{ context: Context }>(
        "SELECT app.owner_payment_reminder_line_context($1,$2,$3,$4) AS context", args)).rows[0]?.context);
      if (!context || context.status !== "ready") {
        await finishRefusal(context?.status ?? "suppressed");
        continue;
      }
      const property = ownerReminderPropertyLabel(context.propertyLabel);
      if (!property) {
        console.warn("owner_payment_reminder_unsafe_property_label");
        await finishRefusal("suppressed");
        continue;
      }
      const message = reminderMessage(context, property, claim.payment_id, origin);
      if (!message || context.contactId !== claim.owner_contact_id || context.stage !== claim.stage) {
        await finishRefusal("suppressed");
        continue;
      }
      const target = await resolveRecipient({ orgId, channelId: context.channelId, linkId: context.linkId,
        contactId: context.contactId });
      // Reuse the B-033 hash check even with an injected resolver. A missing,
      // revoked or wrong recipient is terminal for this stage.
      if (!target?.identityPepper || !/^U[0-9a-f]{32}$/.test(target.to)
          || providerUserHash(context.providerId, target.to, target.identityPepper) !== context.providerHash) {
        await finishRefusal("no_recipient");
        continue;
      }
      if (!liveLineTransportReady(env)) {
        await finishRefusal("suppressed");
        continue;
      }
      if (Date.now() >= deadline) {
        await finishRefusal("retry");
        continue;
      }
      const request: PushRequest = { channelId: context.channelId, to: target.to,
        messages: [{ type: "text", text: message }], headers: { "X-Line-Retry-Key": claim.stage_id } };
      // The live transport prepares the channel credential without performing
      // HTTP. Test-only captured transports require no credential resolution.
      const prepared = await transport.preparePush?.(request);
      if (!liveLineTransportReady(env) || prepared?.status === "suppressed") {
        await finishRefusal("suppressed");
        continue;
      }
      if (prepared?.status === "pre_send_failure" || (transport.preparePush && !prepared)) {
        await finishRefusal("retry");
        continue;
      }
      if (Date.now() >= deadline) {
        await finishRefusal("retry");
        continue;
      }
      // Final authorization and quota reservation follow all credential I/O.
      const admission = await transaction(async c => (await c.query<{ status: Admission }>(
        "SELECT app.owner_payment_reminder_line_reserve($1,$2,$3,$4,$5,$6) AS status",
        [...args, context, readLineConfig(env).monthlyLimit])).rows[0]?.status);
      if (admission !== "reserved") {
        await finishRefusal(admission ?? "suppressed");
        continue;
      }
      if (!liveLineTransportReady(env)) {
        await finishRefusal("suppressed");
        continue;
      }
      if (Date.now() >= deadline) {
        await finishRefusal("retry");
        continue;
      }
      // A stage ID survives report replacement and every definite failure
      // retry. Unknown attempts await hold reconciliation.
      attempted = true;
      const outcome = await submitOwnerReminderPush(transport, request, next.eventKind, prepared);
      if (outcome.status === "accepted" || outcome.status === "duplicateAccepted") {
        await close("delivered", "sent");
      } else if (outcome.status === "failed" || outcome.status === "suppressed") {
        // The live adapter groups definitive permanent HTTP rejections with
        // local failures. Do not turn those into an unlimited retry loop.
        await finishRefusal("suppressed");
      } else if (outcome.status === "retryable") {
        await finishRefusal("retry");
      } else {
        await close("unknown", "unknown");
      }
    } catch {
      // Retry only the known settlement once, never transport. An exception
      // before any push or known refusal is a definite pre-send failure.
      // If settlement is still unavailable, keep the durable claim.
      const closing = settlement.requested;
      if (!claim) results.push("unknown");
      else {
        try {
          if (closing) await close(closing.outcome, closing.status);
          else if (attempted) await close("unknown", "unknown");
          else await close("pre_send_failure", "retry");
        } catch { results.push("unknown"); }
      }
    }
  }
  return { claimed, results };
}
