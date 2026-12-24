import { ownerPaymentPath } from "@/lib/pay-link";
import { ownerPaymentPeriod } from "../../i18n/lanes/brand-v3-owner-payment";
import { ownerPaymentReminderCopy } from "@/i18n/lanes/owner-payment-reminders";
import { isUuid } from "../repair-rules";
import { onlyRentLines } from "../tenant-monthly-due-rules";
import { svc } from "../db";
import { FlowError } from "../errors";
import type { Client } from "pg";
import { portalInviteOrigin } from "../portal-invite";
import { readLineConfig, type LineEnv } from "./config";
import { FIRST_RELEASE_LINE_DENIED, isFirstReleaseLineEvent } from "./first-release-events";
import { handoffLiffUrl } from "./handoff-pushes";
import { providerUserHash } from "./identity-hash";
import type { LiffMode } from "./liff-url";
import { openButtonMessage } from "./open-button";
import { liveLineTransportReady } from "./live-transport";
import { submitOwnerReminderPush } from "./quota";
import type { LineRecipientResolver } from "./rent-pushes";
import type { LinePushMessage, LineTransport, PushRequest } from "./transport";
import { transactionSettings } from "../tx-settings";

type Stage = "reported" | "day3";
type Claim = { stage_id: string; payment_id: string; owner_contact_id: string; stage: Stage; claim_id: string };
type Context =
  | { status: "suppressed" | "no_recipient" | "retry" }
  | { status: "ready"; contactId: string; stage: Stage; channelId: string; linkId: string;
      providerId: string; providerHash: string; propertyLabel: string; amountMinor: string;
      /** Bills with rent lines alone: one month, or a range. */
      month?: number; months?: Range;
      /** Any other bill: its months, and each kind of line with the sign of its amount. */
      bills?: Range & { charges: { chargeType: string; sign: number }[] } };
type Range = { from: string; to: string };
type Outcome = "delivered" | "pre_send_failure" | "suppressed" | "unknown";
type Status = "sent" | "no_recipient" | "suppressed" | "retry" | "unknown";
type Admission = "reserved" | "suppressed" | "no_recipient" | "retry";
type Ready = Extract<Context, { status: "ready" }>;

const NUMBER = "[0-9〇零一二三四五六七八九十百廿卅兩壹貳貮參叁肆伍陸柒捌玖拾佰]+", BETWEEN = "[^\\p{L}\\p{N}]*";
/** The usual ways to write a road with a number, or a number that only an address has. 「光復大樓 3F」 is a name.
 * Not every spelling: 「中正路十二」 without 「號」 passes. */
const ADDRESS = [
  new RegExp(`(?:[路街巷弄段]|大道)${BETWEEN}(?:(?:no|第|門牌|臨|附|之|[a-z])${BETWEEN})?(?:[0-9]|${NUMBER}\\s*[段巷弄號号樓楼之])`, "iu"),
  /[0-9]\s*[段巷弄號号樓楼]/,
  new RegExp(`${NUMBER}\\s*[巷弄]`),
  /^(?=.*[0-9]).*\b(?:road|rd|street|lane|ln|drive|alley|avenue|ave|boulevard|blvd|section)\b/i,
];
/** The usual links: something with a dot and a slash, or with one of these endings, and LINE's own. Rarer endings pass. */
const LINK = /[^\s.]\.\S*\/|\bwww\.|\bline:|\blin\.ee\b|[^\s.]\.(?:com|net|org|edu|gov|tw|hk|cn|jp|sg|us|uk|io|ai|app|dev|me|co|cc|tv|info|biz|xyz|link|site|shop|store|online|page|top|ly|gl|台灣|香港)(?![a-z0-9])/i;

/** F15: the property display label is the only free-text substitution. Refuse
 * personal-data patterns, including fullwidth and formatted phone digits.
 * The address, payer name and other descriptive fields are never inputs. */
export function ownerReminderPropertyLabel(label: string): string | null {
  if (typeof label !== "string") return null;
  const normalized = label.normalize("NFKC");
  if (LINK.test(normalized) || ADDRESS.some(address => address.test(normalized))
      || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff{}]|https?:\/\//i.test(normalized)
      || /\d{6,}|[A-Z][12]\d{8}|[^\s@]@[^\s@]|(?:\d[ .()+-]*){6}/i.test(normalized)) return null;
  return label.trim() || null;
}

/** The month or months the context names, in exactly one of its forms. */
function reminderMonths({ month, months, bills }: Ready): string | null {
  if ([month, months, bills].filter(value => value !== undefined).length !== 1) return null;
  if (month !== undefined) return Number.isInteger(month) && month >= 1 && month <= 12 ? String(month) : null;
  const { from, to } = (months ?? bills)!;
  if (![from, to].every(value => /^\d{4}-(0[1-9]|1[0-2])$/.test(value)) || from > to || (months && from === to)) return null;
  return ownerPaymentPeriod([from, to], "zh-TW");
}

