import { svc } from "../../db";
import { linePushEntryOn, type LiffMode } from "../liff-url";
import type { OwnerQuestion } from "./read";

/** The notice for a group of owners. New meaning = new version, and every group is told again before anything is read. */
export const OWNER_GROUP_NOTICE_VERSION = "owner-group-notice-3";
/** The privacy policies that name groups and the AI. None does yet, so nobody's message is read. */
export const OWNER_GROUP_POLICIES: readonly string[] = [];

/** What may be done with this event. look = the button waits (`name` = LINE's name for the group is missing, `tap` = our own sentence in the button starts it, `text` = a tenants' code may be posted here, so the text goes on to it), tell = the notice is due, read = this person's words may be read, unread = they may not, but whoever calls the helper by @ gets the one fixed reply. */
/** unknown = nobody has set this group up, neither for owners nor for tenants. */
export type OwnerGroupStep = { do: "silent"; unknown?: boolean } | { do: "unread" } | { do: "look"; name?: boolean; tap?: boolean; text?: boolean } | { do: "tell"; round: number } | { do: "read"; groupId: string };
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
  /** People joined who haven't seen the notice. */
  joined(channelId: string, group: string): Promise<OwnerGroupStep | null>;
  /** LINE accepted a reply with the notice. */
  told(channelId: string, group: string, round: number): Promise<void>;
  removed(channelId: string, group: string, at: Date): Promise<void>;
  /** One more message is about to be read by the AI. False = this group's day is full, or it was ended or switched off since it was heard. */
  mayRead(groupId: string): Promise<boolean>;
  /** Checks everything again and counts the answer. Null = say nothing. `month` = YYYY-MM as the message names it. */
  answer(channelId: string, group: string, person: string | null, at: Date, question: OwnerQuestion, month: string | null): Promise<OwnerGroupSaid | null>;
  /** LINE marked a call by @, and there is no answer for it. Counts the fixed reply; null = say nothing. */
  called(channelId: string, group: string, person: string | null, at: Date): Promise<string | null>;
  /** The same check once more, right before LINE is called. */
  holds(answerId: string, channelId: string, group: string, person: string | null, at: Date): Promise<boolean>;
  /** LINE accepted the answer. */
  answered(answerId: string): Promise<void>;
  /** The owners' LIFF entry on this channel, or null when it isn't set up. */
  entry(channelId: string, orgId: string): Promise<{ mode: LiffMode; liffId: string } | null>;
}
export type OwnerGroupTap = { do: "silent" } | { do: "tell"; round: number } | { do: "card"; joined: number };
/** Which company's page the button opens, and for which month. Nothing about its state. */
export type OwnerGroupSaid = { id: string; orgId: string; month: string | null };

const value = <T>(sql: string, params: unknown[]): Promise<T> => svc(null, async c => (await c.query<{ value: T }>(sql, params)).rows[0].value);
/** The database gateways (20261231235985, 20261231235990, 20270101000020). Each one checks both switches, the company, the channel and the group itself. */
export const ownerGroupStore: OwnerGroupStore = {
  invite: (channel, group, token, at) => value("SELECT app.owner_group_invite($1,$2,$3,$4) AS value", [channel, group, token, at]),
  tappable: token => value("SELECT app.owner_group_tappable($1) AS value", [token]),
  tap: (channel, group, person, at) => value("SELECT app.owner_group_tap($1,$2,$3,$4) AS value", [channel, group, person, at]),
  named: async (channel, group, name) => { await value("SELECT app.owner_group_named($1,$2,$3) AS value", [channel, group, name]); },
  heard: (channel, group, person, at) => value("SELECT app.owner_group_heard($1,$2,$3,$4,$5,$6) AS value", [channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, OWNER_GROUP_POLICIES]),
  joined: (channel, group) => value("SELECT app.owner_group_joined($1,$2) AS value", [channel, group]),
  told: async (channel, group, round) => { await value("SELECT app.owner_group_told($1,$2,$3,$4) AS value", [channel, group, OWNER_GROUP_NOTICE_VERSION, round]); },
  removed: async (channel, group, at) => { await value("SELECT app.owner_group_removed($1,$2,$3) AS value", [channel, group, at]); },
  mayRead: groupId => value("SELECT app.owner_group_read($1) AS value", [groupId]),
  answer: (channel, group, person, at, question, month) => value("SELECT app.owner_group_answer($1,$2,$3,$4,$5,$6,$7,$8) AS value",
    [channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, OWNER_GROUP_POLICIES, question, month && `${month}-01`]),
  called: (channel, group, person, at) => value("SELECT app.owner_group_called($1,$2,$3,$4,$5,$6) AS value", [channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, OWNER_GROUP_POLICIES]),
  holds: (answerId, channel, group, person, at) => value("SELECT app.owner_group_answer_holds($1,$2,$3,$4,$5,$6,$7) AS value",
    [answerId, channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, OWNER_GROUP_POLICIES]),
  answered: async answerId => { await value("SELECT app.owner_group_answered($1) AS value", [answerId]); },
  entry: (channel, org) => svc(null, async c => {
    const legacy = (await c.query<{ id: string | null }>("SELECT liff_id_owner AS id FROM public.line_channels WHERE id=$1", [channel])).rows[0]?.id ?? null;
    const entry = await linePushEntryOn(c, org, "owner", channel, legacy);
    return entry.liffId ? { mode: entry.mode, liffId: entry.liffId } : null;
  }),
};
