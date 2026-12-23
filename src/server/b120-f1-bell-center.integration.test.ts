import { insertTestStatementVersion } from "./test-statement-version";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { centerSessionPage, centerVendorAccountPage } from "./notification-center";
import { POST as openVendorNotification } from "../app/vendor-account/notifications/open/route";
import { claimVendorAccount, correctVendorJobAccount, inviteVendorAccount, rebindVendorAccount } from "./vendor-accounts";
import { approveVendorSharing, dispatchVendor, revokeVendorJob, __setVendorLinkKillSwitchForTests } from "./vendor-repair";
import { confirmPayment, recordPayment, rejectPayment, reversePayment } from "./domain";
import { changeTenantReport } from "./b117-report-change";
import { submitEstimate } from "./repair-approval";
import { recordProxyAcceptance } from "./b119-vendor-acceptance";
import { buildStoredConsent } from "./consent";
import { asIfOpen } from "./test-line-now";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// PLT-55-AC5, OWN-29-AC1…AC5, TEN-50, VEN-16, J7.5; Design ruling 2026-12-09.
// All sources are committed on a cloned disposable DB; never run a delivery worker.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
const oldBrand = process.env.BRAND_V2;
const oldFetch = globalThis.fetch;
let lease: string, unit: string, property: string, contact: string;
let admin: Session, manager: Session;
let owner: { id: string; contact: string; user: string };
let serial = 999900;