/** Without a property when its label was refused. */
function reminderMessage(context: Ready, property: string | null, url: string): LinePushMessage | null {
  const onlyRent = !context.bills || onlyRentLines(context.bills.charges.map(line => ({ chargeType: line.chargeType, amountMinor: String(line.sign) })));
  const month = reminderMonths(context);
  if (!month || !/^[1-9][0-9]{0,19}$/.test(context.amountMinor)) return null;
  const template = ownerPaymentReminderCopy["zh-TW"][onlyRent ? "rent" : "bill"][context.stage];
  if (!template) return null;
  const vars = {
    month,
    amount: new Intl.NumberFormat("zh-TW").format((BigInt(context.amountMinor) + BigInt(50)) / BigInt(100)),
  };
  const sentence = template.replace(/\{(month|amount)\}/g, (_, key: keyof typeof vars) => vars[key]);
  return openButtonMessage(`${property ? `${property} ` : ""}${sentence}`, "zh-TW", url);
}

/** Through LINE, which signs the owner in at the reminder's company and opens the payment. While this
 * channel has no address for that LINE page: the page's own address, where the owner signs in. */
async function paymentUrlOn(c: Client, orgId: string, channelId: string, paymentId: string, origin: string) {
  const entry = (await c.query<{ channel_id: string; liff_id: string | null; mode: LiffMode }>(
    "SELECT channel_id,liff_id,mode FROM app.b033_liff_entry_config($1,'owner')", [orgId])).rows[0];
  const path = ownerPaymentPath(paymentId);
  return entry?.channel_id === channelId && entry.liff_id ? handoffLiffUrl(entry.liff_id, orgId, path, "owner", entry.mode) : origin + path;
}

type Options = {
  env: LineEnv;
  origin: string;
  transport: Pick<LineTransport, "push" | "preparePush">;
  resolveRecipient: LineRecipientResolver;
  deadline: number;
} & ({ limit: number; reportId?: never } | { reportId: string; limit?: never });

/** OPR-AC1–AC6: B-137 LINE-only delivery for one admitted live organization.
 * The committed 3A claim precedes all recipient work. The reservation gateway
 * repeats authorization and both shared quota checks just before transport.
 * Unknown provider outcomes retain the claim and hold for reconciliation.
 */
