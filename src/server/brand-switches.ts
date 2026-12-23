import { cache } from "react";

export type BrandSwitches = { v2: unknown; v3: unknown; v4: unknown };

/** The three organization brand switches in one read, shared by brand-v2, brand-v3 and brand-v4 for the whole page render. */
export const readBrandSwitches = cache(async (orgId: string): Promise<BrandSwitches | undefined> => {
  const { query } = await import("./db");
  const { rows } = await query<BrandSwitches>(
    "SELECT feature_flags -> 'brand_v2' AS v2, feature_flags -> 'brand_v3' AS v3, feature_flags -> 'brand_v4' AS v4 FROM public.organizations WHERE id = $1",
    [orgId],
  );
  return rows[0];
});
