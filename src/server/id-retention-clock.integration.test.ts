import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { disposableDbUrl } from "./test-disposable-db";
import { USERS } from "./ids";
import { asApiRole } from "./esign/line-source-guard.test";

test("F06 accepted revision clock and signature evidence; F07 unresolved admission", async () => {
  const db = new Client({ connectionString: disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href });
  await db.connect();
  try {
    await db.query("BEGIN");
    const org = (await db.query("INSERT INTO organizations(name,country_code,default_currency) VALUES ('Retention fixture','TW','TWD') RETURNING id")).rows[0].id;
    const property = (await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES ($1,'Fixture','TW','TWD','Asia/Taipei') RETURNING id", [org])).rows[0].id;
    const unit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES ($1,$2,'Fixture') RETURNING id", [org, property])).rows[0].id;
    const contact = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES ($1,true,'Fixture') RETURNING id", [org])).rows[0].id;
    const lease = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor)
      VALUES ($1,$2,$3,$3,'active','2025-01-01','2025-12-31','TWD',0) RETURNING id`, [org, property, unit])).rows[0].id;
    const legacyUnit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES ($1,$2,'Legacy fixture') RETURNING id", [org, property])).rows[0].id;
    // Reproduce pre-migration provenance and upload columns without modifying production data.
    await db.query("ALTER TABLE leases DISABLE TRIGGER aaa_b002_capture_end_origin");
    const legacyLease = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,signed_at,start_date,end_date,currency,rent_amount_minor)
      VALUES ($1,$2,$3,$3,'active','2025-01-01','2025-01-01','2025-12-31','TWD',0) RETURNING id`, [org, property, legacyUnit])).rows[0].id;
    await db.query("ALTER TABLE leases ENABLE TRIGGER aaa_b002_capture_end_origin");
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES ($1,$2,'admin')", [org, USERS.admin]);
    // On the old schema the same legacy fixture is valid; on the new schema
    // suspend just the admission trigger to emulate a pre-existing row.
    await db.query("ALTER TABLE identity_documents DISABLE TRIGGER trg_id_document_delete_after");
    const legacyDoc = (await db.query(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,number_masked,storage_path,encryption_key_ref,delete_after)
      VALUES ($1,$2,$3,'passport','A***CD',$4,'fixture-key','9999-12-31') RETURNING id`, [org, contact, legacyLease, org + "/legacy"])).rows[0].id;
    await db.query("ALTER TABLE identity_documents ENABLE TRIGGER trg_id_document_delete_after");
    await asApiRole(db, "service_role");
    const due = async () => (await db.query("SELECT public.id_document_delete_after($1,$2,'2025-01-01 00:00Z')::text AS due", [lease, org])).rows[0].due;
    assert.equal(await due(), "2025-04-01", "F06 unsigned active lease must use upload clock");
    const doc = (await db.query(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,number_masked,storage_path,encryption_key_ref,created_at)
      VALUES ($1,$2,$3,'passport','A***CD',$4,'fixture-key','2025-01-01') RETURNING id`, [org, contact, lease, org + "/fixture"])).rows[0].id;
    const deadline = async () => (await db.query("SELECT delete_after::text AS due FROM identity_documents WHERE id=$1", [doc])).rows[0].due;
    await db.query("UPDATE identity_documents SET accepted_upload_at='2025-01-01 00:00Z' WHERE id=$1", [doc]);
    assert.equal(await deadline(), "2025-04-01");
    await db.query("UPDATE identity_documents SET accepted_upload_at='2025-03-01 00:00Z' WHERE id=$1", [doc]);
    assert.equal(await deadline(), "2025-05-30", "F06 replacement requires its own upload deadline");
    await db.query("UPDATE leases SET signed_at='2025-01-01' WHERE id=$1", [lease]);
    assert.equal(await deadline(), "2026-03-31");
    await db.query("UPDATE leases SET esign_status='voided' WHERE id=$1", [lease]);
    assert.equal(await deadline(), "2025-05-30");
    await db.query("UPDATE leases SET status='cancelled', esign_status='not_sent' WHERE id=$1", [lease]);
    assert.equal(await deadline(), "2025-05-30");
    await db.query("SAVEPOINT unresolved");
    await assert.rejects(db.query("UPDATE identity_documents SET delete_after=DATE '9999-12-31' WHERE id=$1", [doc]), { code: "23514" });
    await db.query("ROLLBACK TO SAVEPOINT unresolved");
    assert.equal((await db.query("SELECT 1 FROM id_photo_gate(NULL,$1,$2,$3,'live')", [USERS.admin, legacyDoc, org])).rowCount, 0);
    assert.equal((await db.query("SELECT 1 FROM preview_due_identity_documents(1000) WHERE document_id=$1", [legacyDoc])).rowCount, 0);
    const unresolved = (await db.query("SELECT app.id_revision_delete_after(d)::text AS due FROM identity_documents d WHERE id=$1", [legacyDoc])).rows[0].due;
    assert.equal(unresolved, "9999-12-31");
    const secondContact = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES ($1,true,'New fixture') RETURNING id", [org])).rows[0].id;
    await db.query("SAVEPOINT legacy_origin");
    await assert.rejects(db.query(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,number_masked,storage_path,encryption_key_ref)
      VALUES ($1,$2,$3,'passport','A***CD',$4,'fixture-key')`, [org, secondContact, legacyLease, org + "/unresolved"]), { code: "23514" });
    await db.query("ROLLBACK TO SAVEPOINT legacy_origin");

  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
