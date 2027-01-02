import { svc } from "../../db";
import { linePushEntryOn, type LiffMode } from "../liff-url";
import { PRIVACY_VERSION } from "../../legal-versions";
import type { OwnerPick } from "./choice";
import type { OwnerAbout, OwnerPlace } from "./places";
import type { OwnerBroken, OwnerQuestion } from "./read";

/** The notice for a group of owners. New meaning = new version, and every group is told again before anything is read. */
export const OWNER_GROUP_NOTICE_VERSION = "owner-group-notice-7";
/** The privacy policies that say: whoever calls the helper by @ in a group of owners, connected or not, is read by the AI, and what the group is told. The placeholder stands for the approved text until the release sets its date, here as well as in PRIVACY_VERSION; a name that isn't PRIVACY_VERSION lets nobody be read. */
export const OWNER_GROUP_POLICIES: readonly string[] = ["2099-12-31"];
/** Does this notice say that sums can be read in the group? Without it the database is asked for none, whatever its own switch says.
 * It does, so no group starts while that switch is off for the company (app.owner_group_waiting, app.staff_line_channel). */
export const OWNER_GROUP_NOTICE_SUMS: boolean = true;
/** The one in force, if it says so. An older one that did doesn't count. */
const inForce = OWNER_GROUP_POLICIES.filter(version => version === PRIVACY_VERSION);

/** What may be done with this event. look = the button waits (`name` = LINE's name for the group is missing, `tap` = our own sentence in the button starts it, `text` = a tenants' code may be posted here, so the text goes on to it), tell = the notice is due, read = a message that calls the helper by @ may be read, unread = not even that: no policy in force allows it, so nothing is answered either.
 * unknown = nobody has set this group up, neither for owners nor for tenants. stop = this person is an owner here, so their message is compared with OWNER_STOP. */
