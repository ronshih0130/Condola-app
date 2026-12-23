import { svc } from "../../db";
import { linePushEntryOn, type LiffMode } from "../liff-url";
import { HELPER_NOTICE_VERSION } from "./config";
import type { RepairFields } from "./extract";
import type { CardAct } from "./messages";

export type HelperContext = { setupId: string; orgId: string; company: string; phone: string; isTenant: boolean };
export type HelperDraft = { id: string; version: number; state: "reading" | "ask_symptom" | "ask_time" | "review"; fields: RepairFields; presented: boolean; hasMessage: boolean };
/** One message of a tenant of the lease. reads = sent after the group was told about AI; tell = the group must be told first; gone = taken back already.
 * late = the time question after its hour: typing no longer answers it, but its buttons still work. */
export type HelperTurn = { place: string; reads: boolean; tell: boolean; gone?: boolean; draft: HelperDraft | null; late?: HelperDraft | null };
export type HelperStep = { state: "ask_symptom" | "ask_time" | "review"; fields: RepairFields; handle: string | null; called: boolean; cards: HelperCards };
/** The sentence of each button of a question or card, by its hash. */
export type HelperCards = { hash: string; act: CardAct }[];
/** unknown = no card has this sentence. unshown = LINE never confirmed the reply with this card: note that it was shown, then ask again. */
export type PressResult = { result: "confirmed"; place: string; item: string }
  | { result: "time"; place: string; id: string; version: number; fields: RepairFields } | { result: "unshown"; id: string; version: number }
  | { result: "already" | "lost" | "newer" | "not_reporter" | "not_chooser" | "needs_person" | "dropped" | "unknown" };
export type ConfirmResult = { result: "confirmed"; place: string; item: string }
  | { result: "already" | "changed" | "unsent" | "not_reporter" | "needs_typed" };
export type LiffEntry = { mode: LiffMode; liffId: string };
/** Every argument that names a group, a person, an event or a phrase is already a hash. */
export interface HelperStore {
  /** The helper joined a group. True = send the joining message. */
  greet(channelId: string, group: string): Promise<boolean>;
  /** People joined. linked = send the welcome, and read nothing until LINE took it. waiting = not set up yet. */
  joined(channelId: string, group: string, people: string[], at: Date): Promise<"linked" | "waiting" | null>;
  parted(channelId: string, group: string, people: string[], at: Date): Promise<void>;
  /** Who wrote, if not a tenant of the lease. null = not a linked group. */
  speaker(channelId: string, group: string, identity: string | null, at: Date): Promise<"unknown" | "staff" | "outsider" | "paused" | null>;
  redeem(channelId: string, group: string, identity: string, phrase: string): Promise<string>;
  context(channelId: string, group: string, identity: string | null): Promise<HelperContext | null>;
  saveUrgent(channelId: string, group: string, event: string, word: string): Promise<boolean>;
  left(channelId: string, group: string): Promise<void>;
  /** Asked before a reply with the AI notice, and given back with `told`: it no longer counts when somebody joined in between. */
  noticeRound(channelId: string, group: string): Promise<number | null>;
  /** LINE accepted a reply with the AI notice in this linked group. */
  told(channelId: string, group: string, round: number | null): Promise<void>;
  /** null = not a tenant of the group's lease, or the group is paused. */
  turn(channelId: string, group: string, identity: string, message: string, at: Date): Promise<HelperTurn | null>;
  begin(channelId: string, group: string, identity: string, message: string, text: string, at: Date, edit: boolean): Promise<{ id: string; version: number; text: string; replaced: boolean } | null>;
  answer(draftId: string, version: number, message: string, text: string, at: Date): Promise<number | null>;
  /** Saves the next question or card with the sentences of its buttons. */
  show(draftId: string, version: number, step: HelperStep): Promise<boolean>;
  /** A button's sentence came as a message. */
  press(channelId: string, group: string, identity: string | null, sentence: string, message: string, at: Date): Promise<PressResult | null>;
  /** LINE accepted the reply that shows this version. Until then it cannot be sent. */
  presented(draftId: string, version: number): Promise<boolean>;
  unclear(draftId: string, version: number): Promise<boolean>;
  drop(draftId: string, version: number, declined: boolean): Promise<boolean>;
  gone(channelId: string, group: string, message: string, edited: boolean): Promise<void>;
  /** 「要建立報修嗎？」 once a day for one matter (`offer:` and its hash); "not understood" once an hour. */
  sayOnce(channelId: string, group: string, about: "unclear" | `offer:${string}`): Promise<boolean>;
  /** The 「確認」 button of a card from before 2026-12-23. */
  confirm(channelId: string, group: string, identity: string | null, handle: string | null, at: Date): Promise<ConfirmResult | null>;
  /** The tenant's LIFF entry on this channel, or null when it is not set up. */
  entry(channelId: string, orgId: string): Promise<LiffEntry | null>;
}

