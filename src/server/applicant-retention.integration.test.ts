import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { query, svc, withClient } from "./db";
import { sqlStateForLog } from "./errors";
import { asApiRole } from "./esign/line-source-guard.test";
import { cloneTestDatabase } from "./test-database-clone";

// F01 / Ron 2026-12-19, decision 5A. All writes, including the global flag
// toggles, take place only in our explicitly disposable database clone.
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
test.before(async () => { clone = await cloneTestDatabase(); });
test.after(async () => { await clone?.cleanup(); });

const zero = {
  qr_count: 0, plan_count: 0, qr_context_count: 0, qr_anonymous_context_count: 0,
  qr_contact_count: 0, qr_contact_redaction_count: 0,
  qr_fallback_count: 0, plan_fallback_count: 0,
  qr_context_fallback_count: 0, qr_anonymous_context_fallback_count: 0,
};
type Counts = typeof zero;
const countColumns = Object.keys(zero).map(key => `${key}::int`).join(", ");
const expected = (counts: Partial<Counts>): Counts => ({ ...zero, ...counts });
const flagKey = "APPLICANT_PURGE_ENABLED";
const instructionKey = "qr_applicant_retention_enabled";

async function purge(countOnly?: boolean | null, readOnly = false): Promise<Counts> {
  return svc(null, async (db) => {
    await db.query("SET LOCAL statement_timeout = '10s'");
    await db.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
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
  const result = { ...zero };
  for (const key of Object.keys(zero) as (keyof Counts)[]) result[key] = after[key] - before[key];
  return result;
}

async function sessionFixture(actor: string) {
  const session = randomUUID();
  await query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')`,
    [session, actor, randomUUID()]);
  return session;
}

async function instruction(orgId: string, actor: string, enabled: boolean, activeOrg = orgId, role: "authenticated" | "service_role" = "service_role") {
  const session = await sessionFixture(actor);
  const client = new Client({ connectionString: clone.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [actor, activeOrg]);
    await asApiRole(client, role);
    await client.query(`SELECT app.set_qr_applicant_retention($1,$2,$3)`, [orgId, session, enabled]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

type OrgCounts = Omit<Counts, "plan_count" | "plan_fallback_count"> & { org_id: string; instructed: boolean };
async function orgReport(): Promise<OrgCounts[]> {
  return svc(null, async db => (await db.query<{ qr_by_org: OrgCounts[] }>(`SELECT qr_by_org FROM public.purge_due_applicants()`)).rows[0].qr_by_org, { readOnly: true });
}

async function snapshot() {
  // Compare whole-row digests without emitting personal data on failure.
  const tables = ["app.b005_unit_qr_applicants", "app.b005_unit_qr_contexts", "app.b005_unit_qr_forms",
    "app.b005_unit_qr_selections", "app.b005_unit_qr_contacts", "public.pricing_apply_requests",
    "public.contacts", "public.profiles", "auth.users", "public.audit_log", "public.platform_settings", "public.organizations"];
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

async function orgFixture(authorized = true) {
  const actor = await user();
  const org = randomUUID();
  const property = randomUUID();
  const unit = randomUUID();
  await query(`INSERT INTO public.organizations(id,name,country_code,default_currency) VALUES($1,'Retention fixture','TW','TWD')`, [org]);
  await query(`INSERT INTO public.org_members(org_id,user_id,role) VALUES($1,$2,'admin')`, [org, actor]);
  await query(`INSERT INTO public.properties(id,org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'Retention fixture','TW','TWD','Asia/Taipei')`, [property, org]);
  await query(`INSERT INTO public.units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')`, [unit, org, property]);
  if (authorized) await instruction(org, actor, true);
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

async function contextFixture(org: Org, userId: string | null, age: string, completed = true, scanned = true) {
  const id = randomUUID();
  const form = randomUUID();
  await query(`INSERT INTO app.b005_unit_qr_contexts(id,org_id,unit_id,actor_id,token_hash,handle_hash,scan_ip_hash,
      user_id,created_at,expires_at,scanned_at,completed_at)
    SELECT $1,$2,$3,$4,$5,CASE WHEN $11::boolean THEN $6 END,CASE WHEN $11::boolean THEN $7 END,
      $8,stamp,stamp+interval '30 minutes',CASE WHEN $11::boolean THEN stamp+interval '1 minute' END,
      CASE WHEN $10::boolean THEN stamp+interval '2 minutes' END
    FROM (SELECT (timezone('UTC',now())-$9::interval) AT TIME ZONE 'UTC' AS stamp) t`,
  [id, org.org, org.unit, org.actor, randomBytes(32).toString("hex"), randomBytes(32).toString("hex"),
    randomBytes(32).toString("hex"), userId, age, completed, scanned]);
  await query(`INSERT INTO app.b005_unit_qr_forms(id,context_id) VALUES($1,$2)`, [form, id]);
  if (userId !== null) await query(`INSERT INTO app.b005_unit_qr_selections(user_id,context_id) VALUES($1,$2)
    ON CONFLICT (user_id) DO UPDATE SET context_id=excluded.context_id`, [userId, id]);
  return { id, form };
}

async function qrFixture(org: Org, age: string, options: { userId?: string; contactId?: string; contextAge?: string | null } = {}) {
  const userId = options.userId ?? await user();
  const contactId = options.contactId ?? await contactFixture(org, { generated: true });
  const id = randomUUID();
  await query(`INSERT INTO app.b005_unit_qr_applicants(id,org_id,unit_id,user_id,contact_id,submitted_name,submitted_phone,submitted_email,created_at,last_correspondence_at)
    VALUES($1,$2,$3,$4,$5,'Applicant fixture',$6,$7,(timezone('UTC',now())-$8::interval) AT TIME ZONE 'UTC',
      CASE WHEN $9::boolean THEN (timezone('UTC',now())-$8::interval) AT TIME ZONE 'UTC' END)`,
  [id, org.org, org.unit, userId, contactId, "+12025550100", `${userId}@example.invalid`, age, options.contextAge !== null]);
  const context = options.contextAge === null ? null : await contextFixture(org, userId, options.contextAge ?? age);
  return { id, userId, contactId, context };
}

async function planFixture(age: string, options: { userId?: string; orgId?: string; status?: string; paid?: boolean; corresponded?: boolean } = {}) {
  const id = randomUUID();
  await query(`INSERT INTO public.pricing_apply_requests(id,user_id,org_id,company_name,phone,units,note,status,created_at,paid_received_on,last_correspondence_at)
    VALUES($1,$2,$3,'Plan fixture',$4,2,'Applicant fixture',$5,(timezone('UTC',now())-$6::interval) AT TIME ZONE 'UTC',
      CASE WHEN $7::boolean THEN current_date END, CASE WHEN $8::boolean THEN (timezone('UTC',now())-$6::interval) AT TIME ZONE 'UTC' END)`,
  [id, options.userId ?? null, options.orgId ?? null, "+12025550101", options.status ?? "submitted", age, options.paid ?? false, options.corresponded ?? false]);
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
  await query(`UPDATE public.pricing_apply_requests SET status='contacted', last_correspondence_at=now() WHERE id=$1`, [followedUpPlan]);
  await query(`UPDATE public.pricing_apply_requests SET paid_received_on=NULL WHERE id=$1`, [correctedPlan]);

  const snapshotOff = await snapshot();
  const counts = await purge(undefined, true);
  assert.deepEqual(extra(counts, baseline), expected({ qr_count: 2, plan_count: 3, qr_context_count: 2, qr_contact_count: 2,
    qr_fallback_count: 1, plan_fallback_count: 3 }));
  assert.deepEqual(await purge(null, true), counts);
  await assert.rejects(purge(false), error => sqlStateForLog(error) === "42501");
  assert.deepEqual(await snapshot(), snapshotOff);

  for (const invalid of [true, "ON", { enabled: true }]) {
    await flag(invalid);
    const before = await snapshot();
    await assert.rejects(purge(false), error => sqlStateForLog(error) === "42501");
    assert.deepEqual(await snapshot(), before);
  }
  await query(`DELETE FROM public.platform_settings WHERE key=$1`, [flagKey]);
  const missing = await snapshot();
  await assert.rejects(purge(false), error => sqlStateForLog(error) === "42501");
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
  for (const id of [expiredPlan, boundaryPlan, correctedPlan]) assert.equal(await present("public.pricing_apply_requests", id), false);
  for (const id of [recentPlan, followedUpPlan]) assert.equal(await present("public.pricing_apply_requests", id), true);
  // F01 checks the delete image against the installed contact audit contract.
  const masked = await query(`SELECT count(*)::int AS n FROM public.audit_log
    WHERE org_id=$2 AND table_name='contacts' AND row_id=$1 AND action='delete'
      AND new_row IS NULL AND old_row->>'id'=row_id
      AND CASE WHEN to_regprocedure('app.privacy_ik_project_snapshot(jsonb,boolean)') IS NOT NULL THEN
        NOT (old_row ?| ARRAY['display_name','email','line_user_id'])
        AND old_row->>'phone_e164'='•••‑•••‑100'
      ELSE
        old_row->>'display_name'='[redacted]' AND old_row->>'phone_e164'='[redacted]' AND old_row->>'email'='[redacted]'
      END`, [expiredQr.contactId, org.org]);
  assert.equal(masked.rows[0].n, 1);
  assert.deepEqual(await purge(false), zero);
  await flag("off");
});

test("APPLICANT retention deletes expired applications while preserving current and historical lease parties, cross-org members, owners, vendors and successful plans", async () => {
  const before = await purge();
  const org = await orgFixture();
  const other = await orgFixture();
  const direct = await qrFixture(org, "120 days");
  const directParty = await leaseParty(org, direct.contactId);
  const former = await qrFixture(org, "120 days");
  const formerParty = await leaseParty(org, former.contactId);
  await query(`DELETE FROM public.lease_parties WHERE id=$1`, [formerParty]);
  const crossOrg = await qrFixture(org, "120 days");
  const crossParty = await leaseParty(other, await contactFixture(other, { userId: crossOrg.userId }));
  const detached = await qrFixture(org, "120 days");
  const detachedContact = await contactFixture(other, { userId: detached.userId });
  const detachedParty = await leaseParty(other, detachedContact);
  await query(`UPDATE public.contacts SET user_id=NULL WHERE id=$1`, [detachedContact]);
  const member = await qrFixture(org, "120 days");
  await query(`INSERT INTO public.org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','removed')`, [other.org, member.userId]);
  const owner = await qrFixture(org, "120 days", { contactId: await contactFixture(org, { generated: true, owner: true }) });
  const vendor = await qrFixture(org, "120 days", { contactId: await contactFixture(org, { generated: true, vendor: true }) });
  const eligible = await qrFixture(org, "120 days");

  const protectedQr = [direct, former, crossOrg, detached, member, owner, vendor];
  const expiredPlans = [];
  const profiles = new Map<string, string>();
  for (const applicant of protectedQr) {
    expiredPlans.push(await planFixture("2 years", { userId: applicant.userId }));
    await query(`INSERT INTO public.profiles(id,display_name,email) VALUES($1,'Shared profile',$2)
      ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,email=excluded.email`,
      [applicant.userId, `${applicant.userId}@example.invalid`]);
    profiles.set(applicant.userId, (await query(`SELECT md5(to_jsonb(p)::text) AS digest FROM public.profiles p WHERE id=$1`,
      [applicant.userId])).rows[0].digest);
  }
  // The normal logged-in staff submission carries both org_id and user_id.
  const staffPlan = await svc(org.actor, async db => (await db.query(
    `SELECT app.submit_pricing_apply($1,$2,'Staff plan fixture','+12025550101',2,NULL,NULL) AS id`, [org.org, org.actor])).rows[0].id);
  await query(`UPDATE public.pricing_apply_requests SET created_at=now()-interval '2 years',last_correspondence_at=now()-interval '2 years' WHERE id=$1`, [staffPlan]);
  const protectedPlans = [await planFixture("2 years", { status: "activated" })];
  protectedPlans.push(await planFixture("2 years", { paid: true }));
  const paidRef = await planFixture("2 years", { orgId: other.org });
  await query(`INSERT INTO app.b056_org_trials(org_id,paid_plan,paid_activated_at,paid_apply_request_id,paid_request_created_at)
    SELECT $1,'standard',now(),id,created_at FROM public.pricing_apply_requests WHERE id=$2`, [other.org, paidRef]);
  protectedPlans.push(paidRef);
  const eligiblePlan = await planFixture("2 years");

  const counts = await purge();
  // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (CoS ruling on expired business applicants).
  assert.deepEqual(extra(counts, before), expected({ qr_count: 8, plan_count: 9, qr_context_count: 8, qr_contact_count: 1,
    plan_fallback_count: 8 }), "expired business applicants must be counted for disposal");
  await flag("on");
  assert.deepEqual(await purge(false), counts);
  for (const applicant of protectedQr) {
    // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (business conversion preserves identity only).
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), false);
    assert.equal(await present("public.contacts", applicant.contactId), true);
    // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (expired contexts are disposed of too).
    assert.equal(await present("app.b005_unit_qr_contexts", applicant.context!.id), false);
    assert.equal(await present("auth.users", applicant.userId), true);
    assert.equal((await query(`SELECT md5(to_jsonb(p)::text) AS digest FROM public.profiles p WHERE id=$1`, [applicant.userId])).rows[0].digest,
      profiles.get(applicant.userId));
    assert.deepEqual((await query(`SELECT display_name,phone_e164 FROM public.contacts WHERE id=$1`, [applicant.contactId])).rows[0],
      { display_name: "Applicant fixture", phone_e164: "+12025550100" });
    assert.equal(await present("app.b005_unit_qr_forms", applicant.context!.form), false);
  }
  // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (expired plans from business users and staff are disposed of).
  for (const id of [...expiredPlans, staffPlan]) assert.equal(await present("public.pricing_apply_requests", id), false);
  for (const id of protectedPlans) assert.equal(await present("public.pricing_apply_requests", id), true);
  for (const party of [directParty, crossParty, detachedParty]) assert.equal(await present("public.lease_parties", party), true);
  assert.equal(await present("public.lease_parties", formerParty), false);
  assert.equal(await present("public.contacts", detachedContact), true);
  assert.equal((await query(`SELECT status FROM public.org_members WHERE org_id=$1 AND user_id=$2`, [other.org, member.userId])).rows[0].status, "removed");
  assert.equal(await present("auth.users", org.actor), true);
  assert.equal((await query(`SELECT role FROM public.org_members WHERE org_id=$1 AND user_id=$2`, [org.org, org.actor])).rows[0].role, "admin");
  assert.equal(await present("app.b005_unit_qr_applicants", eligible.id), false);
  assert.equal(await present("public.pricing_apply_requests", eligiblePlan), false);
  await flag("off");
});

test("APPLICANT retention preserves lease-party contact identity after a previous application batch", async () => {
  const before = await purge();
  const org = await orgFixture();
  const other = await orgFixture(false);
  const userId = await user();
  const contactId = randomUUID();
  // Reproduce B-005's generated-contact provenance and actor audit without
  // retaining any extra applicant identity after its application is purged.
  await withClient(async db => {
    await db.query("BEGIN");
    try {
      await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [userId]);
      await db.query(`INSERT INTO app.b005_unit_qr_contacts(contact_id) VALUES($1)`, [contactId]);
      await db.query(`INSERT INTO public.contacts(id,org_id,display_name,phone_e164,is_tenant)
        VALUES($1,$2,'Applicant fixture','+12025550100',true)`, [contactId, org.org]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  });
  const party = await leaseParty(org, contactId);
  const converted = await qrFixture(org, "120 days", { userId, contactId });
  const waiting = await qrFixture(other, "120 days", { userId });
  await flag("on");
  assert.deepEqual(extra(await purge(false), before), expected({ qr_count: 1, qr_context_count: 1 }));
  assert.equal(await present("app.b005_unit_qr_applicants", converted.id), false);
  assert.equal(await present("public.lease_parties", party), true);
  await instruction(other.org, other.actor, true);
  assert.deepEqual(extra(await purge(false), before), expected({ qr_count: 1, qr_context_count: 1 }),
    "historical business identity must survive removal of the private QR mapping");
  assert.equal(await present("app.b005_unit_qr_applicants", waiting.id), false);
  assert.deepEqual((await query(`SELECT display_name,phone_e164 FROM public.contacts WHERE id=$1`, [waiting.contactId])).rows[0],
    { display_name: "Applicant fixture", phone_e164: "+12025550100" });
  assert.equal(await present("auth.users", userId), true);
  await flag("off");
});

test("APPLICANT retention preserves converted business records and removes unsuccessful application data despite unrelated dependencies", async () => {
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

  const rejectedEdit = await qrFixture(org, "100 days");
  const editSession = await sessionFixture(org.actor);
  // The deferred directory-command trigger requires a real session and matching
  // actor even for a rejected edit seeded by the disposable database owner.
  await withClient(async db => {
    await db.query("BEGIN");
    try {
      await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [org.actor]);
      await db.query(`INSERT INTO app.b015_edit_commands(org_id,actor_id,request_id,requested_contact_id,scoped_contact_id,
        environment,payload_sha256,actor_role,session_id,outcome)
        VALUES($1,$2,$3,$4,$4,'live',$5,'admin',$6,'rejected_invalid')`,
        [org.org, org.actor, randomUUID(), rejectedEdit.contactId, "a".repeat(64), editSession]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  });
  const editedContact = await qrFixture(org, "100 days");
  await query(`UPDATE public.contacts SET display_name='Independent name' WHERE id=$1`, [editedContact.contactId]);

  const counts = await purge();
  assert.deepEqual(extra(counts, before), expected({ qr_count: 6, qr_context_count: 6, qr_contact_redaction_count: 3 }));
  await flag("on");
  assert.deepEqual(await purge(false), counts);
  for (const applicant of [existing, shared, withNotes, rejectedEdit, editedContact, withDocument]) {
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), false);
    assert.equal(await present("public.contacts", applicant.contactId), true);
  }
  assert.equal(await present("app.b005_unit_qr_applicants", younger.id), true);
  assert.deepEqual((await query(`SELECT display_name,phone_e164,notes FROM public.contacts WHERE id=$1`, [withNotes.contactId])).rows[0],
    { display_name: "[redacted]", phone_e164: null, notes: "Independent directory record" });
  assert.deepEqual((await query(`SELECT display_name,phone_e164 FROM public.contacts WHERE id=$1`, [rejectedEdit.contactId])).rows[0],
    { display_name: "[redacted]", phone_e164: null });
  assert.deepEqual((await query(`SELECT display_name,phone_e164 FROM public.contacts WHERE id=$1`, [editedContact.contactId])).rows[0],
    { display_name: "Independent name", phone_e164: null });
  assert.equal(await present("app.b015_edit_commands", rejectedEdit.contactId, "scoped_contact_id"), true);
  assert.equal(await present("app.b005_unit_qr_contexts", withDocument.context!.id), false);
  assert.equal(await present("public.identity_documents", documentId), true);
  assert.deepEqual((await query(`SELECT display_name,phone_e164 FROM public.contacts WHERE id=$1`, [withDocument.contactId])).rows[0],
    { display_name: "Applicant fixture", phone_e164: "+12025550100" });
  assert.equal(await present("public.identity_document_photos", path, "storage_path"), true);
  assert.equal(await present("public.id_document_objects", path, "path"), true);

  await query(`UPDATE app.b005_unit_qr_applicants SET created_at=now()-interval '100 days', last_correspondence_at=now()-interval '100 days' WHERE id=$1`, [younger.id]);
  await query(`UPDATE app.b005_unit_qr_contexts
    SET created_at=now()-interval '100 days', expires_at=now()-interval '100 days'+interval '30 minutes',
        scanned_at=now()-interval '100 days'+interval '1 minute', completed_at=now()-interval '100 days'+interval '2 minutes'
    WHERE id=$1`, [younger.context!.id]);
  assert.deepEqual(await purge(false), expected({ qr_count: 1, qr_context_count: 1, qr_contact_count: 1 }));
  assert.equal(await present("public.contacts", shared.contactId), false);
  await flag("off");
});

test("APPLICANT retention deletes day-95 invited applications without redacting in-use contacts", async () => {
  const before = await purge();
  const org = await orgFixture();
  const invited = await qrFixture(org, "96 days");
  const pending = await qrFixture(org, "96 days");
  const pendingUser = await qrFixture(org, "96 days");
  const participant = await qrFixture(org, "96 days");
  const sender = await qrFixture(org, "96 days");
  const channel = await qrFixture(org, "96 days");

  const invitation = randomUUID();
  await query(`INSERT INTO public.invitations(id,org_id,kind,contact_id,target_unit_id,code_hash,invited_by,created_at,expires_at)
    VALUES($1,$2,'tenant',$3,$4,$5,$6,now()-interval '1 day',now()+interval '6 days')`,
    [invitation, org.org, invited.contactId, org.unit, randomBytes(32).toString("hex"), org.actor]);
  const bindings = [randomUUID(), randomUUID()];
  await query(`INSERT INTO app.unit_bindings(id,org_id,unit_id,contact_id,user_id,line_identity_hash,status)
    VALUES($1,$2,$3,$4,$5,$6,'pending'),($7,$2,$3,NULL,$8,$9,'pending')`,
    [bindings[0], org.org, org.unit, pending.contactId, pending.userId, randomBytes(32).toString("hex"),
      bindings[1], pendingUser.userId, randomBytes(32).toString("hex")]);
  const thread = randomUUID();
  await query(`INSERT INTO public.message_threads(id,org_id,kind,property_id) VALUES($1,$2,'announcement',$3)`, [thread, org.org, org.property]);
  const participation = randomUUID();
  await query(`INSERT INTO public.thread_participants(id,org_id,thread_id,contact_id) VALUES($1,$2,$3,$4)`,
    [participation, org.org, thread, participant.contactId]);
  const message = randomUUID();
  await query(`INSERT INTO public.messages(id,org_id,thread_id,sender_contact_id,sender_user_id,body)
    VALUES($1,$2,$3,$4,$5,'Existing message')`, [message, org.org, thread, sender.contactId, sender.userId]);
  const channelId = randomUUID();
  await query(`INSERT INTO public.contact_channels(id,org_id,contact_id,channel,address) VALUES($1,$2,$3,'sms','+12025550100')`,
    [channelId, org.org, channel.contactId]);

  const counts = await purge();
  assert.deepEqual(extra(counts, before), expected({ qr_count: 6, qr_context_count: 6 }),
    "in-use contacts must not be counted for deletion or redaction");
  await flag("on");
  assert.deepEqual(await purge(false), counts);
  for (const applicant of [invited, pending, pendingUser, participant, sender, channel]) {
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), false);
    assert.equal(await present("app.b005_unit_qr_contexts", applicant.context!.id), false);
    assert.deepEqual((await query(`SELECT display_name,phone_e164 FROM public.contacts WHERE id=$1`, [applicant.contactId])).rows[0],
      { display_name: "Applicant fixture", phone_e164: "+12025550100" });
  }
  assert.equal(await present("public.invitations", invitation), true);
  for (const id of bindings) assert.equal(await present("app.unit_bindings", id), true);
  assert.equal(await present("public.thread_participants", participation), true);
  assert.equal(await present("public.messages", message), true);
  assert.equal(await present("public.contact_channels", channelId), true);
  await flag("off");
});

test("APPLICANT retention restricts all purge entrypoints and refuses a concurrent membership writer", async () => {
  const grants = await query(`SELECT
    EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE p.oid='public.purge_due_applicants(boolean)'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE') AS pub,
    has_function_privilege('anon','public.purge_due_applicants(boolean)','execute') AS anon,
    has_function_privilege('authenticated','public.purge_due_applicants(boolean)','execute') AS authenticated,
    has_function_privilege('service_role','public.purge_due_applicants(boolean)','execute') AS service,
    EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='app' AND p.proname LIKE 'applicant_retention_%'
      AND (has_function_privilege('service_role',p.oid,'execute') OR has_function_privilege('anon',p.oid,'execute')
        OR has_function_privilege('authenticated',p.oid,'execute') OR EXISTS (
          SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'
        ))) AS helper,
    EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE p.oid='app.set_qr_applicant_retention(uuid,uuid,boolean)'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE') AS instruction_pub,
    has_function_privilege('anon','app.set_qr_applicant_retention(uuid,uuid,boolean)','execute') AS instruction_anon,
    has_function_privilege('authenticated','app.set_qr_applicant_retention(uuid,uuid,boolean)','execute') AS instruction_authenticated,
    has_function_privilege('service_role','app.set_qr_applicant_retention(uuid,uuid,boolean)','execute') AS instruction_service`);
  assert.deepEqual(grants.rows[0], { pub: false, anon: false, authenticated: false, service: true, helper: false,
    instruction_pub: false, instruction_anon: false, instruction_authenticated: false, instruction_service: true });
  const client = new Client({ connectionString: clone.url });
  await client.connect();
  try {
    for (const role of ["anon", "authenticated"] as const) {
      await client.query("BEGIN");
      try {
        await asApiRole(client, role);
        await assert.rejects(client.query("SELECT * FROM public.purge_due_applicants()"), { code: "42501" });
      } finally {
        await client.query("ROLLBACK");
      }
    }
  } finally {
    await client.end();
  }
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
    await assert.rejects(purge(false), error => sqlStateForLog(error) === "55P03");
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), true);
    assert.equal(await present("public.pricing_apply_requests", plan), true);
    await writer.query("COMMIT");
  } finally {
    await writer.end();
  }
  // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (membership protects the contact, not application eligibility).
  assert.deepEqual(extra(before, await purge()), expected({ qr_contact_count: 1 }));
  await purge(false);
  assert.equal(await present("public.contacts", applicant.contactId), true);
  // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (expired application is deleted after conversion).
  assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), false);
  assert.equal(await present("app.b005_unit_qr_contexts", applicant.context!.id), false);
  assert.equal(await present("public.pricing_apply_requests", plan), false);
  assert.equal(await present("auth.users", applicant.userId), true);
  assert.equal((await query(`SELECT count(*)::int AS n FROM public.org_members WHERE org_id=$1 AND user_id=$2`, [org.org, applicant.userId])).rows[0].n, 1);
  await flag("off");
});