async function flag(key: string, enabled = true) {
  await db.query(`INSERT INTO public.platform_settings(key,value)
    VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, enabled, ORG_ID]);
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1",
    [ORG_ID, key, enabled]);
}
async function session(userId: string, kind: Session["kind"], role: Session["role"] = null, leaseId: string | null = null, orgId = ORG_ID): Promise<Session> {
  const sessionId = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [sessionId, userId, randomUUID()]);
  return { userId, sessionId, kind, role, leaseId, orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW",
    calendar: "gregorian", name: "Synthetic", email: "synthetic@example.invalid", consent: buildStoredConsent("signup") };
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  globalThis.fetch = async () => { throw new Error("B120-F1: no network calls permitted"); };
});
async function setup() {
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  // Match the existing B120 and B119 integration fixtures.
  process.env.BRAND_V2 = "true";
  await db.query("SELECT set_config('app.b120_env_v2','true',false)");
  await db.query(`UPDATE public.organizations SET plan_tier='beta',feature_flags=feature_flags||
    '{"brand_v2":true,"brand_v3":true,"vendor_workbench":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["handover_records", "payment_results_v2", "repair_approvals", "tenant_report_edit",
    "tenant_payment_history", "tenant_visit", "vendor_dispatch", "vendor_account", "vendor_job_v3", "vendor_link",
    "vendor_proxy_acceptance", "notification_events_v2"]) await flag(key);
  for (const key of ["notification_delivery_v2", "line_repair_push", "line_dispatch_push", "line_rent_push"]) await flag(key, false);
  const row = (await db.query(`SELECT l.id lease,l.unit_id unit,l.property_id property,c.id contact
    FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    WHERE l.org_id=$1 AND c.user_id=$2 AND l.unit_id IS NOT NULL LIMIT 1`, [ORG_ID, USERS.tenant])).rows[0];
  assert.ok(row, "seed tenant lease");
  ({ lease, unit, property, contact } = row);
  owner = (await db.query(`SELECT po.id,po.owner_contact_id contact,c.user_id "user" FROM public.property_owners po
    JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
    WHERE po.org_id=$1 AND po.property_id=$2 AND po.effective_to IS NULL AND c.user_id IS NOT NULL LIMIT 1`, [ORG_ID, property])).rows[0];
  assert.ok(owner, "seed signed-in owner");
  admin = await session(USERS.admin, "staff", "admin");
  manager = await session(USERS.manager, "staff", "manager");
}
test.after(async () => {
  globalThis.fetch = oldFetch;
  if (oldBrand === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = oldBrand;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

async function handover() {
  await db.query("INSERT INTO app.handover_records(org_id,lease_id,phase) VALUES($1,$2,'move_in') ON CONFLICT(org_id,lease_id,phase) DO NOTHING", [ORG_ID, lease]);
  const record = (await db.query("SELECT id FROM app.handover_records WHERE org_id=$1 AND lease_id=$2 AND phase='move_in'", [ORG_ID, lease])).rows[0].id;
  return (await db.query(`INSERT INTO app.handover_versions(org_id,lease_id,record_id,revision,note,created_by)
    SELECT $1,$2,$3,coalesce(max(revision),0)+1,'',$4 FROM app.handover_versions WHERE record_id=$3 RETURNING id`, [ORG_ID, lease, record, USERS.admin])).rows[0].id as string;
}
async function invitation() {
  const id = (await db.query("INSERT INTO public.invitations(org_id,kind,contact_id,lease_id,code_hash,invited_by) VALUES($1,'tenant',$2,$3,$4,$5) RETURNING id",
    [ORG_ID, contact, lease, randomUUID(), USERS.admin])).rows[0].id;
  await db.query("UPDATE public.invitations SET status='accepted',accepted_by=$2,accepted_at=now() WHERE id=$1", [id, USERS.tenant]);
  return id as string;
}
async function binding() {
  return (await db.query(`INSERT INTO app.unit_bindings(org_id,unit_id,contact_id,user_id,line_identity_hash,entered_name,status)
    VALUES($1,$2,$3,$4,$5,'Synthetic tenant','pending') RETURNING id`, [ORG_ID, unit, contact, USERS.tenant, randomUUID()])).rows[0].id as string;
}
async function report() {
  const statement = (await db.query(`INSERT INTO public.owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,
    opening_balance_minor,closing_balance_minor,issued_at,issued_by)
    VALUES($1,$2,'TWD','2090-10-01','2090-10-31','issued',0,0,now(),$3) RETURNING id`, [ORG_ID, owner.contact, USERS.admin])).rows[0].id as string;
  await db.query(`INSERT INTO public.owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor)
    VALUES($1,$2,$3,'rent','Synthetic',1000)`, [ORG_ID, statement, property]);
  const revision = await insertTestStatementVersion(db, ORG_ID, statement, USERS.admin);
  return { statement, revision };
}
async function approval() {
  await db.query("UPDATE public.property_owners SET repair_approval_threshold_minor=500000 WHERE org_id=$1 AND property_id=$2", [ORG_ID, property]);
  const ticket = (await db.query(`INSERT INTO public.maintenance_tickets(org_id,property_id,unit_id,lease_id,ticket_number,title,reported_by_contact_id)
    VALUES($1,$2,$3,$4,$5,'Synthetic approval',$6) RETURNING id`, [ORG_ID, property, unit, lease, serial++, contact])).rows[0].id;
  const result = await submitEstimate(admin, { requestId: randomUUID(), ticketId: ticket, expectedHeadId: null, amountMinor: 600000,
    currency: "TWD", minorUnit: 2, workScope: "Synthetic repair", evidence: [] });
  assert.equal(result.status, "recorded");
  assert.equal(result.requires_owner_decision, true);
  return String(result.version_id);
}

/** Dedicated tenant/lease/bill, so the B117 edit and withdrawal are actual domain operations. */
async function reportChanges() {
  const user = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, user + "@example.invalid"]);
  await db.query("INSERT INTO public.consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
    [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const ct = (await db.query("INSERT INTO public.contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic') RETURNING id", [ORG_ID, user])).rows[0].id;
  const prop = (await db.query("INSERT INTO public.properties(org_id,name,country_code,currency,timezone) VALUES($1,'B120-F1','TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID])).rows[0].id;
  const u = (await db.query("INSERT INTO public.units(org_id,property_id,label,rental_mode) VALUES($1,$2,'B120-F1','whole_unit') RETURNING id", [ORG_ID, prop])).rows[0].id;
  const l = (await db.query(`INSERT INTO public.leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2090-01-01','2090-12-31','TWD',0) RETURNING id`, [ORG_ID, prop, u])).rows[0].id;
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, l, ct]);
  const invoice = (await db.query(`INSERT INTO public.invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status)
    VALUES($1,$2,$3,$4,'TWD','2090-04-05','2090-04-01','open') RETURNING id`, [ORG_ID, prop, l, randomUUID()])).rows[0].id;
  await db.query(`INSERT INTO public.invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Synthetic',100000,100000)`, [ORG_ID, invoice]);
  const tenant = await session(user, "tenant", null, l);
  // Same source fence as the original B117/B120 test.
  await flag("payment_results_v2", false);
  try {
    const payment = await recordPayment(tenant, { leaseId: l, amountMajor: 50, paidOn: "2026-04-03", last5: "12345", reference: "" });
    const edited = await changeTenantReport(tenant, { paymentId: payment.paymentId, kind: "edit", requestId: randomUUID(), amountMajor: 45, paidOn: "2026-04-04", last5: "54321" });
    assert.equal(edited.state, "changed");
    if (edited.state !== "changed" || !edited.newPaymentId) throw new Error("B117 edit fixture");
    const withdrawn = await changeTenantReport(tenant, { paymentId: edited.newPaymentId, kind: "withdraw", requestId: randomUUID() });
    assert.equal(withdrawn.state, "changed");
    return { edited: payment.paymentId, withdrawn: edited.newPaymentId };
  } finally { await flag("payment_results_v2"); }
}

/** Actual dispatch sharing hook with existing B026 account authority. */
async function vendorJob() {
  const user = randomUUID(), token = newVendorToken();
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [user, user + "@example.invalid"]);
  const vendor = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'Synthetic vendor','+886900000119','plumbing') RETURNING id`, [ORG_ID])).rows[0].id;
  const invite = (await db.query(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`, [ORG_ID, vendor, user, randomBytes(32).toString("hex"), USERS.admin])).rows[0].id;
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, vendor, user, invite]);
  const ticket = (await db.query(`INSERT INTO public.maintenance_tickets(org_id,property_id,unit_id,lease_id,ticket_number,title,reported_by_contact_id,reported_by_user,assigned_vendor_contact_id,status)
    VALUES($1,$2,$3,$4,$5,'Synthetic repair',$6,$7,$8,'assigned') RETURNING id`, [ORG_ID, property, unit, lease, serial++, contact, USERS.tenant, vendor])).rows[0].id;
  const job = (await db.query(`INSERT INTO public.repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
    scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,'Synthetic vendor','+886900000119','Synthetic',$3,now()+interval '1 day',$4,'case_collaboration',now(),$4,'Synthetic repair',$5) RETURNING id`,
    [ORG_ID, ticket, hashVendorToken(token), USERS.admin, vendor])).rows[0].id;
  await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
  await db.query("INSERT INTO app.b026_vendor_job_accounts(job_id,org_id,contact_id,user_id) VALUES($1,$2,$3,$4)", [job, ORG_ID, vendor, user]);
  return { ticket: ticket as string, job: job as string, vendor: vendor as string, user };
}
async function vendorTime(f: Awaited<ReturnType<typeof vendorJob>>) {
  const estimate = randomUUID(), appointment = randomUUID();
  await db.query("BEGIN");
  try {
    await db.query("INSERT INTO app.b013_estimate_heads(org_id,ticket_id,current_version_id) VALUES($1,$2,$3)", [ORG_ID, f.ticket, estimate]);
    await db.query(`INSERT INTO app.b013_estimate_versions(id,org_id,ticket_id,property_id,version_no,currency,minor_unit,amount_minor,work_scope,
      designated_ownership_id,designated_contact_id,designated_principal_id,captured_threshold_minor,threshold_source,threshold_provenance_sha256,payload_sha256,submitted_by)
      VALUES($1,$2,$3,$4,1,'TWD',2,100,'Synthetic',$5,$6,$7,1000,'regional_default',decode(repeat('00',32),'hex'),decode(repeat('00',32),'hex'),$8)`,
      [estimate, ORG_ID, f.ticket, property, owner.id, owner.contact, owner.user, USERS.admin]);
    await db.query(`INSERT INTO app.b013_repair_appointments(id,org_id,ticket_id,version_id,repair_vendor_job_id,event_kind,proposed_start,proposed_end,actor_id)
      VALUES($1,$2,$3,$4,$5,'vendor_proposed',now()+interval '1 day',now()+interval '25 hours',$6)`, [appointment, ORG_ID, f.ticket, estimate, f.job, f.user]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  return (await db.query(`INSERT INTO app.b088_time_responses(org_id,ticket_id,version_id,appointment_id,response,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,$4,'accepted',$5,$6,$7) RETURNING id`, [ORG_ID, f.ticket, estimate, appointment, USERS.tenant, contact, randomUUID()])).rows[0].id as string;
}
async function proxyAcceptance(f: Awaited<ReturnType<typeof vendorJob>>) {
  assert.equal((await recordProxyAcceptance(manager, { ticketId: f.ticket, jobId: f.job, requestId: randomUUID(), source: "phone", agreedOn: null, note: null })).status, "recorded");
  return (await db.query("SELECT id FROM app.b119_vendor_acceptance_events WHERE org_id=$1 AND vendor_job_id=$2 AND kind='staff_proxy_accepted'",
    [ORG_ID, f.job])).rows[0].id as string;
}

type Occurrence = { kind: string; source: string; persona: "tenant" | "owner" | "staff" | "vendor"; principal?: string };
async function snapshot(o: Occurrence, center: boolean, handoff: boolean, org = ORG_ID) {
  const events = (await db.query("SELECT id FROM app.b120_handoff_events WHERE org_id=$1 AND source_id=$2 AND kind=$3", [org, o.source, o.kind])).rows;
  assert.equal(events.length, 1, o.kind + ": source event admitted");
  const event = events[0].id;
  const recipients = (await db.query(`SELECT id,persona,principal_id FROM app.b120_handoff_recipients WHERE org_id=$1 AND event_id=$2 ORDER BY id`, [org, event])).rows;
  assert.ok(recipients.length > 0, o.kind + ": eligible recipient snapshot");
  assert.ok(recipients.every(r => r.persona === o.persona));
  if (o.principal) assert.ok(recipients.some(r => r.principal_id === o.principal), o.kind + ": expected principal");
  const deliveries = (await db.query(`SELECT d.recipient_id FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r
    ON r.org_id=d.org_id AND r.id=d.recipient_id WHERE r.org_id=$1 AND r.event_id=$2 ORDER BY d.recipient_id`, [org, event])).rows;
  assert.deepEqual(deliveries.map(d => d.recipient_id), handoff && o.kind !== "report_version_recorded" ? recipients.map(r => r.id) : [],
    o.kind + ": outbound admission independent of center");
  const bells = (await db.query(`SELECT e.kind,r.id,r.persona,r.b120_recipient_id,r.principal_user_id
    FROM app.b028_center_events e JOIN app.b028_center_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
    WHERE e.org_id=$1 AND e.b120_event_id=$2 ORDER BY r.b120_recipient_id`, [org, event])).rows;
  const expected = center ? recipients.filter(r => o.persona === "vendor" || r.principal_id !== null) : [];
  assert.deepEqual(bells.map(b => b.b120_recipient_id), expected.map(r => r.id), "B120-F1 missing independent bell: " + o.kind);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_center_events WHERE org_id=$1 AND b120_event_id=$2", [org, event])).rows[0].n,
    center ? 1 : 0);
  assert.ok(bells.every(b => b.kind === (o.kind === "dispatch_assigned" ? "vendor_job_assigned" : o.kind)
    && b.persona === (o.persona === "vendor" ? "vendor_job" : o.persona)));
  if (center && o.persona !== "vendor") assert.deepEqual(bells.map(b => b.principal_user_id), expected.map(r => r.principal_id));
  return { recipients, bells };
}

for (const [center, handoff] of [[true, false], [true, true], [false, true]] as const) {
  test(`B120-F1 center=${center} handoff=${handoff}: every shared bell kind`, async t => {
    await setup();
    await flag("notification_center_v2", center);
    await flag("handoff_notifications_v3", handoff);
    const { statement, revision } = await report();
    const ownerSession = await session(owner.user, "owner");
    for (const source of [statement, revision]) {
      await t.test(source === statement ? "owner report issue" : "owner report revision", async () => {
        const { bells, recipients } = await snapshot({ kind: "report_version_recorded", source, persona: "owner", principal: owner.user }, center, handoff);
        for (const r of recipients) assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,true) ok", [ORG_ID, r.id])).rows[0].ok, false);
        if (center) {
          const item = (await centerSessionPage(ownerSession)).items.find(i => i.recipient_id === bells[0].id);
          assert.ok(item, "owner report visible in center");
          assert.equal(item.title, source === statement ? "10 月月報已出" : "10 月月報已更新");
        }
      });
    }
    await t.test("tenant handover", async () => {
      await snapshot({ kind: "handover_published", source: await handover(), persona: "tenant", principal: USERS.tenant }, center, handoff);
    });
    await t.test("owner repair approval", async () => {
      await snapshot({ kind: "repair_approval_requested", source: await approval(), persona: "owner", principal: owner.user }, center, handoff);
    });
    const changes = await reportChanges();
    await t.test("staff payment edit", async () => {
      await snapshot({ kind: "payment_report_edited", source: changes.edited, persona: "staff", principal: USERS.admin }, center, handoff);
    });
    await t.test("staff payment withdrawal", async () => {
      await snapshot({ kind: "payment_report_withdrawn", source: changes.withdrawn, persona: "staff", principal: USERS.admin }, center, handoff);
    });
    await t.test("staff tenant join (invitation)", async () => {
      await snapshot({ kind: "tenant_joined", source: await invitation(), persona: "staff", principal: USERS.admin }, center, handoff);
    });
    await t.test("staff tenant join (unit binding)", async () => {
      await snapshot({ kind: "tenant_joined", source: await binding(), persona: "staff", principal: USERS.admin }, center, handoff);
    });
    const f = await vendorJob();
    await t.test("vendor dispatch", async () => {
      await snapshot({ kind: "dispatch_assigned", source: f.job, persona: "vendor", principal: f.user }, center, handoff);
    });
    await t.test("vendor time acceptance", async () => {
      await snapshot({ kind: "vendor_time_confirmed", source: await vendorTime(f), persona: "vendor", principal: f.user }, center, handoff);
    });
    await t.test("vendor proxy acceptance", async () => {
      const proxyJob = await vendorJob();
      await snapshot({ kind: "vendor_acceptance_recorded", source: await proxyAcceptance(proxyJob), persona: "vendor", principal: proxyJob.user }, center, handoff);
    });
    if (!handoff) {
      assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_handoff_deliveries WHERE org_id=$1", [ORG_ID])).rows[0].n, 0);
      assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_pending($1,true,100)", [ORG_ID])).rows[0].n, 0);
    }
  });
}

