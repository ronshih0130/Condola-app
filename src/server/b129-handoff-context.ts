import type { Client } from 'pg';
import type { HandoffContext } from './line/handoff-pushes';
import { vendorLinkEnabledOn } from './vendor-repair';

/** Called only after b120_context/email_start authorizes and locks the existing claim.
 * All joins retain org_id. No new producer, recipient, preference or delivery claim.
 * VEN-01: a vendor is told nothing of a repair, by LINE or by Email, while the company's vendor_link is not in effect. */
export async function enrichHandoffContext(client: Pick<Client, 'query'>, orgId: string, ctx: HandoffContext | null | undefined, envV2: boolean): Promise<HandoffContext | null> {
  if (!ctx || (ctx.persona === 'vendor' && !(await vendorLinkEnabledOn(client as Client, orgId)))) return null;
  const result = await client.query<{ name: string; property: string | null; item: string | null; tenant: string | null; month: string | null }>(
    "SELECT * FROM app.b129_handoff_labels($1,$2,$3)", [orgId, ctx.claimId, envV2]);
  const row = result.rows[0];
  if (!row) return null;
  const vars = { ...ctx.vars };
  for (const key of ['property','tenant','month'] as const) if (row[key]) vars[key] = row[key];
  delete vars.item;
  delete vars.case;
  if (row.item) vars.repair_category = row.item;
  return { ...ctx, name: row.name, vars };
}