test("APPLICANT retention requires managing organization instructions and separately expires anonymous scans", async () => {
  const before = await purge();
  const allowed = await orgFixture();
  const denied = await orgFixture(false);
  const allowedApplicant = await qrFixture(allowed, "100 days");
  const deniedApplicant = await qrFixture(denied, "100 days", { userId: allowedApplicant.userId });
  const anonymous = await contextFixture(allowed, null, "100 days", false);
  const unused = await contextFixture(allowed, null, "100 days", false, false);
  const recentScan = await contextFixture(allowed, null, "89 days", false);
  const deniedScan = await contextFixture(denied, null, "100 days", false);
  const plan = await planFixture("2 years", { orgId: denied.org });
  const counts = expected({ qr_count: 1, qr_context_count: 1, qr_contact_count: 1, plan_count: 1, plan_fallback_count: 1,
    qr_anonymous_context_count: 2, qr_anonymous_context_fallback_count: 1 });
  assert.equal((await query(`SELECT settings->>($2::text) AS instruction FROM public.organizations WHERE id=$1`, [denied.org, instructionKey])).rows[0].instruction, null);
  const report = await orgReport();
  assert.equal(report.find(row => row.org_id === allowed.org)?.instructed, true);
  assert.equal(report.find(row => row.org_id === allowed.org)?.qr_count, 1);
  assert.equal(report.find(row => row.org_id === denied.org)?.instructed, false);
  assert.equal(report.find(row => row.org_id === denied.org)?.qr_count, 0);
  assert.equal(report.find(row => row.org_id === allowed.org)?.qr_anonymous_context_count, 2);
  assert.equal(report.find(row => row.org_id === allowed.org)?.qr_anonymous_context_fallback_count, 1);
  assert.equal(report.find(row => row.org_id === denied.org)?.qr_anonymous_context_count, 0);
  const manager = await user();
  await query(`INSERT INTO public.org_members(org_id,user_id,role) VALUES($1,$2,'manager')`, [denied.org, manager]);
  for (const attempt of [() => instruction(denied.org, manager, true),
    () => instruction(denied.org, allowed.actor, true),
    () => instruction(denied.org, denied.actor, true, allowed.org),
    () => instruction(denied.org, denied.actor, true, denied.org, "authenticated")]) {
    await assert.rejects(attempt, error => sqlStateForLog(error) === "42501");
  }
  for (const role of ["authenticated", "service_role"] as const) {
    const writer = new Client({ connectionString: clone.url });
    await writer.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [denied.actor, denied.org]);
      await asApiRole(writer, role);
      await assert.rejects(writer.query(`UPDATE public.organizations SET settings=settings||jsonb_build_object($2::text,true) WHERE id=$1`, [denied.org, instructionKey]), { code: "42501" });
    } finally {
      await writer.query("ROLLBACK");
      await writer.end();
    }
  }
  for (const malformed of ["true", { enabled: true }, 1]) {
    // Spec-Change: docs/privacy/applicant-retention.md#operational-records-and-activation (only the audited command may change the key).
    // The migration owner can no longer seed a malformed instruction through an ordinary UPDATE.
    await assert.rejects(query(`UPDATE public.organizations SET settings=jsonb_set(settings,ARRAY[$2::text],$3::jsonb) WHERE id=$1`, [denied.org, instructionKey, JSON.stringify(malformed)]),
      error => sqlStateForLog(error) === "42501");
    assert.deepEqual(extra(await purge(), before), counts);
  }
  assert.deepEqual(extra(await purge(), before), counts);
  await assert.rejects(purge(false), error => sqlStateForLog(error) === "42501");
  await flag("dry_run");
  const unchanged = await snapshot();
  assert.deepEqual(extra(await purge(false, true), before), counts);
  assert.deepEqual(await snapshot(), unchanged);
  await flag("on");
  assert.deepEqual(extra(await purge(false), before), counts);
  assert.equal(await present("app.b005_unit_qr_applicants", allowedApplicant.id), false);
  assert.equal(await present("public.pricing_apply_requests", plan), false);
  for (const context of [anonymous, unused]) {
    assert.equal(await present("app.b005_unit_qr_contexts", context.id), false);
    assert.equal(await present("app.b005_unit_qr_forms", context.form), false);
  }
  for (const context of [recentScan, deniedScan, deniedApplicant.context!]) {
    assert.equal(await present("app.b005_unit_qr_contexts", context.id), true);
  }
  assert.equal(await present("app.b005_unit_qr_applicants", deniedApplicant.id), true);
  assert.equal(await present("public.contacts", deniedApplicant.contactId), true);
  assert.equal(await present("app.b005_unit_qr_selections", deniedApplicant.context!.id, "context_id"), true);
  await instruction(denied.org, denied.actor, true);
  assert.equal((await query(`SELECT count(*)::int n FROM public.audit_log WHERE org_id=$1 AND actor_user_id=$2 AND event_type='qr_applicant_retention_instruction_changed' AND new_row->>($3::text)='true'`, [denied.org, denied.actor, instructionKey])).rows[0].n, 1);
  assert.deepEqual(extra(await purge(), before), expected({ qr_count: 1, qr_context_count: 1,
    qr_contact_count: 1, qr_anonymous_context_count: 1 }));
  await instruction(denied.org, denied.actor, false);
  assert.deepEqual(await purge(false), before);
  await flag("off");
});

