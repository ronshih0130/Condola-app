import { ownerGroupCopy as copy } from "@/i18n/lanes/line-owner-group";
import { taipeiToday } from "../../money";
import { startLink, startTokenHash, startTokenOf } from "../group-link";
import type { HelperEvent } from "../helper/events";
import { cardMessage, textMessage } from "../helper/messages";
import type { HelperAnswer } from "../helper/respond";
import type { LineReplyAction, LineReplyMessage } from "../transport";
import { buildLiffUrl, LIFF_ID } from "../liff-url";
import { createGroupLook, type GroupLook } from "./look";
import type { OwnerQuestion, OwnerReader } from "./read";
import { ownerGroupStore, type OwnerGroupStep, type OwnerGroupStore } from "./store";

type At = { channelId: string; group: string; person: string | null; /** The server's key behind the button's token. */ pepper: string; readBy?: number };
/** null = not a group of owners: the caller goes on as if this file weren't there. */
export type OwnerGroupResponder = (event: HelperEvent, at: At, fresh: boolean) => Promise<HelperAnswer | null>;
const SILENT: HelperAnswer = { messages: [] };

/** One sentence and its button, the same for whoever asks. No state, amount, tenant or home: this function never gets one. */
export function ownerAnswer(question: OwnerQuestion, month: string | null, link: (next: string) => string, today: string): LineReplyMessage {
  const card = (text: string, label: string, next: string) => cardMessage([text], [{ type: "uri", label, uri: link(next) }]);
  if (question !== "report") return card(question === "paid" ? copy.paid : copy.repair, copy.homes, "/o");
  if (!month) return card(copy.reportAny, copy.report, "/o/statements");
  const [year, number] = month.split("-"), name = `${year === today.slice(0, 4) ? "" : `${year} 年 `}${Number(number)}`;
  return card(copy.reportMonth.replace("{month}", name), copy.report, `/o/statements?month=${month}`);
}

/**
 * PLT-60, a LINE group of owners. When the account joins it shows the button that starts the group: whoever is recognised starts it with the tap, everybody
 * else signs in on our page. Until then no text is looked at but this button's own sentence. Then the helper says the notice and answers three
 * questions with a sentence and a button. Whoever calls it by @ and gets no answer reads one fixed sentence. Everything else is silence, also when the AI is
 * down, slow, over its limit or unsure. Nobody's words are stored or logged. `keep` tries again what LINE tells only once.
 */
