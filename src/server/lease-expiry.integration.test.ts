import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { USERS } from "./ids";
import { BILLABLE_ACTIVE_LEASE } from "./billing";

test("Privacy D: yesterday's formed lease ends after maintenance; retention and access boundaries remain intact", async () => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  await db.connect();
  try {
    await db.query("BEGIN");
    const org = (await db.query(`INSERT INTO organizations(name,country_code,default_currency,timezone)
      VALUES ('Expiry fixture','TW','TWD','Asia/Taipei') RETURNING id`)).rows[0].id;
    const property = (await db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
      VALUES ($1,'Expiry fixture','TW','TWD','Asia/Taipei') RETURNING id`, [org])).rows[0].id;
    const contact = (await db.query(`INSERT INTO contacts(org_id,user_id,is_tenant,display_name)
      VALUES ($1,$2,true,'Synthetic') RETURNING id`, [org, USERS.tenant])).rows[0].id;
    await db.query(`INSERT INTO org_members(org_id,user_id,role) VALUES ($1,$2,'admin')`, [org, USERS.admin]);
    async function lease(days: number | null, status = "active") {
      const unit = (await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode)
        VALUES ($1,$2,'Expiry fixture '||gen_random_uuid()::text,'whole_unit') RETURNING id`, [org, property])).rows[0].id;
      return (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES ($1,$2,$3,$3,$4,'imported',(now() AT TIME ZONE 'Asia/Taipei')::date-365,
        (now() AT TIME ZONE 'Asia/Taipei')::date-$5::integer,'TWD',0) RETURNING id`, [org, property, unit, status, days])).rows[0].id;
    }
    const yesterday = await lease(1);
    const inclusive = await lease(0);
    const extended = await lease(1);
    const open = await lease(null);
    const terminated = await lease(2, "terminated");
    const cancelled = await lease(2, "cancelled");
    const earlyMarker = await lease(1);
    await db.query("UPDATE leases SET terminated_on=end_date-1 WHERE id=$1", [earlyMarker]);
    const day89 = await lease(89);
    const day90 = await lease(90);
    await db.query(`UPDATE leases SET end_date=end_date+2 WHERE id=$1`, [extended]);
    await db.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,'primary')`, [org, yesterday, contact]);
    const renewal = await lease(-365);
    await db.query(`UPDATE leases SET previous_lease_id=$1 WHERE id=$2`, [yesterday, renewal]);
    async function doc(id: string) {
      return (await db.query(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,number_masked,storage_path,encryption_key_ref)
        VALUES ($1,$2,$3,'passport','X***X',($3::uuid)::text,'fixture-key-ref') RETURNING id`, [org, contact, id])).rows[0].id;
    }
    const doc89 = await doc(day89);
    const doc90 = await doc(day90);
    const deadline = async (id: string) => (await db.query(`SELECT public.id_document_delete_after($1,$2,now())::text AS due`, [id, org])).rows[0].due;
    const before = await deadline(yesterday);
    const billable = async (id: string) => (await db.query(
      `SELECT EXISTS(SELECT 1 FROM leases WHERE id=$1 AND ${BILLABLE_ACTIVE_LEASE}) AS eligible`, [id],
    )).rows[0].eligible;
    assert.equal(await billable(yesterday), true);
    assert.equal(await billable(renewal), true);
    await db.query(`INSERT INTO platform_settings(key,value) VALUES ('ID_PURGE_ENABLED','"off"')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
    // Deliberately reach the lifecycle assertion on base, where there is no writer.
    const present = (await db.query(`SELECT to_regprocedure('public.expire_formed_leases(integer)') IS NOT NULL AS present`)).rows[0].present;
    if (present) {
      await db.query("SET LOCAL ROLE service_role");
      await db.query("SELECT public.expire_formed_leases(1000)");
      await db.query("RESET ROLE");
    }
    const status = async (id: string) => (await db.query("SELECT status FROM leases WHERE id=$1", [id])).rows[0].status;
    assert.equal(await status(yesterday), "ended", "Privacy D contractual expiry must end yesterday's lease");
    assert.equal(await deadline(yesterday), before);
    assert.equal(await billable(yesterday), false);
    assert.equal(await billable(renewal), true);
    for (const id of [inclusive, extended, open, renewal, earlyMarker]) assert.equal(await status(id), "active");
    assert.equal(await status(terminated), "terminated");
    assert.equal(await status(cancelled), "cancelled");
    assert.equal(await status(day89), "ended");
    assert.equal(await status(day90), "ended");
    assert.equal((await db.query(`SELECT public.expire_formed_leases(1000) AS count`)).rows[0].count, 0);
    assert.equal((await db.query(`SELECT app.b124_lease_ended(status::text,terminated_on,moved_out_on,(now() AT TIME ZONE 'Asia/Taipei')::date) AS ended FROM leases WHERE id=$1`, [yesterday])).rows[0].ended, true);
    await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [USERS.tenant]);
    assert.equal((await db.query(`SELECT EXISTS(SELECT 1 FROM leases WHERE id=$1 AND status='ended' AND app.is_lease_tenant(id)) AS eligible`, [yesterday])).rows[0].eligible, true);
    await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [USERS.coastAdmin]);
    assert.equal((await db.query(`SELECT app.is_lease_tenant($1) AS allowed`, [yesterday])).rows[0].allowed, false);
    for (const role of ["anon", "authenticated"]) {
      assert.equal((await db.query(`SELECT has_function_privilege($1,'public.expire_formed_leases(integer)','EXECUTE') AS allowed`, [role])).rows[0].allowed, false);
    }
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM id_photo_gate(NULL,$1,$2,$3,'live')`, [USERS.admin, doc89, org])).rows[0].n, 1);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM id_photo_gate(NULL,$1,$2,$3,'live')`, [USERS.admin, doc90, org])).rows[0].n, 0);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM preview_due_identity_documents(1000) WHERE document_id=$1`, [doc89])).rows[0].n, 0);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM preview_due_identity_documents(1000) WHERE document_id=$1`, [doc90])).rows[0].n, 1);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM identity_documents WHERE id IN ($1,$2) AND deleted_at IS NULL`, [doc89, doc90])).rows[0].n, 2);
    // The extremes always straddle at least one local midnight. The very
    // same end date is inclusive in the western org, expired in the east.
    const midnight = await lease(1);
    await db.query(`UPDATE leases SET end_date=(now() AT TIME ZONE 'Pacific/Pago_Pago')::date WHERE id=$1`, [midnight]);
    await db.query("UPDATE organizations SET timezone='Pacific/Pago_Pago' WHERE id=$1", [org]);
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    await db.query("SELECT public.expire_formed_leases(1000)");
    assert.equal(await status(midnight), "active");
    await db.query("UPDATE organizations SET timezone='Pacific/Kiritimati' WHERE id=$1", [org]);
    await db.query("SELECT public.expire_formed_leases(1000)");
    assert.equal(await status(midnight), "ended");
  } finally {
    await db.query("ROLLBACK");
    await db.end();
    await clone.cleanup();
  }
});

test("Privacy D: migration reconciles proven legacy provenance and keeps ambiguous sentinel", async () => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  await db.connect();
  try {
    // Base's lifecycle assertion above provides the red-on-base proof.
    if (!(await db.query(`SELECT to_regprocedure('public.expire_formed_leases(integer)') IS NOT NULL AS present`)).rows[0].present) return;
    const org = (await db.query(`INSERT INTO organizations(name,country_code,default_currency)
      VALUES ('Legacy fixture','TW','TWD') RETURNING id`)).rows[0].id;
    const property = (await db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
      VALUES ($1,'Legacy fixture','TW','TWD','Asia/Taipei') RETURNING id`, [org])).rows[0].id;
    await db.query("BEGIN");
    await db.query("ALTER TABLE leases DISABLE TRIGGER aaa_b002_capture_end_origin");
    async function legacy(status: string) {
      const unit = (await db.query(`INSERT INTO units(org_id,property_id,label) VALUES ($1,$2,'Legacy fixture '||gen_random_uuid()::text) RETURNING id`, [org, property])).rows[0].id;
      return (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor)
        VALUES ($1,$2,$3,$3,$4,'2020-01-01','2021-01-01','TWD',0) RETURNING id`, [org, property, unit, status])).rows[0].id;
    }
    const proven = await legacy("active");
    const ambiguous = await legacy("terminated");
    await db.query("ALTER TABLE leases ENABLE TRIGGER aaa_b002_capture_end_origin");
    await db.query("COMMIT");
    await db.query("DROP FUNCTION public.expire_formed_leases(integer)");
    await db.query(readFileSync(new URL("../../supabase/migrations/20261231183000_privacy_d_lease_expiry.sql", import.meta.url), "utf8"));
    const read = async (id: string) => (await db.query(`SELECT status,id_retention_auto_end AS origin,
      public.id_document_delete_after(id,org_id,now())::text AS due FROM leases WHERE id=$1`, [id])).rows[0];
    assert.deepEqual(await read(proven), { status: "ended", origin: false, due: "2021-04-01" });
    assert.deepEqual(await read(ambiguous), { status: "terminated", origin: null, due: "9999-12-31" });
    const extension = await legacy("active");
    const writer = new Client({ connectionString: clone.url });
    await writer.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("UPDATE leases SET end_date=(now() AT TIME ZONE 'Asia/Taipei')::date+30 WHERE id=$1", [extension]);
      await db.query("SELECT public.expire_formed_leases(1000)");
      assert.equal((await read(extension)).status, "active");
      await writer.query("COMMIT");
      await db.query("SELECT public.expire_formed_leases(1000)");
      assert.equal((await read(extension)).status, "active");
    } finally {
      await writer.end();
    }

    assert.equal((await db.query("SELECT public.expire_formed_leases(1000) AS count")).rows[0].count, 0);
  } finally {
    await db.end();
    await clone.cleanup();
  }
});
