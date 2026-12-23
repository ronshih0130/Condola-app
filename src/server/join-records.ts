import type { Client } from "pg";

type Db = Pick<Client, "query">;

/** PLT-77. SQLSTATE of the database gate (20261231235400): this contact cannot be invited or joined again yet. */
export const JOIN_GATE_SQLSTATE = "P0077";
export const isJoinGateRefusal = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === JOIN_GATE_SQLSTATE;

/** Anything here closes inviting again. The page's sentence names the first four. */
export type LeftKind = "message" | "repair" | "id" | "payment"
  | "renewal" | "handover" | "signature" | "statement" | "owner_setting" | "payee";

export type JoinState = {
  joined: boolean;
  method: "line" | "email" | "account" | "unknown" | null;
  /** Null for a join from before joins were recorded. */
  joinedAt: string | null;
  /** What the current account has left on this contact. Null when there is no account. */
  left: LeftKind[] | null;
  inviteClosed: boolean;
  /** Newest first. The reason is for staff only: never put it in a portal DTO. */
  cancellations: { id: string; by: string; at: string; reason: string }[];
};

/** Service role only, after staff admission. Null when the contact is not this company's. */
export async function joinStateOn(client: Db, orgId: string, contactId: string): Promise<JoinState | null> {
  return (await client.query<{ state: JoinState | null }>(
    "SELECT app.plt77_join_state($1,$2) AS state", [orgId, contactId])).rows[0]?.state ?? null;
}

/** PLT-77-AC9. Service role only. The database triggers refuse the write as well. */
export async function reinviteClosedOn(client: Db, orgId: string, contactId: string): Promise<boolean> {
  return (await client.query<{ closed: boolean }>(
    "SELECT app.plt77_reinvite_closed($1,$2) AS closed", [orgId, contactId])).rows[0]?.closed !== false;
}