// VEN-16-AC1/AC5, PLT-55-AC1/AC3/AC5/AC6: the actual dispatch precedes account
// claim, as in B064's landing fixture. No synthetic legacy bell is inserted.
async function vendorCredential(user: string, seeded = false) {
  const credential = randomUUID(), consent = buildStoredConsent("portal");
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [randomUUID(), user, createHash("sha256").update(credential).digest("hex")]);
  if (!seeded) await db.query("INSERT INTO public.consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
    [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  return credential;
}

const origin = "http://127.0.0.1:43124";

async function newVendorUser() {
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [user, user + "@example.invalid"]);
  return { user, credential: await vendorCredential(user) };
}

/** Use the production dispatch, sharing and B026 claim paths, never manufacture a bell or job link. */
async function lateDispatch(handoff: boolean, staff = admin, propertyId = property) {
  const org = staff.orgId;
  const { user, credential } = await newVendorUser();
  const ticket = randomUUID();
  await db.query(`INSERT INTO public.maintenance_tickets(id,org_id,property_id,ticket_number,category,title,description,status)
    VALUES($1,$2,$3,$4,'plumbing','Synthetic dispatch','Synthetic repair','open')`, [ticket, org, propertyId, serial++]);
  __setVendorLinkKillSwitchForTests(true);
  let job: string;
  try {
    job = (await dispatchVendor(staff, ticket, { vendorName: "B120-F1 " + randomUUID(), vendorPhone: "0912111333",
      vendorTrade: "plumbing", contactWindow: "Monday" }, origin)).jobId;
    await approveVendorSharing(staff, ticket, job, { description: "Synthetic repair", attachmentIds: [] });
  } finally { __setVendorLinkKillSwitchForTests(false); }
  const vendor = (await db.query("SELECT vendor_contact_id FROM public.repair_vendor_jobs WHERE org_id=$1 AND id=$2", [org, job])).rows[0].vendor_contact_id as string;
  const { recipients, bells } = await snapshot({ kind: "dispatch_assigned", source: job, persona: "vendor" }, true, handoff, org);
  assert.equal(recipients.length, 1);
  assert.equal(recipients[0].principal_id, null, "dispatch precedes B026 account claim");
  const row = bells[0].id as string, recipient = recipients[0].id as string;
  const assignmentRows = async () => (await db.query(`SELECT e.b120_event_id,r.id,r.b120_recipient_id
    FROM app.b028_center_events e JOIN app.b028_center_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
    WHERE e.org_id=$1 AND e.job_id=$2 AND e.kind='vendor_job_assigned' AND r.persona='vendor_job'`, [org, job])).rows;
  const before = await assignmentRows();
  assert.equal((await db.query(`SELECT count(*)::int n FROM app.b028_center_events
    WHERE org_id=$1 AND job_id=$2 AND kind='vendor_job_assigned'`, [org, job])).rows[0].n, 1);
  assert.equal(before.length, 1, "one assignment bell, not a B064 duplicate");
  assert.ok(before[0].b120_event_id);
  assert.equal(before[0].id, row);
  return { org, staff, user, credential, ticket, job, vendor, row, recipient, assignmentRows, before };
}
type LateDispatch = Awaited<ReturnType<typeof lateDispatch>>;

