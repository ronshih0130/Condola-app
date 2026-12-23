import { svc } from "../../db";
import { linePushEntryOn, type LiffMode } from "../liff-url";
import { HELPER_NOTICE_VERSION } from "./config";
import type { RepairFields } from "./extract";

export type HelperContext = { setupId: string; orgId: string; company: string; phone: string; isTenant: boolean };
export type HelperDraft = { id: string; version: number; state: "reading" | "ask_symptom" | "ask_time" | "review"; fields: RepairFields; presented: boolean; hasMessage: boolean };
/** One message of the group's own tenant. reads = sent after the group was told about AI; tell = the group must be told first. */
export type HelperTurn = { place: string; reads: boolean; tell: boolean; draft: HelperDraft | null };
export type HelperStep = { state: "ask_symptom" | "ask_time" | "review"; fields: RepairFields; handle: string | null; called: boolean };
export type ConfirmResult = { result: "confirmed"; place: string; item: string }
  | { result: "already" | "changed" | "unsent" | "not_reporter" | "needs_typed" };
export type LiffEntry = { mode: LiffMode; liffId: string };
/** Every argument that names a group, a person, an event or a phrase is already a hash. */
export interface HelperStore {
  joinReady(channelId: string): Promise<boolean>;
  redeem(channelId: string, group: string, identity: string, phrase: string): Promise<string>;
  context(channelId: string, group: string, identity: string | null): Promise<HelperContext | null>;
  saveUrgent(channelId: string, group: string, event: string, word: string): Promise<boolean>;
  left(channelId: string, group: string): Promise<void>;
  /** LINE accepted a reply with the AI notice in this linked group. */
  told(channelId: string, group: string): Promise<void>;
  /** null = not the group's own tenant. */
  turn(channelId: string, group: string, identity: string, message: string, at: Date): Promise<HelperTurn | null>;
  begin(channelId: string, group: string, identity: string, message: string, text: string, at: Date, edit: boolean): Promise<{ id: string; version: number; text: string } | null>;
  answer(draftId: string, version: number, message: string, text: string, at: Date): Promise<number | null>;
  advance(draftId: string, version: number, step: HelperStep): Promise<boolean>;
  /** LINE accepted the reply that shows this version. Until then it cannot be confirmed. */
  presented(draftId: string, version: number): Promise<boolean>;
  unclear(draftId: string, version: number): Promise<boolean>;
  drop(draftId: string, version: number, declined: boolean): Promise<boolean>;
  gone(channelId: string, group: string, message: string, edited: boolean): Promise<void>;
  /** 「要建立報修嗎？」 once a day for one matter (`offer:` and its hash); "not understood" once an hour. */
  sayOnce(channelId: string, group: string, about: "unclear" | `offer:${string}`): Promise<boolean>;
  confirm(channelId: string, group: string, identity: string | null, handle: string | null, at: Date): Promise<ConfirmResult | null>;
  /** The tenant's LIFF entry on this channel, or null when it is not set up. */
  entry(channelId: string, orgId: string): Promise<LiffEntry | null>;
}

const value = <T>(sql: string, params: unknown[]): Promise<T> =>
  svc(null, async c => (await c.query<{ value: T }>(sql, params)).rows[0].value);

/** The database gateways (20261231235200, 20261231235210, 20261231235540). Each one checks the company flag, the channel, the lease and the end date itself. */
export const helperStore: HelperStore = {
  joinReady: channel => value("SELECT app.helper_group_join_ready($1) AS value", [channel]),
  redeem: (channel, group, identity, phrase) => value("SELECT app.helper_group_redeem($1,$2,$3,$4) AS value", [channel, group, identity, phrase]),
  context: (channel, group, identity) => value("SELECT app.helper_group_context($1,$2,$3) AS value", [channel, group, identity]),
  saveUrgent: (channel, group, event, word) => value("SELECT app.helper_urgent_save($1,$2,$3,$4) AS value", [channel, group, event, word]),
  left: async (channel, group) => { await value("SELECT app.helper_group_left($1,$2) AS value", [channel, group]); },
  told: async (channel, group) => { await value("SELECT app.helper_group_told($1,$2,$3) AS value", [channel, group, HELPER_NOTICE_VERSION]); },
  turn: (channel, group, identity, message, at) =>
    value("SELECT app.helper_turn($1,$2,$3,$4,$5,$6) AS value", [channel, group, identity, message, HELPER_NOTICE_VERSION, at]),
  begin: (channel, group, identity, message, text, at, edit) =>
    value("SELECT app.helper_draft_begin($1,$2,$3,$4,$5,$6,$7,$8) AS value", [channel, group, identity, message, text, HELPER_NOTICE_VERSION, at, edit]),
  answer: (draft, version, message, text, at) => value("SELECT app.helper_draft_answer($1,$2,$3,$4,$5) AS value", [draft, version, message, text, at]),
  advance: (draft, version, step) => value("SELECT app.helper_draft_advance($1,$2,$3,$4,$5,$6,$7,$8,$9) AS value",
    [draft, version, step.state, step.fields.item, step.fields.symptom, step.fields.started, step.fields.slots, step.handle, step.called]),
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
