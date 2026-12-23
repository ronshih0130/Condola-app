import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { svc, tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** PLT-65: one urgent item from the LINE group helper. Place and the matched fixed word; no tenant name, no message. */
export type UrgentItem = { id: string; leaseId: string; word: string; place: string; since: string; taken: boolean };
export type TakeResult = "taken" | "already" | "missing";

/** Staging only, like the helper itself, and only for a company administrator or manager. Reads no data. */
export function helperUrgentAudience(session: Session, env: Record<string, string | undefined> = process.env): boolean {
  return env.CONDOLA_ENV === "staging" && session.kind === "staff"
    && ["admin", "manager"].includes(session.customRole?.nativeRole ?? session.role ?? "");
}
/** The company flag. Missing, not exactly true, or a failed read is OFF. The end of the test does not hide open items. */
export async function helperGroupTestEnabledForOrg(orgId: string): Promise<boolean> {
  try {
    return await svc(null, async c => (await c.query<{ on: boolean }>(
      `SELECT coalesce(feature_flags->'helper_group_test'='true'::jsonb,false) AS "on" FROM organizations WHERE id=$1`, [orgId])).rows[0]?.on === true);
  } catch { return false; }
}

/** null = the company flag is off. A caller without tickets.update is refused before anything is read. */
export async function readUrgentItems(session: Session): Promise<UrgentItem[] | null> {
  const admitted = await guardEffectiveSession(session, "tickets.update");
  assertPerm(admitted, "tickets.update");
  if (!await helperGroupTestEnabledForOrg(admitted.orgId)) return null;
  return tx(admitted.userId, client => withEffectiveReadAuthority(client, admitted, "tickets.update", async () =>
    urgentItemsOn(client, admitted.orgId)), requireOrgScope(admitted), { readOnly: true });
}
/** The list itself, in a transaction that already carries the signed-in person and this company. */
export async function urgentItemsOn(client: Pick<Client, "query">, orgId: string): Promise<UrgentItem[]> {
  return (await client.query<{ items: UrgentItem[] }>("SELECT app.helper_urgent_list($1) AS items", [orgId])).rows[0].items;
}

/** 「接手急件」. The database decides who was first; the company comes from the session, never from the form. */
export async function takeUrgentItem(session: Session, itemId: string): Promise<TakeResult> {
  const admitted = await guardEffectiveSession(session, "tickets.update");
  assertPerm(admitted, "tickets.update");
  if (!isUuid(itemId)) throw new FlowError("errors.notFound");
  return tx(admitted.userId, client => withEffectiveAuthority(client, admitted, "tickets.update", async () =>
    (await client.query<{ result: TakeResult }>("SELECT app.helper_urgent_take($1,$2) AS result", [admitted.orgId, itemId])).rows[0].result),
  requireOrgScope(admitted));
}
