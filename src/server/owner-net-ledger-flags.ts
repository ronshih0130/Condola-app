import type { Client } from "pg";

export type OwnerNetFlag = "owner_net_ledger" | "monthly_report_delivery" | "statement_money_check";
export async function ownerNetLedgerEnabled(client: Client, orgId: string, key: OwnerNetFlag = "owner_net_ledger") {
  const row = (await client.query<{ value: unknown; feature_flags: unknown }>(
    `SELECT (SELECT value FROM public.platform_settings WHERE key=$2) AS value,feature_flags FROM public.organizations WHERE id=$1`, [orgId,key],
  )).rows[0];
  if (!row?.value || typeof row.value !== "object" || Array.isArray(row.value) ||
      !row.feature_flags || typeof row.feature_flags !== "object" || Array.isArray(row.feature_flags)) return false;
  const global = row.value as Record<string,unknown>, flags = row.feature_flags as Record<string,unknown>;
  if (key === "statement_money_check" && Array.isArray(global.allowed_org_ids)
      && !global.allowed_org_ids.every(id => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) return false;
  return global.enabled === true && Array.isArray(global.allowed_org_ids) && global.allowed_org_ids.includes(orgId.toLowerCase()) && flags[key] === true;
}
