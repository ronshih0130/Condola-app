import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { disposableDbUrl } from "./test-disposable-db";
import { asApiRole } from "./esign/line-source-guard.test";
import { USERS } from "./ids";

const url = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href;

async function fixture(run: (db: Client, org: string, contact: string, doc: string) => Promise<void>) {
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    await db.query("BEGIN");
    const org = (await db.query(`INSERT INTO organizations(name,country_code,default_currency)
      VALUES ('F09 fixture','TW','TWD') RETURNING id`)).rows[0].id;
    const contact = (await db.query(`INSERT INTO contacts(org_id,is_tenant,display_name)
      VALUES ($1,true,'F09 fixture') RETURNING id`, [org])).rows[0].id;
    const doc = (await db.query(`INSERT INTO identity_documents
      (org_id,contact_id,doc_type,number_masked,number_hash,storage_path,encryption_key_ref,created_at)
      VALUES ($1,$2,'passport','A******789',$3,$4,'fixture-key','2020-01-01') RETURNING id`,
      [org, contact, "a".repeat(64), org + "/f09/doc"])).rows[0].id;
    await run(db, org, contact, doc);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
}

async function minimalEvents(db: Client, org: string, doc: string) {
  const result = await db.query(`SELECT id, event_type, action, actor_user_id,
    old_row IS NULL AND new_row IS NULL AND changed_cols IS NULL
      AND reason IS NULL AND request_id IS NULL AND active_role IS NULL
      AND context_revision IS NULL AND session_id IS NULL AND auth_method IS NULL
      AND auth_owner_id IS NULL AND context_targets IS NULL AS minimal
    FROM audit_log WHERE org_id=$1 AND table_name='identity_documents' AND row_id=$2 ORDER BY id`,
    [org, doc]);
  assert.ok(result.rows.length > 0);
  assert.ok(result.rows.every(row => row.minimal), "F09 identity audit retained private payload");
  return result.rows;
}

test("F09 new document changes and access events are minimized; non-ID audit is unchanged", async () => {
  await fixture(async (db, org, contact, doc) => {
    await db.query(`UPDATE identity_documents SET number_hash=$2 WHERE id=$1`, [doc, "b".repeat(64)]);
    await asApiRole(db, "service_role");
    await db.query(`SELECT id_photo_record($1,$2,$3,'download',now(),'front',$4)`, [org, doc, USERS.admin, contact]);
    await db.query(`INSERT INTO audit_log(org_id,actor_user_id,table_name,row_id,action,new_row)
      VALUES ($1,$2,'identity_document_access_log','123','insert',
        jsonb_build_object('document_id',$3::text,'signed_url_expires_at',now(),'id',123))`,
      [org, USERS.admin, doc]);
    await db.query("RESET ROLE");
    const events = await minimalEvents(db, org, doc);
    assert.ok(events.some(row => row.action === "update"));
    assert.ok(events.some(row => row.event_type === "id_document_access"));
    assert.ok(events.some(row => row.event_type === "id_document_download" && row.actor_user_id === USERS.admin));
    const nonId = await db.query(`SELECT new_row->>'display_name' AS name FROM audit_log
      WHERE org_id=$1 AND table_name='contacts' AND row_id=$2 AND action='insert'`, [org, contact]);
    assert.deepEqual(nonId.rows, [{ name: "F09 fixture" }]);
  });
});

test("F09 purge and deletion minimize historical audit payloads without deleting events", async () => {
  await fixture(async (db, org, contact, doc) => {
    // Transactional fixture models a pre-migration row. Only the new INSERT
    // trigger is suspended; the append-only guard stays active.
    const exists = await db.query(`SELECT 1 FROM pg_trigger WHERE tgname='f09_id_audit_insert'
      AND tgrelid='public.audit_log'::regclass`);
    if (exists.rowCount) await db.query("ALTER TABLE audit_log DISABLE TRIGGER f09_id_audit_insert");
    const legacy = (await db.query(`INSERT INTO audit_log(org_id,table_name,row_id,action,new_row)
      VALUES ($1,'identity_documents',$2,'insert',jsonb_build_object('number_masked','A******789','number_hash','fixture'))
      RETURNING id`, [org, doc])).rows[0].id;
    const review = (await db.query(`INSERT INTO audit_log(org_id,table_name,row_id,action,event_type,new_row)
      VALUES ($1,'auth_events','id_document_checked','insert','id_document_checked',
        jsonb_build_object('documentId',$2::text,'contactId',$3::text)) RETURNING id`, [org, doc, contact])).rows[0].id;
    const snakeReview = (await db.query(`INSERT INTO audit_log(org_id,table_name,row_id,action,event_type,new_row)
      VALUES ($1,'auth_events','id_document_returned','insert','id_document_returned',
        jsonb_build_object('document_id',$2::text)) RETURNING id`, [org, doc])).rows[0].id;
    const mixedReview = (await db.query(`INSERT INTO audit_log(org_id,table_name,row_id,action,event_type,new_row,old_row)
      VALUES ($1,'auth_events','id_document_checked','insert','id_document_checked',
        jsonb_build_object('document_id',$2::text),jsonb_build_object('documentId',gen_random_uuid()))
      RETURNING id`, [org, doc])).rows[0].id;
    const orphan = (await db.query(`INSERT INTO audit_log(org_id,table_name,row_id,action,event_type,new_row)
      VALUES ($1,'auth_events','id_document_checked','insert','id_document_checked',
        '{"document_id":"invalid"}') RETURNING id`, [org])).rows[0].id;
    if (exists.rowCount) await db.query("ALTER TABLE audit_log ENABLE TRIGGER f09_id_audit_insert");
    await db.query(`INSERT INTO platform_settings(key,value) VALUES ('ID_PURGE_ENABLED','"on"')
      ON CONFLICT (key) DO UPDATE SET value=excluded.value`);
    await asApiRole(db, "service_role");
    await db.query("SELECT * FROM purge_due_identity_documents(1000)");
    await db.query("RESET ROLE");
    const purged = await minimalEvents(db, org, doc);
    assert.ok(purged.some(row => row.id === legacy));
    assert.ok(purged.some(row => row.id === review));
    assert.ok(purged.some(row => row.id === snakeReview));
    assert.ok(purged.some(row => row.id === mixedReview));
    const unresolved = await db.query(`SELECT id FROM audit_log a
      WHERE org_id=$1 AND public.f09_is_id_audit(a)
        AND (public.f09_minimal_id_audit(a)).row_id IS NULL`, [org]);
    assert.deepEqual(unresolved.rows, [{ id: orphan }]);
    assert.ok(purged.some(row => row.event_type === "id_document_purged"));
    await db.query("DELETE FROM identity_documents WHERE id=$1", [doc]);
    const deleted = await minimalEvents(db, org, doc);
    assert.ok(purged.every(event => deleted.some(row => row.id === event.id)));
    assert.ok(deleted.some(row => row.action === "delete"));
  });
});

