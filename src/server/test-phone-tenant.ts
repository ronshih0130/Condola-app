import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { randomProof } from "./line/login-link";
import { lineHash } from "./line/login-token";

// Shared disposable PLT-59 / PLT-75 fixture after resetAndSeed.
export async function seedPhoneTenant(db: Client) {
 for (const key of ["line_platform", "line_tenant_portal", "line_unified_entry", "plt59_line_join"]) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
   [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2099-12-31T00:00:00Z" })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
 }
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
 const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
 await db.query("SELECT app.b033_liff_configure($1,'plt59-tenant','plt59-vendor','plt59-owner')", [channel]);
 await db.query("SELECT app.b033_liff_configure_unified($1,'1234567890-plt59Local')", [channel]);
 await db.query("UPDATE line_channels SET login_channel_id='plt59-local',login_channel_secret_ref='PLT59_TEST_SECRET_REF' WHERE id=$1", [channel]);
 await db.query("SELECT app.b033_channel_verify($1)", [channel]);
 const contact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.tenant])).rows[0].id;
 const lease = (await db.query("SELECT lease_id FROM lease_parties WHERE org_id=$1 AND contact_id=$2 AND role='primary'", [ORG_ID, contact])).rows[0].lease_id;
 await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
 await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, `plt59-${randomUUID()}@example.test`]);
 return { contact, lease };
}

/** An owner of the same company, for the same ways into LINE. */
export async function seedPhoneOwner(db: Client) {
 await db.query("INSERT INTO platform_settings(key,value) VALUES('line_owner_portal',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"line_owner_portal\":true}'::jsonb WHERE id=$1", [ORG_ID]);
 const contact = (await db.query("INSERT INTO contacts(org_id,is_owner,is_tenant,display_name,email) VALUES($1,true,false,'Fixture',$2) RETURNING id::text", [ORG_ID, `plt74-${randomUUID()}@example.test`])).rows[0].id as string;
 const token = randomProof(), id = (await db.query(`INSERT INTO invitations(org_id,kind,contact_id,email,code_hash,status,expires_at,invited_by)
  SELECT org_id,'owner',id,email,$1,'pending',now()+interval '1 day',$2 FROM contacts WHERE id=$3 RETURNING id::text`, [lineHash(token), USERS.admin, contact])).rows[0].id as string;
 return { contact, id, token };
}

export async function phoneInvitation(db: Client, contact: string, lease: string) {
 const token = randomProof(), id = randomUUID();
 await db.query("UPDATE invitations SET status='revoked' WHERE contact_id=$1 AND status='pending'", [contact]);
 await db.query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,email,code_hash,status,expires_at,invited_by)
  SELECT $1,org_id,'tenant',id,$2,email,$3,'pending',now()+interval '1 day',$4 FROM contacts WHERE id=$5`, [id, lease, lineHash(token), USERS.admin, contact]);
 return { id, token };
}
