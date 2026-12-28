import { guardEffectiveSession } from "./b017-custom-role-governance";
import { tx } from "./db";
import type { Session } from "./types";

/** One LINE group where the helper knows this owner, or where they stopped it. `homes` = their own homes that are shown there. `paused` = the company added them, and somebody has left or asked for the end; it waits until they or the company say how it is. `name` null = we don't know them to be in it, so its name isn't told. */
export type OwnerGroupOwn = { id: string; name: string | null; stopped: boolean; paused?: true; homes: string[] };

/** PLT-60, 屋主 › 通知. Empty = no such group. A failed read throws; the page catches it, so that the rest of it still stands. */
export async function ownerGroupOwn(session: Session): Promise<OwnerGroupOwn[]> {
  if (session.kind !== "owner" || session.environment !== "live") return [];
  await guardEffectiveSession(session, null);
  return tx(session.userId, async c => (await c.query<{ groups: OwnerGroupOwn[] }>("SELECT app.owner_group_own() AS groups")).rows[0].groups, session);
}