function open(recipientId: string, auth?: string, org = ORG_ID) {
  return openVendorNotification(new Request(origin + "/vendor-account/notifications/open", {
    method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded",
      ...(auth ? { cookie: `condola_session=${auth}; condola_org=${org}` } : {}) },
    body: `recipientId=${recipientId}` }));
}
async function jobOk(org: string, user: string, job: string) {
  return (await db.query("SELECT app.b064_vendor_job_ok($1,$2,$3) ok", [org, user, job])).rows[0].ok;
}
async function claimDispatch(f: LateDispatch) {
  assert.equal((await open(f.row, f.credential, f.org)).status, 404, "unclaimed account cannot open");
  const invite = await inviteVendorAccount(f.staff, f.vendor, f.user);
  assert.equal(invite.status, "invited");
  assert.equal((await claimVendorAccount(f.credential, invite.invitation!)).status, "claimed");
  assert.equal(await jobOk(f.org, f.user, f.job), true, "claim must link the very same job");
}
async function readMarks(f: Pick<LateDispatch, "row">) {
  return (await db.query("SELECT org_id,recipient_id,read_at FROM app.b028_center_reads WHERE recipient_id=$1", [f.row])).rows;
}
async function assertDenied(f: Pick<LateDispatch, "row">, credential: string, org: string, status: 303 | 404, alreadyRead = false) {
  const before = await readMarks(f);
  assert.equal(before.length, alreadyRead ? 1 : 0);
  assert.ok(!(await centerVendorAccountPage(credential, org)).items.some(i => i.recipient_id === f.row), "denied recipient absent from bell list");
  const response = await open(f.row, credential, org);
  assert.equal(response.status, status);
  assert.equal(response.headers.get("location"), status === 303 ? "/vendor-account/notifications?denied=1" : null);
  assert.deepEqual(await readMarks(f), before, "denial must not persist or alter a read mark");
}
async function assertVisible(f: LateDispatch, credential = f.credential) {
  const item = (await centerVendorAccountPage(credential, f.org)).items.find(i => i.recipient_id === f.row);
  assert.ok(item, "authorized current account lists the original assignment");
  assert.equal(item.kind, "vendor_job_assigned");
  return item;
}
async function assertOpened(f: LateDispatch, credential = f.credential) {
  const response = await open(f.row, credential, f.org);
  assert.equal(response.status, 303);
  const dest = new URL(response.headers.get("location")!, origin);
  assert.equal(dest.pathname, `/vendor-account/jobs/${f.job}`);
  assert.equal(dest.searchParams.get("via"), "n");
  assert.equal(dest.searchParams.get("nk"), "vendor_job_assigned");
  assert.equal((await readMarks(f)).length, 1, "one committed read mark");
  assert.deepEqual(await f.assignmentRows(), f.before, "claim and read do not create or replace a bell");
}