export async function runOwnerPaymentReminderPushes(orgId: string, options: Options) {
  const { env, transport, resolveRecipient, deadline } = options;
  const origin = portalInviteOrigin(options.origin);
  const results: Status[] = [];
  if (!liveLineTransportReady(env) || !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(origin)) {
    return { claimed: 0, results };
  }
  // Same trusted environment half as handoffTransaction, with caller-owned
  // error reporting so unexpected SQL diagnostics cannot leak reminder data.
  const transaction = <T>(fn: (client: Client) => Promise<T>) => svc(null, async c => {
    await c.query(`SELECT ${transactionSettings(env)}`);
    return fn(c);
  }, { errorLog: "caller" });
  let claimed = 0;

  async function processCandidate(source: { id: string } | { reportId: string }) {
    if (Date.now() >= deadline || !liveLineTransportReady(env)) return;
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
      const next = await transaction(async c => {
        let id: string;
        if ("reportId" in source) {
          const due = await c.query<{ id: string }>(
            "SELECT app.owner_payment_reminder_reported_due($1,$2) AS id", [orgId, source.reportId]);
          if (!due.rows[0] || Date.now() >= deadline || !liveLineTransportReady(env)) return;
          id = due.rows[0].id;
        } else {
          // Only cron discovers and reconciles expired or closed holds.
          id = source.id;
          const reconciled = (await c.query<{ done: boolean }>(
            "SELECT app.owner_payment_reminder_line_reconcile($1,$2) AS done", [orgId, id])).rows[0]?.done === true;
          if (reconciled) return { status: "reconciled" } as const;
        }
        const candidate = (await c.query<Claim>(
          "SELECT * FROM app.owner_payment_reminder_claim($1,$2)", [orgId, id])).rows[0];
        if (!candidate) return;
        // An edit can move the payment pointer between discovery and claim.
        // Roll back that claim so cron can still pick up the successor.
        if ("reportId" in source && (candidate.stage_id !== id || candidate.stage !== "reported"
            || candidate.payment_id !== source.reportId)) throw new FlowError("owner_payment_reminder_target_changed");
        // The persisted 3A stage determines the candidate, never a caller or a
        // copy key. F14 admits both stages for the owner persona.
        const eventKind = candidate.stage === "reported" ? "owner_receipt_confirmation_requested"
          : candidate.stage === "day3" ? "owner_receipt_confirmation_reminder" : null;
        if (!isFirstReleaseLineEvent(eventKind, "owner", "opr")) {
          // Commit the denial with the claim so a failed settlement cannot
          // strand a stage or leave it eligible for recipient work.
          const closed = await c.query<{ ok: boolean }>("SELECT app.owner_payment_reminder_finish($1,$2,$3,$4) AS ok",
            [orgId, candidate.stage_id, candidate.claim_id, FIRST_RELEASE_LINE_DENIED]);
          if (closed.rows[0]?.ok !== true) throw new Error("owner_payment_reminder_denial_failed");
          return { status: "denied" } as const;
        }
        return { status: "admitted", claim: candidate, eventKind } as const;
      });
      if (!next) return;
      if (next.status !== "reconciled") claimed++;
      if (next.status !== "admitted") {
        results.push("suppressed");
        return;
      }
      claim = next.claim;
      const args = [orgId, claim.stage_id, claim.payment_id, claim.claim_id];
      const paymentId = claim.payment_id;
      const { context, url } = await transaction(async c => {
        const context = (await c.query<{ context: Context }>(
          "SELECT app.owner_payment_reminder_line_context($1,$2,$3,$4) AS context", args)).rows[0]?.context;
        return { context, url: context?.status === "ready" ? await paymentUrlOn(c, orgId, context.channelId, paymentId, origin) : "" };
      });
      if (!context || context.status !== "ready") {
        await finishRefusal(context?.status ?? "suppressed");
        return;
      }
      const property = ownerReminderPropertyLabel(context.propertyLabel);
      // The message still goes out, without the property.
      if (!property) console.warn("owner_payment_reminder_unsafe_property_label");
      const message = reminderMessage(context, property, url);
      if (!message || context.contactId !== claim.owner_contact_id || context.stage !== claim.stage) {
        await finishRefusal("suppressed");
        return;
      }
      const target = await resolveRecipient({ orgId, channelId: context.channelId, linkId: context.linkId,
        contactId: context.contactId });
      // Reuse the B-033 hash check even with an injected resolver. A missing,
      // revoked or wrong recipient is terminal for this stage.
      if (!target?.identityPepper || !/^U[0-9a-f]{32}$/.test(target.to)
          || providerUserHash(context.providerId, target.to, target.identityPepper) !== context.providerHash) {
        await finishRefusal("no_recipient");
        return;
      }
      if (!liveLineTransportReady(env)) {
        await finishRefusal("suppressed");
        return;
      }
      if (Date.now() >= deadline) {
        await finishRefusal("retry");
        return;
      }
      const request: PushRequest = { channelId: context.channelId, to: target.to,
        messages: [message], headers: { "X-Line-Retry-Key": claim.stage_id } };
      // The live transport prepares the channel credential without performing
      // HTTP. Test-only captured transports require no credential resolution.
      const prepared = await transport.preparePush?.(request);
      if (!liveLineTransportReady(env) || prepared?.status === "suppressed") {
        await finishRefusal("suppressed");
        return;
      }
      if (prepared?.status === "pre_send_failure" || (transport.preparePush && !prepared)) {
        await finishRefusal("retry");
        return;
      }
      if (Date.now() >= deadline) {
        await finishRefusal("retry");
        return;
      }
      // Final authorization and quota reservation follow all credential I/O.
      const admission = await transaction(async c => {
        // PLT-34-AC4: never send a link that was built for other LINE settings. The next run builds it anew.
        if (await paymentUrlOn(c, orgId, context.channelId, paymentId, origin) !== url) return "retry";
        return (await c.query<{ status: Admission }>(
          "SELECT app.owner_payment_reminder_line_reserve($1,$2,$3,$4,$5,$6) AS status",
          [...args, context, readLineConfig(env).monthlyLimit])).rows[0]?.status;
      });
      if (admission !== "reserved") {
        await finishRefusal(admission ?? "suppressed");
        return;
      }
      if (!liveLineTransportReady(env)) {
        await finishRefusal("suppressed");
        return;
      }
      if (Date.now() >= deadline) {
        await finishRefusal("retry");
        return;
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
    } catch (error) {
      if (error instanceof FlowError && error.key === "owner_payment_reminder_target_changed") return;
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
  if ("reportId" in options) {
    if (typeof options.reportId === "string" && isUuid(options.reportId) && !("limit" in options)
        && Number.isFinite(deadline)) await processCandidate({ reportId: options.reportId });
  } else if (Number.isInteger(options.limit) && options.limit > 0) {
    const due = await transaction(async c => (await c.query<{ id: string }>(
      "SELECT app.owner_payment_reminder_line_due($1,$2) AS id", [orgId, options.limit])).rows);
    for (const { id } of due) {
      if (Date.now() >= deadline || !liveLineTransportReady(env)) break;
      await processCandidate({ id });
    }
  }
  return { claimed, results };
}
