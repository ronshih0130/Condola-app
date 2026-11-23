import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svc } from "./db";
import { ORG_ID, USERS } from "./ids";
import { recordAppointment } from "./repair-approval";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { respondVendorJob } from "./vendor-job";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// B-095 S1, E3 (design note r2 §2.6; SCOPING §6.2 E3 / §7 R2): while vendor_job_v3 AND tenant_visit are ON, the legacy
// /api/vendor-job-response path (respondVendorJob → app.b013_record_vendor_appointment) and the legacy staff writer
// (recordAppointment → app.b013_record_appointment) write no vendor_proposed row, so no proposal reaches the tenant
// question (B-088) without B-095's rules (授權進入 refused, accepted case, open repair). Other legacy events are unchanged,
// and with either gate OFF the legacy path is as before. Imports only modules that exist on base, so this file is the
// red-on-base proof. Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging).
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const ON = { enabled: true, allowed_org_ids: [ORG_ID] };
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID, role: "admin", kind: "staff",
  name: "Staff", email: "staff@example.test", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const brandEnv = process.env.BRAND_V2;
const START = "2026-12-05T02:00:00.000Z", END = "2026-12-05T03:00:00.000Z";

async function setPlatform(key: string, value: unknown) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb)
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, JSON.stringify(value)]);
}
const orgFlags = (patch: Record<string, unknown>) =>
  db.query("UPDATE public.organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(patch)]);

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
  delete process.env.BRAND_V2;
  await db.query("UPDATE public.organizations SET plan_tier='beta' WHERE id=$1", [ORG_ID]);
  await orgFlags({ vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, tenant_visit: true, repair_approvals: true });
  for (const k of ["vendor_job_v3", "vendor_link", "tenant_visit", "repair_approvals"]) await setPlatform(k, ON);
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",
    [admin.sessionId, USERS.admin, hash(randomUUID())]);
});

test.after(async () => {
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

/** A repair with an assigned vendor's accepted case-collaboration job and a current estimate version under any threshold. */
async function fixture() {
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken();
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'B-095 legacy vendor','+886900000096','plumbing') RETURNING id::text`, [ORG_ID])).rows[0].id;
  // A property with one current owner (as in the B-104 test), so the staff estimate can be submitted.
  const place = (await db.query(`SELECT po.property_id id FROM public.property_owners po
    JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
    JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
    WHERE po.org_id=$1 AND c.user_id=$2 AND c.is_owner AND c.archived_at IS NULL AND p.archived_at IS NULL
      AND (po.effective_to IS NULL OR po.effective_to>CURRENT_DATE) ORDER BY po.id LIMIT 1`, [ORG_ID, USERS.owner])).rows[0].id;
  assert.equal((await db.query(`INSERT INTO public.maintenance_tickets
    (id,org_id,ticket_number,property_id,category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id)
    SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),$3,category,priority,'assigned',
      'B-095 legacy',cost_bearer,owner_approval,$4 FROM public.maintenance_tickets WHERE org_id=$2 ORDER BY id LIMIT 1`, [ticket, ORG_ID, place, contact])).rowCount, 1);
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'B-095 legacy vendor','+886900000096','平日白天',$4,clock_timestamp()+interval '1 day',$5,'case_collaboration',clock_timestamp(),$5,'B-095 legacy',$6)`,
  [job, ORG_ID, ticket, hashVendorToken(token), USERS.admin, contact]);
  await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
  await db.query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,'accepted',$4)",
    [job, ORG_ID, ticket, randomUUID()]);
  const money = (await db.query(`SELECT p.currency::text currency,r.minor_unit FROM public.properties p JOIN public.organizations o ON o.id=p.org_id
    JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency WHERE p.id=$1`, [place])).rows[0];
  const estimate = await svc(USERS.admin, async client => (await client.query(`SELECT app.b013_submit_estimate(
      $1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,NULL,100::bigint,$5::text,$6::smallint,'Repair','[]'::jsonb,$7::bytea) r`,
  [ORG_ID, admin.sessionId, randomUUID(), ticket, money.currency.trim(), money.minor_unit, createHash("sha256").update(ticket).digest()])).rows[0].r);
  assert.equal(estimate.status, "recorded");
  return { ticket, job, token, version: String(estimate.version_id) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const proposals = async (ticket: string) => Number((await db.query(
  "SELECT count(*) n FROM app.b013_repair_appointments WHERE ticket_id=$1 AND event_kind='vendor_proposed'", [ticket])).rows[0].n);
const vendorRespond = (f: Fixture, action: "propose" | "accept_confirm" | "reject") => respondVendorJob(f.token, {
  requestId: randomUUID(), versionId: f.version, action, reason: action === "reject" ? "不方便" : null,
  times: action === "propose" ? { proposedStart: START, proposedEnd: END }
    : action === "accept_confirm" ? { confirmedStart: START, confirmedEnd: END } : undefined,
});
const staffPropose = (f: Fixture) => recordAppointment(admin, { requestId: randomUUID(), versionId: f.version, vendorJobId: f.job,
  eventKind: "vendor_proposed", proposedStart: START, proposedEnd: END });

test("E3 / R2: with vendor_job_v3 AND tenant_visit ON the legacy vendor and staff writers record no vendor_proposed row", async () => {
  const f = await fixture();
  for (const action of ["propose", "accept_confirm"] as const) {
    assert.equal((await vendorRespond(f, action)).status, "rejected_disabled", `legacy ${action} is refused while B-095 is live`);
  }
  assert.equal((await staffPropose(f)).status, "rejected_disabled", "legacy staff vendor_proposed is refused while B-095 is live");
  assert.equal(await proposals(f.ticket), 0, "no proposal reached the tenant question");
  assert.equal((await vendorRespond(f, "reject")).status, "recorded", "a legacy rejection is unchanged");
});

test("E3: with either gate OFF the legacy proposal path is exactly as before", async () => {
  for (const off of [{ tenant_visit: false }, { vendor_job_v3: false }]) {
    const f = await fixture();
    await orgFlags(off);
    try {
      assert.equal((await vendorRespond(f, "propose")).status, "recorded", JSON.stringify(off));
      assert.equal((await staffPropose(f)).status, "recorded", JSON.stringify(off));
      assert.equal(await proposals(f.ticket), 2, JSON.stringify(off));
    } finally { await orgFlags({ tenant_visit: true, vendor_job_v3: true }); }
  }
});
