import { ownerGroupCopy as copy } from "@/i18n/lanes/line-owner-group";
import { taipeiToday } from "../../money";
import { startLink, startTokenHash, startTokenOf } from "../group-link";
import type { HelperEvent } from "../helper/events";
import { cardMessage, textMessage } from "../helper/messages";
import type { HelperAnswer } from "../helper/respond";
import type { LineReplyAction, LineReplyMessage } from "../transport";
import { buildLiffUrl, LIFF_ID } from "../liff-url";
import { createGroupLook, type GroupLook } from "./look";
import { createGroupMembers, type GroupMembers } from "./members";
import { alike, askedNames, askedOf, choiceMessage, confirm, gone, lost, mayList, nextStep, noRepair, pressedOf, start, sealed, stillHere, type OwnerChoosing, type OwnerOption, type OwnerPick } from "./choice";
import type { OwnerPlace } from "./places";
import type { OwnerHeard, OwnerQuestion, OwnerReader } from "./read";
import { ownerGroupStore, type OwnerAsked, type OwnerGroupStep, type OwnerGroupStore } from "./store";
import { ownerAnswer } from "./words";

type At = { channelId: string; group: string; person: string | null; /** The server's key behind the button's token. */ pepper: string; /** Who joined or left, as hashes. */ people?: string[]; readBy?: number };
/** null = not a group of owners: the caller goes on as if this file weren't there. */
export type OwnerGroupResponder = (event: HelperEvent, at: At, fresh: boolean) => Promise<HelperAnswer | null>;
const SILENT: HelperAnswer = { messages: [] };
/** What an owner writes to end the answers about their homes. The notice names it. */
export const OWNER_STOP = copy.stopSentence;
/** No owner is known in this group, or all have stopped: a choice would lead nowhere. */
const NO_HOME = { text: copy.noHome, options: [] };

/**
 * PLT-60, a LINE group of owners. When the account joins it shows the button that starts the group: whoever is recognised starts it with the tap, everybody
 * else signs in on our page. Until then no text is looked at but this button's own sentence. Then the helper says the notice and answers three
 * questions about the homes of the owners it knows here, whoever asks. PLT-84: it answers at once only what the closed list and the AI read the same way; whatever else was
 * asked is shown back with buttons, and a press is answered with the data of that moment and read by nobody. Only a message that LINE itself marks as a call by @ is read; of
 * all other messages only one sentence of ours is recognised, the one that ends the answers about somebody's homes. With the AI down, slow or over its limit a call gets the
 * buttons; what isn't a call gets silence. Nobody's words are stored or logged. `keep` tries again what LINE tells only once.
 */
