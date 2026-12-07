// B-005 S1 — R14-ACCEPT (PLT-56-AC1): the page context and identity readers on a disposable database.
import assert from "node:assert/strict";
import test from "node:test";
import { acceptInvite, describeInvite, describeInviteForPage } from "./auth";
import { query } from "./db";
import { ORG_ID, USERS } from "./ids";
import { describeInviteIdentity } from "./invite-identity";
import { hashInviteToken, issuePortalInvite, noteTokenInviteAttempt } from "./portal-invite";
import { resetAndSeed } from "./seed";
import type { Session } from "./types";

const meta = { ua: "test", ip: "203.0.113.71" };

function admin(): Session {
  return {
    userId: USERS.admin, sessionId: "b005-s1", email: "staff@example.com", name: "Staff", kind: "staff", role: "admin",
    orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
  };
}

async function setBrand(v2: unknown, v3: unknown) {
  await query(
    `UPDATE organizations SET feature_flags = coalesce(feature_flags, '{}'::jsonb) - 'brand_v2' - 'brand_v3'
       || jsonb_strip_nulls(jsonb_build_object('brand_v2', $2::jsonb, 'brand_v3', $3::jsonb)) WHERE id = $1`,
    [ORG_ID, JSON.stringify(v2), JSON.stringify(v3)],
  );
}

async function tenantInvite() {
  const row = (await query<{ lease_id: string; contact_id: string; place: string }>(
    `SELECT l.id::text AS lease_id, c.id::text AS contact_id,
            p.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place
       FROM contacts c
       JOIN lease_parties lp ON lp.contact_id = c.id AND lp.role = 'primary'
       JOIN leases l ON l.id = lp.lease_id
       JOIN properties p ON p.id = l.property_id
       JOIN units u ON u.id = l.unit_id
       LEFT JOIN rooms r ON r.id = l.target_room_id
      WHERE c.org_id = $1 AND c.display_name = '李愛玲'`,
    [ORG_ID],
  )).rows[0];
  const issued = await issuePortalInvite(admin(), { kind: "tenant", contactId: row.contact_id, leaseId: row.lease_id, pageId: row.lease_id }, "http://127.0.0.1:43123");
  assert.equal(issued.activated, false);
  if (issued.activated) throw new Error("unexpected activation");
  return { ...row, token: issued.token };
}

test.before(async () => {
  await resetAndSeed();
  delete process.env.BRAND_V2;
});

test.beforeEach(async () => {
  await query(`DELETE FROM portal_invite_attempts`);
  await setBrand(null, null);
});

test("PLT-56-AC1 describeInviteForPage keeps the public view shape and adds the org's 3.0 answer", async () => {
  const invite = await tenantInvite();
  const off = await describeInviteForPage(invite.token, meta);
  assert.equal(off.view.state, "ready");
  assert.deepEqual(Object.keys(off.view).sort(), ["collectEmail", "email", "firm", "kind", "state"]);
  assert.deepEqual(Object.keys(await describeInvite(invite.token, meta)).sort(), ["collectEmail", "email", "firm", "kind", "state"]);
  assert.equal(off.page?.orgId, ORG_ID);
  assert.equal(off.page?.brandV3, false);
  // B001-S3-flags: brand_v3 without org brand_v2 can no longer be stored (organizations CHECK, 23514).
  const refused = (e: unknown) => (e as { code?: string; constraint?: string }).code === "23514"
    && (e as { constraint?: string }).constraint === "organizations_brand_v3_needs_v2";
  await assert.rejects(setBrand(null, true), refused, "v3 without org v2 cannot be stored");
  assert.equal((await describeInviteForPage(invite.token, meta)).page?.brandV3, false, "the refused write left the org off");
  await setBrand(true, true);
  assert.equal((await describeInviteForPage(invite.token, meta)).page?.brandV3, true);
  await setBrand(true, "true");
  assert.equal((await describeInviteForPage(invite.token, meta)).page?.brandV3, false, "only JSON true");
  process.env.BRAND_V2 = "true";
  try {
    // B001-S3-flags: env BRAND_V2 no longer stands in for org brand_v2; the org needs both flags.
    await assert.rejects(setBrand(null, true), refused, "env v2 + org v3 without org v2 cannot be stored");
    await setBrand(true, true);
    assert.equal((await describeInviteForPage(invite.token, meta)).page?.brandV3, true, "env v2 + org v2 + org v3");
  } finally {
    delete process.env.BRAND_V2;
  }
});