test("APPLICANT retention settings marker is cleared and cannot authorize a direct application-role write", async () => {
  const org = await orgFixture(false);
  const session = await sessionFixture(org.actor);
  const writer = new Client({ connectionString: clone.url });
  await writer.connect();
  try {
    await writer.query("BEGIN");
    await writer.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [org.actor, org.org]);
    // Execute the audited command as the migration owner to verify that the
    // marker is also required and cleared for an owner-executing path.
    await writer.query(`SELECT app.set_qr_applicant_retention($1,$2,true)`, [org.org, session]);
    assert.equal((await writer.query(`SELECT current_setting('app.qr_applicant_retention_instruction',true) AS marker`)).rows[0].marker, "");
    await assert.rejects(writer.query(`UPDATE public.organizations SET settings=settings||'{"qr_applicant_retention_enabled":false}'::jsonb WHERE id=$1`, [org.org]), { code: "42501" });
    await writer.query("ROLLBACK");

    await writer.query("BEGIN");
    await writer.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [org.actor, org.org]);
    await asApiRole(writer, "service_role");
    await writer.query(`SELECT set_config('app.qr_applicant_retention_instruction',jsonb_build_object('org_id',$1::uuid,'enabled',true)::text,true)`, [org.org]);
    await assert.rejects(writer.query(`UPDATE public.organizations SET settings=settings||'{"qr_applicant_retention_enabled":true}'::jsonb WHERE id=$1`, [org.org]), { code: "42501" });
    await writer.query("ROLLBACK");
  } finally {
    await writer.end();
  }
  assert.equal((await orgReport()).find(row => row.org_id === org.org)?.instructed, false);
  assert.equal((await query(`SELECT count(*)::int AS n FROM public.audit_log WHERE org_id=$1 AND event_type='qr_applicant_retention_instruction_changed'`, [org.org])).rows[0].n, 0);
});

