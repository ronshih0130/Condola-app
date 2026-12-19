import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { query, svc } from "./db";
import { cloneTestDatabase } from "./test-database-clone";

// F01 / Ron 2026-12-19, decision 5A. All writes, including the global flag
// toggles, take place only in our explicitly disposable database clone.
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
test.before(async () => { clone = await cloneTestDatabase(); });
test.after(async () => { await clone?.cleanup(); });

type Counts = { qr_count: number; plan_count: number; qr_context_count: number; qr_contact_count: number };
const zero: Counts = { qr_count: 0, plan_count: 0, qr_context_count: 0, qr_contact_count: 0 };
const countColumns = "qr_count::int, plan_count::int, qr_context_count::int, qr_contact_count::int";
const flagKey = "APPLICANT_PURGE_ENABLED";

async function purge(countOnly?: boolean | null, readOnly = false): Promise<Counts> {
  return svc(null, async (db) => {
    const result = await db.query<Counts>(
      `SELECT ${countColumns} FROM public.purge_due_applicants(${countOnly === undefined ? "" : "$1"})`,
      countOnly === undefined ? [] : [countOnly],
    );
    assert.equal(result.rowCount, 1);
    return result.rows[0];
  }, { readOnly });
}

async function flag(value: unknown) {
  await query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb)
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [flagKey, JSON.stringify(value)]);
}

function extra(after: Counts, before: Counts): Counts {
  return {
    qr_count: after.qr_count - before.qr_count,
    plan_count: after.plan_count - before.plan_count,
    qr_context_count: after.qr_context_count - before.qr_context_count,
    qr_contact_count: after.qr_contact_count - before.qr_contact_count,
  };
}

async function snapshot() {
  // Compare whole-row digests without emitting personal data on failure.
  const tables = ["app.b005_unit_qr_applicants", "app.b005_unit_qr_contexts", "app.b005_unit_qr_forms",
    "app.b005_unit_qr_selections", "app.b005_unit_qr_contacts", "public.pricing_apply_requests",
    "public.contacts", "public.profiles", "auth.users", "public.audit_log", "public.platform_settings"];
  const result = await query(`SELECT ${tables.map((table, i) =>
    `(SELECT md5(coalesce(string_agg(md5(to_jsonb(t)::text), ',' ORDER BY md5(to_jsonb(t)::text)), '')) FROM ${table} t) AS digest_${i}`,
  ).join(", ")}`);
  return result.rows[0];
}

async function user() {
  const id = randomUUID();
  await query(`INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())`, [id, `${id}@example.invalid`]);
  return id;
}

async function orgFixture() {
  const actor = await user();
  const org = randomUUID();
  const property = randomUUID();
  const unit = randomUUID();
  await query(`INSERT INTO public.organizations(id,name,country_code,default_currency) VALUES($1,'Retention fixture','TW','TWD')`, [org]);
  await query(`INSERT INTO public.org_members(org_id,user_id,role) VALUES($1,$2,'admin')`, [org, actor]);
  await query(`INSERT INTO public.properties(id,org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'Retention fixture','TW','TWD','Asia/Taipei')`, [property, org]);
  await query(`INSERT INTO public.units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')`, [unit, org, property]);
  return { org, property, unit, actor };
}
type Org = Awaited<ReturnType<typeof orgFixture>>;

async function contactFixture(org: Org, options: { generated?: boolean; userId?: string; owner?: boolean; vendor?: boolean; notes?: string } = {}) {
  const id = randomUUID();
  if (options.generated) await query(`INSERT INTO app.b005_unit_qr_contacts(contact_id) VALUES($1)`, [id]);
  await query(`INSERT INTO public.contacts(id,org_id,user_id,is_tenant,is_owner,is_vendor,display_name,notes,phone_e164)
    VALUES($1,$2,$3,true,$4,$5,'Applicant fixture',$6,$7)`,
  [id, org.org, options.userId ?? null, options.owner ?? false, options.vendor ?? false, options.notes ?? null, "+12025550100"]);
  return id;
}

