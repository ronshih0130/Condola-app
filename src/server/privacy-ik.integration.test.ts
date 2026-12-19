import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { disposableDbUrl } from "./test-disposable-db";

const target = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

async function inTransaction(run: (db: Client) => Promise<void>) {
  const db = new Client({ connectionString: target.href });
  await db.connect();
  try {
    await db.query("BEGIN");
    await run(db);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
}

async function orgFixture(db: Client) {
  return (await db.query("INSERT INTO organizations(name,country_code,default_currency) VALUES ('Privacy fixture','TW','TWD') RETURNING id")).rows[0].id;
}

test("Privacy IK contact snapshots omit sensitive values on insert update delete", () => inTransaction(async db => {
  const org = await orgFixture(db);
  await db.query("ALTER TABLE public.contacts ADD COLUMN privacy_ik_future_field text");
  for (const qr of [false, true]) {
    const id = randomUUID();
    const values = ["Synthetic contact", "+12025550101", "fixture@example.invalid", "U" + "a".repeat(32)];
    if (qr) await db.query("INSERT INTO app.b005_unit_qr_contacts(contact_id) VALUES ($1)", [id]);
    await db.query("INSERT INTO contacts(id,org_id,display_name,phone_e164,email,line_user_id,is_tenant,privacy_ik_future_field) VALUES ($1,$2,$3,$4,$5,$6,true,'synthetic future')", [id, org, ...values]);
    const changed = ["Synthetic changed", "+12025550102", "changed@example.invalid", "U" + "b".repeat(32)];
    await db.query("UPDATE contacts SET display_name=$2,phone_e164=$3,email=$4,line_user_id=$5,privacy_ik_future_field='synthetic future changed' WHERE id=$1", [id, ...changed]);
    await db.query("DELETE FROM contacts WHERE id=$1", [id]);
    const { rows } = await db.query("SELECT action,old_row,new_row,changed_cols FROM audit_log WHERE table_name='contacts' AND row_id=$1 ORDER BY id", [id]);
    assert.deepEqual(rows.map(r => r.action), ["insert", "update", "delete"]);
    for (const row of rows) {
      for (const snapshot of [row.old_row, row.new_row]) {
        if (snapshot === null) continue;
        assert.equal(Object.keys(snapshot).some(k => ["display_name","phone_e164","email","line_user_id","privacy_ik_future_field"].includes(k)), false);
        assert.equal([...values, ...changed].some(v => JSON.stringify(snapshot).includes(v)), false);
        assert.equal(snapshot.id, id);
        assert.equal(snapshot.is_tenant, true);
      }
    }
    assert.deepEqual(rows[1].changed_cols.sort(), ["display_name","email","line_user_id","phone_e164","privacy_ik_future_field"]);
  }
}));

test("Privacy IK historical scrub preserves metadata and privileges and reruns with zero changes", () => inTransaction(async db => {
  const org = await orgFixture(db);
  const contact = randomUUID();
  await db.query("INSERT INTO contacts(id,org_id,display_name) VALUES ($1,$2,'Synthetic contact')", [contact, org]);
  const operational = async () => (await db.query("SELECT to_jsonb(c) AS row FROM contacts c WHERE id=$1", [contact])).rows;
  const beforeContact = await operational();
  const privileges = async () => (await db.query(`SELECT role_name, has_function_privilege(role_name,'app.b005_unit_qr_contact_audit()','EXECUTE') AS execute,
    has_table_privilege(role_name,'public.audit_log','UPDATE') AS audit_update
    FROM unnest(ARRAY['anon','authenticated','service_role']) AS roles(role_name) ORDER BY role_name`)).rows;
  const beforePrivileges = await privileges();
  assert.equal(beforePrivileges.every(row => row.execute === false), true);
  const ids: string[] = [];
  for (const table of ["contacts","line_account_links","line_channels","properties"]) {
    const result = await db.query(`INSERT INTO audit_log(org_id,actor_role,table_name,row_id,action,old_row,new_row,changed_cols,reason,request_id)
      VALUES ($1,'fixture',$2,$3,'update',$4,$4,ARRAY['line_user_id'],'fixture','fixture') RETURNING id`,
      [org, table, contact, JSON.stringify({ id: contact, org_id: org, line_user_id: "synthetic", display_name: "synthetic", messaging_channel_secret_ref: "synthetic", future_field: "synthetic" })]);
    ids.push(result.rows[0].id);
  }
  const typed = await db.query(`INSERT INTO audit_log(org_id,table_name,row_id,action,event_type,new_row)
    VALUES ($1,'contacts',$2,'update','vendor_line_relink',jsonb_build_object('identityId',$2::text)) RETURNING id`, [org, contact]);
  ids.push(typed.rows[0].id);
  const events = async () => (await db.query("SELECT to_jsonb(a) AS event, xmin::text AS version, ctid::text AS tuple FROM audit_log a WHERE id=ANY($1::bigint[]) ORDER BY id", [ids])).rows;
  const before = await events();
  const eventCount = async () => (await db.query("SELECT count(*)::text AS count FROM audit_log")).rows[0].count;
  const beforeCount = await eventCount();
  const migration = readFileSync("supabase/migrations/20261231180000_privacy_ik_contact_audit.sql", "utf8");
  const scrub = migration.split("-- BEGIN PRIVACY IK SCRUB")[1].split("-- END PRIVACY IK SCRUB")[0];
  await db.query(scrub);
  const after = await events();
  assert.equal(after.length, before.length);
  assert.equal(await eventCount(), beforeCount);
  for (let i = 0; i < 3; i++) {
    const { old_row, new_row, ...meta } = after[i].event;
    const { old_row: _old, new_row: _new, ...originalMeta } = before[i].event;
    assert.deepEqual(meta, originalMeta);
    assert.deepEqual(Object.keys(old_row).sort(), ["id","org_id"]);
    assert.deepEqual(Object.keys(new_row).sort(), ["id","org_id"]);
  }
  assert.equal(JSON.stringify(after.slice(3)) === JSON.stringify(before.slice(3)), true);
  await db.query(scrub);
  assert.equal(JSON.stringify(await events()) === JSON.stringify(after), true);
  assert.equal(await eventCount(), beforeCount);
  assert.equal(JSON.stringify(await operational()) === JSON.stringify(beforeContact), true);
  assert.deepEqual(await privileges(), beforePrivileges);
  assert.equal((await db.query("SELECT tgenabled FROM pg_trigger WHERE tgrelid='public.audit_log'::regclass AND tgname='trg_audit_log_append_only'")).rows[0].tgenabled, "O");
}));