export function createOwnerGroup(deps: { store?: OwnerGroupStore; look?: GroupLook; log: (code: string) => void; read: OwnerReader; today?: () => string;
  startLink?: (token: string) => string | null; keep: <T>(run: () => Promise<T>, code: string) => Promise<T | null> }): OwnerGroupResponder {
  const store = deps.store ?? ownerGroupStore, look = deps.look ?? createGroupLook();

  const name = async (channelId: string, group: string, groupId: string) => {
    const seen = await look(channelId, groupId);
    if (seen) await deps.keep(() => store.named(channelId, group, seen), "owner_group_name_not_saved"); else deps.log("owner_group_no_name");
  };
  const button = ({ channelId, group, pepper }: At, joined: Date) => { const token = startTokenOf(pepper, channelId, group, joined); return { token, uri: (deps.startLink ?? startLink)(token) }; };
  /** The button. A tap posts its sentence in the tapper's name, which is how LINE tells us who it was; without that switch it opens our page. */
  async function invite(groupId: string, at: At, when: Date): Promise<HelperAnswer | null> {
    const { channelId, group } = at, { token, uri } = button(at, when);
    if (!uri) { deps.log("owner_group_no_link"); return null; }
    if (await deps.keep(() => store.invite(channelId, group, startTokenHash(token), when), "owner_group_invite_not_saved") !== true) return null;
    await name(channelId, group, groupId);
    // null = we couldn't tell. Then the sentence that holds in both cases, and the button that always works.
    const tap = await quick(() => store.tappable(startTokenHash(token)), "owner_group_tap_unknown");
    const action: LineReplyAction = tap ? { type: "message", label: copy.startButton, text: copy.startButton } : { type: "uri", label: copy.startButton, uri };
    return { messages: [cardMessage([tap === false ? copy.start : copy.startTap], [action])] };
  }
  const notice = (round: number, { channelId, group }: At, ...first: LineReplyMessage[]): HelperAnswer =>
    ({ messages: [...first, textMessage(copy.notice)], accepted: async () => { await deps.keep(() => store.told(channelId, group, round), "owner_group_told_not_saved"); } });
  /** The button's sentence. Whoever isn't recognised gets the way to our page, in the same words for everybody. */
  async function tapped(at: At, when: Date): Promise<HelperAnswer> {
    const said = await quick(() => store.tap(at.channelId, at.group, at.person, when), "owner_group_tap_not_saved");
    if (said?.do === "tell") return notice(said.round, at, textMessage(copy.started));
    const uri = said?.do === "card" ? button(at, new Date(said.joined)).uri : null;
    return uri ? { messages: [cardMessage([copy.signIn], [{ type: "uri", label: copy.signInButton, uri }])] } : SILENT;
  }
  /** One message of an owner whose words may be read. */
  async function reply(text: string, groupId: string, { channelId, group, person, readBy }: At, when: Date): Promise<HelperAnswer> {
    const today = (deps.today ?? taipeiToday)();
    const wish = await deps.read({ text, today, readBy, mayRead: async () => { const free = await store.mayRead(groupId); if (!free) deps.log("owner_group_not_read"); return free; } });
    if (!wish) return SILENT;
    const got = await store.answer(channelId, group, person, when, wish.question, wish.month);
    if (!got) return SILENT;
    const entry = await store.entry(channelId, got.orgId);
    if (!entry || !LIFF_ID.test(entry.liffId)) { deps.log("owner_group_no_link"); return SILENT; }
    const link = (next: string) => buildLiffUrl({ liffId: entry.liffId, mode: entry.mode, portal: "owner", orgId: got.orgId, next });
    return { messages: [ownerAnswer(wish.question, got.month, link, today)], still: () => store.holds(got.id, channelId, group, person, when),
      accepted: async () => { await deps.keep(() => store.answered(got.id), "owner_group_answered_not_saved"); } };
  }
  /** The one fixed reply to a call by @. LINE's mark brings it, never the words, and it is the same for everybody. */
  async function called({ channelId, group, person }: At, when: Date): Promise<HelperAnswer> {
    const id = await store.called(channelId, group, person, when);
    return id ? { messages: [textMessage(copy.called)], still: () => store.holds(id, channelId, group, person, when),
      accepted: async () => { await deps.keep(() => store.answered(id), "owner_group_answered_not_saved"); } } : SILENT;
  }
  /** For every message of every group: twice at once, without the long waits, so a failure here doesn't hold anybody up for long. */
  const quick = async <T>(run: () => Promise<T>, code: string): Promise<T | null> => {
    for (let n = 0; n < 2; n++) try { return await run(); } catch { /* Tried again. */ }
    deps.log(code);
    return null;
  };

  return async (event, at, fresh) => {
    const { channelId, group } = at;
    const act = (step: OwnerGroupStep | null): HelperAnswer | null => !step ? null : step.do === "tell" ? notice(step.round, at) : SILENT;

    // Both tables forget: the caller ends a tenants' group the same way.
    if (event.kind === "leave") { await deps.keep(() => store.removed(channelId, group, event.at), "owner_group_removed_not_saved"); return null; }
    if (!fresh || event.kind === "unsend" || event.kind === "parted") return null;
    if (event.kind === "join") return invite(event.groupId, at, event.at);
    if (event.kind === "joined") return act(await deps.keep(() => store.joined(channelId, group), "owner_group_joined_not_saved"));
    let known = false;
    const step = await quick(async () => { const said = await store.heard(channelId, group, at.person, event.at); known = true; return said; }, "owner_group_heard_not_saved");
    // We couldn't ask whose group this is, so nobody looks at the words, the tenants' helper neither.
    if (!known) return event.kind === "message" || event.kind === "edit" ? { messages: [], unread: true } : null;
    // The one trace of such a message: that one came. No words, no numbers.
    const unknown = (): HelperAnswer => { deps.log("group_not_set_up"); return SILENT; };
    if (step?.do === "silent" && step.unknown) return unknown();
    if (step?.do === "look") {
      if (step.name !== false) await name(channelId, group, event.groupId);
      // Nothing but this one sentence of our own is compared, and the whole message has to be it.
      if (step.tap && event.kind === "message" && event.raw === copy.startButton) return tapped(at, event.at);
      return step.text === false ? unknown() : null;
    }
    if (event.kind !== "message") return act(step);
    // Tapped once more after the start: no answer, and not for the AI.
    if (step?.do === "read" && event.raw === copy.startButton) return SILENT;
    const answer = step?.do === "read" ? await reply(event.text, step.groupId, at, event.at) : act(step);
    return event.called && (step?.do === "unread" || (step?.do === "read" && !answer?.messages.length)) ? called(at, event.at) : answer;
  };
}
