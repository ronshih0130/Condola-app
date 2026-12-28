import type { Client } from "pg";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { pageBrandV4 } from "./brand-v4";
import { companySwitchOn } from "./company-switches";
import { tx } from "./db";
import { START_TOKEN, startTokenHash } from "./line/group-link";
import type { Session } from "./types";

/** Admin and manager of a live company, as their own role. app.owner_group_may asks the same again for every read and every press. */
export function mayOwnerGroups(session: Session): boolean {
  return session.kind === "staff" && session.environment === "live" && (session.role === "admin" || session.role === "manager")
    && (!session.customRole || session.customRole.assigned === false);
}

/**
 * May a group be started? The notice says that answers may name amounts, and the page that the helper leaves a group by itself, so besides the feature's own two switches
 * those for amounts and the leaving one must be on, and the company must use the shared LINE account: a company's own account never leaves (app.line_group_to_leave).
 */
export async function ownerGroupsOpen(client: Client, orgId: string): Promise<boolean> {
  for (const key of ["owner_group", "owner_group_amounts"]) if ((await client.query<{ on: boolean }>(DAILY_OPS_FLAG_SQL, [orgId, key])).rows[0].on !== true) return false;
  return (await client.query<{ on: boolean }>(`SELECT EXISTS (SELECT 1 FROM platform_settings f WHERE f.key='line_group_leave' AND f.value->'enabled'='true'::jsonb)
    AND NOT EXISTS (SELECT 1 FROM organizations o JOIN line_channels ch ON ch.id=o.line_channel_id WHERE o.id=$1 AND ch.is_active AND ch.mode<>'platform_default') AS on`, [orgId])).rows[0].on === true;
}

/** The menu entry. A failed read leaves it out; the page decides again. */
export async function ownerGroupMenu(session: Session): Promise<boolean> {
  return mayOwnerGroups(session) && await pageBrandV4(session.orgId) && await companySwitchOn(session.orgId, "owner_group").catch(() => false)
    && await tx(session.userId, client => ownerGroupsOpen(client, session.orgId), session, { readOnly: true }).catch(() => false);
}

/** `name` = what LINE calls the group. `silent` = why the helper says nothing there: "off" or "channel"; null = it answers. `owners` = whom the helper knows in the group, with how
 * many homes it answers about for them. `hand` = the owners the company added itself: `off` = why they don't count now; missing = they do. `others` = a tenant or vendor is in it, so no home is answered about. `joinedAt` = when somebody last joined, whoever it was. `unclear` = when somebody last asked there for the end who can't be any owner we know; `seen` goes back with the press. */
export type OwnerGroup = { id: string; name: string; startedAt: string; silent: string | null; owners: { id: string; name: string; homes: number }[]; hand: OwnerByHand[]; others: boolean; joinedAt: string | null; unclear: { at: string; seen: string } | null };
/** paused = somebody has left the group who may have been this owner, asked = somebody there asked for the end and may have been this owner, stopped = the owner ended it, gone = they own no home here any more. */
export type OwnerByHand = { id: string; name: string; off?: "paused" | "asked" | "stopped" | "gone"; /** Goes back with the press. */ seen: string; /** Missing = there is no entry any more, only the request to end it. */ informedAt?: string };
/** An owner of the company who could be added, with the names of their homes. */
export type OwnerToAdd = { id: string; name: string; homes: string[] };
/** The group behind the button in LINE. `name` null = LINE didn't say it yet, so there is no start. */
export type OwnerGroupStart = { name: string | null; started: boolean };
export type OwnerGroupPage = { /** ownerGroupsOpen. Off with groups left: the page still opens, so that they can be stopped. */ on: boolean; company: string; groups: OwnerGroup[]; /** For 「新增屋主」. Only with the list. */ owners?: OwnerToAdd[];
  /** undefined = the page was opened without a link, null = the link doesn't work, whatever the reason. */ start?: OwnerGroupStart | null };

/** Null = this person or this company has no such page. A failed read throws. `token` = what the link carries, null = no link. */
export async function ownerGroupPage(input: Session, token: string | null): Promise<OwnerGroupPage | null> {
  const session = await guardEffectiveSession(input, null);
  if (!mayOwnerGroups(session) || !await pageBrandV4(session.orgId)) return null;
  return tx(session.userId, async client => {
    const on = await ownerGroupsOpen(client, session.orgId);
    const groups = (await client.query<{ groups: OwnerGroup[] }>("SELECT app.owner_group_list($1) AS groups", [session.orgId])).rows[0].groups;
    if (!on && !groups.length) return null;
    const company = (await client.query<{ name: string }>("SELECT name FROM organizations WHERE id=$1", [session.orgId])).rows[0].name;
    if (token === null) return { on, company, groups, owners: on && groups.length ? (await client.query<{ owners: OwnerToAdd[] }>("SELECT app.owner_group_addable($1) AS owners", [session.orgId])).rows[0].owners : [] };
    const start = START_TOKEN.test(token) ? (await client.query<{ start: OwnerGroupStart | null }>("SELECT app.owner_group_waiting($1,$2) AS start", [session.orgId, startTokenHash(token)])).rows[0].start : null;
    return { on, company, groups, start };
  }, session, { isolation: "repeatable read", readOnly: true });
}
