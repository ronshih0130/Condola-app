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
      VALUES ($1,$2,$3,$3,'active','2025-01-01',current_date+60,'TWD',0) RETURNING id`, [org, property, unit])).rows[0].id;
    const legacyUnit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES ($1,$2,'Legacy fixture') RETURNING id", [org, property])).rows[0].id;
    // Reproduce pre-migration provenance and upload columns without modifying production data.
    await db.query("ALTER TABLE leases DISABLE TRIGGER aaa_b002_capture_end_origin");
    const legacyLease = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,signed_at,start_date,end_date,currency,rent_amount_minor)
      VALUES ($1,$2,$3,$3,'active','2025-01-01','2025-01-01','2025-12-31','TWD',0) RETURNING id`, [org, property, legacyUnit])).rows[0].id;
    await db.query("ALTER TABLE leases ENABLE TRIGGER aaa_b002_capture_end_origin");
    await db.query("INSERT INTO org_members(org_id,user_id,role) VALUES ($1,$2,'admin')", [org, USERS.admin]);
    // The CI database applies all migrations before seeding or running this
    // test. ADD COLUMN DEFAULT true gives every pre-existing tuple true,
    // even with PostgreSQL's metadata-only fast default; SET DEFAULT false
    // changes only subsequent inserts. Here fixture creation necessarily
    // happens after migration, so suspend only the admission trigger for it.
    await db.query("ALTER TABLE identity_documents DISABLE TRIGGER trg_id_document_delete_after");
    const legacyDoc = (await db.query(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,number_masked,storage_path,encryption_key_ref,delete_after,retention_legacy_row)
      VALUES ($1,$2,$3,'passport','A***CD',$4,'fixture-key','9999-12-31',true) RETURNING id`, [org, contact, legacyLease, org + "/legacy"])).rows[0].id;
    const importedUnit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES ($1,$2,'Imported fixture') RETURNING id", [org, property])).rows[0].id;
    const importedLease = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      VALUES ($1,$2,$3,$3,'active','imported',current_date-300,current_date+60,'TWD',0) RETURNING id`, [org, property, importedUnit])).rows[0].id;
    const importedDoc = (await db.query(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,storage_path,encryption_key_ref,created_at,delete_after,retention_legacy_row)
      VALUES ($1,$2,$3,'passport',$4,'fixture-key',now()-interval '200 days',current_date+150,true) RETURNING id`, [org, contact, importedLease, org + "/imported"])).rows[0].id;
    const unsignedLegacy = (await db.query(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,storage_path,encryption_key_ref,created_at,delete_after,retention_legacy_row)
      VALUES ($1,$2,$3,'passport',$4,'fixture-key','2025-01-01','2026-03-31',true) RETURNING id`,
      [org, (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES ($1,true,'Unsigned legacy') RETURNING id", [org])).rows[0].id, lease, org + "/unsigned-legacy"])).rows[0].id;
    const paperUnit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES ($1,$2,'Paper fixture') RETURNING id", [org, property])).rows[0].id;
    const paperLease = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      VALUES ($1,$2,$3,$3,'active','not_sent',current_date-300,current_date+60,'TWD',0) RETURNING id`, [org, property, paperUnit])).rows[0].id;
    await db.query(`INSERT INTO app.lease_paper_contracts(org_id,lease_id,signed_on,uploaded_by,request_id,source_staged_ids,file_count,digest)
      VALUES ($1,$2,current_date-300,$3,gen_random_uuid(),ARRAY[gen_random_uuid()],1,repeat('a',64))`, [org, paperLease, USERS.admin]);
    await db.query("ALTER TABLE identity_documents ENABLE TRIGGER trg_id_document_delete_after");
    await asApiRole(db, "service_role");
    const imported = (await db.query(`SELECT d.accepted_upload_at IS NULL AS legacy,
      l.signed_at IS NULL AND l.id_retention_auto_end IS FALSE AS imported,
      app.id_revision_delete_after(d) >= app.id_document_legacy_delete_after(d.lease_id,d.org_id,d.created_at) AS guarded,
      app.id_revision_delete_after(d) = l.end_date + 90 AS formed
      FROM identity_documents d JOIN leases l ON l.id=d.lease_id WHERE d.id=$1`, [importedDoc])).rows[0];
    assert.deepEqual(imported, { legacy: true, imported: true, guarded: true, formed: true });
    assert.equal((await db.query("SELECT 1 FROM preview_due_identity_documents(1000) WHERE document_id=$1", [importedDoc])).rowCount, 0);
    await db.query("UPDATE leases SET end_date=NULL WHERE id=$1", [importedLease]);
    assert.equal((await db.query("SELECT app.id_revision_delete_after(d)::text AS due FROM identity_documents d WHERE id=$1", [importedDoc])).rows[0].due, "infinity");
    assert.equal((await db.query("SELECT 1 FROM preview_due_identity_documents(1000) WHERE document_id=$1", [importedDoc])).rowCount, 0);
    assert.equal((await db.query(`SELECT public.id_document_delete_after(l.id,l.org_id,now()-interval '200 days') = l.end_date+90 AS formed
      FROM leases l WHERE l.id=$1`, [paperLease])).rows[0].formed, true);
    const floor = (await db.query(`SELECT app.id_revision_delete_after(d)=l.end_date+90 AS guarded,
      app.id_revision_candidate_delete_after(d)::text AS candidate
      FROM identity_documents d JOIN leases l ON l.id=d.lease_id WHERE d.id=$1`, [unsignedLegacy])).rows[0];
    assert.deepEqual(floor, { guarded: true, candidate: "2025-04-01" });
    assert.equal((await db.query("SELECT 1 FROM preview_due_identity_documents(1000) WHERE document_id=$1", [unsignedLegacy])).rowCount, 0);
    assert.equal((await db.query("SELECT 1 FROM id_photo_gate(NULL,$1,$2,$3,'live')", [USERS.admin, unsignedLegacy, org])).rowCount, 1);
    await db.query("UPDATE leases SET end_date=NULL WHERE id=$1", [lease]);
    assert.equal((await db.query("SELECT delete_after::text AS due FROM identity_documents WHERE id=$1", [unsignedLegacy])).rows[0].due, "9999-12-31");
    assert.equal((await db.query("SELECT 1 FROM preview_due_identity_documents(1000) WHERE document_id=$1", [unsignedLegacy])).rowCount, 0);
    assert.equal((await db.query("SELECT 1 FROM id_photo_gate(NULL,$1,$2,$3,'live')", [USERS.admin, unsignedLegacy, org])).rowCount, 0);
    await db.query("UPDATE leases SET end_date=DATE '2025-12-31' WHERE id=$1", [lease]);
    const due = async () => (await db.query("SELECT public.id_document_delete_after($1,$2,'2025-01-01 00:00Z')::text AS due", [lease, org])).rows[0].due;
    assert.equal(await due(), "2025-04-01", "F06 unsigned active lease must use upload clock");
    // A changed timestamp alone may record legacy evidence; it cannot make
    // the marker clearable later without a different accepted upload.
    await db.query("UPDATE identity_documents SET accepted_upload_at='2025-01-01 00:00Z' WHERE id=$1", [unsignedLegacy]);
    await db.query("SAVEPOINT marker");
    await assert.rejects(db.query("UPDATE identity_documents SET retention_legacy_row=false, accepted_upload_at=accepted_upload_at WHERE id=$1", [unsignedLegacy]), { code: "23514" });
    await db.query("ROLLBACK TO SAVEPOINT marker");
    const doc = (await db.query(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,number_masked,storage_path,encryption_key_ref,created_at)
      VALUES ($1,$2,$3,'passport','A***CD',$4,'fixture-key','2025-01-01') RETURNING id`, [org, contact, lease, org + "/fixture"])).rows[0].id;
    assert.deepEqual((await db.query("SELECT retention_legacy_row AS legacy, accepted_upload_at IS NOT NULL AS accepted FROM identity_documents WHERE id=$1", [doc])).rows[0], { legacy: false, accepted: true });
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
    await db.query("SAVEPOINT unresolved");
    await assert.rejects(db.query("UPDATE identity_documents SET delete_after=DATE 'infinity' WHERE id=$1", [doc]), { code: "23514" });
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
