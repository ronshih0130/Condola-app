// B-005 S1 S1-R04 (Ron PR-074 a): seeds the local e2e database for e2e/b005-s1-accept-v3.spec.ts, and by hand for
// e2e/b005-s1-accept-old-new.by-hand.ts: then it writes the invitation tokens to the 0600 file named by B005S1_FIXTURES.
// Local disposable database only (CONDOLA_RLS_DISPOSABLE=YES and a loopback DATABASE_URL). Never prints a token. Issues no outbound request.
import { writeFileSync } from "node:fs";
import { expect, type Page, type Route } from "@playwright/test";
import { query } from "../src/server/db";
import { ORG_ID, USERS } from "../src/server/ids";
import { issuePortalInvite } from "../src/server/portal-invite";
import type { Session } from "../src/server/types";

if (process.env.CONDOLA_RLS_DISPOSABLE !== "YES" || !/@(127\.0\.0\.1|localhost):\d+\//.test(process.env.DATABASE_URL ?? "")) {
  throw new Error("disposable local database required");
}
const out: string = process.env.B005S1_FIXTURES ?? "";

const admin: Session = {
  userId: USERS.admin, sessionId: "b005-s1-e2e", email: "staff@example.com", name: "Staff", kind: "staff", role: "admin",
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
};

export async function seedInvites() {
  // LINE invite entry for tenant and owner invitations of this org (no channel credentials: nothing can be sent).
  for (const key of ["line_platform", "line_tenant_portal", "line_owner_portal"]) {
    await query(`UPDATE platform_settings SET value = jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($2::text)) WHERE key = $1`, [key, ORG_ID]);
  }
  // Since PLT-59-AC10 a tenant's invitation shows LINE only where joining with LINE alone is on.
  await query(`INSERT INTO platform_settings(key, value) VALUES('plt59_line_join', jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($1::text), 'expires_at', to_char(now() + interval '1 day', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))
    ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`, [ORG_ID]);
  await query(`UPDATE organizations SET feature_flags = coalesce(feature_flags, '{}'::jsonb)
    || '{"line_platform": true, "line_tenant_portal": true, "line_owner_portal": true, "plt59_line_join": true}'::jsonb - 'brand_v3' - 'brand_v2' WHERE id = $1`, [ORG_ID]);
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
  return { revoked: first.token, tenant: tenantLive.token, owner: ownerLive.token, invalid: "i".repeat(43), org: ORG_ID };
}

/** Mounted LINE button: pending (disabled) while the bootstrap is in flight; failure message and re-enabled; retry. */
export async function lineButtonStates(page: Page, button: ReturnType<Page["locator"]>, failed: ReturnType<Page["locator"]>) {
  let calls = 0;
  let release: () => void = () => {};
  await page.route("**/t/liff**", async (route: Route) => {
    calls += 1;
    await new Promise<void>((resolve) => { release = resolve; });
    await route.fulfill({ status: 500, body: "x" });
  });
  await page.route("**/o/liff**", (route) => route.fulfill({ status: 500, body: "x" }));
  await page.route("https://access.line.me/**", (route) => route.abort());
  const states: string[] = [];
  await button.click();
  await expect(button).toBeDisabled(); states.push("pending:disabled");
  release();
  await expect(failed).toBeVisible(); states.push("failed:visible");
  await expect(button).toBeEnabled(); states.push("after-failure:enabled");
  await button.click();
  await expect.poll(() => calls).toBe(2); states.push("retry:second-request");
  release();
  await expect(failed).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  return states;
}

// Only when it is run itself: a test that imports it must not seed again.
if (process.argv[1]?.endsWith("b005-s1-accept-fixtures.ts")) {
  if (!out) throw new Error("B005S1_FIXTURES required");
  seedInvites().then((tokens) => { writeFileSync(out, JSON.stringify(tokens), { mode: 0o600 }); console.log("b005-s1 fixtures ready"); }).then(() => process.exit(0), (error) => { console.error(error instanceof Error ? error.message : "fixture failed"); process.exit(1); });
}