async function contextFixture(org: Org, userId: string, age: string, completed = true) {
  const id = randomUUID();
  const form = randomUUID();
  await query(`INSERT INTO app.b005_unit_qr_contexts(id,org_id,unit_id,actor_id,token_hash,handle_hash,scan_ip_hash,
      user_id,created_at,expires_at,scanned_at,completed_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,stamp,stamp+interval '30 minutes',stamp+interval '1 minute',
      CASE WHEN $10::boolean THEN stamp+interval '2 minutes' END
    FROM (SELECT (timezone('UTC',now())-$9::interval) AT TIME ZONE 'UTC' AS stamp) t`,
  [id, org.org, org.unit, org.actor, randomBytes(32).toString("hex"), randomBytes(32).toString("hex"),
    randomBytes(32).toString("hex"), userId, age, completed]);
  await query(`INSERT INTO app.b005_unit_qr_forms(id,context_id) VALUES($1,$2)`, [form, id]);
  await query(`INSERT INTO app.b005_unit_qr_selections(user_id,context_id) VALUES($1,$2)
    ON CONFLICT (user_id) DO UPDATE SET context_id=excluded.context_id`, [userId, id]);
  return { id, form };
}

async function qrFixture(org: Org, age: string, options: { userId?: string; contactId?: string; contextAge?: string | null } = {}) {
  const userId = options.userId ?? await user();
  const contactId = options.contactId ?? await contactFixture(org, { generated: true });
  const id = randomUUID();
  await query(`INSERT INTO app.b005_unit_qr_applicants(id,org_id,unit_id,user_id,contact_id,submitted_name,submitted_phone,submitted_email,created_at)
    VALUES($1,$2,$3,$4,$5,'Applicant fixture',$6,$7,(timezone('UTC',now())-$8::interval) AT TIME ZONE 'UTC')`,
  [id, org.org, org.unit, userId, contactId, "+12025550100", `${userId}@example.invalid`, age]);
  const context = options.contextAge === null ? null : await contextFixture(org, userId, options.contextAge ?? age);
  return { id, userId, contactId, context };
}

async function planFixture(age: string, options: { userId?: string; orgId?: string; status?: string; paid?: boolean } = {}) {
  const id = randomUUID();
  await query(`INSERT INTO public.pricing_apply_requests(id,user_id,org_id,company_name,phone,units,note,status,created_at,paid_received_on)
    VALUES($1,$2,$3,'Plan fixture',$4,2,'Applicant fixture',$5,(timezone('UTC',now())-$6::interval) AT TIME ZONE 'UTC',CASE WHEN $7::boolean THEN current_date END)`,
  [id, options.userId ?? null, options.orgId ?? null, "+12025550101", options.status ?? "submitted", age, options.paid ?? false]);
  return id;
}

async function leaseParty(org: Org, contactId: string) {
  const lease = randomUUID();
  const party = randomUUID();
  await query(`INSERT INTO public.leases(id,org_id,property_id,unit_id,target_unit_id,start_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$4,current_date,'TWD',10000)`, [lease, org.org, org.property, org.unit]);
  await query(`INSERT INTO public.lease_parties(id,org_id,lease_id,contact_id) VALUES($1,$2,$3,$4)`, [party, org.org, lease, contactId]);
  return party;
}

