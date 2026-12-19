// PLT-55-AC8/9/11/13. Synthetic data in an explicitly disposable local database.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { asApiRole } from "./esign/line-source-guard.test";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
test("PLT-55 self preference RPC identity isolation and audit", async () => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  await db.connect();
  try {
    assert.ok((await db.query("SELECT to_regprocedure('app.b120_self_preferences_read(text,uuid,text)') IS NOT NULL AS present")).rows[0].present,
      "PLT-55 self preference RPC missing");
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const token = hash(randomUUID()), staff = hash(randomUUID());
    await db.query("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour'),($3,$4,now()+interval '1 hour')",
      [USERS.tenant, token, USERS.admin, staff]);
    const tenant = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL", [ORG_ID, USERS.tenant])).rows[0].id;
    const other = (await db.query("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Synthetic owner') RETURNING id", [ORG_ID, USERS.tenant])).rows[0].id;
    type ApiRole = Parameters<typeof asApiRole>[1];
    async function asRole<T>(role: ApiRole, query: () => Promise<T>): Promise<T> {
      await db.query("BEGIN");
      try {
        await asApiRole(db, role);
        const result = await query();
        await db.query("COMMIT");
        return result;
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
    }
    const read = async (key = token, org = ORG_ID, persona = "tenant", role: ApiRole = "service_role") =>
      asRole(role, async () => (await db.query("SELECT app.b120_self_preferences_read($1,$2,$3) prefs", [key, org, persona])).rows[0].prefs);
    const patch = async (action: boolean | null, result: boolean | null, key = token, org = ORG_ID,
      persona = "tenant", role: ApiRole = "service_role") =>
      asRole(role, async () => (await db.query("SELECT app.b120_self_preferences_patch($1,$2,$3,$4,$5,$6) prefs",
        [key, org, persona, action, result, randomUUID()])).rows[0].prefs);
    for (const role of ["anon", "authenticated", "service_role"]) {
      assert.equal((await db.query("SELECT has_table_privilege($1,'app.b120_handoff_preferences','SELECT,INSERT,UPDATE,DELETE') allowed", [role])).rows[0].allowed, false);
      for (const signature of ["app.b120_self_preferences_read(text,uuid,text)", "app.b120_self_preferences_patch(text,uuid,text,boolean,boolean,uuid)"]) {
        assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') allowed", [role, signature])).rows[0].allowed, role === "service_role");
      }
    }
    for (const role of ["anon", "authenticated"] as const) {
      await assert.rejects(asRole(role, () => db.query("SELECT * FROM app.b120_handoff_preferences")), { code: "42501" });
      await assert.rejects(read(token, ORG_ID, "tenant", role), { code: "42501" });
      await assert.rejects(patch(false, null, token, ORG_ID, "tenant", role), { code: "42501" });
    }
    assert.deepEqual(await read(), { handoffAction: true, handoffResult: true });
    for (const [handoffAction, handoffResult] of [[false,true],[false,false],[true,false],[true,true],[false,true]]) {
      assert.deepEqual(await patch(handoffAction, handoffResult), { handoffAction, handoffResult });
    }
    await patch(false, null);
    assert.deepEqual(await read(token, ORG_ID, "owner"), { handoffAction: true, handoffResult: true });
    await assert.rejects(patch(false, null, token, ORG2_ID, "owner"), { code: "42501" });
    await assert.rejects(patch(false, null, token, ORG_ID, "vendor"), { code: "42501" });
    await assert.rejects(patch(false, null, staff), { code: "42501" });
    await assert.rejects(read(hash("synthetic bad token")), { code: "42501" });
    const audit = (await db.query("SELECT actor_user_id,actor_role,row_id,changed_cols,old_row,new_row FROM audit_log WHERE event_type='notification_preference_changed' AND org_id=$1 ORDER BY id", [ORG_ID])).rows;
    assert.equal(audit.length, 5);
    assert.deepEqual(audit[0], { actor_user_id: USERS.tenant, actor_role: "tenant", row_id: tenant,
      changed_cols: ["handoff_action"], old_row: { handoff_action: true }, new_row: { handoff_action: false } });
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_handoff_preferences WHERE contact_id=$1", [other])).rows[0].n, 0);
    const foreign = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG2_ID, USERS.tenant])).rows[0].id;
    assert.deepEqual(await read(token, ORG2_ID), { handoffAction: true, handoffResult: true });
    await patch(true, false, token, ORG2_ID);
    assert.deepEqual(await read(), { handoffAction: false, handoffResult: true });
    assert.equal((await db.query("SELECT handoff_result FROM app.b120_handoff_preferences WHERE contact_id=$1", [foreign])).rows[0].handoff_result, false);
    await db.query("UPDATE contacts SET user_id=NULL WHERE id=$1", [tenant]);
    await assert.rejects(read(), { code: "42501" });
    await db.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [tenant, USERS.tenant]);
    assert.deepEqual(await read(), { handoffAction: false, handoffResult: true });

    // LINE unlink/relink does not change the contact-owned pair.
    const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active LIMIT 1")).rows[0].id;
    const lineIdentity = (await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state) VALUES($1,$2,$3,'tenant',true) RETURNING id", [channel,hash(randomUUID()),USERS.tenant])).rows[0].id;
    await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE org_id=$1 AND contact_id=$2", [ORG_ID,tenant]);
    const link = "INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona) VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1','tenant')";
    await db.query(link, [ORG_ID,tenant,channel,lineIdentity]);
    assert.deepEqual(await read(), { handoffAction: false, handoffResult: true });
    await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE org_id=$1 AND contact_id=$2", [ORG_ID,tenant]);
    assert.deepEqual(await read(), { handoffAction: false, handoffResult: true });
    await db.query(link, [ORG_ID,tenant,channel,lineIdentity]);
    assert.deepEqual(await read(), { handoffAction: false, handoffResult: true });

    await db.query("INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,auth_method) SELECT id,user_id,'tenant',$2,'live','email' FROM auth_sessions WHERE token_hash=$1", [token,ORG_ID]);
    assert.deepEqual(await read(), { handoffAction: false, handoffResult: true });
    await assert.rejects(patch(true, null, token, ORG_ID, "owner"), { code: "42501" });
    await assert.rejects(patch(true, null, token, ORG2_ID), { code: "42501" });

    // B-026 account mapping, independent of LINE or a job capability.
    const vendorUser = USERS.tenant2;
    const vendorToken = hash(randomUUID());
    await db.query("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [vendorUser, vendorToken]);
    await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('vendor_account',true,'vendor_dispatch',true) WHERE id=$1", [ORG_ID]);
    await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='vendor_account'", [ORG_ID]);
    const vendorContact = (await db.query("INSERT INTO contacts(org_id,is_vendor,display_name) VALUES($1,true,'Synthetic vendor') RETURNING id", [ORG_ID])).rows[0].id;
    const invite = (await db.query("INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 hour',now()) RETURNING id", [ORG_ID,vendorContact,vendorUser,hash(randomUUID()),USERS.admin])).rows[0].id;
    await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID,vendorContact,vendorUser,invite]);
    assert.deepEqual(await read(vendorToken, ORG_ID, "vendor"), { handoffAction: true, handoffResult: true });
    assert.deepEqual(await patch(false, false, vendorToken, ORG_ID, "vendor"), { handoffAction: false, handoffResult: false });
    await assert.rejects(patch(true, true, token, ORG_ID, "vendor"), { code: "42501" });
    await db.query("DELETE FROM app.b026_vendor_accounts WHERE org_id=$1 AND contact_id=$2", [ORG_ID,vendorContact]);
    await assert.rejects(read(vendorToken, ORG_ID, "vendor"), { code: "42501" });
    await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID,vendorContact,vendorUser,invite]);
    assert.deepEqual(await read(vendorToken, ORG_ID, "vendor"), { handoffAction: false, handoffResult: false });
  } finally {
    await db.end();
    await clone.cleanup();
  }
});
