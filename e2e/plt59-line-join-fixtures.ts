import { randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Client } from "pg";
import { resetAndSeed } from "../src/server/seed";
import { ORG_ID, USERS } from "../src/server/ids";
import { provisionAcceptedLogin } from "../src/server/auth";
import { lineHash } from "../src/server/line/login-token";
import { assertLocalHarness, TEST_CHANNEL, TEST_SECRET_REF } from "./plt59-local-only.mjs";

export async function seedPlt59() {
  assertLocalHarness();
  if (process.env.PLT59_PRIVATE_E2E !== "1") throw new Error("PLT59 private runner required");
  await resetAndSeed();
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    for (const key of ["line_platform", "line_tenant_portal", "line_unified_entry", "plt59_line_join"]) {
      const result = await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [
        key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2027-01-01T07:59:59Z" }),
      ]);
      assert.equal(result.rowCount, 1, "required local flag exists");
      await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
    }
    await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
    const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id as string;
    await db.query("SELECT app.b033_liff_configure($1,'plt59-tenant','plt59-vendor','plt59-owner')", [channel]);
    await db.query("SELECT app.b033_liff_configure_unified($1,'1234567890-plt59Local')", [channel]);
    await db.query("UPDATE line_channels SET login_channel_id=$2,login_channel_secret_ref=$3 WHERE id=$1", [channel, TEST_CHANNEL, TEST_SECRET_REF]);
    await db.query("SELECT app.b033_channel_verify($1)", [channel]);
    const contact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.tenant])).rows[0].id as string;
    const lease = (await db.query("SELECT lease_id FROM lease_parties WHERE org_id=$1 AND contact_id=$2 AND role='primary'", [ORG_ID, contact])).rows[0].lease_id as string;
    await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
    // Same minted wizard shape as mintedWizard() in the integration suite: internal login
    // only, no contact/invitation email, no password or prior sign-in.
    const email = `portal-${randomUUID()}@demo.condola.local`;
    await db.query("BEGIN");
    let user: string | null;
    try {
      user = await provisionAcceptedLogin(db, { email, name: "PLT59 Local Tenant", phone: null, password: null });
      assert.ok(user, "local wizard user provisioned");
      await db.query("UPDATE contacts SET user_id=$2,email=NULL WHERE id=$1", [contact, user]);
      await db.query("COMMIT");
    } catch (error) { await db.query("ROLLBACK"); throw error; }
    await db.query("UPDATE invitations SET status='revoked' WHERE contact_id=$1 AND status='pending'", [contact]);
    const invite = randomBytes(32).toString("base64url"), invitationId = randomUUID();
    await db.query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,email,code_hash,status,expires_at,invited_by)
      VALUES($1,$2,'tenant',$3,$4,NULL,$5,'pending',now()+interval '1 day',$6)`,
    [invitationId, ORG_ID, contact, lease, lineHash(invite), USERS.admin]);
    return { db, channel, contact, lease, user, invite, invitationId };
  } catch (error) { await db.end(); throw error; }
}

export type Plt59Fixture = Awaited<ReturnType<typeof seedPlt59>>;
export async function joinedState(fixture: Plt59Fixture, flow: string) {
  const { db, user, contact, channel, invitationId } = fixture;
  const identity = await db.query("SELECT id,status,user_id FROM app.b033_line_identities WHERE line_channel_id=$1", [channel]);
  const links = await db.query("SELECT status,login_identity_id FROM line_account_links WHERE contact_id=$1", [contact]);
  const operation = await db.query("SELECT consumed_at IS NOT NULL AS consumed FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(flow)]);
  const invitation = await db.query("SELECT status FROM invitations WHERE id=$1", [invitationId]);
  assert.equal(identity.rowCount, 1, "joined identity count");
  assert.equal(identity.rows[0].status, "linked", "joined identity status");
  assert.equal(identity.rows[0].user_id === user, true, "joined identity belongs to fixture user");
  assert.equal(links.rowCount, 1, "joined link count");
  assert.equal(links.rows[0].status, "linked", "joined link status");
  assert.equal(links.rows[0].login_identity_id === identity.rows[0].id, true, "joined link points to fixture identity");
  assert.equal((await db.query("SELECT count(*)::int n FROM line_account_links WHERE login_identity_id=$1", [identity.rows[0].id])).rows[0].n, 1, "identity has exactly one link");
  assert.equal(operation.rows[0]?.consumed, true, "join flow consumed");
  assert.equal(invitation.rows[0]?.status, "accepted", "invitation accepted");
}
