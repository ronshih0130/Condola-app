import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { governCustomRole } from "./b017-custom-role-governance";
import { tenantLeaseView } from "./b090-tenant-lease-repair";
import { buildStoredConsent } from "./consent";
import { query, withClient } from "./db";
import { updateLease } from "./domain";
import { signingFailure } from "./esign/failure-v3";
import { EsignFlow } from "./esign/flow";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { sendSigning3 } from "./esign/send3";
import { EsignRepo } from "./esign/repo";
import { EsignFlowV3 } from "./esign/v3";
import { ORG_ID, ORG2_ID } from "./ids";
import { renewalHarness } from "./b071-renewal-fixtures";
import { openRenewalCreate, readRenewalPrefill, saveRenewalTerms } from "./b071-renewal";
import { createRenewalLeaseFromForm } from "./lease-form";
import { readMgt180Lease } from "./mgt180-lease-page";
import { recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { issuePortalInvite } from "./portal-invite";
import { insertTestAuthSession } from "./test-auth-session";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let harness: Awaited<ReturnType<typeof renewalHarness>>;
let admin: Session, manager: Session, pdf: Uint8Array;
let challenge = "", mailCalls = 0;
const flow = new EsignFlowV3({
  enabled: () => true, secret: randomUUID(), catalog: { code: testMailCatalog.code, signing: null },
  mail: async message => {
    mailCalls++;
    challenge = /TEST (\d{6})/.exec(message.text ?? "")?.[1] ?? "";
    return { ok: true, provider: "cloudflare", messageId: randomUUID() };
  },
});

async function actor(role: Session["role"], orgId: string = ORG_ID): Promise<Session> {
  const userId = randomUUID();
  const email = userId + "@example.com";
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud)
    VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`, [userId, email]);
  if (role) await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [orgId, userId, role]);
  return { userId, sessionId: await withClient(c => insertTestAuthSession(c, userId)), kind: role ? "staff" : "tenant",
    role, orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian",
    leaseId: null, email, name: "Fixture", consent: buildStoredConsent("reconsent") };
}

test.before(async () => {
  harness = await renewalHarness();
  process.env.DEMO_MODE = "false";
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = "";
  process.env.ESIGN_ENABLED = process.env.ESIGN_V3_MAIL_ENABLED = process.env.PAPER_CONTRACT_V3_ENABLED = "true";
  await query(`UPDATE organizations SET feature_flags=feature_flags ||
    '{"brand_v2":true,"brand_v3":true,"esign":true,"paper_contract_v3":true,"billing_previews":true,"id_sign_gate_v2":true}',
    settings=coalesce(settings,'{}') || '{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key IN ('billing_previews','id_sign_gate_v2')`, [ORG_ID]);
  admin = await actor("admin");
  manager = await actor("manager");
  const doc = await PDFDocument.create();
  doc.addPage();
  pdf = await doc.save();
});
test.after(async () => { await harness?.cleanup(); });