test("APPLICANT retention instructions require effective settings.edit and an unpaused native admin", async () => {
  const org = await orgFixture(false);
  const limited = await user();
  const paused = await user();
  await query(`INSERT INTO public.org_members(org_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'admin')`, [org.org, limited, paused]);
  await query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"custom_roles":true,"pricing_trial":true}'::jsonb WHERE id=$1`, [org.org]);
  // Migration-only disposable databases may not have the custom_roles flag row.
  await query(`INSERT INTO public.platform_settings(key,value)
    SELECT key,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    FROM (VALUES ('custom_roles'),('pricing_trial')) AS flags(key)
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [org.org]);
  assert.deepEqual((await query(`SELECT app.b017_enabled($1) AS custom_roles, app.b056_enabled($1) AS pricing_trial`, [org.org])).rows[0],
    { custom_roles: true, pricing_trial: true });
  const role = randomUUID();
  // The role/revision FK is deferred within this single statement.
  await query(`WITH r AS (INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1) RETURNING id),
    v AS (INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by)
      SELECT $1,id,1,ARRAY['props.view'],$3 FROM r RETURNING role_id)
    INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) SELECT $1,$4,role_id,1 FROM v`,
    [org.org, role, org.actor, limited]);
  const denied = (error: unknown) => sqlStateForLog(error) === "42501";
  assert.equal((await query(`SELECT 'settings.edit'=ANY(app.b017_effective($1,$2)) AS allowed`, [org.org, limited])).rows[0].allowed, false);
  await assert.rejects(instruction(org.org, limited, true), denied);
  await query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at,kept_member_id)
    SELECT $1,'standard','settings',now()-interval '100 days',now()-interval '1 day',id
    FROM public.org_members WHERE org_id=$1 AND user_id=$2`, [org.org, org.actor]);
  assert.equal((await query(`SELECT app.b056_member_paused($1,$2) AS paused`, [org.org, paused])).rows[0].paused, true);
  await assert.rejects(instruction(org.org, paused, true), denied);
  assert.equal((await query(`SELECT count(*)::int n FROM public.audit_log WHERE org_id=$1 AND event_type='qr_applicant_retention_instruction_changed'`, [org.org])).rows[0].n, 0);
  assert.equal((await orgReport()).find(row => row.org_id === org.org)?.instructed, false);
  await instruction(org.org, org.actor, true);
  assert.equal((await orgReport()).find(row => row.org_id === org.org)?.instructed, true);
  await instruction(org.org, org.actor, false);
  await query(`UPDATE public.platform_settings SET value='{"enabled":false,"allowed_org_ids":[]}'::jsonb WHERE key IN ('custom_roles','pricing_trial')`);
});