test("F09 parent cascade scrubs legacy access audit and preserves non-ID append-only protection", async () => {
  await fixture(async (db, org, contact, doc) => {
    const access = (await db.query(`INSERT INTO identity_document_access_log(org_id,document_id,accessed_by,purpose)
      VALUES ($1,$2,$3,'download') RETURNING id`, [org, doc, USERS.admin])).rows[0].id;
    const exists = await db.query(`SELECT 1 FROM pg_trigger WHERE tgname='f09_id_audit_insert'
      AND tgrelid='public.audit_log'::regclass`);
    if (exists.rowCount) await db.query("ALTER TABLE audit_log DISABLE TRIGGER f09_id_audit_insert");
    const legacy = (await db.query(`INSERT INTO audit_log(org_id,table_name,row_id,action,new_row)
      VALUES ($1,'identity_document_access_log',$2,'insert',jsonb_build_object('id',$2::text))
      RETURNING id`, [org, access])).rows[0].id;
    if (exists.rowCount) await db.query("ALTER TABLE audit_log ENABLE TRIGGER f09_id_audit_insert");
    await db.query("SAVEPOINT reject_change");
    await assert.rejects(db.query(`UPDATE audit_log SET new_row=NULL
      WHERE org_id=$1 AND table_name='contacts' AND row_id=$2`, [org, contact]), /append-only/);
    await db.query("ROLLBACK TO SAVEPOINT reject_change");
    await db.query("DELETE FROM contacts WHERE org_id=$1 AND id=$2", [org, contact]);
    const events = await minimalEvents(db, org, doc);
    assert.ok(events.some(row => row.id === legacy && row.event_type === "id_document_access"));
    assert.ok(events.some(row => row.action === "delete"));
  });
});

test("F09 legacy document audit lookup uses a document-specific index in a large history", async () => {
  await fixture(async (db, org, _contact, doc) => {
    await db.query("ALTER TABLE audit_log DISABLE TRIGGER f09_id_audit_insert");
    await db.query(`INSERT INTO audit_log(org_id,table_name,row_id,action,event_type,new_row)
      SELECT $1,'auth_events','id_document_checked','insert','id_document_checked',
        jsonb_build_object('documentId',gen_random_uuid())
      FROM generate_series(1,20000)`, [org]);
    await db.query(`INSERT INTO audit_log(org_id,table_name,row_id,action,event_type,new_row)
      VALUES ($1,'auth_events','id_document_checked','insert','id_document_checked',
        jsonb_build_object('document_id',$2::text))`, [org, doc]);
    await db.query("ALTER TABLE audit_log ENABLE TRIGGER f09_id_audit_insert");
    await db.query("ANALYZE audit_log");
    const plan = await db.query(`EXPLAIN (COSTS OFF) SELECT a.* FROM public.audit_log a
      WHERE a.org_id = $1
        AND (a.table_name = 'identity_document_access_log'
          OR (a.table_name = 'auth_events' AND a.event_type IN ('id_document_checked', 'id_document_returned')))
        AND lower(left(coalesce(a.new_row->>'document_id', a.old_row->>'document_id',
          a.new_row->>'documentId', a.old_row->>'documentId'), 37)) = $2`, [org, doc]);
    assert.match(plan.rows.map(row => row["QUERY PLAN"]).join("\n"), /(?:Index Scan using|Bitmap Index Scan on) f09_legacy_document_audit_idx/);
  });
});