async function present(table: string, id: string, column = "id") {
  const result = await query<{ present: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${table} WHERE ${column}=$1) AS present`, [id]);
  return result.rows[0].present;
}

test("APPLICANT retention deletes QR applicants after 90 days and plan applicants after 1 year", async () => {
  const signature = await query(`SELECT to_regprocedure('public.purge_due_applicants(boolean)') IS NOT NULL AS installed`);
  assert.equal(signature.rows[0].installed, true, "applicant retention purge RPC missing");
  assert.equal((await query(`SELECT value FROM public.platform_settings WHERE key=$1`, [flagKey])).rows[0]?.value, "off");

  const baseline = await purge();
  const org = await orgFixture();
  const expiredQr = await qrFixture(org, "91 days");
  const boundaryQr = await qrFixture(org, "90 days", { contextAge: null });
  const recentQr = await qrFixture(org, "89 days");
  const reactivatedQr = await qrFixture(org, "120 days", { contextAge: "2 days" });
  const unfinished = await contextFixture(org, await user(), "91 days", false);
  const expiredPlan = await planFixture("1 year 1 day");
  const boundaryPlan = await planFixture("1 year");
  const recentPlan = await planFixture("11 months");
  const followedUpPlan = await planFixture("2 years");
  const correctedPlan = await planFixture("2 years", { paid: true });
  await query(`UPDATE public.pricing_apply_requests SET status='contacted' WHERE id=$1`, [followedUpPlan]);
  await query(`UPDATE public.pricing_apply_requests SET paid_received_on=NULL WHERE id=$1`, [correctedPlan]);

  const snapshotOff = await snapshot();
  const counts = await purge(undefined, true);
  assert.deepEqual(extra(counts, baseline), { qr_count: 2, plan_count: 2, qr_context_count: 2, qr_contact_count: 2 });
  assert.deepEqual(await purge(null, true), counts);
  await assert.rejects(purge(false), { code: "42501", message: "applicant purge is disabled" });
  assert.deepEqual(await snapshot(), snapshotOff);

  for (const invalid of [true, "ON", { enabled: true }]) {
    await flag(invalid);
    const before = await snapshot();
    await assert.rejects(purge(false), { code: "42501" });
    assert.deepEqual(await snapshot(), before);
  }
  await query(`DELETE FROM public.platform_settings WHERE key=$1`, [flagKey]);
  const missing = await snapshot();
  await assert.rejects(purge(false), { code: "42501" });
  assert.deepEqual(await snapshot(), missing);

  await flag("dry_run");
  const dry = await snapshot();
  assert.deepEqual(await purge(false, true), counts);
  assert.deepEqual(await snapshot(), dry);

  await flag("on");
  const on = await snapshot();
  assert.deepEqual(await purge(true, true), counts);
  assert.deepEqual(await snapshot(), on);
  assert.deepEqual(await purge(false), counts);
  for (const applicant of [expiredQr, boundaryQr]) {
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), false);
    assert.equal(await present("public.contacts", applicant.contactId), false);
    assert.equal(await present("auth.users", applicant.userId), true);
    assert.equal(await present("app.b005_unit_qr_contacts", applicant.contactId, "contact_id"), true);
  }
  for (const context of [expiredQr.context!, unfinished]) {
    assert.equal(await present("app.b005_unit_qr_contexts", context.id), false);
    assert.equal(await present("app.b005_unit_qr_forms", context.form), false);
    assert.equal(await present("app.b005_unit_qr_selections", context.id, "context_id"), false);
  }
  for (const id of [recentQr.id, reactivatedQr.id]) assert.equal(await present("app.b005_unit_qr_applicants", id), true);
  for (const id of [expiredPlan, boundaryPlan]) assert.equal(await present("public.pricing_apply_requests", id), false);
  for (const id of [recentPlan, followedUpPlan, correctedPlan]) assert.equal(await present("public.pricing_apply_requests", id), true);
  // Existing B-005 contact audit also redacts the deletion image.
  const masked = await query(`SELECT count(*)::int AS n FROM public.audit_log
    WHERE table_name='contacts' AND row_id=$1 AND action='delete'
      AND old_row->>'display_name'='[redacted]' AND old_row->>'phone_e164'='[redacted]' AND old_row->>'email'='[redacted]'`, [expiredQr.contactId]);
  assert.equal(masked.rows[0].n, 1);
  assert.deepEqual(await purge(false), zero);
  await flag("off");
});

test("APPLICANT retention preserves current and historical lease parties, cross-org members, owners, vendors and successful plans", async () => {
  const before = await purge();
  const org = await orgFixture();
  const other = await orgFixture();
  const direct = await qrFixture(org, "120 days");
  await leaseParty(org, direct.contactId);
  const former = await qrFixture(org, "120 days");
  const formerParty = await leaseParty(org, former.contactId);
  await query(`DELETE FROM public.lease_parties WHERE id=$1`, [formerParty]);
  const crossOrg = await qrFixture(org, "120 days");
  await leaseParty(other, await contactFixture(other, { userId: crossOrg.userId }));
  const detached = await qrFixture(org, "120 days");
  const detachedContact = await contactFixture(other, { userId: detached.userId });
  await leaseParty(other, detachedContact);
  await query(`UPDATE public.contacts SET user_id=NULL WHERE id=$1`, [detachedContact]);
  const member = await qrFixture(org, "120 days");
  await query(`INSERT INTO public.org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','removed')`, [other.org, member.userId]);
  const owner = await qrFixture(org, "120 days", { contactId: await contactFixture(org, { generated: true, owner: true }) });
  const vendor = await qrFixture(org, "120 days", { contactId: await contactFixture(org, { generated: true, vendor: true }) });
  const eligible = await qrFixture(org, "120 days");

  const protectedQr = [direct, former, crossOrg, detached, member, owner, vendor];
  const protectedPlans = [];
  for (const applicant of protectedQr) protectedPlans.push(await planFixture("2 years", { userId: applicant.userId }));
  protectedPlans.push(await planFixture("2 years", { status: "activated" }));
  protectedPlans.push(await planFixture("2 years", { paid: true }));
  const paidRef = await planFixture("2 years", { orgId: other.org });
  await query(`INSERT INTO app.b056_org_trials(org_id,paid_plan,paid_activated_at,paid_apply_request_id,paid_request_created_at)
    SELECT $1,'standard',now(),id,created_at FROM public.pricing_apply_requests WHERE id=$2`, [other.org, paidRef]);
  protectedPlans.push(paidRef);
  const eligiblePlan = await planFixture("2 years");

  const counts = await purge();
  assert.deepEqual(extra(counts, before), { qr_count: 1, plan_count: 1, qr_context_count: 1, qr_contact_count: 1 });
  await flag("on");
  assert.deepEqual(await purge(false), counts);
  for (const applicant of protectedQr) {
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), true);
    assert.equal(await present("public.contacts", applicant.contactId), true);
    assert.equal(await present("app.b005_unit_qr_contexts", applicant.context!.id), true);
  }
  for (const id of protectedPlans) assert.equal(await present("public.pricing_apply_requests", id), true);
  assert.equal(await present("app.b005_unit_qr_applicants", eligible.id), false);
  assert.equal(await present("public.pricing_apply_requests", eligiblePlan), false);
  await flag("off");
});