test("APPLICANT retention preserves shared login and profile while removing applicant-only data", async () => {
  const org = await orgFixture();
  const userId = await user();
  await query(`INSERT INTO public.profiles(id,display_name,email,phone_e164) VALUES($1,'Shared profile',$2,'+12025550102')
    ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,email=excluded.email,phone_e164=excluded.phone_e164`,
    [userId, `${userId}@example.invalid`]);
  const identity = async () => (await query(`SELECT
    (SELECT md5(to_jsonb(u)::text) FROM auth.users u WHERE id=$1) AS login,
    (SELECT md5(to_jsonb(p)::text) FROM public.profiles p WHERE id=$1) AS profile`, [userId])).rows[0];
  const shared = await identity();
  const qr = await qrFixture(org, "120 days", { userId });
  const plan = await planFixture("2 years", { userId });
  const before = await purge();
  assert.deepEqual(before, expected({ qr_count: 1, plan_count: 1, qr_context_count: 1, qr_contact_count: 1, plan_fallback_count: 1 }));
  await flag("on");
  assert.deepEqual(await purge(false), before);
  assert.equal(await present("app.b005_unit_qr_applicants", qr.id), false);
  assert.equal(await present("public.pricing_apply_requests", plan), false);
  assert.equal(await present("public.contacts", qr.contactId), false);
  assert.equal(await present("app.b005_unit_qr_contexts", qr.context!.id), false);
  assert.deepEqual(await identity(), shared);
  await flag("off");
});

test("APPLICANT retention records a real plan submission and keeps its clock on later edits", async () => {
  const id = await svc(null, async db => (await db.query(`SELECT app.submit_pricing_apply(NULL,NULL,'Fixture','+12025550101',2,NULL,NULL) AS id`)).rows[0].id);
  const stamp = (await query(`SELECT created_at,last_correspondence_at FROM public.pricing_apply_requests WHERE id=$1`, [id])).rows[0];
  assert.ok(stamp.last_correspondence_at);
  assert.deepEqual(stamp.last_correspondence_at, stamp.created_at);
  await query(`UPDATE public.pricing_apply_requests SET note='Administrative edit' WHERE id=$1`, [id]);
  assert.deepEqual((await query(`SELECT created_at,last_correspondence_at FROM public.pricing_apply_requests WHERE id=$1`, [id])).rows[0], stamp);
});

async function recordCorrespondence(orgId: string | null, source: "qr" | "plan", id: string, at: Date | null,
  actor: string | null = null, activeOrg = orgId) {
  return svc(actor, async db => {
    if (activeOrg !== null) {
      await db.query(`SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)`, [activeOrg]);
    }
    await db.query(`SELECT app.applicant_record_correspondence($1,$2,$3,$4)`, [orgId, source, id, at]);
  });
}

