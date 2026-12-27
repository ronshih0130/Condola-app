// OWN-33 / B-057. Manual node:test probe, deliberately outside test discovery.
// Run on a freshly migrated disposable template. Pass --large to tsx (after the filename) for 2,000 leases.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { leasesListSql, leasesSummarySql } from "../src/server/b3-leases";
import { syntheticOwner } from "../src/server/b062-owner-payments.test.fixture";
import { asApiRole } from "../src/server/esign/line-source-guard.test";
import { USERS } from "../src/server/ids";
import { roomFactsSql } from "../src/server/mgt175-lists";
import { ownerPropertyScope } from "../src/server/owner-scope";
import { TENANT_LIVES_THERE_SQL } from "../src/server/property-occupancy";
import { cloneTestDatabase } from "../src/server/test-database-clone";

const size = process.argv.includes("--large") ? 2000 : 60;
const file = "20261231235960_ownership_company_day.sql";
const phone = `phone_visible AND tenant_role<>'guarantor' AND EXISTS
  (SELECT FROM leases l WHERE l.id=owner_lease_tenants.lease_id AND ${TENANT_LIVES_THERE_SQL})`;

test(`OWN-33 authenticated owner and staff plans, ${size} uncommitted leases`, async () => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  const org = randomUUID();
  try {
    await db.connect();
    // One transaction keeps these rows invisible to autoanalyze and both runs on the same day.
    await db.query("BEGIN");
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    const stats = await db.query(`SELECT DISTINCT tablename FROM pg_stats WHERE schemaname='public'
      AND tablename IN ('properties','property_owners','units','rooms','leases','lease_parties','invoices','contacts','organizations','org_members')`);
    assert.deepEqual(stats.rows, [], "Use a fresh template without statistics on the list tables");
    await db.query("INSERT INTO organizations(id,name,country_code,default_currency,timezone) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei')", [org]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, USERS.admin]);
    const owner = await syntheticOwner(db, org);
    await db.query(`CREATE TEMP TABLE homes AS SELECT n,gen_random_uuid() p,gen_random_uuid() u,
      gen_random_uuid() l,gen_random_uuid() c FROM generate_series(1,$1::int) n`, [size]);
    await db.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone)
      SELECT p,$1,'Home '||n,'TW','TWD','Asia/Taipei' FROM homes`, [org]);
    await db.query(`INSERT INTO units(id,org_id,property_id,label) SELECT u,$1,p,'3F' FROM homes`, [org]);
    await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to)
      SELECT $1,p,$2,current_date-30,CASE WHEN n%2=0 THEN current_date+30 END FROM homes`, [org, owner.contact]);
    await db.query(`INSERT INTO contacts(id,org_id,display_name,is_tenant) SELECT c,$1,'Tenant '||n,true FROM homes`, [org]);
    await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      SELECT l,$1,p,u,u,'active','imported',current_date-30,current_date+300,'TWD',100000 FROM homes`, [org]);
    await db.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,c,'primary' FROM homes`, [org]);
    await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status)
      SELECT $1,p,l,c,'S-'||n,'TWD',current_date+5,current_date,'open' FROM homes`, [org]);

    const now = new Date().toISOString();
    async function plans(version: string) {
      async function explain(user: string, label: string, sql: string, values: unknown[] = [org]) {
        await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true),
          set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [user, org]);
        await asApiRole(db, "authenticated");
        const plan = await db.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, values);
        await db.query("RESET ROLE");
        console.log(`${version} / ${label} / ${size}\n` + plan.rows.map(r => r["QUERY PLAN"]).join("\n"));
      }
      const user = owner.session.userId;
      await explain(user, "owner homes", `SELECT id::text,name FROM properties WHERE org_id=$1
        AND archived_at IS NULL AND ${ownerPropertyScope("properties.id")} ORDER BY name`);
      await explain(user, "owner tenants", `SELECT lease_id::text,property_name,unit_label,room_label,tenant_name,
        CASE WHEN ${phone} THEN tenant_phone END AS tenant_phone, (${phone}) AS phone_visible,currency,
        rent_amount_minor::text AS rent,open_balance_minor::text AS open_balance,lease_status::text AS status
        FROM owner_lease_tenants WHERE EXISTS (SELECT FROM leases scope_lease WHERE scope_lease.id=lease_id
          AND scope_lease.org_id=$1 AND ${ownerPropertyScope("scope_lease.property_id")})
        ORDER BY property_name,unit_label,room_label`);
      await explain(user, "owner invoices", "SELECT id,lease_id,balance_minor FROM invoices WHERE org_id=$1 ORDER BY due_date,id");
      await explain(user, "owner leases under row policies", "SELECT id,property_id FROM leases WHERE org_id=$1 ORDER BY id");
      await explain(USERS.admin, "staff counts", leasesSummarySql(true), [org, null]);
      await explain(USERS.admin, "staff leases", leasesListSql(true), [org, null, now, size, 0]);
      await explain(USERS.admin, "staff properties and rooms", roomFactsSql({
        manage: true, directory: true, phone: true, accountant: false, financial: false, money: false,
        reports: false, legacyInvites: false, invites: false, delivery: false, renew: false, leaseEnd: false,
      }));
    }
    // Use the guarded files, omitting only their outer transaction commands. 20261231235980 is written on top of this one, so it goes first and comes back last.
    const run = (dir: string, name: string) => db.query(readFileSync(`${dir}/${name}`, "utf8").replace(/^(BEGIN|COMMIT);$/gm, ""));
    const later = "20261231235980_one_report_reader.sql";
    await run("scripts/rollback", later);
    for (const [dir, version] of [["scripts/rollback", "old"], ["supabase/migrations", "new"]]) {
      await run(dir, file);
      await plans(version);
    }
    await run("supabase/migrations", later);
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); } // Disconnect rolls back the entire fixture.
  }
});