export function createOwnerGroup(deps: { store?: OwnerGroupStore; look?: GroupLook; members?: GroupMembers; log: (code: string) => void; read: OwnerReader; today?: () => string;
  startLink?: (token: string) => string | null; keep: <T>(run: () => Promise<T>, code: string) => Promise<T | null> }): OwnerGroupResponder {
  const store = deps.store ?? ownerGroupStore, look = deps.look ?? createGroupLook(), members = deps.members ?? createGroupMembers({ store, log: deps.log });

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
  /** Only once the group has been told does the helper ask LINE which owners are in it, and only after everything else of this delivery is done. */
  const notice = (round: number, { channelId, group, pepper }: At, groupId: string, ...first: LineReplyMessage[]): HelperAnswer =>
    ({ messages: [...first, textMessage(copy.notice)], accepted: async () => { await deps.keep(() => store.told(channelId, group, round), "owner_group_told_not_saved"); }, after: readBy => members({ channelId, group, groupId, pepper, readBy }) });
  /** An owner's end. Somebody we can't name may be an owner whom the company added, so for them all of those pause (`paused`). It depends on no model, no limit of the day and no policy, and the answer says so when it couldn't be saved, or when it can't be any owner we know (`unclear`): then nothing has ended. */
  async function stopped({ channelId, group, person }: At, silent: boolean): Promise<HelperAnswer> {
    const done = await deps.keep(() => store.stop(channelId, group, person), "owner_group_stop_not_saved");
    if (silent || done === "noted") return SILENT;
    if (done === "unclear") return { messages: [textMessage(copy.stopUnclear)], accepted: async () => { await deps.keep(() => store.stopTold(channelId, group), "owner_group_stop_told_not_saved"); } };
    return { messages: [textMessage(done === "stopped" ? copy.stopped : done === "paused" ? copy.stopAsked : copy.stopFailed)] };
  }
  /** The button's sentence. Whoever isn't recognised gets the way to our page, in the same words for everybody. */
  async function tapped(at: At, when: Date, groupId: string): Promise<HelperAnswer> {
    const said = await quick(() => store.tap(at.channelId, at.group, at.person, when), "owner_group_tap_not_saved");
    if (said?.do === "tell") return notice(said.round, at, groupId, textMessage(copy.started));
    const uri = said?.do === "card" ? button(at, new Date(said.joined)).uri : null;
    return uri ? { messages: [cardMessage([copy.signIn], [{ type: "uri", label: copy.signInButton, uri }])] } : SILENT;
  }
  /** One card, or one sentence without buttons. */
  async function show(card: { text: string; options: OwnerOption[]; row?: number }, places: readonly OwnerPlace[], { channelId, group, person }: At, when: Date): Promise<HelperAnswer> {
    const id = await store.card(channelId, group, person, when, card.text, card.options.map(one => sealed(one.pick, places)));
    return id ? { messages: [choiceMessage(card, id)], still: () => store.cardHolds(id, channelId, group, person, when),
      accepted: async () => { await deps.keep(() => store.answered(id), "owner_group_answered_not_saved"); } } : SILENT;
  }
  /** The answer itself, with the data of this moment. `pick` null = no home may be named here now, and the database says so without one. */
  async function tell(question: OwnerQuestion, pick: OwnerPick | null, by: OwnerChoosing, pressed: boolean, at: At, when: Date): Promise<HelperAnswer> {
    const { places, today } = by, { channelId, group, person } = at;
    const asked: OwnerAsked = pick ? askedOf(pick, places) : { question, month: null, about: { units: [], rooms: [] }, broken: null }, got = await store.reply(channelId, group, person, when, asked, pressed);
    if (!got) return SILENT;
    // Both count towards the day. Without room for the card the answer itself is said.
    const instead = pick && noRepair(pick, got.facts, by), choice = instead ? await show(instead, places, at, when) : SILENT;
    if (choice !== SILENT) return choice;
    const entry = await store.entry(channelId, got.orgId), liffId = entry && LIFF_ID.test(entry.liffId) ? entry.liffId : null;
    const link = entry && liffId ? (next: string) => buildLiffUrl({ liffId, mode: entry.mode, portal: "owner", orgId: got.orgId, next }) : null;
    const message = ownerAnswer(question, got.facts.kind === "button" && got.facts.month ? got.facts.month : asked.until ? null : asked.month, pick && askedNames(pick, places), got.facts, link, today, pick ? alike(pick, places) : []);
    if (!message) { deps.log("owner_group_no_link"); return SILENT; }
    return { messages: [message], still: () => store.replyHolds(got.id, channelId, group, person, when, asked),
      accepted: async () => { await deps.keep(() => store.answered(got.id), "owner_group_answered_not_saved"); } };
  }
  const old = (places: readonly OwnerPlace[], at: At, when: Date) => show({ text: copy.expired, options: [] }, places, at, when);
  /** What comes next: the answer, when everything is known and nobody has to confirm it, or the next card. */
  async function go(heard: OwnerHeard, pressed: boolean, groupId: string, lineGroup: string, at: At, when: Date, today: string): Promise<HelperAnswer> {
    const question = "lost" in heard ? heard.question : heard.pick.question;
    // Whoever LINE hasn't been asked about today holds every home's name back, so it is asked now, while nothing in the database waits for it.
    await members({ channelId: at.channelId, group: at.group, groupId: lineGroup, pepper: at.pepper, readBy: at.readBy });
    // LINE may just have told us about an owner who is here, or has left: the homes are those of now, for the button, the card and the answer.
    const here = await store.choosing(groupId), places = await store.places(groupId);
    if (!here || !places) return SILENT;
    if (pressed && "pick" in heard && !stillHere(heard.pick, places)) return old(places, at, when);
    if (!places.length) return empty(groupId, at, when);
    const by = { places, today, lists: mayList(here.owners), several: here.owners > 1 };
    if (!here.open) return tell(question, null, by, pressed, at, when);
    const step = "lost" in heard ? lost(heard.lost, question, by) : gone(heard.pick, places) ? lost("nowhere", question, by) : nextStep(heard.pick, by);
    if (!("done" in step)) return show(step, places, at, when);
    return pressed || ("sure" in heard && heard.sure) ? tell(question, step.done, by, pressed, at, when) : show(confirm(step.done, by), places, at, when);
  }
  /** The homes this group is about. Without any, LINE is asked first who is in it: an owner may have connected their LINE since. */
  async function homes(groupId: string, lineGroup: string, at: At): Promise<OwnerPlace[] | null> {
    const places = await store.places(groupId);
    if (!places || places.length) return places;
    await members({ channelId: at.channelId, group: at.group, groupId: lineGroup, pepper: at.pepper, readBy: at.readBy });
    return store.places(groupId);
  }
  /** A call in a group without any home. It is said only when that is certain, asked again right before it is sent; otherwise nothing, as for a group with a tenant in it. Nobody reads the message. */
  async function empty(groupId: string, at: At, when: Date): Promise<HelperAnswer> {
    const certain = async () => (await store.choosing(groupId))?.none === true;
    if (!await certain()) return SILENT;
    const answer = await show(NO_HOME, [], at, when), holds = answer.still;
    return holds ? { ...answer, still: async () => await certain() && await holds() } : answer;
  }
  /** One message that calls the helper by @. The AI reads it; when nothing is understood, or nobody could read it, the choice opens. */
  async function reply(text: string, tagged: boolean, groupId: string, lineGroup: string, at: At, when: Date): Promise<HelperAnswer> {
    const today = (deps.today ?? taipeiToday)(), places = await homes(groupId, lineGroup, at);
    if (places && !places.length) return empty(groupId, at, when);
    const people = places && await store.people(groupId);
    if (!places || !people) return SILENT;
    const heard = await deps.read({ text, tagged, today, readBy: at.readBy, places, people, mayRead: async () => { const free = await store.mayRead(groupId); if (!free) deps.log("owner_group_not_read"); return free; } });
    return heard ? go(heard, false, groupId, lineGroup, at, when, today) : show(start(copy.called), places, at, when);
  }
  /** A press. It carries a number and nothing else, nothing goes to the AI, and everything is checked anew. */
  async function press(data: string, groupId: string, lineGroup: string, at: At, when: Date): Promise<HelperAnswer> {
    const button = pressedOf(data);
    if (!button) return SILENT;
    const pick = await store.pressed(groupId, button.card, button.button), places = await homes(groupId, lineGroup, at);
    if (!places) return SILENT;
    // Without any home it is an old button, too: it sends the person to the @, and only a call is told that there is none.
    if (!pick || !places.length || !stillHere(pick, places)) return old(places, at, when);
    const { question } = pick;
    return question ? go({ pick: { ...pick, question }, sure: true }, true, groupId, lineGroup, at, when, (deps.today ?? taipeiToday)()) : show(start(), places, at, when);
  }
  /** For every message of every group: twice at once, without the long waits, so a failure here doesn't hold anybody up for long. */
  const quick = async <T>(run: () => Promise<T>, code: string): Promise<T | null> => {
    for (let n = 0; n < 2; n++) try { return await run(); } catch { /* Tried again. */ }
    deps.log(code);
    return null;
  };

  return async (event, at, fresh) => {
    const { channelId, group } = at;
    const act = (step: OwnerGroupStep | null): HelperAnswer | null => !step ? null : step.do === "tell" ? notice(step.round, at, event.groupId) : SILENT;

    // Both tables forget: the caller ends a tenants' group the same way.
    if (event.kind === "leave") { await deps.keep(() => store.removed(channelId, group, event.at), "owner_group_removed_not_saved"); return null; }
    // LINE tells it once. Saying it twice changes nothing.
    if (event.kind === "parted") return act(await deps.keep(() => store.moved(channelId, group, [...at.people ?? [], /* Nobody we know, for all we can tell. */ ...event.nameless ? [""] : []], true, event.at), "owner_group_parted_not_saved"));
    if (!fresh || event.kind === "unsend") return null;
    if (event.kind === "join") return invite(event.groupId, at, event.at);
    if (event.kind === "joined") return act(await deps.keep(() => store.moved(channelId, group, at.people ?? [], false, event.at), "owner_group_joined_not_saved"));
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
      if (step.tap && event.kind === "message" && event.raw === copy.startButton) return tapped(at, event.at, event.groupId);
      return step.text === false ? unknown() : null;
    }
    if (event.kind === "postback" && step?.do === "read") return press(event.data, step.groupId, event.groupId, at, event.at);
    if (event.kind !== "message") return act(step);
    // An owner's message, with the call or without: nothing but this one sentence is compared, and the whole message has to be it. With somebody else's @ it is said to them.
    // From anybody else it is compared only once the group has been told, and they hear that nothing has ended.
    if ((step?.stop || step?.do === "read" || step?.do === "unread") && !event.others && event.text === OWNER_STOP) return stopped(at, step?.do === "silent");
    if (step?.do !== "read" && step?.do !== "unread") return act(step);
    // THE ONE PLACE for "only with @": no text of any other message goes further.
    if (!event.called) return SILENT;
    return step.do === "read" ? reply(event.text, event.others, step.groupId, event.groupId, at, event.at) : SILENT;
  };
}