test("APPLICANT retention records audited correspondence at month 11 and retains the plan at month 12", async () => {
  const before = await purge();
  const org = await orgFixture();
  const other = await orgFixture();
  const qr = await qrFixture(org, "120 days");
  const plan = await planFixture("1 year", { orgId: org.org });
  const anonymous = await planFixture("1 year");
  const monthEleven = (await query(`SELECT now()-interval '1 month' AS stamp`)).rows[0].stamp as Date;
  const recent = (await query(`SELECT now()-interval '1 day' AS stamp`)).rows[0].stamp as Date;
  const older = (await query(`SELECT now()-interval '2 months' AS stamp`)).rows[0].stamp as Date;
  const tooOld = (await query(`SELECT now()-interval '3 years' AS stamp`)).rows[0].stamp as Date;
  const future = (await query(`SELECT now()+interval '1 day' AS stamp`)).rows[0].stamp as Date;
  for (const attempt of [
    () => recordCorrespondence(other.org, "qr", qr.id, recent, other.actor),
    () => recordCorrespondence(org.org, "qr", qr.id, recent, org.actor, other.org),
    () => recordCorrespondence(other.org, "plan", plan, recent, other.actor),
    () => recordCorrespondence(org.org, "plan", anonymous, recent, org.actor),
    () => recordCorrespondence(null, "plan", plan, recent),
    () => recordCorrespondence(null, "qr", qr.id, recent),
  ]) await assert.rejects(attempt, error => sqlStateForLog(error) === "42501");
  for (const invalid of [null, tooOld, future]) {
    await assert.rejects(recordCorrespondence(org.org, "qr", qr.id, invalid, org.actor), error => sqlStateForLog(error) === "22023");
  }

  const grants = await query(`SELECT
    EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE p.oid='app.applicant_record_correspondence(uuid,text,uuid,timestamptz)'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE') AS pub,
    has_function_privilege('anon','app.applicant_record_correspondence(uuid,text,uuid,timestamptz)','execute') AS anon,
    has_function_privilege('authenticated','app.applicant_record_correspondence(uuid,text,uuid,timestamptz)','execute') AS authenticated,
    has_function_privilege('service_role','app.applicant_record_correspondence(uuid,text,uuid,timestamptz)','execute') AS service`);
  assert.deepEqual(grants.rows[0], { pub: false, anon: false, authenticated: false, service: true });
  const client = new Client({ connectionString: clone.url });
  await client.connect();
  try {
    for (const role of ["anon", "authenticated"] as const) {
      await client.query("BEGIN");
      try {
        await asApiRole(client, role);
        await assert.rejects(client.query(`SELECT app.applicant_record_correspondence($1,'qr',$2,$3)`, [org.org, qr.id, recent]), { code: "42501" });
      } finally {
        await client.query("ROLLBACK");
      }
    }
  } finally {
    await client.end();
  }

  await recordCorrespondence(org.org, "qr", qr.id, recent, org.actor);
  await recordCorrespondence(org.org, "plan", plan, monthEleven, org.actor);
  await recordCorrespondence(null, "plan", anonymous, monthEleven);
  await recordCorrespondence(org.org, "plan", plan, older, org.actor);
  await recordCorrespondence(org.org, "plan", plan, monthEleven, org.actor);
  assert.deepEqual((await query(`SELECT last_correspondence_at FROM public.pricing_apply_requests WHERE id=$1`, [plan])).rows[0].last_correspondence_at, monthEleven);
  assert.deepEqual((await query(`SELECT last_correspondence_at FROM app.b005_unit_qr_applicants WHERE id=$1`, [qr.id])).rows[0].last_correspondence_at, recent);
  const audit = await query(`SELECT row_id,org_id,actor_user_id,old_row,new_row FROM public.audit_log
    WHERE event_type='applicant_correspondence_recorded' AND row_id=ANY($1::text[]) ORDER BY row_id`, [[qr.id, plan, anonymous]]);
  assert.equal(audit.rowCount, 3);
  for (const id of [qr.id, plan]) {
    const entry = audit.rows.find(row => row.row_id === id);
    assert.ok(entry);
    assert.equal(entry.org_id, org.org);
    assert.equal(entry.actor_user_id, org.actor);
    assert.deepEqual(Object.keys(entry.new_row), ["last_correspondence_at"]);
  }
  const anonymousAudit = audit.rows.find(row => row.row_id === anonymous);
  assert.ok(anonymousAudit);
  assert.equal(anonymousAudit.org_id, null);
  assert.deepEqual(await purge(), before);
  await flag("on");
  assert.deepEqual(await purge(false), before);
  assert.equal(await present("public.pricing_apply_requests", plan), true);
  assert.equal(await present("public.pricing_apply_requests", anonymous), true);
  assert.equal(await present("app.b005_unit_qr_applicants", qr.id), true);
  await flag("off");
});

test("APPLICANT retention automatically records a contacted plan transition and ignores other edits", async () => {
  const plan = await planFixture("11 months");
  await query(`UPDATE public.pricing_apply_requests SET status='contacted' WHERE id=$1`, [plan]);
  const stamp = (await query(`SELECT last_correspondence_at FROM public.pricing_apply_requests WHERE id=$1`, [plan])).rows[0].last_correspondence_at;
  assert.ok(stamp, "contacted plan transition must record correspondence");
  // One month after the contact event, the original submission is a year old.
  const atMonthTwelve = await query(`SELECT plan_count::int FROM app.applicant_retention_batch(
    now()+interval '1 month 1 day',NULL,ARRAY[]::uuid[],ARRAY[$1]::uuid[],ARRAY[]::uuid[],ARRAY[]::uuid[],false)`, [plan]);
  assert.equal(atMonthTwelve.rows[0].plan_count, 0);
  await query(`UPDATE public.pricing_apply_requests SET note='Edited',status='contacted' WHERE id=$1`, [plan]);
  await query(`UPDATE public.pricing_apply_requests SET status='closed' WHERE id=$1`, [plan]);
  assert.deepEqual((await query(`SELECT last_correspondence_at FROM public.pricing_apply_requests WHERE id=$1`, [plan])).rows[0].last_correspondence_at, stamp);
  assert.equal((await query(`SELECT count(*)::int AS n FROM public.audit_log WHERE row_id=$1 AND event_type='applicant_correspondence_recorded'`, [plan])).rows[0].n, 1);
});

test("APPLICANT retention records applicant messages only for the matching org and unit lease thread", async () => {
  const before = await purge();
  const org = await orgFixture();
  const other = await orgFixture();
  const applicant = await qrFixture(org, "120 days");
  const unit2 = randomUUID();
  await query(`INSERT INTO public.units(id,org_id,property_id,label) VALUES($1,$2,$3,'Other')`, [unit2, org.org, org.property]);
  const sibling = await qrFixture({ ...org, unit: unit2 }, "120 days", { userId: applicant.userId, contactId: applicant.contactId });
  const acrossOrg = await qrFixture(other, "120 days", { userId: applicant.userId });
  const partyId = await leaseParty(org, applicant.contactId);
  const leaseId = (await query(`SELECT lease_id FROM public.lease_parties WHERE id=$1`, [partyId])).rows[0].lease_id;
  const thread = randomUUID();
  await query(`INSERT INTO public.message_threads(id,org_id,kind,lease_id,property_id) VALUES($1,$2,'lease',$3,$4)`,
    [thread, org.org, leaseId, org.property]);
  await query(`INSERT INTO public.thread_participants(org_id,thread_id,contact_id) VALUES($1,$2,$3)`, [org.org, thread, applicant.contactId]);
  const clock = async (id: string) => (await query(`SELECT last_correspondence_at FROM app.b005_unit_qr_applicants WHERE id=$1`, [id])).rows[0].last_correspondence_at;
  const original = await clock(applicant.id);
  const siblingOriginal = await clock(sibling.id);
  const acrossOriginal = await clock(acrossOrg.id);
  const staffMessage = randomUUID();
  await query(`INSERT INTO public.messages(id,org_id,thread_id,sender_user_id,sender_member_id,body)
    SELECT $1,$2,$3,$4,m.id,'Staff message' FROM public.org_members m WHERE m.org_id=$2 AND m.user_id=$4`,
    [staffMessage, org.org, thread, org.actor]);
  assert.deepEqual(await clock(applicant.id), original);
  await svc(org.actor, db => db.query(`INSERT INTO public.messages(org_id,thread_id,sender_user_id,sender_contact_id,body)
    VALUES($1,$2,$3,$4,'Staff-authored fixture')`, [org.org, thread, applicant.userId, applicant.contactId]));
  assert.deepEqual(await clock(applicant.id), original);
  const message = randomUUID();
  const actual = (await query(`INSERT INTO public.messages(id,org_id,thread_id,sender_user_id,sender_contact_id,body)
    VALUES($1,$2,$3,$4,$5,'Applicant reply') RETURNING created_at`,
    [message, org.org, thread, applicant.userId, applicant.contactId])).rows[0].created_at;
  assert.deepEqual(await clock(applicant.id), actual, "applicant message must record correspondence");
  assert.deepEqual(await clock(sibling.id), siblingOriginal);
  assert.deepEqual(await clock(acrossOrg.id), acrossOriginal);
  await query(`UPDATE public.messages SET body='Edited reply',edited_at=now() WHERE id=$1`, [message]);
  assert.deepEqual(await clock(applicant.id), actual);
  const counts = await purge();
  assert.deepEqual(extra(counts, before), expected({ qr_count: 2, qr_context_count: 2 }), "only unrelated applications are due");
  await flag("on");
  assert.deepEqual(await purge(false), counts);
  for (const id of [sibling.id, acrossOrg.id]) assert.equal(await present("app.b005_unit_qr_applicants", id), false);
  assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), true);
  assert.equal(await present("public.messages", message), true);
  await flag("off");
});