async function fixture(joined = true) {
  const leaseId = randomUUID(), property = randomUUID(), unit = randomUUID(), contact = randomUUID();
  const tenant = await actor(null);
  tenant.leaseId = leaseId;
  await query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')", [unit, ORG_ID, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,
    currency,rent_amount_minor,deposit_amount_minor,deposit_months,due_day)
    VALUES($1,$2,$3,$4,$4,'pending_signature','sent',current_date,current_date+365,'TWD',1200000,2400000,2,5)`,
    [leaseId, ORG_ID, property, unit]);
  await query(`INSERT INTO contacts(id,org_id,is_tenant,display_name,user_id,email) VALUES($1,$2,true,'Tenant',$3,$4)`,
    [contact, ORG_ID, joined ? tenant.userId : null, tenant.email]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, leaseId, contact]);
  const read = async (s = admin) => {
    const page = await readMgt180Lease(s, leaseId);
    assert.equal(page.state, "ready");
    return page.lease;
  };
  const edit = (updatedAt: string) => ({ leaseId, updatedAt, rentMajor: 15000, depositMonths: 1.5, depositReason: "" });
  const prepare = async () => ({ leaseId, pair: "company_tenant" as const, foreign: [], pdf,
    preparedTerms: (await flow.sendForm(admin, leaseId)).preparedTerms });
  return { leaseId, property, tenant, contact, read, edit, prepare };
}

async function effects() {
  const result = await query(`SELECT (SELECT count(*) FROM invitations) AS invitations,
    (SELECT count(*) FROM esign_cases) AS cases, (SELECT count(*) FROM esign_versions) AS versions,
    (SELECT count(*) FROM notifications) AS notices, (SELECT count(*) FROM app.b028_notification_events) AS events,
    (SELECT count(*) FROM audit_log WHERE event_type='portal_invite') AS invites_audited`);
  return { ...result.rows[0] as Record<string, string>, mailCalls } as Record<string, string | number>;
}

test("MGT-188-AC1/7 correction reaches the same tenant, is audited, sends nothing and refuses stale saves", async () => {
  const f = await fixture(), before = await f.read(manager);
  const input = f.edit(before.editor!.version);
  const counts = await effects();
  await assert.rejects(updateLease(manager, { ...input, depositMonths: 1.3 }), { key: "errors.depositStep" });
  await assert.rejects(updateLease(manager, { ...input, depositMonths: 3 }), { key: "errors.depositCap" });
  await updateLease(manager, { ...input, firstPeriodProrate: true });
  const saved = await f.read();
  assert.deepEqual([saved.rentMinor, saved.depositMinor], ["1500000", "2250000"]);
  assert.ok(saved.firstPeriodBasis);
  assert.deepEqual(await effects(), counts);
  const tenant = await tenantLeaseView(f.tenant, f.leaseId);
  assert.equal(tenant.state, "ready");
  assert.deepEqual([tenant.terms.rentMinor, tenant.terms.depositMinor], [1500000, 2250000]);
  assert.equal((await query(`SELECT 1 FROM audit_log WHERE org_id=$1 AND row_id=$2 AND table_name='leases'
    AND action='update' AND actor_user_id=$3 AND occurred_at IS NOT NULL
    AND changed_cols @> ARRAY['rent_amount_minor','deposit_amount_minor']`, [ORG_ID, f.leaseId, manager.userId])).rowCount, 1);
  await assert.rejects(updateLease(admin, { ...input, rentMajor: 18000 }), { key: "errors.staleLease" });
  assert.deepEqual(await f.read(), saved);
  await assert.rejects(updateLease(f.tenant, input), { key: "errors.forbidden" });
  await assert.rejects(updateLease(await actor("admin", ORG2_ID), input), { key: "errors.notFound" });
});

test("MGT-188-AC3 stale file fails before inviting and again under lock if an edit wins after preflight", async () => {
  const f = await fixture(false), prepared = await f.prepare(), before = await effects();
  const old = await f.read();
  assert.equal(prepared.preparedTerms, old.editor!.preparedTerms);
  await query("UPDATE leases SET updated_at=clock_timestamp() WHERE id=$1", [f.leaseId]);
  assert.equal((await f.prepare()).preparedTerms, prepared.preparedTerms);
  const edit = f.edit((await f.read()).editor!.version);
  let invitations = 0;
  const send = () => sendSigning3(admin, prepared, "http://127.0.0.1", { flow, invite: async (...args) => {
    invitations++;
    await updateLease(manager, edit);
    return issuePortalInvite(...args);
  } });
  await assert.rejects(send(), error => signingFailure(error).reason === "stale");
  assert.equal(invitations, 1);
  // The unused invitation from its own earlier step stays and is reused by the next send. Nothing was sent.
  const left = await effects();
  assert.deepEqual({ ...left, invitations: before.invitations, invites_audited: before.invites_audited }, before);
  await assert.rejects(send(), error => signingFailure(error).reason === "stale");
  assert.equal(invitations, 1, "known stale input never enters invitation work");
  assert.deepEqual(await effects(), left);
  assert.notEqual((await f.read()).rentMinor, old.rentMinor);
  await sendSigning3(admin, await f.prepare(), "http://127.0.0.1", { flow });
  assert.equal((await query("SELECT 1 FROM invitations WHERE lease_id=$1 AND signing_version_id IS NOT NULL", [f.leaseId])).rowCount, 1);
});

test("MGT-188-AC3 already joined parties cannot send with missing or outdated form terms", async () => {
  const f = await fixture(), prepared = await f.prepare(), before = await effects();
  const stale = (error: unknown) => signingFailure(error).reason === "stale";
  await assert.rejects(sendSigning3(admin, { ...prepared, preparedTerms: "" }, "", { flow }), stale);
  await query("UPDATE leases SET due_day=12 WHERE id=$1", [f.leaseId]);
  await assert.rejects(flow.send(admin, prepared), stale);
  await assert.rejects(sendSigning3(admin, prepared, "", { flow }), stale);
  assert.deepEqual(await effects(), before);
});

// Spec-Change: docs/mgt188-lease-terms.md AC6. An ordinary void also releases B-008.
test("MGT-188-AC1/6/7 partial signature, stale edit, void and B-008 recapture", async () => {
  const f = await fixture();
  await updateLease(admin, { ...f.edit((await f.read()).editor!.version), firstPeriodProrate: false });
  const before = await f.read();
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  const version = { caseId, versionId };
  assert.equal((await f.read()).editor?.open, true);
  for (const [s, key] of [[admin, "errors.leaseSigningOpen"], [manager, "errors.leaseSigningOpenAskAdmin"]] as const)
    await assert.rejects(updateLease(s, f.edit(before.updatedAt)), { key });
  await assert.rejects(updateLease(manager, f.edit(before.editor!.version)), { key: "errors.leaseSigningOpenAskAdmin" });
  await flow.step(f.tenant, { ...version, type: "consent" });
  await flow.step(f.tenant, { ...version, type: "email" });
  await flow.step(f.tenant, { ...version, type: "confirm", response: challenge });
  const { digest } = await new EsignFlow({ enabled: () => true }).pdf(f.tenant, caseId, versionId, false, 1);
  await flow.step(f.tenant, { ...version, type: "review" });
  await flow.step(f.tenant, { ...version, type: "sign", digest, ip: "127.0.0.1", userAgent: "fixture",
    strokes: [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]] });
  await assert.rejects(updateLease(manager, f.edit(before.editor!.version)), { key: "errors.staleLease" });
  await flow.step(admin, { ...version, type: "void", reason: "Correction" });
  const closed = await f.read();
  assert.equal(closed.editor?.open, false);
  await assert.rejects(updateLease(manager, f.edit(before.editor!.version)), { key: "errors.staleLease" });
  await updateLease(manager, { ...f.edit(closed.editor!.version), rentMajor: 18000 });
  const corrected = await f.read();
  assert.equal(corrected.rentMinor, "1800000");
  assert.equal((corrected.firstPeriodBasis as { monthlyRentMinor: number }).monthlyRentMinor, 1800000);
});

test("MGT-188-AC1 B-071 allows correction on the new lease and keeps its predecessor frozen", async () => {
  const leaseId = await harness.fixture("Asia/Taipei");
  const session = { ...harness.session(), email: "fixture@example.com" };
  await harness.record(leaseId);
  const inputs = await harness.inputs(leaseId);
  const initial = await harness.readRenewal(leaseId, inputs);
  const saved = await saveRenewalTerms(session, () => ({ leaseId, inputs, fingerprint: initial.fingerprint, requestId: randomUUID() }));
  assert.equal(saved.status, "saved");
  const view = await harness.readRenewal(leaseId);
  const opened = await openRenewalCreate(session, () => ({ leaseId, termsRevision: Number(view.termsRevision), fingerprint: view.fingerprint }));
  const prefill = await readRenewalPrefill(session, () => opened);
  const form = new FormData();
  for (const [key, value] of Object.entries({ ...prefill.inputs, renewalHandoffId: opened.handoffId,
    idempotencyKey: opened.handoffId, roomId: prefill.targetId, tenantMode: prefill.tenantContactId })) form.set(key, value);
  const successor = await createRenewalLeaseFromForm(session, () => form);
  const old = await readMgt180Lease(session, leaseId), next = await readMgt180Lease(session, successor.leaseId);
  assert.equal(old.state, "ready");
  assert.equal(next.state, "ready");
  assert.equal(old.lease.editor, undefined);
  const change = { rentMajor: 11000, depositMonths: 2, depositReason: "" };
  await assert.rejects(updateLease(session, { ...change, leaseId, updatedAt: old.lease.updatedAt }), { key: "errors.leaseLocked" });
  await updateLease(session, { ...change, leaseId: successor.leaseId, updatedAt: next.lease.editor!.version });
  assert.equal((await query("SELECT rent_amount_minor::text AS rent FROM leases WHERE id=$1 AND previous_lease_id=$2",
    [successor.leaseId, leaseId])).rows[0].rent, "1100000");
});

test("MGT-188-AC1 expired signing allows correction without a void", async () => {
  const f = await fixture();
  const repo = new EsignRepo({ check: async () => true });
  const caseId = randomUUID(), versionId = randomUUID(), signBy = new Date(Date.now() + 2000).toISOString();
  await repo.createCase3(admin, { caseId, versionId, newCase: true, leaseId: f.leaseId, previousVersionId: null,
    body: "Expiry fixture", pdfBytes: pdf, signingPair: "company_tenant", signBy, pending: [], signers: [
      { id: admin.userId, role: "company", email: admin.email, identityMethods: ["email"], documentCheckRequired: false,
        represents: { orgId: ORG_ID, name: "Fixture" } },
      { id: f.tenant.userId, role: "tenant", email: f.tenant.email, identityMethods: ["email"], documentCheckRequired: false, contactId: f.contact },
    ] });
  await repo.apply(admin, caseId, { type: "send", versionId, at: new Date().toISOString(), termsVersion: "esign-explicit-v1", presumedConsentDeadline: signBy });
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(signBy) - Date.now()) + 100));
  const lease = await f.read();
  assert.equal(lease.editor?.open, false);
  await updateLease(admin, f.edit(lease.editor!.version));
});

test("MGT-188-AC1 halted signing allows correction", async () => {
  const f = await fixture();
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  await flow.step(f.tenant, { type: "object", caseId, versionId });
  const lease = await f.read();
  assert.equal(lease.editor?.open, false);
  await updateLease(admin, f.edit(lease.editor!.version));
});

test("MGT-188-AC1 void before any signature permits correction, disposal alone keeps the generic lock", async () => {
  const f = await fixture();
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  await flow.step(admin, { type: "void", caseId, versionId, reason: "Correction" });
  const earlierFile = async () => {
    const view = await flow.view(admin, f.leaseId);
    assert.ok(view.mode === "online" && view.resend?.leaseTerms);
    return view.resend.leaseTerms === (await f.prepare()).preparedTerms;
  };
  assert.equal(await earlierFile(), true, "AC3: an unchanged lease may be sent again with the same file");
  await updateLease(admin, { ...f.edit((await f.read()).editor!.version), firstPeriodProrate: false });
  assert.equal(await earlierFile(), false, "AC3: a changed lease asks for a new file");
  const { preparedTerms } = await f.prepare();
  await query("UPDATE properties SET address_display='Corrected address' WHERE id=$1", [f.property]);
  assert.notEqual((await f.prepare()).preparedTerms, preparedTerms, "AC3: so does a corrected address");
  const beforeDisposal = await f.read();
  await query("INSERT INTO esign_disposals(case_id,org_id,lease_id,effective_retention,final_digests) VALUES ($1,$2,$3,now(),'{}')",
    [randomUUID(), ORG_ID, f.leaseId]);
  const lease = await f.read();
  // Spec-Change: docs/mgt188-lease-terms.md AC5. Hide the editor on disposal too.
  assert.equal(lease.editor, undefined);
  await assert.rejects(updateLease(admin, { ...f.edit(beforeDisposal.editor!.version), rentMajor: 17000 }), { key: "errors.leaseLocked" });
  assert.deepEqual(await f.read(), lease);
});

for (const state of ["unpaid", "reported", "paid", "signed", "paper"]) {
  test("MGT-188-AC5 no editor or direct save after " + state, async () => {
    const f = await fixture();
    if (state === "paper") {
      const stage = await stagePaperFile3(admin, { leaseId: f.leaseId, requestId: randomUUID(), fileName: "contract.pdf", bytes: pdf });
      assert.ok(stage.ok);
      const today = (await query("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS day")).rows[0].day;
      assert.ok((await recordPaperContract3(admin, { leaseId: f.leaseId, requestId: randomUUID(), signedOn: today, stagedIds: [stage.stagedId] })).ok);
    } else if (state === "signed") {
      await query("UPDATE leases SET esign_status='fully_signed',signed_at=now() WHERE id=$1", [f.leaseId]);
    } else {
      const invoice = randomUUID();
      await query(`INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status)
        VALUES($1,$2,$3,$4,$5,'TWD',current_date,current_date,current_date+20,'open')`, [invoice, ORG_ID, f.property, f.leaseId, randomUUID()]);
      await query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
        VALUES($1,$2,1,'rent','Rent',1200000,1200000)`, [ORG_ID, invoice]);
      if (state === "reported") await query(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source,status,submitted_by)
        VALUES($1,$2,$3,'TWD',1200000,current_date,'bank_transfer','tenant_portal','submitted',$4)`, [ORG_ID, f.property, f.leaseId, f.tenant.userId]);
      if (state === "paid") {
        const payment = randomUUID();
        await query(`INSERT INTO payments(id,org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source,status,confirmed_by,confirmed_at)
          VALUES($1,$2,$3,$4,'TWD',1200000,current_date,'cash','manager_entry','confirmed',$5,now())`, [payment, ORG_ID, f.property, f.leaseId, admin.userId]);
        await query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,1200000)", [ORG_ID, payment, invoice]);
      }
    }
    const locked = await f.read();
    assert.equal(locked.editor, undefined);
    await assert.rejects(updateLease(admin, f.edit(locked.updatedAt)), { key: "errors.leaseLocked" });
    assert.deepEqual(await f.read(), locked);
  });
}

test("MGT-188-AC5 live custom role cannot edit or see excluded money", async () => {
  const f = await fixture();
  const input = f.edit((await f.read()).editor!.version);
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}' WHERE id=$1`, [ORG_ID]);
  const memberId = (await query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, manager.userId])).rows[0].id;
  for (const grants of [["props.view", "stmt.view"], ["props.view", "leases.edit"], ["props.view", "stmt.view", "leases.edit"]]) {
    const { roleId } = await governCustomRole(admin, { operation: "create", grants, requestId: randomUUID() });
    await governCustomRole(admin, { operation: "assign", memberId, roleId: roleId!, requestId: randomUUID() });
    const viewer = { ...manager, sessionId: await withClient(c => insertTestAuthSession(c, manager.userId)) };
    const lease = await f.read(viewer);
    if (grants.includes("stmt.view") && grants.includes("leases.edit")) {
      await updateLease(viewer, f.edit(lease.editor!.version));
      assert.equal((await f.read(viewer)).rentMinor, "1500000");
      continue;
    }
    assert.equal(lease.editor, undefined);
    if (!grants.includes("stmt.view")) assert.deepEqual([lease.rentMinor, lease.depositMinor, lease.firstPeriodBasis], ["", "", null]);
    await assert.rejects(updateLease(viewer, input), { key: "errors.forbidden" });
  }
});