for (const handoff of [false, true]) {
  test(`VEN-16: one real dispatch bell opens after account claim, center ON / handoff=${handoff}`, async () => {
    await setup();
    await flag("notification_center_v2");
    await flag("handoff_notifications_v3", handoff);
    await flag("repair_approvals", false);
    const f = await lateDispatch(handoff);
    const { credential, job, row, assignmentRows, before, recipient } = f;
    await claimDispatch(f);

    // A different, legitimately authorized account sees its own job only.
    const other = await vendorJob();
    const otherCredential = await vendorCredential(other.user);
    const otherPage = await centerVendorAccountPage(otherCredential, ORG_ID);
    assert.equal(otherPage.items.length, 1);
    assert.notEqual(otherPage.items[0].recipient_id, row);
    const otherOpened = await open(otherPage.items[0].recipient_id, otherCredential);
    assert.equal(otherOpened.status, 303);
    assert.equal(new URL(otherOpened.headers.get("location")!, origin).pathname, `/vendor-account/jobs/${other.job}`);
    const denied = await open(row, otherCredential);
    assert.equal(denied.status, 303);
    assert.equal(denied.headers.get("location"), "/vendor-account/notifications?denied=1");
    assert.equal((await open(row)).status, 404, "anonymous denied");
    assert.equal((await open(row, credential, ORG2_ID)).status, 404, "cross-org denied");
    assert.equal((await db.query("SELECT 1 FROM app.b028_center_reads WHERE recipient_id=$1", [row])).rowCount, 0);

    const page = await centerVendorAccountPage(credential, ORG_ID);
    assert.deepEqual(page.items.map(i => i.recipient_id), [row], "VEN-16 late claim: exactly one visible assignment bell");
    assert.equal(page.items[0].kind, "vendor_job_assigned");
    assert.equal(page.items[0].read_at, null);
    for (const item of page.items) {
      const response = await open(item.recipient_id, credential);
      assert.equal(response.status, 303);
      const dest = new URL(response.headers.get("location")!, origin);
      assert.equal(dest.pathname, `/vendor-account/jobs/${job}`);
      assert.equal(dest.searchParams.get("via"), "n");
      assert.equal(dest.searchParams.get("nk"), "vendor_job_assigned");
    }
    assert.ok((await centerVendorAccountPage(credential, ORG_ID)).items[0].read_at, "open marks read at commit");
    assert.deepEqual(await assignmentRows(), before, "claim and read do not create or replace a bell");
    const check = (await db.query(`SELECT principal_id,app.b120_recipient_current($1,id,true,false) bell,
      app.b120_recipient_current($1,id,true,true) outbound FROM app.b120_handoff_recipients WHERE org_id=$1 AND id=$2`,
      [ORG_ID, recipient])).rows[0];
    assert.deepEqual(check, { principal_id: null, bell: true, outbound: false }, "late claim is in-app only, never an outbound recipient rewrite");
    // ON at dispatch already admits a contact-addressed record (not a sent message).
    // Spec-Change: PLT-55 / G4: the vendor isn't connected to LINE at dispatch, so that record ends with the save. It stays as it is.
    // Claim must not add a delivery or make the old record eligible for the new principal.
    const delivery = (await db.query("SELECT status,attempted_at,notification_id,email_attempt_id FROM app.b120_handoff_deliveries WHERE org_id=$1 AND recipient_id=$2",
      [ORG_ID, recipient])).rows;
    assert.deepEqual(delivery, handoff ? [{ status: "suppressed", attempted_at: null, notification_id: null, email_attempt_id: null }] : []);
    assert.ok(!(await db.query("SELECT recipient_id FROM app.b120_pending($1,true,100)", [ORG_ID])).rows.some(r => r.recipient_id === recipient));

  });
}

// VEN-16-AC5: exercise the widened reader only through actual account/list/open authorization.
test("VEN-16 denial: another claimed vendor contact, staff, owner, tenant and foreign org", async t => {
  await setup();
  await flag("notification_center_v2");
  await flag("handoff_notifications_v3");
  await flag("repair_approvals", false);
  const f = await lateDispatch(true);
  await claimDispatch(f);
  assert.equal((await assertVisible(f)).read_at, null);

  await t.test("another claimed vendor in the same org", async () => {
    const other = await lateDispatch(true);
    await claimDispatch(other);
    assert.notEqual(other.vendor, f.vendor);
    await assertVisible(other);
    assert.equal(await jobOk(ORG_ID, other.user, f.job), false);
    await assertDenied(f, other.credential, ORG_ID, 303);
  });

  const nonVendors = [
    ["admin", admin], ["manager", manager],
    ["owner", await session(owner.user, "owner")],
    ["tenant", await session(USERS.tenant, "tenant", null, lease)],
  ] as const;
  for (const [role, actor] of nonVendors) {
    await t.test(`${role} in the same org`, async () => {
      const credential = await vendorCredential(actor.userId, true);
      assert.equal(await jobOk(ORG_ID, actor.userId, f.job), false);
      assert.ok(!(await centerSessionPage(actor)).items.some(i => i.recipient_id === f.row), "own-role bell does not contain vendor recipient");
      await assertDenied(f, credential, ORG_ID, 404);
    });
  }

  // Make BOTH organizations genuinely eligible: cross-org denial must not rely on org B's flags being OFF.
  await db.query(`UPDATE public.organizations SET plan_tier='beta', feature_flags=
    (SELECT feature_flags FROM public.organizations WHERE id=$1) WHERE id=$2`, [ORG_ID, ORG2_ID]);
  await db.query(`UPDATE public.platform_settings
    SET value=jsonb_set(value,'{allowed_org_ids}',(value->'allowed_org_ids')||jsonb_build_array($2::text))
    WHERE key=ANY($3::text[]) AND value->'allowed_org_ids' @> jsonb_build_array($1::text)`,
    [ORG_ID, ORG2_ID, ["vendor_account", "vendor_job_v3", "vendor_link", "vendor_dispatch", "notification_center_v2", "handoff_notifications_v3"]]);
  const coast = await session(USERS.coastAdmin, "staff", "admin", null, ORG2_ID);
  const coastProperty = (await db.query("SELECT id FROM public.properties WHERE org_id=$1 LIMIT 1", [ORG2_ID])).rows[0].id as string;
  await t.test("staff of another org", async () => {
    const credential = await vendorCredential(coast.userId, true);
    assert.equal(await jobOk(ORG_ID, coast.userId, f.job), false);
    await assertDenied(f, credential, ORG_ID, 404);
  });
  await t.test("vendor actually claimed in org B cannot access org A's assignment", async () => {
    const foreign = await lateDispatch(true, coast, coastProperty);
    await claimDispatch(foreign);
    await assertVisible(foreign);
    assert.equal(await jobOk(ORG2_ID, foreign.user, f.job), false, "same source job ID is not authorized in B");
    assert.equal(await jobOk(ORG_ID, foreign.user, f.job), false, "foreign user has no link in A");
    assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,false) ok", [ORG2_ID, f.recipient])).rows[0].ok, false);
    await assertDenied(f, foreign.credential, ORG2_ID, 303);
    await assertDenied(f, foreign.credential, ORG_ID, 404);
    await assertDenied(f, f.credential, ORG2_ID, 404);
  });
  assert.equal((await assertVisible(f)).read_at, null, "other accounts did not consume the rightful vendor's bell");
  await assertOpened(f);
});

