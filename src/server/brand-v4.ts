import { cache } from "react";
import { headers } from "next/headers";
import { brandV2EnabledForOrg } from "./brand-v2";
import { brandV3EnabledForOrg } from "./brand-v3";

/** The browser bar follows the white 4.0 header. */
export const BRAND_V4_THEME_COLOR = "#FFFFFF";

const readOrgBrandV4Flag = cache(async (orgId: string): Promise<unknown> => {
  const { query } = await import("./db");
  const { rows } = await query<{ flag: unknown }>(
    "SELECT feature_flags -> 'brand_v4' AS flag FROM public.organizations WHERE id = $1",
    [orgId],
  );
  return rows[0]?.flag;
});

/** Presentation only: exact organization opt-in, on top of effective v3. Anything else, or a failed read, is OFF. */
export async function brandV4EnabledForOrg(
  orgId: string | null | undefined,
  lookupV4: (orgId: string) => Promise<unknown> = readOrgBrandV4Flag,
  v3: (orgId: string) => Promise<boolean> = brandV3EnabledForOrg,
): Promise<boolean> {
  if (!orgId) return false;
  try {
    return (await v3(orgId)) && (await lookupV4(orgId)) === true;
  } catch {
    return false;
  }
}

/** Sign-in, sign-up, password reset and the sign-up consent step: no organization is known yet, so these follow the site-wide switch. */
export function brandV4PublicPath(path: string): boolean {
  return /^\/(login|signup|forgot|reset)(\/|$)|^\/consent$/.test(path);
}

export function brandV4PublicEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.BRAND_V4_PUBLIC === "true";
}

/** The root document's switch. A known organization always decides; the site-wide switch covers only the pages above. */
export async function brandV4ForRequest(orgId: string | null | undefined): Promise<boolean> {
  if (orgId) return brandV4EnabledForOrg(orgId);
  if (!brandV4PublicEnabled()) return false;
  return brandV4PublicPath((await headers()).get("x-pathname") || "");
}

/** For a page outside the vendor workbench that draws 4.0 markup: the root layout's own rule, so markup and sheets switch together. */
export async function pageBrandV4(orgId: string | null | undefined): Promise<boolean> {
  return await brandV2EnabledForOrg(orgId) && await brandV4ForRequest(orgId);
}