const value = <T>(sql: string, params: unknown[]): Promise<T> =>
  svc(null, async c => (await c.query<{ value: T }>(sql, params)).rows[0].value);

/** The database gateways (20261231235200, 20261231235210, 20261231235540, 20261231235550). Each one checks the company flag, the channel, the lease and the end date itself. */
export const helperStore: HelperStore = {
  greet: (channel, group) => value("SELECT app.helper_group_greet($1,$2) AS value", [channel, group]),
  joined: (channel, group, people, at) => value("SELECT app.helper_group_joined($1,$2,$3,$4) AS value", [channel, group, people, at]),
  parted: async (channel, group, people, at) => { await value("SELECT app.helper_group_parted($1,$2,$3,$4) AS value", [channel, group, people, at]); },
  speaker: (channel, group, identity, at) => value("SELECT app.helper_speaker($1,$2,$3,$4) AS value", [channel, group, identity, at]),
  redeem: (channel, group, identity, phrase) => value("SELECT app.helper_group_redeem($1,$2,$3,$4) AS value", [channel, group, identity, phrase]),
  context: (channel, group, identity) => value("SELECT app.helper_group_context($1,$2,$3) AS value", [channel, group, identity]),
  saveUrgent: (channel, group, event, word) => value("SELECT app.helper_urgent_save($1,$2,$3,$4) AS value", [channel, group, event, word]),
  left: async (channel, group) => { await value("SELECT app.helper_group_left($1,$2) AS value", [channel, group]); },
  noticeRound: (channel, group) => value("SELECT app.helper_notice_round($1,$2) AS value", [channel, group]),
  told: async (channel, group, round) => { await value("SELECT app.helper_group_told($1,$2,$3,$4) AS value", [channel, group, HELPER_NOTICE_VERSION, round]); },
  turn: (channel, group, identity, message, at) =>
    value("SELECT app.helper_turn($1,$2,$3,$4,$5,$6) AS value", [channel, group, identity, message, HELPER_NOTICE_VERSION, at]),
  begin: (channel, group, identity, message, text, at, edit) =>
    value("SELECT app.helper_draft_begin($1,$2,$3,$4,$5,$6,$7,$8) AS value", [channel, group, identity, message, text, HELPER_NOTICE_VERSION, at, edit]),
  answer: (draft, version, message, text, at) => value("SELECT app.helper_draft_answer($1,$2,$3,$4,$5) AS value", [draft, version, message, text, at]),
  show: (draft, version, step) => value("SELECT app.helper_draft_show($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS value",
    [draft, version, step.state, step.fields.item, step.fields.symptom, step.fields.started, step.fields.slots, step.handle, step.called, JSON.stringify(step.cards)]),
  press: (channel, group, identity, sentence, message, at) => value("SELECT app.helper_card_press($1,$2,$3,$4,$5,$6) AS value", [channel, group, identity, sentence, message, at]),
  presented: (draft, version) => value("SELECT app.helper_draft_presented($1,$2) AS value", [draft, version]),
  unclear: (draft, version) => value("SELECT app.helper_draft_unclear($1,$2) AS value", [draft, version]),
  drop: (draft, version, declined) => value("SELECT app.helper_draft_drop($1,$2,$3) AS value", [draft, version, declined]),
  gone: async (channel, group, message, edited) => { await value("SELECT app.helper_message_gone($1,$2,$3,$4) AS value", [channel, group, message, edited]); },
  sayOnce: (channel, group, about) => value("SELECT app.helper_say_once($1,$2,$3) AS value", [channel, group, about]),
  confirm: (channel, group, identity, handle, at) => value("SELECT app.helper_draft_confirm($1,$2,$3,$4,$5) AS value", [channel, group, identity, handle, at]),
  entry: (channel, org) => svc(null, async c => {
    const legacy = (await c.query<{ id: string | null }>("SELECT liff_id_tenant AS id FROM public.line_channels WHERE id=$1", [channel])).rows[0]?.id ?? null;
    const entry = await linePushEntryOn(c, org, "tenant", channel, legacy);
    return entry.liffId ? { mode: entry.mode, liffId: entry.liffId } : null;
  }),
};
