import { svc } from "../../db";
import { linePushEntryOn, type LiffMode } from "../liff-url";
import type { OwnerQuestion } from "./read";

/** The notice for a group of owners. New meaning = new version, and every group is told again before anything is read. */
export const OWNER_GROUP_NOTICE_VERSION = "owner-group-notice-1";
/** The privacy policies that name groups and the AI. None does yet, so nobody's message is read. */
export const OWNER_GROUP_POLICIES: readonly string[] = [];

/** What may be done with this event. look = ask LINE for the group's name, tell = the notice is due, read = this person's words may be read. */
export type OwnerGroupStep = { do: "silent" } | { do: "look" } | { do: "tell"; round: number } | { do: "read"; groupId: string; contactId: string };
/** Everywhere null = this is not a group of owners; hashes only, never LINE's own numbers. */
export interface OwnerGroupStore {
  /** `person` posted a one-time code. `at` = LINE's time. */
  tie(channelId: string, group: string, person: string | null, code: string, at: Date): Promise<string | null>;
  shown(channelId: string, group: string, name: string, members: number): Promise<void>;
  heard(channelId: string, group: string, person: string | null, at: Date): Promise<OwnerGroupStep | null>;
  moved(channelId: string, group: string, people: string[], left: boolean, at: Date): Promise<OwnerGroupStep | null>;
  /** LINE accepted a reply with the notice. */
  told(channelId: string, group: string, round: number): Promise<void>;
  removed(channelId: string, group: string, at: Date): Promise<void>;
  /** One more message is about to be read by the AI. False = this group's day is full, or it was paused, ended or switched off since it was heard. */
  mayRead(groupId: string): Promise<boolean>;
  /** Checks everything again and says what may be said now. Null = nothing. `month` = YYYY-MM as the message names it. */
  answer(channelId: string, group: string, person: string | null, at: Date, question: OwnerQuestion, month: string | null): Promise<OwnerGroupSaid | null>;
  /** The same check once more, right before LINE is called. */
  holds(answerId: string, channelId: string, group: string, person: string | null, at: Date): Promise<boolean>;
  /** LINE accepted the answer. */
  answered(answerId: string): Promise<void>;
  /** The owners' LIFF entry on this channel, or null when it isn't set up. */
  entry(channelId: string, orgId: string): Promise<{ mode: LiffMode; liffId: string } | null>;
}
/** ready and not_yet are only ever said about a report, and only when everybody in the group may know. */
export type OwnerGroupSaid = { id: string; orgId: string; said: "ready" | "not_yet" | "button"; month: string | null };

const value = <T>(sql: string, params: unknown[]): Promise<T> => svc(null, async c => (await c.query<{ value: T }>(sql, params)).rows[0].value);
/** The database gateways (20261231235985, 20261231235990). Each one checks both switches, the company, the channel and the group itself. */
export const ownerGroupStore: OwnerGroupStore = {
  tie: (channel, group, person, code, at) => value("SELECT app.owner_group_tie($1,$2,$3,$4,$5) AS value", [channel, group, person, code, at]),
  shown: async (channel, group, name, members) => { await value("SELECT app.owner_group_shown($1,$2,$3,$4) AS value", [channel, group, name, members]); },
  heard: (channel, group, person, at) => value("SELECT app.owner_group_heard($1,$2,$3,$4,$5,$6) AS value", [channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, OWNER_GROUP_POLICIES]),
  moved: (channel, group, people, left, at) => value("SELECT app.owner_group_moved($1,$2,$3,$4,$5) AS value", [channel, group, people, left, at]),
  told: async (channel, group, round) => { await value("SELECT app.owner_group_told($1,$2,$3,$4) AS value", [channel, group, OWNER_GROUP_NOTICE_VERSION, round]); },
  removed: async (channel, group, at) => { await value("SELECT app.owner_group_removed($1,$2,$3) AS value", [channel, group, at]); },
  mayRead: groupId => value("SELECT app.owner_group_read($1) AS value", [groupId]),
  answer: (channel, group, person, at, question, month) => value("SELECT app.owner_group_answer($1,$2,$3,$4,$5,$6,$7,$8) AS value",
    [channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, OWNER_GROUP_POLICIES, question, month && `${month}-01`]),
  holds: (answerId, channel, group, person, at) => value("SELECT app.owner_group_answer_holds($1,$2,$3,$4,$5,$6,$7) AS value",
    [answerId, channel, group, person, at, OWNER_GROUP_NOTICE_VERSION, OWNER_GROUP_POLICIES]),
  answered: async answerId => { await value("SELECT app.owner_group_answered($1) AS value", [answerId]); },
  entry: (channel, org) => svc(null, async c => {
    const legacy = (await c.query<{ id: string | null }>("SELECT liff_id_owner AS id FROM public.line_channels WHERE id=$1", [channel])).rows[0]?.id ?? null;
    const entry = await linePushEntryOn(c, org, "owner", channel, legacy);
    return entry.liffId ? { mode: entry.mode, liffId: entry.liffId } : null;
  }),
};