test("PLT-56-AC1 / #319: tenant place is lease-pinned; owner invitation identity is role-only", async () => {
  const invite = await tenantInvite();
  const identity = await describeInviteIdentity(invite.token, "tenant", meta);
  assert.deepEqual(identity, { role: "tenant", places: [invite.place] });
  assert.deepEqual(await describeInviteIdentity(invite.token, "owner", meta), { role: "owner", places: [] }, "owner identity is role-only and reads no places");

  const owner = (await query<{ id: string }>(
    `SELECT c.id::text AS id FROM contacts c
      WHERE c.org_id = $1 AND c.is_owner AND c.user_id IS NULL
        AND EXISTS (SELECT 1 FROM property_owners po WHERE po.owner_contact_id = c.id)
      ORDER BY c.display_name LIMIT 1`,
    [ORG_ID],
  )).rows[0];
  assert.ok(owner, "seed has an owner with properties and no login");
  const issued = await issuePortalInvite(admin(), { kind: "owner", contactId: owner.id, pageId: owner.id }, "http://127.0.0.1:43123");
  if (issued.activated) throw new Error("unexpected activation");
  const ownerIdentity = await describeInviteIdentity(issued.token, "owner", meta);
  assert.equal(ownerIdentity?.role, "owner");
  // Spec-Change: approved #319: owner invitation has no property-specific scope.
  assert.deepEqual(ownerIdentity, { role: "owner", places: [] });
  assert.equal(JSON.stringify(ownerIdentity).includes("@"), false, "no email in the identity");
});

test("PLT-56-AC1 / #319: revoked, invalid and locked links carry no page context", async () => {
  const invite = await tenantInvite();
  const rotated = await issuePortalInvite(admin(), { kind: "tenant", contactId: invite.contact_id, leaseId: invite.lease_id, pageId: invite.lease_id, rotate: true }, "http://127.0.0.1:43123");
  if (rotated.activated) throw new Error("unexpected activation");
  const revoked = await describeInviteForPage(invite.token, meta);
  assert.equal(revoked.view.state, "revoked");
  // Spec-Change: approved #319, all non-ready states carry no page context.
  assert.equal(revoked.page, null);
  assert.deepEqual(Object.keys(revoked.view).sort(), ["kind", "state"]);
  assert.equal((await describeInviteForPage("x".repeat(43), meta)).page, null);
  for (let i = 0; i < 5; i += 1) await noteTokenInviteAttempt(rotated.token);
  const locked = await describeInviteForPage(rotated.token, meta);
  assert.equal(locked.view.state, "locked");
  assert.equal(locked.page, null);
  assert.equal(await describeInviteIdentity(rotated.token, "tenant", meta), null);
});

test("#319 an expired invitation returns state and kind only", async () => {
  const invite = await tenantInvite();
  await query("UPDATE invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE code_hash=$1 AND org_id=$2", [hashInviteToken(invite.token), ORG_ID]);
  assert.deepEqual(await describeInviteForPage(invite.token, meta), { view: { state: "expired", kind: "tenant" }, page: null });
  assert.deepEqual(await describeInvite(invite.token, meta), { state: "expired", kind: "tenant" });
});

test("T-S1-9 an accepted invitation is single-use: it is `used`, and the identity reader returns no place", async () => {
  const invite = await tenantInvite();
  const accepted = await acceptInvite(invite.token, "", "Fresh1234", "Fresh1234", meta);
  assert.equal(accepted.ok, true);
  const used = await describeInviteForPage(invite.token, meta);
  assert.equal(used.view.state, "used");
  // Spec-Change: approved #319, accepted/used links carry no page context.
  assert.equal(used.page, null);
  assert.deepEqual(Object.keys(used.view).sort(), ["kind", "state"]);
  assert.deepEqual(await describeInviteIdentity(invite.token, "tenant", meta), { role: "tenant", places: [] });
});