test("APPLICANT retention uses actual activity and legacy fallback without resetting on administrative edits", async () => {
  const before = await purge();
  const org = await orgFixture();
  const missingActivity = await qrFixture(org, "120 days", { contextAge: null });
  const recentCreation = await qrFixture(org, "120 days", { contextAge: null });
  await contextFixture(org, recentCreation.userId, "2 days", false, false);
  const oldUnscanned = await qrFixture(org, "120 days", { contextAge: null });
  const oldContext = await contextFixture(org, oldUnscanned.userId, "100 days", false, false);
  await query(`UPDATE app.b005_unit_qr_contexts SET revoked_at=now() WHERE id=$1`, [oldContext.id]);
  const legacyScanned = await qrFixture(org, "120 days", { contextAge: null });
  await contextFixture(org, legacyScanned.userId, "100 days");
  const recentReply = await qrFixture(org, "120 days");
  await query(`UPDATE app.b005_unit_qr_applicants SET last_correspondence_at=now()-interval '2 days' WHERE id=$1`, [recentReply.id]);
  const legacy = await planFixture("2 years");
  await query(`UPDATE public.pricing_apply_requests SET note='Legacy administrative edit' WHERE id=$1`, [legacy]);
  assert.equal((await query(`SELECT last_correspondence_at FROM public.pricing_apply_requests WHERE id=$1`, [legacy])).rows[0].last_correspondence_at, null);
  const adminEdited = await planFixture("2 years", { corresponded: true });
  const externalReply = await planFixture("2 years");
  const historicReply = await planFixture("2 years");
  const recentPaymentStamp = await planFixture("2 years");
  const previousStamp = (await query(`SELECT last_correspondence_at FROM public.pricing_apply_requests WHERE id=$1`, [adminEdited])).rows[0];
  // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (contacted represents correspondence).
  // A transition to contacted now records correspondence. Closing an old request
  // and correcting its notes alone are administrative changes.
  await query(`UPDATE public.pricing_apply_requests SET status='closed',note='Administrative correction' WHERE id=$1`, [adminEdited]);
  assert.deepEqual((await query(`SELECT last_correspondence_at FROM public.pricing_apply_requests WHERE id=$1`, [adminEdited])).rows[0], previousStamp);
  await query(`UPDATE public.pricing_apply_requests SET last_correspondence_at=now()-interval '2 days' WHERE id=$1`, [externalReply]);
  await query(`UPDATE public.pricing_apply_requests SET last_correspondence_at=now()-interval '1 year 1 day', paid_received_set_at=now()-interval '2 days' WHERE id=$1`, [historicReply]);
  await query(`UPDATE public.pricing_apply_requests SET paid_received_set_at=now()-interval '2 days' WHERE id=$1`, [recentPaymentStamp]);
  const counts = await purge();
  assert.deepEqual(extra(counts, before), expected({ qr_count: 3, qr_fallback_count: 3,
    qr_context_count: 2, qr_context_fallback_count: 1, qr_contact_count: 3, plan_count: 3, plan_fallback_count: 1 }));
  await flag("on");
  assert.deepEqual(await purge(false), counts);
  for (const id of [missingActivity.id, oldUnscanned.id, legacyScanned.id]) assert.equal(await present("app.b005_unit_qr_applicants", id), false);
  for (const id of [recentCreation.id, recentReply.id]) assert.equal(await present("app.b005_unit_qr_applicants", id), true);
  for (const id of [legacy, adminEdited, historicReply]) assert.equal(await present("public.pricing_apply_requests", id), false);
  for (const id of [externalReply, recentPaymentStamp]) assert.equal(await present("public.pricing_apply_requests", id), true);
  await flag("off");
});

test("APPLICANT retention preserves vendor accounts, lease bindings, payment and repair conversion across tenant boundaries", async () => {
  const before = await purge();
  const org = await orgFixture();
  const other = await orgFixture();
  const vendor = await qrFixture(org, "120 days");
  const vendorContact = await contactFixture(other);
  const invite = randomUUID();
  await query(`INSERT INTO app.b026_vendor_account_invites(id,org_id,contact_id,user_id,token_hash,created_by,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,now()+interval '1 day')`,
    [invite, other.org, vendorContact, vendor.userId, randomBytes(32).toString("hex"), other.actor]);
  await query(`INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)`,
    [other.org, vendorContact, vendor.userId, invite]);
  const bound = await qrFixture(org, "120 days");
  const lease = randomUUID();
  await query(`INSERT INTO public.leases(id,org_id,property_id,unit_id,target_unit_id,start_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$4,current_date,'TWD',10000)`, [lease, other.org, other.property, other.unit]);
  await query(`INSERT INTO app.unit_bindings(org_id,unit_id,user_id,line_identity_hash,status,lease_id)
    VALUES($1,$2,$3,$4,'lease_linked',$5)`, [other.org, other.unit, bound.userId, randomBytes(32).toString("hex"), lease]);

  const payer = await qrFixture(other, "120 days");
  const payment = randomUUID();
  await query(`INSERT INTO public.payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,source)
    VALUES($1,$2,$3,$4,$5,'TWD',100,current_date,'cash','manager_entry')`,
    [payment, other.org, other.property, lease, payer.contactId]);
  const reporter = await qrFixture(other, "120 days");
  const ticket = randomUUID();
  await query(`INSERT INTO public.maintenance_tickets(id,org_id,ticket_number,property_id,unit_id,reported_by_contact_id,title)
    VALUES($1,$2,1,$3,$4,$5,'Retention fixture')`, [ticket, other.org, other.property, other.unit, reporter.contactId]);
  const dispatched = await qrFixture(other, "120 days");
  const job = randomUUID();
  await query(`INSERT INTO public.repair_vendor_jobs(id,org_id,ticket_id,vendor_contact_id,vendor_name,vendor_phone,
    contact_window,token_hash,expires_at)
    VALUES($1,$2,$3,$4,'Retention fixture','+12025550103','Fixture',$5,now()+interval '1 day')`,
    [job, other.org, ticket, dispatched.contactId, randomBytes(32).toString("hex")]);
  assert.equal((await query(`SELECT assigned_vendor_contact_id FROM public.maintenance_tickets WHERE id=$1`, [ticket])).rows[0].assigned_vendor_contact_id, null);
  const independent = await qrFixture(org, "120 days");
  const plans = [await planFixture("2 years", { userId: vendor.userId }), await planFixture("2 years", { userId: bound.userId })];

  const counts = await purge();
  // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (vendor accounts and lease bindings protect contact only).
  assert.deepEqual(extra(counts, before), expected({ qr_count: 6, plan_count: 2, qr_context_count: 6, qr_contact_count: 1, plan_fallback_count: 2 }));
  await flag("on");
  assert.deepEqual(await purge(false), counts);
  for (const applicant of [vendor, bound]) {
    // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (dispose of expired application and context).
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), false);
    // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (dispose of expired application and context).
    assert.equal(await present("app.b005_unit_qr_contexts", applicant.context!.id), false);
    assert.equal(await present("public.contacts", applicant.contactId), true);
    assert.equal(await present("auth.users", applicant.userId), true);
    assert.deepEqual((await query(`SELECT display_name,phone_e164 FROM public.contacts WHERE id=$1`, [applicant.contactId])).rows[0],
      { display_name: "Applicant fixture", phone_e164: "+12025550100" });
  }
  for (const applicant of [payer, reporter, dispatched]) {
    assert.equal(await present("app.b005_unit_qr_applicants", applicant.id), false);
    assert.equal(await present("app.b005_unit_qr_contexts", applicant.context!.id), false);
    assert.equal(await present("public.contacts", applicant.contactId), true);
  }
  // Spec-Change: docs/privacy/applicant-retention.md#acceptance-criteria (expired plan requests are disposed of regardless of roles).
  for (const id of plans) assert.equal(await present("public.pricing_apply_requests", id), false);
  assert.equal(await present("app.b026_vendor_accounts", vendor.userId, "user_id"), true);
  assert.equal(await present("app.unit_bindings", bound.userId, "user_id"), true);
  assert.equal(await present("public.contacts", vendorContact), true);
  assert.equal(await present("public.leases", lease), true);
  assert.equal(await present("public.payments", payment), true);
  assert.equal(await present("public.maintenance_tickets", ticket), true);
  assert.equal(await present("public.repair_vendor_jobs", job), true);
  assert.equal(await present("app.b005_unit_qr_applicants", independent.id), false);
  await flag("off");
});

