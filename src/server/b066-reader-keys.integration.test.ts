import "next/dist/server/node-environment-baseline";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svc } from "./db";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { submitVendorEstimate } from "./vendor-estimates";
import { hashVendorToken } from "./vendor-repair-rules";

// B-066 red-on-base proof (VEN-19-AC2, AC8; MGT-123-AC1, AC6): only modules that already exist on main, so the base
// run reaches its assertions. On main the three readers lack the keys that 20261121180000 adds in place.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const session = randomUUID();

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  await db.query("UPDATE public.organizations SET plan_tier='beta', feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({
    vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, repair_approvals: true, vendor_estimates: true })]);
  for (const name of ["vendor_job_v3", "vendor_link", "repair_approvals", "vendor_estimates"]) {
    await db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
      [name, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  }
  await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,
    [session, USERS.admin, randomUUID()]);
});
test.after(async () => {
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("B-066 readers carry versions, submission time, the per-job number and the case estimate", async () => {
  const owner = (await db.query(`SELECT po.id, po.property_id, p.currency::text currency, r.minor_unit FROM public.property_owners po
    JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
    JOIN public.organizations o ON o.id=po.org_id JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency
    WHERE po.org_id=$1 AND c.user_id=$2 AND c.is_owner AND c.archived_at IS NULL AND p.archived_at IS NULL ORDER BY po.id LIMIT 1`, [ORG_ID, USERS.owner])).rows[0];
  await db.query("UPDATE public.property_owners SET effective_from=CURRENT_DATE-1,effective_to=CURRENT_DATE WHERE org_id=$1 AND property_id=$2 AND id<>$3",
    [ORG_ID, owner.property_id, owner.id]);
  await db.query("UPDATE public.property_owners SET repair_approval_threshold_minor=500000,effective_from=CURRENT_DATE-1,effective_to=NULL WHERE id=$1", [owner.id]);
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'B-066 proof vendor','+886900000001','plumbing') RETURNING id::text`, [ORG_ID])).rows[0].id;
  const ticket = randomUUID(), job = randomUUID(), token = randomBytes(32).toString("base64url");
  await db.query(`INSERT INTO public.maintenance_tickets
    (id,org_id,ticket_number,property_id,category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id)
    SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),$3,category,priority,'assigned','proof',
      cost_bearer,owner_approval,$4 FROM public.maintenance_tickets WHERE org_id=$2 ORDER BY id LIMIT 1`, [ticket, ORG_ID, owner.property_id, contact]);
  await db.query(`INSERT INTO public.repair_vendor_jobs(id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'陳師傅','+886900000001','平日白天',$4,clock_timestamp()+interval '1 day',NULL,'case_collaboration',clock_timestamp(),NULL,'proof',$5)`,
  [job, ORG_ID, ticket, hashVendorToken(token), contact]);
  await svc(null, client => client.query("SELECT app.b105_vendor_decide($1,false,$2::uuid,'accepted',NULL,NULL)", [hashVendorToken(token), randomUUID()]));
  const result = await submitVendorEstimate(token, { requestId: randomUUID(), expectedHeadId: null, amountMinor: BigInt(600000),
    currency: owner.currency.trim(), minorUnit: owner.minor_unit, workScope: "更換止水墊片", evidence: [] });
  assert.equal(result.status, "recorded");

  const context = (await db.query("SELECT app.b026_vendor_estimate_context($1) r", [hashVendorToken(token)])).rows[0].r;
  assert.ok(Array.isArray(context.versions), "B066-KEY-MISSING context.versions");
  assert.equal(context.versions[0].jobVersionNo, "1", "B066-KEY-MISSING context.versions[].jobVersionNo");
  assert.equal(typeof context.timezone, "string", "B066-KEY-MISSING context.timezone");
  const rows = (await db.query("SELECT app.b026_manager_estimates($1,$1,'live',$2,$3) r", [ORG_ID, session, ticket])).rows[0].r;
  assert.equal(typeof rows[0].submittedAt, "string", "B066-KEY-MISSING manager.submittedAt");
  assert.deepEqual([rows[0].jobVersionNo, rows[0].vendorJobId, rows[0].vendorName], ["1", job, "陳師傅"], "B066-KEY-MISSING manager.jobVersionNo/vendorName");
  const value = (await db.query("SELECT app.b105_vendor_case($1,false) r", [hashVendorToken(token)])).rows[0].r;
  assert.ok("estimate" in value, "B066-KEY-MISSING case.estimate");
  assert.deepEqual([value.estimate.state, value.estimate.jobVersionNo, value.estimate.workAllowed], ["pending_approval", "1", false], "B066-KEY-MISSING case.estimate values");
});
