import { directCopy } from "@/i18n/lanes/line-direct";
import { ABILITIES } from "../assistant/abilities";
import { createReader, type Reading } from "../assistant/reader";
import { consentCoversCurrent, effectiveConsent } from "../consent";
import { taipeiToday } from "../money";
import { tenantThreadCreateOn } from "../tenant-thread";
import { readLineConfig } from "./config";
import { directContext, type DirectContext } from "./direct-store";
import type { AiDeps } from "./helper/ai-call";
import { cardMessage, textMessage } from "./helper/messages";
import type { HelperResponder } from "./helper/respond";
import { providerUserHash } from "./identity-hash";
import { buildLiffUrl, LIFF_ID } from "./liff-url";
import type { LineReplyMessage } from "./transport";

const abilities = ABILITIES.map(one => one.name);
const READ_MS = 8_000, MIN_READ_MS = 250;
const unavailable: Reading = { status: "unavailable" };

function reply(reading: Reading, person: DirectContext, liffId: string): LineReplyMessage | null {
  const copy = directCopy(person.locale);
  const button = (label: string, next: string) => ({ type: "uri" as const, label, uri: buildLiffUrl({ liffId, portal: "tenant", next }) });
  const view = () => button(copy.view, "/t/pay"), submit = () => button(copy.submit, "/t/pay?report=1");
  const repairReply = (): LineReplyMessage | null => null;
  if (reading.status === "unavailable") return cardMessage([copy.unavailable], [view(), submit(), button(copy.repair, "/t/repair?new=1")]);
  if (reading.status !== "ok") return null;
  for (const { ability } of reading.wishes) {
    if (ability === "tenant.rent.state") return cardMessage([copy.rent], [view()]);
    if (ability === "tenant.payment.report") return cardMessage([copy.report], [submit()]);
    if (ability === "company.contact") {
      const box = person.personas.length === 1 && person.personas[0] === "tenant" && person.companies === 1 &&
        (person.allThreads === true || person.allThreads === false && person.orgId && tenantThreadCreateOn(person.threadGlobal, person.threadFlags, person.orgId));
      return box ? cardMessage([copy.messages], [button(copy.send, "/t/messages")]) : textMessage(copy.contact);
    }
    if (ability.startsWith("tenant.repair.")) {
      const message = repairReply();
      if (message) return message;
    }
  }
  return null;
}

type DirectDeps = Pick<AiDeps, "env" | "spend" | "fetch" | "log"> & { context?: typeof directContext };
export function createDirectResponder(deps: DirectDeps = {}): HelperResponder {
  const log = deps.log ?? (code => { console.warn("assistant_direct", code); });
  const read = createReader({ env: deps.env, spend: deps.spend, fetch: deps.fetch, log, purpose: "direct" });
  async function understand(text: string, readBy: number): Promise<Reading> {
    const left = Math.floor(Math.min(READ_MS, readBy - performance.now()));
    if (left < MIN_READ_MS) return unavailable;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<Reading>(resolve => { timer = setTimeout(() => { resolve(unavailable); stop.abort(); }, left); });
      return await Promise.race([read({ text, abilities, today: taipeiToday(), signal: stop.signal }), late]);
    } catch { return unavailable; } finally { clearTimeout(timer); }
  }
  return {
    async answer(event, channel, fresh, readBy = Infinity) {
      const env = deps.env ?? process.env;
      if (env.CONDOLA_ENV !== "staging" || !readLineConfig(env).platformEnabled || !fresh || event.deliveryContext?.isRedelivery ||
        event.source?.type !== "user" || !event.source.userId || !event.replyToken || event.type !== "message" ||
        event.message?.type !== "text" || typeof event.message.text !== "string") return { messages: [] };
      const hash = providerUserHash(channel.providerId, event.source.userId, channel.identityPepper);
      const person = await (deps.context ?? directContext)(channel.channelId, hash);
      if (!person || !consentCoversCurrent(effectiveConsent({ consent: person.consent }, null))) return { messages: [] };
      if (!person.liffId || !LIFF_ID.test(person.liffId)) { log("no_link"); return { messages: [] }; }
      const message = reply(await understand(event.message.text, readBy), person, person.liffId);
      return { messages: message ? [message] : [] };
    },
  };
}