test("APPLICANT retention preserves independently sourced and shared contacts and defers contacts with document references", async () => {
  const before = await purge();
  const org = await orgFixture();
  const existing = await qrFixture(org, "100 days", { contactId: await contactFixture(org) });
  const shared = await qrFixture(org, "100 days");
  const secondUnit = randomUUID();
  await query(`INSERT INTO public.units(id,org_id,property_id,label) VALUES($1,$2,$3,'B')`, [secondUnit, org.org, org.property]);
  const younger = await qrFixture({ ...org, unit: secondUnit }, "2 days", { userId: shared.userId, contactId: shared.contactId });
  const withDocument = await qrFixture(org, "100 days");
  const documentId = randomUUID();
  const path = `${org.org}/fixture/${documentId}`;
  await query(`INSERT INTO public.identity_documents(id,org_id,contact_id,doc_type,storage_path,encryption_key_ref)
    VALUES($1,$2,$3,'passport',$4,'fixture-key')`, [documentId, org.org, withDocument.contactId, path]);
  await query(`INSERT INTO public.identity_document_photos(org_id,document_id,slot,storage_path,mime_type,size_bytes,sha256)
    VALUES($1,$2,'front',$3,'image/jpeg',1,$4)`, [org.org, documentId, path, "a".repeat(64)]);
  await query(`INSERT INTO public.id_document_objects(bucket,path,mime_type,byte_size,sha256,ciphertext)
    VALUES('id-documents-private',$1,'image/jpeg',1,$2,$3)`, [path, "a".repeat(64), Buffer.from([1])]);
  const withNotes = await qrFixture(org, "100 days", { contactId: await contactFixture(org, { generated: true, notes: "Independent directory record" }) });

  const counts = await purge();
  assert.deepEqual(extra(counts, before), { qr_count: 2, plan_count: 0, qr_context_count: 2, qr_contact_count: 0 });
  await flag("on");
  assert.deepEqual(await purge(false), counts);
  for (const applicant of [existing, shared]) {
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), false);
    assert.equal(await present("public.contacts", applicant.contactId), true);
  }
  for (const applicant of [younger, withDocument, withNotes]) assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), true);
  assert.equal(await present("public.identity_documents", documentId), true);
  assert.equal(await present("public.identity_document_photos", path, "storage_path"), true);
  assert.equal(await present("public.id_document_objects", path, "path"), true);

  await query(`UPDATE app.b005_unit_qr_applicants SET created_at=now()-interval '100 days' WHERE id=$1`, [younger.id]);
  await query(`UPDATE app.b005_unit_qr_contexts
    SET created_at=now()-interval '100 days', expires_at=now()-interval '100 days'+interval '30 minutes',
        scanned_at=now()-interval '100 days'+interval '1 minute', completed_at=now()-interval '100 days'+interval '2 minutes'
    WHERE id=$1`, [younger.context!.id]);
  assert.deepEqual(await purge(false), { qr_count: 1, plan_count: 0, qr_context_count: 1, qr_contact_count: 1 });
  assert.equal(await present("public.contacts", shared.contactId), false);
  await flag("off");
});