export type OwnerGroupStep = ({ do: "silent"; unknown?: boolean } | { do: "unread" } | { do: "look"; name?: boolean; tap?: boolean; text?: boolean } | { do: "tell"; round: number } | { do: "read"; groupId: string }) & { stop?: boolean };
/** Somebody LINE should be asked about. `needed` = no home may be mentioned before that. `recipient` is encrypted. */
export type OwnerGroupAsk = { groupId: string; identityId: string; needed: boolean; recipient: string; hash: string; providerId: string };
/** Everywhere null = this is not a group of owners; hashes only, never LINE's own numbers. */
export interface OwnerGroupStore {
  /** The account was added. True = show the button with this token. `at` = LINE's time. */
  invite(channelId: string, group: string, token: string, at: Date): Promise<boolean>;
  /** Does this card get the button that is tapped, and not only one that opens our page? Written down first: only such a group's messages are compared with the button's sentence. */
  tappable(token: string): Promise<boolean | null>;
  /** Our own sentence came from this person. tell = started, card = the way to our page (`joined` = when the account came), null = nothing waits here. */
  /** `person` null = LINE didn't say who it was. */
  /** person null = LINE didn't say who it was: the card, as for everybody who isn't recognised. */
  tap(channelId: string, group: string, person: string | null, at: Date): Promise<OwnerGroupTap | null>;
  named(channelId: string, group: string, name: string): Promise<void>;
  heard(channelId: string, group: string, person: string | null, at: Date): Promise<OwnerGroupStep | null>;
  /** People joined, who haven't seen the notice, or left. Only those connected to the company are noted. */
  moved(channelId: string, group: string, people: string[], left: boolean, at: Date): Promise<OwnerGroupStep | null>;
  /** The sentence that ends the answers about somebody's homes. stopped = it was an owner we know, paused = it may be one the company added, unclear = it can't be any we know, so nothing has ended, noted = the same and the group was told so a moment ago. */
  stop(channelId: string, group: string, person: string | null): Promise<"stopped" | "paused" | "unclear" | "noted" | null>;
  /** LINE has taken the reply to `unclear`. */
  stopTold(channelId: string, group: string): Promise<void>;
  toAsk(channelId: string, group: string): Promise<OwnerGroupAsk[]>;
  /** What LINE said about them; `at` = our clock, before asking. */
  asked(groupId: string, inside: string[], outside: string[], at: Date): Promise<void>;
  /** LINE accepted a reply with the notice. */
  told(channelId: string, group: string, round: number): Promise<void>;
  removed(channelId: string, group: string, at: Date): Promise<void>;
  /** One more message is about to be read by the AI. False = this group's day is full, or it was ended or switched off since it was heard. */
  mayRead(groupId: string): Promise<boolean>;
  /** The homes and rooms this group is about, with their names. Null = nothing may be read here now. */
  places(groupId: string): Promise<OwnerPlace[] | null>;
  /** The names of the people around these homes, to take them out of one message. Never logged, never kept. */
  people(groupId: string): Promise<string[] | null>;
  /** How many owners the helper knows here now, and whether a home may be named at all: not with a tenant or vendor in the group, nor before LINE has been asked who is there. `none` = it is certain that no home is left. Null = the group has ended. */
  choosing(groupId: string): Promise<{ owners: number; open: boolean; none: boolean } | null>;
  /** Checks everything again and counts the answer. Null = say nothing. `pressed` = a button asked, and not a message. */
  reply(channelId: string, group: string, person: string | null, at: Date, asked: OwnerAsked, pressed: boolean): Promise<{ id: string; orgId: string; facts: OwnerFacts } | null>;
  /** Would the same be said now? Asked right before LINE is called. */
  replyHolds(answerId: string, channelId: string, group: string, person: string | null, at: Date, asked: OwnerAsked): Promise<boolean>;
  /** Counts one card and keeps what its buttons stand for, for a day. An empty list = only a sentence. The id is what the buttons carry; null = say nothing. */
  card(channelId: string, group: string, person: string | null, at: Date, text: string, picks: readonly OwnerPick[]): Promise<string | null>;
  /** What a button stands for. Null = the card is too old, or it isn't this group's. */
  pressed(groupId: string, card: string, button: number): Promise<OwnerPick | null>;
  /** The check once more, right before the card goes to LINE. */
  cardHolds(answerId: string, channelId: string, group: string, person: string | null, at: Date): Promise<boolean>;
  /** LINE accepted the answer. */
  answered(answerId: string): Promise<void>;
  /** The owners' LIFF entry on this channel, or null when it isn't set up. */
  entry(channelId: string, orgId: string): Promise<{ mode: LiffMode; liffId: string } | null>;
}
export type OwnerGroupTap = { do: "silent" } | { do: "tell"; round: number } | { do: "card"; joined: number };
/** One question. `month` and `until` = YYYY-MM. */
export type OwnerAsked = { question: OwnerQuestion; month: string | null; until?: string; about: OwnerAbout; /** What is broken, for a repair. */ broken: OwnerBroken | null };
/** How one room stands. `day` = when it was paid, reported or is due, `today` = that is today, `billed` = the month has a bill, `rest` in the smallest unit. */
export type OwnerRoom = { name: string; /** Only in an answer about several months. */ month?: string; state: "paid" | "reported" | "partial" | "open" | "no_bill" | "vacant" | "unclear" | "none"; day?: string; today?: true; billed?: true; rest?: string; currency?: string };
/** One repair. `what` = its kind as it was entered, `day` = when it was solved or closed, and for an open one when it was reported. */
export type OwnerRepair = { name: string; what: string; state: string; day: string };
type Where = { /** The names of the homes the answer is about. */ where: string[] };
/** What app.owner_group_facts says. Months are YYYY-MM, days YYYY-MM-DD. */
export type OwnerFacts = { kind: "button"; month?: string } | ({ kind: "none"; month: string; until?: string } & Where) | { kind: "which_month" } | ({ kind: "running"; month: string } & Where) | { kind: "nowhere" } | { kind: "which" } | { kind: "which_report"; month: string }
  | ({ kind: "report"; month: string; state: "ready"; day: string; sum?: string; currency?: string } & Where) | ({ kind: "report"; month: string; state: "not_yet" } & Where) | ({ kind: "rooms"; month: string; rooms: OwnerRoom[] } & Where)
  // Several months: paid = how many are, over `spaces` rooms (name = the first one's); n = how many aren't, of which five are here; blank = how many of their months have nothing; empty = the rooms that were named and have nothing at all.
  | ({ kind: "span"; month: string; until: string; paid: number; blank?: number; empty?: string[]; spaces: number; name?: string; n: number; rooms: OwnerRoom[] } & Where)
  // n = all of them, of which five are here; loose = how many more were entered without a room and could be meant; room = one was named; month and until = the months that were.
  | ({ kind: "repairs"; n: number; repairs: OwnerRepair[]; loose?: number; month?: string; until?: string } & Where) | ({ kind: "no_repair"; room?: true; loose?: number; month?: string; until?: string } & Where);

