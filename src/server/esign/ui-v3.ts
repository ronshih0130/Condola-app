// Presentation gate only. In particular this hides legacy click-sign controls for non-management
// staff on the gated 3.0 page; it grants no read/write authority to the signing readers/actions.
import { brandV3EnabledForOrg } from "../brand-v3";
import { query } from "../db";
import type { Session } from "../types";
import { esignEnabled } from "./access";

async function orgEsign(orgId: string) {
  const row = await query<{ enabled: boolean }>(
    "SELECT feature_flags->'esign'='true'::jsonb AS enabled FROM organizations WHERE id=$1", [orgId]);
  return row.rows[0]?.enabled === true;
}
export async function esignV3PresentationFor(session: Pick<Session, "orgId">, deps = {
  enabled: esignEnabled, brand: brandV3EnabledForOrg, org: orgEsign,
}): Promise<boolean> {
  if (!deps.enabled()) return false;
  try { return await deps.brand(session.orgId) && await deps.org(session.orgId); }
  catch { return false; }
}