test("VEN-16 denial: current late-claimed vendor loses live job or account authority", async t => {
  await setup();
  await flag("notification_center_v2");
  await flag("handoff_notifications_v3");
  await flag("repair_approvals", false);
  const cases: [string, (f: LateDispatch) => Promise<unknown>][] = [
    ["revoked via revokeVendorJob", f => revokeVendorJob(admin, f.ticket, f.job)],
    // Same lifecycle states used by the existing B026/B105 regressions; no wall-clock sleeps.
    ["expired", f => db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 second' WHERE org_id=$1 AND id=$2", [ORG_ID, f.job])],
    ["unassigned", f => db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=NULL WHERE org_id=$1 AND id=$2", [ORG_ID, f.ticket])],
    ["sharing unapproved", f => db.query("UPDATE public.repair_vendor_jobs SET sharing_approved_at=NULL,sharing_approved_by=NULL WHERE org_id=$1 AND id=$2", [ORG_ID, f.job])],
    ["B026 staff unlinks job account", async f => {
      assert.equal((await correctVendorJobAccount(admin, f.job, null)).status, "corrected");
      assert.deepEqual((await db.query("SELECT user_id,manual FROM app.b026_vendor_job_accounts WHERE org_id=$1 AND job_id=$2", [ORG_ID, f.job])).rows,
        [{ user_id: null, manual: true }]);
    }],
  ];
  for (const [name, mutate] of cases) {
    await t.test(name, async () => {
      const f = await lateDispatch(true);
      await claimDispatch(f);
      assert.equal((await assertVisible(f)).read_at, null);
      await mutate(f);
      assert.equal(await jobOk(f.org, f.user, f.job), false);
      assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,false) ok", [f.org, f.recipient])).rows[0].ok, false);
      await assertDenied(f, f.credential, f.org, 303);
      assert.deepEqual(await f.assignmentRows(), f.before, "denial hides the original bell; it is not deleted");
    });
  }
  await t.test("B026 contact account revoked by staff rebind, before replacement claim", async () => {
    const f = await lateDispatch(true);
    await claimDispatch(f);
    assert.equal((await assertVisible(f)).read_at, null);
    const replacement = await newVendorUser();
    assert.equal((await rebindVendorAccount(admin, f.vendor, replacement.user)).status, "invited");
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_accounts WHERE org_id=$1 AND contact_id=$2", [f.org, f.vendor])).rows[0].n, 0);
    assert.equal(await jobOk(f.org, f.user, f.job), false);
    assert.equal(await jobOk(f.org, replacement.user, f.job), false);
    await assertDenied(f, f.credential, f.org, 404);
    await assertDenied(f, replacement.credential, f.org, 404);
    assert.deepEqual(await f.assignmentRows(), f.before);
  });
});

test("VEN-16 outbound: dispatch with handoff OFF, enable before late claim, zero delivery rows", async () => {
  await setup();
  await flag("notification_center_v2");
  await flag("handoff_notifications_v3", false);
  await flag("repair_approvals", false);
  const f = await lateDispatch(false);
  await flag("handoff_notifications_v3");
  assert.equal((await db.query("SELECT app.b120_enabled($1,true) ok", [f.org])).rows[0].ok, true);
  await claimDispatch(f);
  assert.equal((await assertVisible(f)).read_at, null);
  await assertOpened(f);
  assert.deepEqual((await db.query(`SELECT principal_id,app.b120_recipient_current($1,id,true,false) bell,
    app.b120_recipient_current($1,id,true,true) outbound FROM app.b120_handoff_recipients WHERE org_id=$1 AND id=$2`, [f.org, f.recipient])).rows,
    [{ principal_id: null, bell: true, outbound: false }]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_handoff_deliveries WHERE org_id=$1 AND recipient_id=$2", [f.org, f.recipient])).rows[0].n, 0);
  assert.ok(!(await db.query("SELECT recipient_id FROM app.b120_pending($1,true,100)", [f.org])).rows.some(r => r.recipient_id === f.recipient));
});

test("VEN-16 relink: replacement claim requires explicit job correction; old principal denied", async () => {
  await setup();
  await flag("notification_center_v2");
  await flag("handoff_notifications_v3", false);
  await flag("repair_approvals", false);
  const f = await lateDispatch(false);
  await claimDispatch(f);
  assert.equal((await assertVisible(f)).read_at, null);
  await assertOpened(f); // first principal legitimately reads before rebind
  const firstRead = await readMarks(f);
  const replacement = await newVendorUser();
  const invite = await rebindVendorAccount(admin, f.vendor, replacement.user);
  assert.equal(invite.status, "invited");
  assert.equal(await jobOk(f.org, f.user, f.job), false);
  await assertDenied(f, f.credential, f.org, 404, true);
  await assertDenied(f, replacement.credential, f.org, 404, true);
  assert.equal((await claimVendorAccount(replacement.credential, invite.invitation!)).status, "claimed");
  assert.deepEqual((await db.query("SELECT user_id,manual FROM app.b026_vendor_job_accounts WHERE org_id=$1 AND job_id=$2", [f.org, f.job])).rows,
    [{ user_id: null, manual: true }], "claim does not resurrect a tombstoned job");
  assert.equal(await jobOk(f.org, replacement.user, f.job), false);
  assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,false) ok", [f.org, f.recipient])).rows[0].ok, false);
  await assertDenied(f, replacement.credential, f.org, 303, true);
  assert.equal((await correctVendorJobAccount(admin, f.job, replacement.user)).status, "corrected");
  assert.equal(await jobOk(f.org, replacement.user, f.job), true);
  assert.equal(await jobOk(f.org, f.user, f.job), false);
  await assertDenied(f, f.credential, f.org, 404, true);
  assert.ok((await assertVisible(f, replacement.credential)).read_at, "read state belongs to the existing recipient, not the account");
  await assertOpened(f, replacement.credential);
  assert.deepEqual(await readMarks(f), firstRead, "replacement opens the same read bell without resetting its timestamp");
  assert.deepEqual((await db.query("SELECT principal_id FROM app.b120_handoff_recipients WHERE org_id=$1 AND id=$2", [f.org, f.recipient])).rows,
    [{ principal_id: null }], "rebind/correction never rewrite the immutable snapshot");
});

test("VEN-16 denial: dispatch snapshotted to a claimed principal never adopts a replacement", async () => {
  await setup();
  await flag("notification_center_v2");
  await flag("handoff_notifications_v3", false);
  const f = await vendorJob();
  const { recipients, bells } = await snapshot({ kind: "dispatch_assigned", source: f.job, persona: "vendor", principal: f.user }, true, false);
  assert.equal(recipients.length, 1);
  const recipient = recipients[0].id as string, row = bells[0].id as string;
  assert.equal(recipients[0].principal_id, f.user, "account existed before dispatch");
  assert.equal(await jobOk(ORG_ID, f.user, f.job), true);
  const credential = await vendorCredential(f.user);
  assert.ok((await centerVendorAccountPage(credential, ORG_ID)).items.some(i => i.recipient_id === row), "original principal sees the unread bell");
  assert.deepEqual(await readMarks({ row }), []);

  const replacement = await newVendorUser();
  const invite = await rebindVendorAccount(admin, f.vendor, replacement.user);
  assert.equal(invite.status, "invited");
  assert.equal((await claimVendorAccount(replacement.credential, invite.invitation!)).status, "claimed");
  assert.equal((await correctVendorJobAccount(admin, f.job, replacement.user)).status, "corrected");
  assert.equal(await jobOk(ORG_ID, replacement.user, f.job), true, "replacement has legitimate job access");
  assert.deepEqual((await db.query(`SELECT principal_id,app.b033_contact_user(org_id,contact_id,persona) live_principal
    FROM app.b120_handoff_recipients WHERE org_id=$1 AND id=$2`, [ORG_ID, recipient])).rows,
    [{ principal_id: f.user, live_principal: replacement.user }]);
  // Deliberately fail closed: explicit job correction does not transfer a bell
  // addressed to a previously claimed principal (unlike an unclaimed dispatch).
  assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,false) ok", [ORG_ID, recipient])).rows[0].ok, false);
  await assertDenied({ row }, replacement.credential, ORG_ID, 303);
});