/** The database can also ask back about a year and about a room that fits several. Here that is settled before, so both are false. */
const askedAs = ({ question, month, until, about, broken }: OwnerAsked) => [question, month && `${month}-01`, until ? `${until}-01` : null, false, about.units, about.rooms, false, broken, OWNER_GROUP_NOTICE_SUMS];
const value = <T>(sql: string, params: unknown[]): Promise<T> => svc(null, async c => (await c.query<{ value: T }>(sql, params)).rows[0].value);
/** The database gateways (20261231235985, 20261231235990, 20270101000020, 20270101000030, 20270101000040, 20270101000060). Each one that reads a home's data or lets something be said checks the switches, the company, the channel and the group itself. */
export const ownerGroupStore: OwnerGroupStore = {
  invite: (channel, group, token, at) => value("SELECT app.owner_group_invite($1,$2,$3,$4) AS value", [channel, group, token, at]),
  tappable: token => value("SELECT app.owner_group_tappable($1) AS value", [token]),
  tap: (channel, group, person, at) => value("SELECT app.owner_group_tap($1,$2,$3,$4) AS value", [channel, group, person, at]),
  named: async (channel, group, name) => { await value("SELECT app.owner_group_named($1,$2,$3) AS value", [channel, group, name]); },
  heard: (channel, group, person, at) => value("SELECT app.owner_group_heard($1,$2,$3,$4,$5,$6) AS value", [channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, inForce]),
  moved: (channel, group, people, left, at) => value("SELECT app.owner_group_moved($1,$2,$3,$4,$5) AS value", [channel, group, people, left, at]),
  stop: (channel, group, person) => value("SELECT app.owner_group_stop_said($1,$2,$3) AS value", [channel, group, person]),
  stopTold: async (channel, group) => { await value("SELECT app.owner_group_unclear_told($1,$2) AS value", [channel, group]); },
  toAsk: (channel, group) => svc(null, async c => (await c.query<OwnerGroupAsk>(`SELECT group_id::text AS "groupId",identity_id::text AS "identityId",needed,recipient_id AS recipient,provider_user_hash AS hash,line_provider_id AS "providerId"
    FROM app.owner_group_to_ask($1,$2,$3)`, [channel, group, OWNER_GROUP_NOTICE_VERSION])).rows),
  asked: async (groupId, inside, outside, at) => { await value("SELECT app.owner_group_asked($1,$2::uuid[],$3::uuid[],$4) AS value", [groupId, inside, outside, at]); },
  told: async (channel, group, round) => { await value("SELECT app.owner_group_told($1,$2,$3,$4) AS value", [channel, group, OWNER_GROUP_NOTICE_VERSION, round]); },
  removed: async (channel, group, at) => { await value("SELECT app.owner_group_removed($1,$2,$3) AS value", [channel, group, at]); },
  mayRead: groupId => value("SELECT app.owner_group_read($1) AS value", [groupId]),
  places: groupId => value("SELECT app.owner_group_places($1) AS value", [groupId]),
  people: groupId => value("SELECT app.owner_group_names($1) AS value", [groupId]),
  choosing: groupId => value("SELECT app.owner_group_choosing($1,$2) AS value", [groupId, OWNER_GROUP_NOTICE_VERSION]),
  reply: (channel, group, person, at, asked, pressed) => value("SELECT app.owner_group_reply($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::uuid[],$12::uuid[],$13,$14,$15,$16) AS value",
    [channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, inForce, ...askedAs(asked), pressed]),
  replyHolds: (answerId, channel, group, person, at, asked) => value("SELECT app.owner_group_reply_holds($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::uuid[],$13::uuid[],$14,$15,$16) AS value",
    [answerId, channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, inForce, ...askedAs(asked)]),
  card: (channel, group, person, at, text, picks) => value("SELECT app.owner_group_card($1,$2,$3,$4,$5,$6,$7,$8::jsonb) AS value", [channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, inForce, text, JSON.stringify(picks)]),
  pressed: (groupId, card, button) => value("SELECT app.owner_group_pressed($1,$2,$3) AS value", [groupId, card, button]),
  cardHolds: (answerId, channel, group, person, at) => value("SELECT app.owner_group_card_holds($1,$2,$3,$4,$5,$6,$7) AS value",
    [answerId, channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, inForce]),
  answered: async answerId => { await value("SELECT app.owner_group_answered($1) AS value", [answerId]); },
  entry: (channel, org) => svc(null, async c => {
    const legacy = (await c.query<{ id: string | null }>("SELECT liff_id_owner AS id FROM public.line_channels WHERE id=$1", [channel])).rows[0]?.id ?? null;
    const entry = await linePushEntryOn(c, org, "owner", channel, legacy);
    return entry.liffId ? { mode: entry.mode, liffId: entry.liffId } : null;
  }),
};
