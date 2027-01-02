import { createHmac, timingSafeEqual } from "node:crypto";
import { finishAfterResponse } from "../after-response";
import { svc } from "../db";
import type { HelperChannel, HelperResponder } from "./helper/respond";
import { FRIEND_CHECK_POSSIBLE } from "./friend-check";
import type { GroupLeave } from "./group-leave";
import { providerUserHash } from "./identity-hash";
import { rememberVerifiedRecipientOn } from "./recipient";
export { providerUserHash } from "./identity-hash";
import { readLineConfig, type LineEnv } from "./config";
import type { LineMessage, LineReplyMessage, LineTransport } from "./transport";

export function verifyLineSignature(raw: Uint8Array, signature: string | null, secret: string): boolean {
  const expected = createHmac("sha256", secret).update(raw).digest();
  // Canonical SHA-256 base64 only. Always compare equal-length buffers, even on malformed input.
  const valid = typeof signature === "string" && /^[A-Za-z0-9+/]{43}=$/.test(signature);
  const supplied = valid ? Buffer.from(signature, "base64") : Buffer.alloc(32);
  return timingSafeEqual(expected, supplied) && valid && supplied.toString("base64") === signature;
}
// destination is the OA bot user id, not messaging_channel_id or oa_basic_id.
export type WebhookSecrets = { secret: string; identityPepper: string; destination: string };
export type SecretResolver = (messagingChannelSecretRef: string) => Promise<WebhookSecrets | null>;
type Event = { webhookEventId: string; type: string; timestamp: number; source?: { type?: string; userId?: string }; replyToken?: string };
export type WebhookEvent = Event & { deliveryContext?: { isRedelivery?: boolean }; message?: { type?: string; text?: unknown } };
function parseEvents(value: unknown, destination: string): Event[] | null {
  if (!value || typeof value !== "object") return null;
  const body = value as { destination?: unknown; events?: unknown };
  if (body.destination !== destination || !Array.isArray(body.events)) return null;
  const events: Event[] = [];
  for (const raw of body.events) {
    if (!raw || typeof raw !== "object") return null;
    const e = raw as Event;
    if (typeof e.webhookEventId !== "string" || e.webhookEventId.length < 1 || e.webhookEventId.length > 200 ||
      typeof e.type !== "string" || !/^[a-zA-Z]{1,50}$/.test(e.type) || !Number.isSafeInteger(e.timestamp) ||
      e.timestamp < 0 || !Number.isFinite(new Date(e.timestamp).getTime()) ||
      (e.source !== undefined && (!e.source || typeof e.source !== "object")) ||
      (e.source?.userId !== undefined && (typeof e.source.userId !== "string" || !/^U[0-9a-f]{32}$/.test(e.source.userId))) ||
      (e.replyToken !== undefined && (typeof e.replyToken !== "string" || e.replyToken.length > 1000))) return null;
    events.push(e);
  }
  return events;
}
/** A LINE group or multi-person chat, never a person's own chat with the official account. */
const shared = (e: Event) => e.source?.type === "group" || e.source?.type === "room";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const response = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
/** LINE normally reports blocking as unfollow. Treat an explicit block identically. Null: the event says nothing about it. */
const friendAfter = (type: string) => type === "follow" ? true : type === "unfollow" || type === "block" ? false : null;
type Recorded = { e: Event; fresh: boolean };
type Answering = {
  transport: Pick<LineTransport, "reply">;
  replyMessages?: (eventType: "message" | "postback") => readonly LineMessage[];
  /** Group events only. It returns messages; it cannot send. */
  helper?: HelperResponder;
  direct?: { responder: HelperResponder; transport: Pick<LineTransport, "reply"> };
};
/** Workers gives the work after a response about 30 seconds. Reading by all events of one delivery together stops at half of that. */
const DELIVERY_READ_MS = 15_000, DELIVERY_END_MS = 25_000;
/** Answers the events of one delivery, each at most once. Unsends, and that somebody left a group, go before everything else. */
export async function answerEvents(recorded: readonly Recorded[], channel: HelperChannel, options: Answering): Promise<void> {
  const start = performance.now(), readBy = start + DELIVERY_READ_MS, later: ((readBy: number) => Promise<void>)[] = [];
  const answer = async ({ e, fresh }: Recorded): Promise<void> => {
    let messages: readonly LineReplyMessage[] = [], still: (() => Promise<boolean>) | undefined, accepted: (() => Promise<void>) | undefined, after: ((readBy: number) => Promise<void>) | undefined;
    const group = shared(e), deps = !group && options.direct ? options.direct : options;
    if (group) {
      // An event LINE sends twice is never answered twice.
      try {
        const said = await options.helper?.answer(e, channel, fresh, readBy);
        if (said) ({ messages, still, accepted, after } = said);
      } catch { console.warn("helper_group", "event_failed"); } // Coded only.
    } else if (options.direct) {
      try { ({ messages } = await options.direct.responder.answer(e, channel, fresh, readBy)); }
      catch { console.warn("assistant_direct", "event_failed"); return; }
    } else if (fresh && (e.type === "message" || e.type === "postback")) {
      // B-039 AC16: fresh user-initiated replies are independent of push policy.
      messages = options.replyMessages?.(e.type) ?? [];
    }
    if (!fresh || !e.replyToken || !messages.length) return;
    // Expired/used tokens or unknown outcomes terminate here. No push capability in this call chain.
    try {
      if (still && await still() !== true) return;
      const sent = await deps.transport.reply(e.replyToken, messages, channel.channelId);
      if (sent.status !== "accepted") return;
      if (after) later.push(after);
      await accepted?.();
    } catch { /* No retry or push. */ }
  };
  // LINE reports these once, so they don't wait behind slow answers. Both are kept with LINE's time, whichever is handled first.
  const first = ({ e }: Recorded) => shared(e) && (e.type === "unsend" || e.type === "memberLeft");
  await Promise.all(recorded.filter(first).map(answer));
  // Groups before one-to-one: both read against the same end, and a slow answer to one person must not cost a group its own.
  for (const group of [true, false]) for (const one of recorded) if (!first(one) && shared(one.e) === group) await answer(one);
  for (const run of later) try { await run(start + DELIVERY_END_MS); } catch { console.warn("helper_group", "after_failed"); }
}
/** Server-owned channel/org URL configuration; never trust the body's destination to select a secret. */
export function createWebhookPost(deps: Answering & { resolveSecret: SecretResolver; env?: LineEnv; leave?: GroupLeave }) {
  return async function post(request: Request): Promise<Response> {
    if (request.method !== "POST") return response(405);
    if (!readLineConfig(deps.env).platformEnabled) return response(404);
    const url = new URL(request.url), org = url.searchParams.get("org"), channel = url.searchParams.get("channel");
    if (!org || !channel || !uuid.test(org) || !uuid.test(channel)) return response(404);
    try {
      const context = await svc(null, async c => (await c.query<{ messaging_channel_secret_ref: string; line_provider_id: string }>(
        `SELECT messaging_channel_secret_ref,line_provider_id FROM public.line_channels
         WHERE id=$2 AND id=app.b033_selected_channel($1)`, [org, channel])).rows[0]);
      if (!context) return response(404);
      const secrets = await deps.resolveSecret(context.messaging_channel_secret_ref);
      if (!secrets?.secret || !secrets.identityPepper || !secrets.destination) return response(503);
      const raw = Buffer.from(await request.arrayBuffer());
      if (!verifyLineSignature(raw, request.headers.get("x-line-signature"), secrets.secret)) return response(401);
      let body: unknown;
      try { body = JSON.parse(raw.toString("utf8")); } catch { return response(400); }
      const events = parseEvents(body, secrets.destination);
      if (!events) return response(400);
      // Recheck flags and hold their locks through the entire persistence transaction.
      const save = (events: readonly Event[]) => svc(null, async c => {
        if ((await c.query("SELECT app.b033_selected_channel($1) AS id", [org])).rows[0].id !== channel) return null;
        const recorded: Recorded[] = [];
        const hashedEvents = events.map(e => ({
          e, hash: e.source?.userId ? providerUserHash(context.line_provider_id, e.source.userId, secrets.identityPepper) : null,
        }));
        // Acquire distinct owner locks in canonical hash order, then preserve event order.
        const hashes = [...new Set(hashedEvents.flatMap(({ hash }) => hash ? [hash] : []))].sort();
        // PLT-55: before those locks, the sign-ins that wait for these people to join. A join locks its own row before the person.
        // Without the friend check in the database, or with its switch off, there is nothing to record there and nobody to wait for.
        const changes = hashes.flatMap(hash => hashedEvents.filter(event => event.hash === hash && friendAfter(event.e.type) !== null));
        if (changes.length && (await c.query(`SELECT ${FRIEND_CHECK_POSSIBLE} AS possible`)).rows[0].possible)
          for (const { e, hash } of changes) await c.query("SELECT app.line_friend_event($1,$2,$3,$4)", [channel, hash, friendAfter(e.type), new Date(e.timestamp)]);
        for (const hash of hashes) await c.query("SELECT app.lock_line_owner('line',$1)", [hash]);
        for (const { e, hash } of hashedEvents) {
          const eventType = e.type === "block" ? "unfollow" : e.type, friend = friendAfter(e.type);
          const r = await c.query("SELECT app.b033_webhook_record($1,$2,$3,$4,$5,$6) AS applied",
            [channel, e.webhookEventId, eventType, new Date(e.timestamp), hash, friend]);
          if (r.rows[0].applied) {
            // Speaking in a group is not a one-to-one contact with the official account.
            if (friend !== false && e.source?.userId && !shared(e)) {
              await rememberVerifiedRecipientOn(c, {
                orgId: org, channelId: channel, providerId: context.line_provider_id,
                subject: e.source.userId, identityPepper: secrets.identityPepper, eventAt: new Date(e.timestamp),
              });
            }
          }
          const entry = { e, fresh: r.rows[0].applied === true };
          recorded.push(entry);
        }
        return recorded;
      });
      let applied: Recorded[] | null, failed = false;
      try { applied = await save(events); } catch (error) {
        // Each person by themselves, so that one who can't be saved now doesn't cost the others theirs. LINE gets a 503 and
        // sends the delivery again; what is saved then is neither saved nor answered twice.
        const people = Map.groupBy(events, e => e.source?.userId ?? "");
        if (people.size < 2) throw error;
        applied = [];
        for (const own of people.values()) {
          try {
            const saved = await save(own);
            if (!saved) return response(404);
            applied.push(...saved);
          } catch { failed = true; }
        }
        applied.sort((a, b) => events.indexOf(a.e) - events.indexOf(b.e));
      }
      if (!applied) return response(404);
      // On Workers this goes on after the 200, so a slow answer never makes LINE send the events again.
      const known = { channelId: channel, providerId: context.line_provider_id, identityPepper: secrets.identityPepper, destination: secrets.destination };
      // Once for each group of this delivery, by its newest event.
      const groups = new Map(applied.filter(({ e, fresh }) => fresh && shared(e)).map(one => [JSON.stringify(one.e.source && { ...one.e.source, userId: undefined }), one]));
      // Only after the answers: one of these messages may hold the code that makes the group known.
      const leave = deps.leave, answered = answerEvents(applied, known, deps);
      await finishAfterResponse(leave ? answered.then(() => Promise.all([...groups.values()].map(({ e, fresh }) => leave(e, known, fresh)))) : answered);
      return response(failed ? 503 : 200);
    } catch { return response(503); } // Never log raw DB/provider errors or private webhook material.
  };
}