test("VEN-16 denial: late claim admits the dispatch bell only, not a pre-claim time confirmation", async () => {
  await setup();
  await flag("notification_center_v2");
  await flag("handoff_notifications_v3", false);
  await flag("repair_approvals", false);
  const f = await lateDispatch(false);
  // Associate the dispatched ticket with the fixture's tenant so its B088
  // acceptance belongs to the same lease, ticket and vendor job.
  await db.query(`UPDATE public.maintenance_tickets SET unit_id=$3,lease_id=$4,reported_by_contact_id=$5,reported_by_user=$6
    WHERE org_id=$1 AND id=$2`, [f.org, f.ticket, unit, lease, contact, USERS.tenant]);
  await flag("repair_approvals");
  const source = await vendorTime(f);
  const { recipients, bells } = await snapshot({ kind: "vendor_time_confirmed", source, persona: "vendor" }, true, false);
  assert.equal(recipients.length, 1);
  const recipient = recipients[0].id as string, row = bells[0].id as string;
  assert.equal(recipients[0].principal_id, null, "time confirmation also precedes account claim");
  await claimDispatch(f);
  assert.deepEqual((await db.query(`SELECT r.contact_id,e.source_table,r.principal_id,
    app.b033_contact_user(r.org_id,r.contact_id,r.persona) live_principal FROM app.b120_handoff_recipients r
    JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE r.org_id=$1 AND r.id=$2`,
    [f.org, recipient])).rows, [{ contact_id: f.vendor, source_table: "b088_time_responses", principal_id: null, live_principal: f.user }]);
  assert.equal((await db.query("SELECT app.b088_enabled($1,true) ok", [f.org])).rows[0].ok, true);
  assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,false) ok", [f.org, recipient])).rows[0].ok, false);
  await assertDenied({ row }, f.credential, f.org, 303);
  assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,false) ok", [f.org, f.recipient])).rows[0].ok, true);
  assert.equal((await assertVisible(f)).read_at, null);
  await assertOpened(f);
  assert.deepEqual(await readMarks({ row }), [], "opening the dispatch leaves the time confirmation unread");

  // A real B088 event also fails the source-table guard, so its behavioral
  // denial alone cannot detect removal of just the explicit event-kind guard.
  // Pin that defense-in-depth conjunction in the installed reader as well.
  const definition = (await db.query(`SELECT pg_get_functiondef(
    'app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure) definition`)).rows[0].definition;
  assert.match(definition, /AND\s+e\.kind\s*=\s*'dispatch_assigned'\s+AND\s+e\.source_table\s*=\s*'repair_vendor_jobs'/,
    "late-claim exception explicitly requires dispatch_assigned as well as its source table");
});

test("PLT-55: outbound OFF and re-enable preserve delivery-row requirement and admission epoch", async () => {
  await setup();
  await flag("notification_center_v2");
  await flag("handoff_notifications_v3");
  const old = await handover();
  const recipient = async (source: string) => (await db.query(`SELECT r.id FROM app.b120_handoff_recipients r
    JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE e.org_id=$1 AND e.source_id=$2 AND r.principal_id=$3`,
    [ORG_ID, source, USERS.tenant])).rows[0].id as string;
  const current = async (id: string, outbound: boolean) => (await db.query("SELECT app.b120_recipient_current($1,$2,true,$3) ok", [ORG_ID, id, outbound])).rows[0].ok;
  const pending = async () => (await db.query("SELECT recipient_id FROM app.b120_pending($1,true,100)", [ORG_ID])).rows.map(r => r.recipient_id);
  const before = await recipient(old);
  // Spec-Change: PLT-55 / G4: LINE isn't asked about a handover record yet, so its message ends with the save. Here it is
  // opened again, so that only the flag can answer. While the flag is off the message ends, and nothing opens it any more.
  await asIfOpen(old, db);
  assert.equal(await current(before, true), true);
  assert.ok((await pending()).includes(before));
  await flag("handoff_notifications_v3", false);
  await asIfOpen(old, db);
  assert.deepEqual(await pending(), []);
  assert.equal(await current(before, false), true);
  await db.query("SELECT app.line_now_close()");
  // Its time is what the save gave it again: a handover record's message is over right away.
  await db.query(`UPDATE app.b120_handoff_deliveries d SET close_at=app.line_now_close_at(e) FROM app.b120_handoff_recipients r
    JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE d.recipient_id=r.id AND r.id=$1`, [before]);
  // Re-enable without a newer handover: the old delivery stays over.
  await flag("handoff_notifications_v3");
  assert.equal(await current(before, false), true);
  assert.equal(await current(before, true), false);
  assert.ok(!(await pending()).includes(before));
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_handoff_deliveries WHERE recipient_id=$1", [before])).rows[0].n, 1);
  await flag("handoff_notifications_v3", false);
  const off = await handover(), noClaim = await recipient(off);
  assert.equal(await current(noClaim, false), true);
  assert.equal(await current(noClaim, true), false);
  assert.deepEqual(await pending(), []);
  await flag("handoff_notifications_v3");
  assert.equal(await current(noClaim, false), true);
  assert.equal(await current(noClaim, true), false);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_handoff_deliveries WHERE recipient_id=$1", [noClaim])).rows[0].n, 0);
  assert.ok(!(await pending()).includes(noClaim));
  const newer = await handover(), fresh = await recipient(newer);
  await asIfOpen(newer, db);
  assert.equal(await current(fresh, true), true);
  assert.ok((await pending()).includes(fresh));
  // Isolate the delivery-row requirement from the epoch: remove only the synthetic fresh
  // claim from this disposable fixture (no provider ever started). Its source is still current.
  assert.equal((await db.query("DELETE FROM app.b120_handoff_deliveries WHERE org_id=$1 AND recipient_id=$2", [ORG_ID, fresh])).rowCount, 1);
  assert.equal(await current(fresh, false), true);
  assert.equal(await current(fresh, true), false);
  assert.ok(!(await pending()).includes(fresh));
});

