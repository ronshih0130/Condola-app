import type { Client } from "pg";
import { cache } from "react";

export type BrandSwitches = { v2: unknown; v3: unknown; v4: unknown; paper: unknown };

const SWITCHES_SQL = "SELECT feature_flags -> 'brand_v2' AS v2, feature_flags -> 'brand_v3' AS v3, feature_flags -> 'brand_v4' AS v4, feature_flags -> 'paper_contract_v3' AS paper FROM public.organizations WHERE id = $1";

/** Read on the caller's transaction without sharing its result across transactions. */
export async function readBrandSwitchesOn(client: Client, orgId: string): Promise<BrandSwitches | undefined> {
  return (await client.query<BrandSwitches>(SWITCHES_SQL, [orgId])).rows[0];
}

/** The three organization brand switches in one read, shared by brand-v2, brand-v3 and brand-v4 for the whole page render.
 * The signing pages take the switch for paper contracts from the same row, to say what to do when a contract cannot be shown. */
export const readBrandSwitches = cache(async (orgId: string): Promise<BrandSwitches | undefined> => {
  const { query } = await import("./db");
  const { rows } = await query<BrandSwitches>(SWITCHES_SQL, [orgId]);
  return rows[0];
});