test("APPLICANT retention restricts all purge entrypoints and refuses a concurrent membership writer", async () => {
  const grants = await query(`SELECT
    has_function_privilege('public','public.purge_due_applicants(boolean)','execute') AS pub,
    has_function_privilege('anon','public.purge_due_applicants(boolean)','execute') AS anon,
    has_function_privilege('authenticated','public.purge_due_applicants(boolean)','execute') AS authenticated,
    has_function_privilege('service_role','public.purge_due_applicants(boolean)','execute') AS service,
    has_function_privilege('service_role','app.applicant_retention_contact_has_dependencies(uuid)','execute') AS helper`);
  assert.deepEqual(grants.rows[0], { pub: false, anon: false, authenticated: false, service: true, helper: false });
  const org = await orgFixture();
  const applicant = await qrFixture(org, "100 days");
  const plan = await planFixture("2 years", { userId: applicant.userId });
  await flag("on");
  const before = await purge();
  const writer = new Client({ connectionString: clone.url });
  await writer.connect();
  try {
    await writer.query("BEGIN");
    await writer.query(`INSERT INTO public.org_members(org_id,user_id,role) VALUES($1,$2,'manager')`, [org.org, applicant.userId]);
    await assert.rejects(purge(false), { code: "55P03" });
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), true);
    assert.equal(await present("public.pricing_apply_requests", plan), true);
    await writer.query("COMMIT");
  } finally {
    await writer.end();
  }
  assert.deepEqual(extra(before, await purge()), { qr_count: 1, plan_count: 1, qr_context_count: 1, qr_contact_count: 1 });
  await purge(false);
  assert.equal(await present("public.contacts", applicant.contactId), true);
  assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), true);
  await flag("off");
});
