import type { Client } from "pg";
import { svc, tx } from "./db";
import { logServerError } from "./errors";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { requireOrgScope } from "./org-guard";
import type { Session } from "./types";
import { identityCollected, idSignGateFlagOn, resolveIdSignGate, signingRequiresIdentity } from "./id-sign-gate-rules";

async function gateOn(client: Client, orgId: string) {
  const row = (await client.query<{ global: unknown; flags: unknown; settings: unknown }>(
    `SELECT (SELECT value FROM public.platform_settings WHERE key='id_sign_gate_v2') AS global, o.feature_flags AS flags, o.settings
       FROM public.organizations o WHERE o.id=$1`, [orgId],
  )).rows[0];
  return row ? [idSignGateFlagOn(row.global, row.flags, orgId), resolveIdSignGate(row.settings)] as const : null;
}

/** Whether signing this organization's lease needs a ready ID check. Flag OFF (default) ⇒ legacy hard gate. */
export async function identityRequiredForSigning(client: Client, orgId: string): Promise<boolean> {
  const gate = await gateOn(client, orgId);
  return gate ? signingRequiresIdentity(...gate) : true;
}

/** Same policy for page rendering (e.g. the tenant ID banner). Flag OFF ⇒ true (unchanged). */
export async function identityRequiredForSigningFor(session: Session): Promise<boolean> {
  session = await guardEffectiveSession(session, null);
  try { return await tx(session.userId, (client) => identityRequiredForSigning(client, session.orgId), requireOrgScope(session)); }
  catch { return true; }
}

/**
 * MGT-199-AC1b: whether this company collects ID photos at all; null when the setting can't be read. Read apart from the
 * caller's transaction, so a failed read can't abort it.
 */
export async function identityCollectionSetting(session: Session): Promise<boolean | null> {
  session = await guardEffectiveSession(session, null);
  try {
    const gate = await svc(session.userId, (client) => gateOn(client, session.orgId));
    return gate ? identityCollected(...gate) : null;
  } catch (error) {
    logServerError("id-collection.read", error);
    return null;
  }
}

/** For showing a page only: a setting that can't be read counts as collecting, as before. Saving asks the setting itself. */
export async function identityCollectedFor(session: Session): Promise<boolean> {
  return await identityCollectionSetting(session) ?? true;
}