// Payment results already have their own neutral/B010-backed B028 bell: do NOT create a duplicate B120 bell.
for (const [center, handoff] of [[true, false], [true, true], [false, true]] as const) {
  test(`B010 payment results unchanged: center=${center} handoff=${handoff}`, async () => {
    await setup();
    await flag("notification_center_v2", center);
    await flag("handoff_notifications_v3", handoff);
    const invoice = (await db.query(`INSERT INTO public.invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status)
      VALUES($1,$2,$3,$4,$5,'TWD','2090-04-05','2090-04-01','open') RETURNING id`, [ORG_ID, property, lease, contact, randomUUID()])).rows[0].id;
    await db.query(`INSERT INTO public.invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
      VALUES($1,$2,1,'rent','Synthetic',1000,1000)`, [ORG_ID, invoice]);
    const payment = async () => (await db.query(`INSERT INTO public.payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
      VALUES($1,$2,$3,$4,'TWD',1000,'2090-12-01','bank_transfer','submitted','tenant_portal',$5) RETURNING id`, [ORG_ID, property, lease, contact, USERS.tenant])).rows[0].id as string;
    const confirmed = await payment();
    await confirmPayment(manager, confirmed);
    await reversePayment(admin, confirmed, "Synthetic reversal");
    const rejected = await payment();
    await rejectPayment(manager, rejected, "Synthetic rejection");
    const rows = (await db.query(`SELECT e.kind,e.b120_event_id,r.principal_user_id FROM app.b028_center_events e
      JOIN app.b017_occurrences n ON n.org_id=e.org_id AND n.id=e.neutral_source_id
      JOIN app.b028_center_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
      WHERE e.org_id=$1 AND n.payment_id=ANY($2::uuid[]) ORDER BY e.kind`, [ORG_ID, [confirmed, rejected]])).rows;
    assert.deepEqual(rows, center ? ["payment_confirmed", "payment_rejected", "payment_reversed"].map(kind => ({ kind, b120_event_id: null, principal_user_id: USERS.tenant })) : []);
    const b120 = (await db.query(`SELECT e.kind,(SELECT count(*)::int FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r
      ON r.org_id=d.org_id AND r.id=d.recipient_id WHERE r.org_id=e.org_id AND r.event_id=e.id) deliveries,
      (SELECT count(*)::int FROM app.b028_center_events c WHERE c.org_id=e.org_id AND c.b120_event_id=e.id) bells
      FROM app.b120_handoff_events e WHERE e.org_id=$1 AND e.source_id=ANY($2::uuid[]) ORDER BY e.kind`, [ORG_ID, [confirmed, rejected]])).rows;
    // Spec-Change: PLT-55 / G4: a refused report has its message too if it stood on no bill. Its bell stays the one of B010.
    assert.deepEqual(b120, handoff ? ["payment_confirmed", "payment_rejected"].map(kind => ({ kind, deliveries: 1, bells: 0 }))
      : [{ kind: "payment_confirmed", deliveries: 0, bells: 0 }]);
  });
}

test("B120 bell writer remains private and current recipient checks remain org scoped", async () => {
  await setup();
  await flag("notification_center_v2");
  await flag("handoff_notifications_v3", false);
  const source = await handover();
  const { recipients } = await snapshot({ kind: "handover_published", source, persona: "tenant", principal: USERS.tenant }, true, false);
  const acl = (await db.query(`SELECT has_function_privilege('anon','app.b120_bell_emit(uuid,uuid,boolean)','EXECUTE') anon,
    has_function_privilege('authenticated','app.b120_bell_emit(uuid,uuid,boolean)','EXECUTE') authenticated,
    has_function_privilege('service_role','app.b120_bell_emit(uuid,uuid,boolean)','EXECUTE') service`)).rows[0];
  assert.deepEqual(acl, { anon: false, authenticated: false, service: false });
  const readerAcl = (await db.query(`SELECT has_function_privilege('anon','app.b120_recipient_current(uuid,uuid,boolean,boolean)','EXECUTE') anon,
    has_function_privilege('authenticated','app.b120_recipient_current(uuid,uuid,boolean,boolean)','EXECUTE') authenticated,
    has_function_privilege('service_role','app.b120_recipient_current(uuid,uuid,boolean,boolean)','EXECUTE') service`)).rows[0];
  assert.deepEqual(readerAcl, { anon: false, authenticated: false, service: false });
  const readerDefinition = (await db.query(`SELECT prosecdef,proconfig FROM pg_proc
    WHERE oid='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure`)).rows[0];
  assert.deepEqual(readerDefinition, { prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] });
  const definition = (await db.query(`SELECT prosecdef,proconfig FROM pg_proc
    WHERE oid='app.b120_bell_emit(uuid,uuid,boolean)'::regprocedure`)).rows[0];
  assert.deepEqual(definition, { prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] });
  assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,false) ok", [ORG2_ID, recipients[0].id])).rows[0].ok, false);
});
