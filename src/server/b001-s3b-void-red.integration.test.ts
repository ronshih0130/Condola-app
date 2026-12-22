// MGT-158-AC25 / TEN-60-AC9. Imports only origin/main modules; missing gateway 42883 is the expected base failure.
// Proof marker occurs only in a failing assertion (never a test title or success log).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { stagePaperFile3, recordPaperContract3, paperContractView3, paperContractFile3 } from "./paper-contract-v3";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let c: Client;
test.before(async () => {
  clone = await cloneTestDatabase();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  catch (error) { await clone.cleanup(); throw error; }
  finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true,"id_sign_gate_v2":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='id_sign_gate_v2'`, [ORG_ID]);
});
test.after(async () => { await c?.end(); await clone?.cleanup(); });
async function session(userId: string, kind: Session["kind"], role: Session["role"]): Promise<Session> {
  const sessionId = randomUUID();
  await c.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [sessionId, userId, createHash("sha256").update(randomUUID()).digest("hex")]);
  return { userId, sessionId, kind, role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "", name: "Synthetic" };
}
test("paper correction round trip keeps staff evidence and permits one replacement", async () => {
  const property = randomUUID(), unit = randomUUID(), leaseId = randomUUID(), contact = randomUUID();
  const tenantId = randomUUID();
  await c.query("INSERT INTO auth.users(id,email,raw_user_meta_data,role,aud) VALUES($1,$2,'{}','authenticated','authenticated')", [tenantId, `${tenantId}@example.test`]);
  await c.query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Void red','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await c.query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'1F')", [unit, ORG_ID, property]);
  await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,status)
    VALUES($1,$2,$3,$4,$4,current_date+1,current_date+365,'TWD',0,'active')`, [leaseId, ORG_ID, property, unit]);
  await c.query("INSERT INTO contacts(id,org_id,is_tenant,display_name,user_id) VALUES($1,$2,true,'Void tenant',$3)", [contact, ORG_ID, tenantId]);
  await c.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, leaseId, contact]);
  const admin = await session(USERS.admin, "staff", "admin"), tenant = await session(tenantId, "tenant", null);
  const bytes = Buffer.from("%PDF-1.4 retained\n%%EOF");
  const record = async () => {
    const stage = await stagePaperFile3(admin, { leaseId, requestId: randomUUID(), fileName: "retained.pdf", bytes });
    assert.ok(stage.ok, JSON.stringify(stage));
    const r = await recordPaperContract3(admin, { leaseId, requestId: randomUUID(), signedOn: "2026-01-01", stagedIds: [stage.stagedId] });
    assert.ok(r.ok, JSON.stringify(r)); return r;
  };
  const first = await record(), view = await paperContractView3(tenant, leaseId);
  assert.equal(view?.contract?.id, first.contractId); const fileId = view!.contract!.files[0].id;
  let result: { status: string } = { status: "unavailable" };
  await c.query("BEGIN");
  try {
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [admin.userId, ORG_ID]);
    await c.query("SET LOCAL ROLE service_role");
    result = (await c.query(`SELECT app.b001s3b_paper_void($1::uuid,$1::uuid,'live'::text,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'correction'::text) result`,
      [ORG_ID, admin.sessionId, randomUUID(), leaseId, first.contractId])).rows[0].result;
    await c.query("COMMIT");
  } catch (error) {
    await c.query("ROLLBACK");
    if ((error as { code?: string }).code !== "42883") throw error;
  }
  assert.equal(result.status, "voided", "B001S3BVOID-RED: paper void gateway must complete the correction");
  assert.equal((await paperContractView3(tenant, leaseId))?.contract, null);
  assert.equal(await paperContractFile3(tenant, leaseId, fileId), null);
  assert.ok((await paperContractFile3(admin, leaseId, fileId))?.bytes.equals(bytes));
  const second = await record(); assert.notEqual(second.contractId, first.contractId);
  assert.equal((await paperContractView3(tenant, leaseId))?.contract?.id, second.contractId);
  assert.ok((await paperContractFile3(admin, leaseId, fileId))?.bytes.equals(bytes));
});
