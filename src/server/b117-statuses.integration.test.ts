import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { approveMatch, confirmPayment, recordPayment, rejectPayment } from "./domain";
import { tenantPayRead } from "./b090-tenant-pay-reader";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-117 red-on-base proof on a disposable database built from each side's own schema. Imports only modules that exist on
// the base. A tenant-withdrawn report (written here as the gateway writes it: the transaction-local marker, then the
// status) must leave 繳款 readable and must be refused by every staff writer with the approved race line (Q39). On the
// base the status does not exist, so the run is red there.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let staff: Session;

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
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS.admin, randomUUID()]);
  staff = { userId: USERS.admin, sessionId, email: "", name: "staff", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "en", calendar: "gregorian", leaseId: null };
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":true,"tenant_payment_history":true}'::jsonb WHERE id = $1`, [ORG_ID]);
  await db.query(`INSERT INTO platform_settings(key, value) VALUES ('tenant_payment_history', jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [ORG_ID]);
});
test.after(async () => { try { if (db) await db.end(); } finally { await clone?.cleanup(); } });

async function fixture() {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${randomUUID()}@example.test`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id::text", [ORG_ID, userId])).rows[0].id;
  const s: Session = { userId, sessionId, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "en", calendar: "gregorian", leaseId: null, consent };
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `B117p ${randomUUID()}`])).rows[0].id;
  const u = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'Floor') RETURNING id::text", [ORG_ID, p])).rows[0].id;
  const l = (await db.query<{ id: string }>("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2090-01-01','2090-12-31','TWD',0) RETURNING id::text", [ORG_ID, p, u])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, l, contact]);
  const inv = (await db.query<{ id: string }>("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2090-04-05','2090-04-01','open') RETURNING id::text", [ORG_ID, p, l, randomUUID()])).rows[0].id;
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [ORG_ID, inv]);
  return { s, lease: l };
}
/** Exactly what app.b117_change_report does to the row (marker, then status and change time), in one transaction. */
async function tenantWithdrew(paymentId: string) {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('app.b117_change', $1, true)", [paymentId]);
    await db.query("UPDATE payments SET status = 'withdrawn', tenant_changed_at = clock_timestamp() WHERE id = $1", [paymentId]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}

test("B-117: a tenant-withdrawn report keeps 繳款 readable and never counts; confirm, reject and bank-match approve refuse it with the approved race line", async () => {
  const f = await fixture();
  const { paymentId } = await recordPayment(f.s, { leaseId: f.lease, amountMajor: 500, paidOn: "2090-04-03", last5: "12345", reference: "" });
  await tenantWithdrew(paymentId);
  const read = await tenantPayRead(f.s, f.lease);
  assert.equal(read.state, "ready", "one withdrawn report must not make 繳款 unavailable");
  if (read.state === "ready") assert.equal(read.facts.pendingMinor, 0, "a withdrawn report never counts as waiting");
  await assert.rejects(confirmPayment(staff, paymentId), (e: unknown) => (e as { key?: string }).key === "errors.paymentChangedByTenant");
  await assert.rejects(rejectPayment(staff, paymentId, "Synthetic"), (e: unknown) => (e as { key?: string }).key === "errors.paymentChangedByTenant");
  const account = (await db.query<{ id: string }>("INSERT INTO bank_accounts(org_id,nickname,bank_name,currency) VALUES($1,'Synthetic','Synthetic','TWD') RETURNING id::text", [ORG_ID])).rows[0].id;
  const file = (await db.query<{ id: string }>("INSERT INTO files(org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,'bank-imports',$2,'s.csv','text/csv',1,$3) RETURNING id::text", [ORG_ID, randomUUID(), USERS.admin])).rows[0].id;
  const imp = (await db.query<{ id: string }>("INSERT INTO bank_statement_imports(org_id,bank_account_id,file_id,status,uploaded_by) VALUES($1,$2,$3,'completed',$4) RETURNING id::text", [ORG_ID, account, file, USERS.admin])).rows[0].id;
  const bank = (await db.query<{ id: string }>("INSERT INTO bank_transactions(org_id,bank_account_id,import_id,row_number,posted_on,amount_minor,currency,raw,dedupe_hash,status) VALUES($1,$2,$3,1,'2090-04-03',50000,'TWD','{}'::jsonb,$4,'suggested') RETURNING id::text", [ORG_ID, account, imp, randomUUID()])).rows[0].id;
  const suggestion = (await db.query<{ id: string }>("INSERT INTO bank_match_suggestions(org_id,bank_transaction_id,payment_id,score,reasons,status) VALUES($1,$2,$3,1,'{}'::jsonb,'suggested') RETURNING id::text", [ORG_ID, bank, paymentId])).rows[0].id;
  await assert.rejects(approveMatch(staff, suggestion), (e: unknown) => (e as { key?: string }).key === "errors.paymentChangedByTenant");
  assert.equal((await db.query<{ s: string }>("SELECT status::text s FROM payments WHERE id=$1", [paymentId])).rows[0].s, "withdrawn");
  assert.equal((await db.query<{ p: string }>("SELECT coalesce(sum(paid_minor),0)::text p FROM invoices WHERE lease_id=$1", [f.lease])).rows[0].p, "0");
});
