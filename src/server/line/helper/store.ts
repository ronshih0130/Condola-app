import { svc } from "../../db";

export type HelperContext = { setupId: string; orgId: string; company: string; phone: string; isTenant: boolean };
/** Every argument that names a group, a person, an event or a phrase is already a hash. */
export interface HelperStore {
  joinReady(channelId: string): Promise<boolean>;
  redeem(channelId: string, group: string, identity: string, phrase: string): Promise<string>;
  context(channelId: string, group: string, identity: string | null): Promise<HelperContext | null>;
  saveUrgent(channelId: string, group: string, event: string, word: string): Promise<boolean>;
  left(channelId: string, group: string): Promise<void>;
}

const value = <T>(sql: string, params: unknown[]): Promise<T> =>
  svc(null, async c => (await c.query<{ value: T }>(sql, params)).rows[0].value);

/** The database gateways (20261231235200). Each one checks the company flag, the channel, the lease and the end date itself. */
export const helperStore: HelperStore = {
  joinReady: channel => value("SELECT app.helper_group_join_ready($1) AS value", [channel]),
  redeem: (channel, group, identity, phrase) => value("SELECT app.helper_group_redeem($1,$2,$3,$4) AS value", [channel, group, identity, phrase]),
  context: (channel, group, identity) => value("SELECT app.helper_group_context($1,$2,$3) AS value", [channel, group, identity]),
  saveUrgent: (channel, group, event, word) => value("SELECT app.helper_urgent_save($1,$2,$3,$4) AS value", [channel, group, event, word]),
  left: async (channel, group) => { await value("SELECT app.helper_group_left($1,$2) AS value", [channel, group]); },
};