test("APPLICANT retention previews all due records and caps destructive batches with runtime fences", async () => {
  const before = await purge();
  const org = await orgFixture();
  const users = Array.from({ length: 101 }, () => randomUUID());
  const contacts = Array.from({ length: 101 }, () => randomUUID());
  await query(`INSERT INTO auth.users(id,email,email_confirmed_at)
    SELECT id,id::text||'@example.invalid',now() FROM unnest($1::uuid[]) AS u(id)`, [users]);
  await query(`INSERT INTO app.b005_unit_qr_contacts(contact_id) SELECT unnest($1::uuid[])`, [contacts]);
  await query(`INSERT INTO public.contacts(id,org_id,display_name,is_tenant,phone_e164)
    SELECT id,$2,'Batch fixture',true,'+12025550100' FROM unnest($1::uuid[]) AS c(id)`, [contacts, org.org]);
  await query(`INSERT INTO app.b005_unit_qr_applicants(org_id,unit_id,user_id,contact_id,submitted_name,submitted_phone,submitted_email,created_at,last_correspondence_at)
    SELECT $1,$2,u.id,u.contact_id,'Batch fixture','+12025550100',u.id::text||'@example.invalid',now()-interval '100 days',now()-interval '100 days'
    FROM unnest($3::uuid[],$4::uuid[]) AS u(id,contact_id)`, [org.org, org.unit, users, contacts]);
  await query(`INSERT INTO app.b005_unit_qr_contexts(org_id,unit_id,actor_id,token_hash,user_id,created_at,expires_at,scanned_at)
    SELECT $1,$2,$3,encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),u.id,
      now()-interval '100 days',now()-interval '100 days'+interval '30 minutes',now()-interval '100 days'+interval '1 minute'
    FROM unnest($4::uuid[]) AS u(id)`, [org.org, org.unit, org.actor, users]);
  await query(`INSERT INTO app.b005_unit_qr_contexts(org_id,unit_id,actor_id,token_hash,created_at,expires_at)
    SELECT $1,$2,$3,encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),
      now()-interval '100 days',now()-interval '100 days'+interval '30 minutes' FROM generate_series(1,101)`,
    [org.org, org.unit, org.actor]);
  await query(`INSERT INTO public.pricing_apply_requests(company_name,phone,units,created_at,last_correspondence_at)
    SELECT 'Batch fixture','+12025550101',2,now()-interval '2 years',NULL FROM generate_series(1,101)`);
  const permanentlyKept = (await query<{ id: string }>(`INSERT INTO public.pricing_apply_requests(company_name,phone,units,status,paid_received_on,created_at,last_correspondence_at)
    SELECT 'Kept fixture','+12025550101',2,CASE WHEN n%2=0 THEN 'activated' ELSE 'submitted' END,
      CASE WHEN n%2=0 THEN NULL ELSE current_date END,now()-interval '3 years',NULL
    FROM generate_series(1,101) AS n RETURNING id`)).rows.map(row => row.id);
  const batchCounts = (n: number) => expected({ qr_count: n, plan_count: n, qr_context_count: n,
    qr_anonymous_context_count: n, qr_contact_count: n, plan_fallback_count: n, qr_anonymous_context_fallback_count: n });
  assert.deepEqual(extra(await purge(), before), batchCounts(101));
  await flag("on");
  await assert.rejects(svc(null, async db => {
    await db.query("SET LOCAL statement_timeout = '0'");
    await db.query("SELECT * FROM public.purge_due_applicants(false)");
  }), error => sqlStateForLog(error) === "22023");
  await assert.rejects(svc(null, async db => {
    await db.query("SET LOCAL statement_timeout = '10s'");
    await db.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
    await db.query("SELECT * FROM public.purge_due_applicants(false)");
    await db.query("SELECT * FROM public.purge_due_applicants(false)");
  }), error => sqlStateForLog(error) === "25001");
  assert.deepEqual(extra(await purge(), before), batchCounts(101));
  assert.deepEqual(await purge(false), batchCounts(100));
  assert.deepEqual(extra(await purge(), before), batchCounts(1));
  assert.deepEqual(await purge(false), batchCounts(1));
  assert.deepEqual(await purge(), before);
  assert.equal((await query(`SELECT count(*)::int AS n FROM public.pricing_apply_requests WHERE id=ANY($1::uuid[])`, [permanentlyKept])).rows[0].n, 101);
  await flag("off");
});

test("APPLICANT retention rechecks organization withdrawal and a concurrent business conversion", async () => {
  const before = await purge();
  const org = await orgFixture();
  const withdrawing = await qrFixture(org, "100 days");
  await flag("on");
  const writer = new Client({ connectionString: clone.url });
  await writer.connect();
  try {
    const session = await sessionFixture(org.actor);
    await writer.query("BEGIN");
    await writer.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [org.actor, org.org]);
    await asApiRole(writer, "service_role");
    await writer.query(`SELECT app.set_qr_applicant_retention($1,$2,false)`, [org.org, session]);
    await assert.rejects(purge(false), error => sqlStateForLog(error) === "55P03");
    assert.equal(await present("app.b005_unit_qr_applicants", withdrawing.id), true);
    await writer.query("COMMIT");
    assert.deepEqual(await purge(false), before);
    assert.equal(await present("app.b005_unit_qr_contexts", withdrawing.context!.id), true);

    await instruction(org.org, org.actor, true);
    const document = randomUUID();
    await writer.query("BEGIN");
    await writer.query(`INSERT INTO public.identity_documents(id,org_id,contact_id,doc_type,storage_path,encryption_key_ref)
      VALUES($1,$2,$3,'passport',$4,'fixture-key')`, [document, org.org, withdrawing.contactId, `${org.org}/fixture/${document}`]);
    await assert.rejects(purge(false), error => sqlStateForLog(error) === "55P03");
    assert.equal(await present("app.b005_unit_qr_applicants", withdrawing.id), true);
    await writer.query("COMMIT");
    assert.deepEqual(extra(await purge(false), before), expected({ qr_count: 1, qr_context_count: 1 }));
    assert.equal(await present("app.b005_unit_qr_applicants", withdrawing.id), false);
    assert.equal(await present("public.contacts", withdrawing.contactId), true);
    assert.equal(await present("public.identity_documents", document), true);

    // Dispatch has a non-FK vendor contact reference; the contact row lock
    // alone could not prevent this business conversion during a purge.
    const dispatched = await qrFixture(org, "100 days");
    const ticket = randomUUID();
    await query(`INSERT INTO public.maintenance_tickets(id,org_id,ticket_number,property_id,unit_id,title)
      VALUES($1,$2,1,$3,$4,'Retention fixture')`, [ticket, org.org, org.property, org.unit]);
    const job = randomUUID();
    await writer.query("BEGIN");
    await writer.query(`INSERT INTO public.repair_vendor_jobs(id,org_id,ticket_id,vendor_contact_id,vendor_name,vendor_phone,
      contact_window,token_hash,expires_at)
      VALUES($1,$2,$3,$4,'Retention fixture','+12025550103','Fixture',$5,now()+interval '1 day')`,
      [job, org.org, ticket, dispatched.contactId, randomBytes(32).toString("hex")]);
    await assert.rejects(purge(false), error => sqlStateForLog(error) === "55P03");
    assert.equal(await present("app.b005_unit_qr_applicants", dispatched.id), true);
    await writer.query("COMMIT");
    assert.deepEqual(extra(await purge(false), before), expected({ qr_count: 1, qr_context_count: 1 }));
    assert.equal(await present("app.b005_unit_qr_applicants", dispatched.id), false);
    assert.equal(await present("public.repair_vendor_jobs", job), true);

    // An existing invitation can become pending without changing the contact FK.
    // Its status writer must also be fenced before deciding on contact redaction.
    const invited = await qrFixture(org, "96 days");
    const invite = randomUUID();
    await query(`INSERT INTO public.invitations(id,org_id,kind,contact_id,target_unit_id,code_hash,status,invited_by)
      VALUES($1,$2,'tenant',$3,$4,$5,'revoked',$6)`,
      [invite, org.org, invited.contactId, org.unit, randomBytes(32).toString("hex"), org.actor]);
    await writer.query("BEGIN");
    await writer.query(`UPDATE public.invitations SET status='pending' WHERE id=$1`, [invite]);
    await assert.rejects(purge(false), error => sqlStateForLog(error) === "55P03");
    assert.equal(await present("app.b005_unit_qr_applicants", invited.id), true);
    await writer.query("COMMIT");
    assert.deepEqual(extra(await purge(false), before), expected({ qr_count: 1, qr_context_count: 1 }));
    assert.equal(await present("app.b005_unit_qr_applicants", invited.id), false);
    assert.deepEqual((await query(`SELECT display_name,phone_e164 FROM public.contacts WHERE id=$1`, [invited.contactId])).rows[0],
      { display_name: "Applicant fixture", phone_e164: "+12025550100" });
    assert.equal(await present("public.invitations", invite), true);
  } finally {
    await writer.end();
    await flag("off");
  }
});
