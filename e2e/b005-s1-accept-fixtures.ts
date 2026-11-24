// B-005 S1 S1-R04 (Ron PR-074 a): seeds the local e2e database for e2e/b005-s1-accept-v3.spec.ts.
// Local disposable database only (CONDOLA_RLS_DISPOSABLE=YES and a loopback DATABASE_URL). Writes the invitation
// tokens to the 0600 file named by B005S1_FIXTURES; never prints them. Issues no outbound request.
import { writeFileSync } from "node:fs";
import { query } from "../src/server/db";
import { ORG_ID, USERS } from "../src/server/ids";
import { issuePortalInvite } from "../src/server/portal-invite";
import type { Session } from "../src/server/types";

if (process.env.CONDOLA_RLS_DISPOSABLE !== "YES" || !/@(127\.0\.0\.1|localhost):\d+\//.test(process.env.DATABASE_URL ?? "")) {
  throw new Error("disposable local database required");
}
const out: string = process.env.B005S1_FIXTURES ?? "";
if (!out) throw new Error("B005S1_FIXTURES required");

const admin: Session = {
  userId: USERS.admin, sessionId: "b005-s1-e2e", email: "staff@example.com", name: "Staff", kind: "staff", role: "admin",
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
};

async function main() {
  // LINE invite entry for tenant and owner invitations of this org (no channel credentials: nothing can be sent).
  for (const key of ["line_platform", "line_tenant_portal", "line_owner_portal"]) {
    await query(`UPDATE platform_settings SET value = jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($2::text)) WHERE key = $1`, [key, ORG_ID]);
  }
  await query(`UPDATE organizations SET feature_flags = coalesce(feature_flags, '{}'::jsonb)
    || '{"line_platform": true, "line_tenant_portal": true, "line_owner_portal": true}'::jsonb - 'brand_v3' - 'brand_v2' WHERE id = $1`, [ORG_ID]);
  await query(`DELETE FROM portal_invite_attempts`);
  const lease = (await query<{ lease_id: string; contact_id: string }>(
    `SELECT l.id::text AS lease_id, c.id::text AS contact_id FROM contacts c
       JOIN lease_parties lp ON lp.contact_id = c.id AND lp.role = 'primary' JOIN leases l ON l.id = lp.lease_id
      WHERE c.org_id = $1 AND c.display_name = '李愛玲'`, [ORG_ID])).rows[0];
  const owner = (await query<{ id: string }>(
    `SELECT c.id::text AS id FROM contacts c WHERE c.org_id = $1 AND c.is_owner AND c.user_id IS NULL
        AND EXISTS (SELECT 1 FROM property_owners po WHERE po.owner_contact_id = c.id) ORDER BY c.display_name LIMIT 1`, [ORG_ID])).rows[0];
  const tenant = { kind: "tenant" as const, contactId: lease.contact_id, leaseId: lease.lease_id, pageId: lease.lease_id };
  const first = await issuePortalInvite(admin, tenant, "http://127.0.0.1:43123");
  const tenantLive = await issuePortalInvite(admin, { ...tenant, rotate: true }, "http://127.0.0.1:43123");
  const ownerLive = await issuePortalInvite(admin, { kind: "owner", contactId: owner.id, pageId: owner.id }, "http://127.0.0.1:43123");
  if (first.activated || tenantLive.activated || ownerLive.activated) throw new Error("unexpected activation");
  writeFileSync(out, JSON.stringify({ revoked: first.token, tenant: tenantLive.token, owner: ownerLive.token, invalid: "i".repeat(43), org: ORG_ID }), { mode: 0o600 });
  console.log("b005-s1 fixtures ready");
}
main().then(() => process.exit(0), (error) => { console.error(error instanceof Error ? error.message : "fixture failed"); process.exit(1); });
