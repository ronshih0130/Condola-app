import { svc } from "./db";
import type { BrandSwitches } from "./brand-switches";
import { brandV3EnabledForOrg } from "./brand-v3";
import { brandV4EnabledForOrg as checkBrandV4 } from "./brand-v4";
import { hashVendorToken, vendorTokenAcceptable } from "./vendor-repair-rules";

export type VendorTokenBrand = { name: string; company: string; property: string; status: string;
  /** Vendor accounts are on for this company. Off: the link has no tabs (MGT-206-AC5). */
  accounts: boolean;
  /** VEN-33-AC4: false while the company has no vendor workbench. Then there is nothing for the tabs to open. */
  workbench?: boolean;
  /** Looks only, on top of brand_v3: the company that sent the link has the 4.0 look. Absent: 3.0. */
  brandV4?: true };

/** Independently admits the bearer via app.open_vendor_job. No member session or list reader. */
export async function vendorTokenBrand(token: string, sharingApproved: boolean, requireVendorAccounts = false): Promise<VendorTokenBrand | null> {
  if (!vendorTokenAcceptable(token)) return null;
  try {
    return await svc(null, async client => {
      const hash = hashVendorToken(token);
      // Same gateway as loadVendorJob: never derive the organization from a signed-in cookie.
      const { rows } = await client.query<{ job_id: string; org_id: string; ticket_id: string }>(
        "SELECT job_id::text, org_id::text, ticket_id::text FROM app.open_vendor_job($1)", [hash],
      );
      const job = rows[0];
      if (!job) return null;
      // All three lookups share the admitted company's row on this client.
      let row: Promise<BrandSwitches | undefined> | undefined;
      const switches = () => row ??= import("./brand-switches")
        .then(({ readBrandSwitchesOn }) => readBrandSwitchesOn(client, job.org_id));
      const v3 = await brandV3EnabledForOrg(job.org_id, process.env, async () => (await switches())?.v3, async (id, env) => {
        const { brandV2EnabledForOrg } = await import("./brand-v2");
        return brandV2EnabledForOrg(id, env, async () => (await switches())?.v2);
      });
      if (!v3) return null;
      const brandV4EnabledForOrg = (id: string) => checkBrandV4(id, async () => (await switches())?.v4, async () => v3);
      // Re-admit the bearer at the metadata read, pin all joins to this job and org, and
      // respect the loader's sharing decision. Never select another job or its history.
      const context = await client.query<VendorTokenBrand>(
        `SELECT j.vendor_name AS name, o.name AS company,
                CASE WHEN $5::boolean THEN p.name ELSE '' END AS property, t.status::text AS status,
                app.b026_accounts_enabled(j.org_id) AS accounts,
                o.feature_flags->'vendor_workbench' IS NOT DISTINCT FROM 'true'::jsonb AS workbench
           FROM app.open_vendor_job($1) j
           JOIN organizations o ON o.id = j.org_id
           JOIN maintenance_tickets t ON t.id = j.ticket_id AND t.org_id = j.org_id
           JOIN properties p ON p.id = t.property_id AND p.org_id = t.org_id
          WHERE j.job_id = $2 AND j.org_id = $3 AND j.ticket_id = $4
          ${requireVendorAccounts ? "AND app.b026_accounts_enabled(j.org_id)" : ""}`,
        [hash, job.job_id, job.org_id, job.ticket_id, sharingApproved],
      );
      const found = context.rows[0];
      if (!found) return null;
      return await brandV4EnabledForOrg(job.org_id) ? { ...found, brandV4: true as const } : found;
    });
  } catch {
    // Presentation failure retains the admitted legacy page, like other v3 page flags.
    return null;
  }
}
