import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { governCustomRole } from "./b017-custom-role-governance";
import { tenantLeaseView } from "./b090-tenant-lease-repair";
import { buildStoredConsent } from "./consent";
import { query, withClient } from "./db";
import { readFile } from "node:fs/promises";
import { cancelLease, type CancelBlocked, type CancelOffer } from "./mgt190";
import { tenantCancellation, tenantCancelledThreads } from "./tenant-lease-history";
import { tenantHomeLeases } from "./tenant-account";
import { receiptAction } from "./b011-receipts";
import { describeInviteForPage } from "./auth";
import { inviteOn } from "./line/login-link";
import { inviteQrSvg } from "../lib/staff-invite-qr";
import { EsignFlow } from "./esign/flow";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { sendSigning3 } from "./esign/send3";
import { EsignFlowV3 } from "./esign/v3";
import { ORG_ID, ORG2_ID } from "./ids";
import { renewalHarness } from "./b071-renewal-fixtures";
import { openRenewalCreate, readRenewalPrefill, saveRenewalTerms } from "./b071-renewal";
import { createRenewalLeaseFromForm } from "./lease-form";
import { readMgt180Lease } from "./mgt180-lease-page";
import { recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { issuePortalInvite } from "./portal-invite";
import { propertyOccupancySql } from "./property-occupancy";
import { insertTestAuthSession } from "./test-auth-session";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let harness: Awaited<ReturnType<typeof renewalHarness>>;
let admin: Session, manager: Session, pdf: Uint8Array;
let challenge = "", mailCalls = 0;
const flow = new EsignFlowV3({
  font: () => readFile("public/fonts/DroidSansFallback-subset.ttf"),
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
  await query("INSERT INTO profiles(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name", [userId, role ?? "Signer"]);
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
    '{"brand_v2":true,"brand_v3":true,"esign":true,"paper_contract_v3":true,"deposit_settlement":true,"billing_previews":true,"id_sign_gate_v2":true}',
    settings=coalesce(settings,'{}') || '{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key IN ('deposit_settlement','billing_previews','id_sign_gate_v2')`, [ORG_ID]);
  admin = await actor("admin");
  manager = await actor("manager");
  const doc = await PDFDocument.create();
  doc.addPage();
  pdf = await doc.save();
});
test.after(async () => { await harness?.cleanup(); });

async function fixture(joined = true, room = false) {
  const leaseId = randomUUID(), property = randomUUID(), unit = randomUUID(), contact = randomUUID();
  const tenant = await actor(null);
  tenant.leaseId = leaseId;
  await query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
  const roomId = room ? randomUUID() : null;
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'A',$4)", [unit, ORG_ID, property, room ? "by_room" : "whole_unit"]);
  if (roomId) await query("INSERT INTO rooms(id,org_id,unit_id,label) VALUES($1,$2,$3,'A')", [roomId, ORG_ID, unit]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,
    currency,rent_amount_minor,deposit_amount_minor,deposit_months,due_day)
    VALUES($1,$2,$3,$4,$5,$6,'pending_signature','sent',current_date,current_date+365,'TWD',1200000,2400000,2,5)`,
    [leaseId, ORG_ID, property, unit, room ? null : unit, roomId]);
  await query(`INSERT INTO contacts(id,org_id,is_tenant,display_name,user_id,email) VALUES($1,$2,true,'Tenant',$3,$4)`,
    [contact, ORG_ID, joined ? tenant.userId : null, tenant.email]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, leaseId, contact]);
  const read = async (s = admin) => {
    const page = await readMgt180Lease(s, leaseId);
    assert.equal(page.state, "ready");
    return page.lease;
  };
  const input = async (s = admin) => {
    const offer = offerOf(await read(s));
    assert.ok(offer);
    return { leaseId, version: offer.version, reason: privateReason, idempotencyKey: randomUUID() };
  };
  const prepare = async () => ({ leaseId, pair: "company_tenant" as const, foreign: [], pdf,
    preparedTerms: (await flow.sendForm(admin, leaseId)).preparedTerms });
  return { leaseId, property, tenant, contact, read, input, prepare };
}

const offerOf = ({ cancel }: { cancel?: CancelOffer | CancelBlocked }) => cancel && !("blocked" in cancel) ? cancel : undefined;

async function effects() {
  const result = await query(`SELECT (SELECT count(*) FROM invitations) AS invitations,
    (SELECT count(*) FROM esign_cases) AS cases, (SELECT count(*) FROM esign_versions) AS versions,
    (SELECT count(*) FROM app.b001s3_esign_notices) AS bells, (SELECT count(*) FROM notifications) AS notices, (SELECT count(*) FROM app.b028_notification_events) AS events,
    (SELECT count(*) FROM audit_log WHERE event_type='portal_invite') AS invites_audited`);
  return { ...result.rows[0] as Record<string, string>, mailCalls } as Record<string, string | number>;
}

const privateReason = "Internal fixture " + randomUUID();
const stale = { key: "errors.staleLease" };
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function addOwner(f: Fixture, joined: boolean) {
  const owner: Session = { ...await actor(null), kind: "owner" };
  const id = randomUUID();
  await query("INSERT INTO contacts(id,org_id,is_owner,display_name,user_id,email) VALUES($1,$2,true,'Owner',$3,$4)",
    [id, ORG_ID, joined ? owner.userId : null, owner.email]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-1)",
    [ORG_ID, f.property, id]);
  return owner;
}

async function rebook(f: Fixture) {
  const next = randomUUID();
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor)
    SELECT $2,org_id,property_id,unit_id,target_unit_id,target_room_id,'pending_signature',start_date,end_date,currency,rent_amount_minor
    FROM leases WHERE id=$1`, [f.leaseId, next]);
  return next;
}

test("MGT-190-AC1/4/5/7/8 manager cancels a draft, replay is exact, tenant keeps their account and ID clock", async () => {
  const f = await fixture();
  await query("UPDATE leases SET status='draft',esign_status='not_sent',end_date=NULL WHERE id=$1", [f.leaseId]);
  const input = await f.input(manager);
  await assert.rejects(cancelLease(manager, { ...input, reason: "   " }), { key: "errors.required" });
  await query("UPDATE leases SET due_day=12 WHERE id=$1", [f.leaseId]);
  await assert.rejects(cancelLease(manager, input), stale);
  const fresh = await f.input(manager);
  const before = await effects();
  assert.deepEqual(await cancelLease(manager, fresh), { leaseId: f.leaseId });
  assert.deepEqual(await cancelLease(manager, fresh), { leaseId: f.leaseId });
  await assert.rejects(cancelLease(manager, { ...fresh, reason: "Changed" }), stale);
  await assert.rejects(cancelLease(manager, { ...fresh, idempotencyKey: randomUUID() }), stale);
  const saved = await f.read(manager);
  assert.equal(saved.status, "cancelled");
  assert.equal(saved.cancel, undefined);
  assert.equal(saved.cancellation?.reason, privateReason);
  assert.equal(saved.cancellation?.actor, "manager");
  assert.ok(saved.cancellation?.at && saved.endDate);
  assert.equal((await query("SELECT 1 FROM audit_log WHERE row_id=$1 AND reason=$2", [f.leaseId, privateReason])).rowCount, 1);
  assert.deepEqual(await effects(), before);
  const tenant = await tenantCancellation(f.tenant);
  assert.deepEqual(tenant, { leaseId: f.leaseId, company: saved.companyName });
  const empty = await tenantHomeLeases(f.tenant, true);
  assert.equal(empty.cancellationMessage, `這份租約已取消。如有疑問，請聯絡${saved.companyName}。`);
  assert.ok(!JSON.stringify(empty).includes(privateReason));
  assert.equal((await tenantHomeLeases(f.tenant, false)).cancellationMessage, undefined);
  assert.equal(await tenantCancellation(await actor(null)), null);
  assert.equal((await query(`SELECT id_document_delete_after($1,$2,'2026-01-01 18:00:00+00') = date '2026-01-02'+90 AS ok`,
    [f.leaseId, ORG_ID])).rows[0].ok, true);
  const next = await rebook(f);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, next, f.contact]);
  const home = await tenantHomeLeases(f.tenant, true);
  assert.equal(home.cancellationMessage, undefined);
  assert.deepEqual(home.leases.map(row => row.lease_id), [next]);
  assert.ok(!JSON.stringify(home).includes(privateReason));
});

for (const room of [false, true]) test("MGT-190-AC3 immediate same-date rebooking " + (room ? "room" : "whole unit"), async () => {
  const f = await fixture(true, room);
  const occupied = async () => Number((await query(propertyOccupancySql("$1", "$2"), [ORG_ID, f.property])).rows[0].occupied);
  assert.equal(await occupied(), 1);
  await assert.rejects(rebook(f), { code: "23P01" });
  await cancelLease(manager, await f.input(manager));
  assert.equal(await occupied(), 0);
  assert.ok(await rebook(f));
  assert.equal(await occupied(), 1);
});

test("MGT-190-AC5 a tenancy that ended later replaces the cancelled notice; an earlier one does not", async () => {
  const f = await fixture();
  await cancelLease(admin, await f.input());
  assert.ok(await tenantCancellation(f.tenant));
  const past = randomUUID();
  const { rows: [place] } = await query("SELECT unit_id,target_unit_id FROM leases WHERE id=$1", [f.leaseId]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,'ended',current_date-400,current_date-30,'TWD',1200000)`,
    [past, ORG_ID, f.property, place.unit_id, place.target_unit_id]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, past, f.contact]);
  assert.ok(await tenantCancellation(f.tenant), "a returning tenant still hears about the new lease");
  await query("UPDATE leases SET end_date=current_date+30 WHERE id=$1", [past]);
  assert.equal(await tenantCancellation(f.tenant), null);
});

test("MGT-190-AC5 earlier messages remain readable to the joined participant only", async () => {
  const f = await fixture(), thread = randomUUID();
  await query("INSERT INTO message_threads(id,org_id,kind,lease_id,property_id) VALUES($1,$2,'lease',$3,$4)",
    [thread, ORG_ID, f.leaseId, f.property]);
  await query("INSERT INTO thread_participants(org_id,thread_id,contact_id) VALUES($1,$2,$3)", [ORG_ID, thread, f.contact]);
  await query("INSERT INTO messages(org_id,thread_id,sender_user_id,sender_contact_id,body) VALUES($1,$2,$3,$4,'Before')",
    [ORG_ID, thread, f.tenant.userId, f.contact]);
  assert.deepEqual(await tenantCancelledThreads(f.tenant), []);
  await cancelLease(manager, await f.input(manager));
  const threads = await tenantCancelledThreads(f.tenant);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].messages[0].body, "Before");
  assert.ok(!JSON.stringify(threads).includes(privateReason));
  assert.deepEqual(await tenantCancelledThreads(await actor(null)), []);
  const next = await rebook(f);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, next, f.contact]);
  assert.deepEqual(await tenantCancelledThreads(f.tenant), threads);
});

test("MGT-190-AC1/3/4/5/8 only admin voids, both signers see a reason-free terminal state, five years from cancellation", async () => {
  const f = await fixture();
  const owner = await addOwner(f, true);
  const old = await f.input();
  const prepared = { ...await f.prepare(), pair: "owner_tenant" as const };
  const { caseId, versionId } = await flow.send(admin, prepared);
  await assert.rejects(cancelLease(admin, old), stale);
  const before = await effects();
  assert.ok(offerOf(await f.read(manager))?.open);
  await assert.rejects(cancelLease(manager, await f.input(manager)), { key: "errors.forbidden" });
  const input = await f.input();
  await cancelLease(admin, input);
  await cancelLease(admin, input);
  assert.deepEqual(await effects(), before);
  assert.equal((await f.read()).cancellation?.reason, privateReason);
  for (const party of [f.tenant, owner]) {
    const view = await flow.signerView(party, caseId, versionId);
    assert.equal(view.cancelled, true);
    assert.equal(view.versionStatus, "voided");
    assert.deepEqual(await flow.tasks(party), []);
    assert.ok(!JSON.stringify([view, await flow.signerLeaseVersion(party, f.leaseId)]).includes(privateReason));
  }
  assert.ok(!JSON.stringify(await tenantLeaseView(f.tenant, f.leaseId)).includes(privateReason));
  const state = (await query(`SELECT v.voided_by, v.status, v.state, v.void_reason, l.status AS lease,
      c.retention_until = ((a.occurred_at AT TIME ZONE 'UTC') + interval '5 years') AT TIME ZONE 'UTC' AS exact,
      esign_effective_retention(c.id)=c.retention_until AS effective
    FROM esign_cases c JOIN esign_versions v ON v.case_id=c.id JOIN leases l ON l.id=c.lease_id
    JOIN audit_log a ON a.row_id=l.id::text AND a.table_name='leases' AND a.reason=$2
    WHERE c.id=$1`, [caseId, privateReason])).rows[0];
  assert.equal(state.voided_by, admin.userId);
  assert.equal(state.status, "voided");
  assert.ok(state.exact && state.effective);
  assert.ok(!JSON.stringify(state).includes(privateReason));
  await assert.rejects(flow.send(admin, prepared));
});

async function invite(f: Fixture) {
  const issued = await issuePortalInvite(admin, { kind: "tenant", contactId: f.contact, leaseId: f.leaseId, pageId: f.leaseId }, "https://example.com");
  assert.equal(issued.activated, false);
  return issued;
}

test("MGT-190-AC3/5 web and QR share the dead link, LINE refuses, no owner-signing token survives", async () => {
  const f = await fixture(false);
  await addOwner(f, false);
  const issued = await invite(f);
  const qrTarget = issued.url;
  assert.ok(inviteQrSvg(qrTarget).includes("<svg"));
  const sent = await sendSigning3(admin, { ...await f.prepare(), pair: "owner_tenant" }, "https://example.com", { flow });
  assert.ok(offerOf(await f.read())?.invited);
  const input = await f.input();
  await cancelLease(admin, input);
  const rows = (await query(`SELECT i.id,i.kind,i.code_hash,i.status,s.invitation_id FROM invitations i
    LEFT JOIN portal_invite_secrets s ON s.invitation_id=i.id WHERE i.signing_version_id=$1 ORDER BY i.kind`, [sent.versionId])).rows;
  assert.deepEqual(rows.map(r => r.kind), ["owner", "tenant"]);
  for (const row of rows) {
    assert.equal(row.status, "revoked");
    assert.equal(row.invitation_id, null);
    await assert.rejects(withClient(c => inviteOn(c, row.id, row.code_hash)), { code: "not_found" });
  }
  for (const token of [issued.token, new URL(qrTarget).pathname.split("/").at(-1)!]) {
    const page = await describeInviteForPage(token);
    assert.equal(page.view.state, "revoked");
    assert.equal(page.page, null);
    assert.ok(!JSON.stringify(page).includes(privateReason));
  }
  await assert.rejects(invite(f));
});

test("MGT-190-AC3 a tenant link scoped to a different live lease remains usable", async () => {
  const f = await fixture(false), other = await fixture(false);
  await query("UPDATE lease_parties SET contact_id=$1 WHERE lease_id=$2", [f.contact, other.leaseId]);
  const issued = await invite({ ...other, contact: f.contact });
  assert.equal(offerOf(await f.read())?.invited, false);
  await cancelLease(manager, await f.input());
  assert.equal((await describeInviteForPage(issued.token)).view.state, "ready");
});

test("MGT-190-AC5 a joined invitee awaiting first consent sees the notice but cannot bind", async () => {
  const f = await fixture(false);
  await invite(f);
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  await query("UPDATE contacts SET user_id=$1 WHERE id=$2", [f.tenant.userId, f.contact]);
  const accepted = await query(`UPDATE invitations SET status='accepted',accepted_by=$1,accepted_at=now()
    WHERE signing_version_id=$2 AND contact_id=$3 AND status='pending' RETURNING id`, [f.tenant.userId, versionId, f.contact]);
  assert.equal(accepted.rowCount, 1);
  assert.equal((await flow.signerView(f.tenant, caseId, versionId)).status, "pending_consent");
  await cancelLease(admin, await f.input());
  const notice = await flow.signerLeaseVersion(f.tenant, f.leaseId);
  assert.deepEqual(notice, { caseId, versionId, cancelledCompany: (await f.read()).companyName });
  await assert.rejects(flow.step(f.tenant, { type: "consent", caseId, versionId }));
  assert.equal((await query("SELECT status FROM invitations WHERE id=$1", [accepted.rows[0].id])).rows[0].status, "accepted");
});

test("MGT-190-AC3 forced final-write failure rolls back void, lease, secrets and retention", async () => {
  const f = await fixture(false);
  const issued = await invite(f);
  const { versionId } = await flow.send(admin, await f.prepare());
  const input = await f.input();
  // Disposable clone. This constraint is added after the fixture and fails only at the lease write.
  await query(`ALTER TABLE leases ADD CONSTRAINT mgt190_fixture_failure CHECK (id <> '${f.leaseId}' OR status <> 'cancelled') NOT VALID`);
  try {
    await assert.rejects(cancelLease(admin, input));
    assert.equal(offerOf(await f.read())?.version, input.version);
    assert.equal((await describeInviteForPage(issued.token)).view.state, "ready");
    assert.equal((await query(`SELECT 1 FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id
      JOIN invitations i ON i.signing_version_id=v.id JOIN portal_invite_secrets s ON s.invitation_id=i.id
      WHERE v.id=$1 AND v.status='sent' AND c.retention_until='infinity' AND i.status='pending'`, [versionId])).rowCount, 1);
  } finally { await query("ALTER TABLE leases DROP CONSTRAINT mgt190_fixture_failure"); }
  await cancelLease(admin, input);
});

for (const block of ["fully signed", "legacy signed", "active", "paper", "draft invoice", "void invoice", "payment", "deposit payment",
  "MGT-110 receipt", "ledger deposit", "sample", "renewal", "successor", "renewal requested"]) {
  test("MGT-190-AC1/6/7 hides and rejects " + block, async () => {
    const f = await fixture();
    const input = await f.input();
    const args = [ORG_ID, f.property, f.leaseId];
    switch (block) {
      case "fully signed":
        await query("UPDATE leases SET esign_status='fully_signed',signed_at=now() WHERE id=$1", [f.leaseId]);
        break;
      case "legacy signed":
        await query(`INSERT INTO lease_signatures(org_id,lease_id,signer_role,contact_id,status,signed_at,document_sha256)
          VALUES($1,$2,'tenant',$3,'signed',now(),repeat('a',64))`, [ORG_ID, f.leaseId, f.contact]);
        break;
      case "active":
        await query("UPDATE leases SET status='active' WHERE id=$1", [f.leaseId]);
        break;
      case "paper": {
        const stage = await stagePaperFile3(admin, { leaseId: f.leaseId, requestId: randomUUID(), fileName: "contract.pdf", bytes: pdf });
        assert.ok(stage.ok);
        const today = (await query("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS day")).rows[0].day;
        assert.ok((await recordPaperContract3(admin, { leaseId: f.leaseId, requestId: randomUUID(), signedOn: today, stagedIds: [stage.stagedId] })).ok);
        break;
      }
      case "draft invoice": case "void invoice":
        await query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,void_reason)
          VALUES($1,$2,$3,$4,'TWD',current_date,current_date,current_date+10,$5,$6)`, [...args, randomUUID(), block.split(" ")[0], block === "void invoice" ? "Fixture" : null]);
        break;
      case "payment": case "deposit payment":
        await query(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source,status,confirmed_by,confirmed_at,is_deposit)
          VALUES($1,$2,$3,'TWD',100,current_date,'cash','manager_entry','confirmed',$4,now(),$5)`, [...args, admin.userId, block !== "payment"]);
        break;
      case "ledger deposit":
        await query(`INSERT INTO ledger_transactions(org_id,property_id,lease_id,currency,kind,effective_date)
          VALUES($1,$2,$3,'TWD','deposit_received',current_date)`, args);
        break;
      case "MGT-110 receipt":
        assert.equal((await receiptAction(admin, async () => ({ action: "record", form: { leaseId: f.leaseId,
          requestId: randomUUID(), receivedOn: "2026-01-01", method: "cash", amountMinor: "100" } }))).status, "saved");
        break;
      case "sample":
        await query("INSERT INTO sample_marks(org_id,entity_table,entity_id) VALUES($1,'leases',$2)", [ORG_ID, f.leaseId]);
        break;
      case "renewal requested":
        await query("UPDATE leases SET renewal_status='offered' WHERE id=$1", [f.leaseId]);
        break;
      default: {
        const other = await fixture();
        await query("UPDATE leases SET previous_lease_id=$1 WHERE id=$2",
          block === "renewal" ? [other.leaseId, f.leaseId] : [f.leaseId, other.leaseId]);
      }
    }
    const before = await f.read();
    assert.deepEqual(before.cancel, ["payment", "deposit payment", "MGT-110 receipt", "ledger deposit"].includes(block)
      ? { blocked: "money" } : undefined);
    await assert.rejects(cancelLease(admin, input), stale);
    assert.deepEqual(await f.read(), before);
  });
}

test("MGT-190-AC1/6 a receipt voided as a mistake no longer blocks, a corrected one still does", async () => {
  const f = await fixture();
  const base = () => ({ leaseId: f.leaseId, requestId: randomUUID() });
  const kept = { receivedOn: "2026-01-01", method: "cash" as const };
  const saved = await receiptAction(admin, async () => ({ action: "record", form: { ...base(), ...kept, amountMinor: "100" } }));
  assert.equal(saved.status, "saved");
  const receiptId = String(saved.receiptId);
  assert.equal((await receiptAction(admin, async () => ({ action: "correct", form: { ...base(), ...kept, amountMinor: "200", receiptId, expectedRevision: 1 } }))).status, "saved");
  assert.deepEqual((await f.read()).cancel, { blocked: "money" });
  assert.deepEqual((await f.read(manager)).cancel, { blocked: "money" });
  assert.equal((await receiptAction(admin, async () => ({ action: "void", form: { ...base(), receiptId, expectedRevision: 2, reason: "Wrong lease" } }))).status, "saved");
  await cancelLease(admin, await f.input());
  assert.equal((await f.read()).status, "cancelled");
});

test("MGT-190-AC1/8 only B-071 can close its successor, including through esign_status alone", async () => {
  const leaseId = await harness.fixture("Asia/Taipei");
  const staff = { ...harness.session(), email: "fixture@example.com" };
  await harness.record(leaseId);
  const inputs = await harness.inputs(leaseId);
  const first = await harness.readRenewal(leaseId, inputs);
  const saved = await saveRenewalTerms(staff, () => ({ leaseId, inputs, fingerprint: first.fingerprint, requestId: randomUUID() }));
  assert.equal(saved.status, "saved");
  const current = await harness.readRenewal(leaseId);
  const opened = await openRenewalCreate(staff, () => ({
    leaseId, termsRevision: Number(current.termsRevision), fingerprint: current.fingerprint,
  }));
  const prefill = await readRenewalPrefill(staff, () => opened);
  const form = new FormData();
  for (const [key, value] of Object.entries({ ...prefill.inputs, renewalHandoffId: opened.handoffId,
    idempotencyKey: opened.handoffId, roomId: prefill.targetId, tenantMode: prefill.tenantContactId })) form.set(key, value);
  const next = await createRenewalLeaseFromForm(staff, () => form);
  const page = await readMgt180Lease(staff, next.leaseId);
  assert.equal(page.state, "ready");
  assert.equal(page.lease.cancel, undefined);
  await assert.rejects(cancelLease(staff, { leaseId: next.leaseId, version: "a".repeat(64),
    idempotencyKey: randomUUID(), reason: privateReason }), stale);
  const addCase = () => query(`INSERT INTO esign_cases(org_id,lease_id,created_by,retention_until)
    VALUES($1,$2,$3,'infinity')`, [ORG_ID, next.leaseId, staff.userId]);
  await addCase();
  await query("UPDATE leases SET esign_status='voided' WHERE id=$1", [next.leaseId]);
  await query("UPDATE leases SET esign_status='voided' WHERE id=$1", [next.leaseId]);
  await addCase();
  const result = await query(`SELECT c.id FROM esign_cases c JOIN leases l ON l.id=c.lease_id
    JOIN audit_log a ON a.org_id=l.org_id AND a.table_name='leases' AND a.row_id=l.id::text
    WHERE l.id=$1 AND l.status='cancelled' AND a.new_row->>'status'='cancelled'
      AND a.old_row->>'status'<>'cancelled'
      AND c.retention_until=((a.occurred_at AT TIME ZONE 'UTC') + interval '5 years') AT TIME ZONE 'UTC'`, [next.leaseId]);
  assert.equal(result.rowCount, 2);
});

test("MGT-190-AC1 tenant, owner, other company, accountant and maintenance cannot cancel", async () => {
  const f = await fixture(), input = await f.input();
  for (const party of [f.tenant, await addOwner(f, true), await actor("accountant"), await actor("maintenance")]) {
    await assert.rejects(cancelLease(party, input), { key: "errors.forbidden" });
  }
  await assert.rejects(cancelLease(await actor("admin", ORG2_ID), input), { key: "errors.notFound" });
  assert.equal((await f.read()).status, "pending_signature");
});

// Tenant signs first. Hold the same physical lease lock, then queue both real
// transactions in order and wait for PostgreSQL to confirm each waiter.
async function signCommand(session: Session, caseId: string, versionId: string) {
  const version = { caseId, versionId };
  await flow.step(session, { ...version, type: "consent" });
  await flow.step(session, { ...version, type: "email" });
  await flow.step(session, { ...version, type: "confirm", response: challenge });
  const { digest } = await new EsignFlow({ enabled: () => true }).pdf(session, caseId, versionId, false, 1);
  await flow.step(session, { ...version, type: "review" });
  return () => flow.step(session, { ...version, type: "sign", digest, ip: "127.0.0.1", userAgent: "fixture",
    strokes: [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]] });
}

async function race(leaseId: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  return withClient(async blocker => {
    await blocker.query("BEGIN");
    const { pid } = (await blocker.query("SELECT pg_backend_pid() AS pid FROM leases WHERE id=$1 FOR UPDATE", [leaseId])).rows[0];
    const waitFor = async (blocking: number) => {
      for (let i = 0; i < 250; i++) {
        const row = (await harness.db.query(`SELECT pid FROM pg_stat_activity
          WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1`, [blocking])).rows[0];
        if (row) return row.pid as number;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail("lease writer did not reach its lock");
    };
    const results: Promise<PromiseSettledResult<unknown>[]>[] = [];
    try {
      results.push(Promise.allSettled([first()]));
      const firstPid = await waitFor(pid);
      results.push(Promise.allSettled([second()]));
      await waitFor(firstPid);
    } finally {
      await blocker.query("ROLLBACK");
      await Promise.all(results);
    }
    return (await Promise.all(results)).flat();
  });
}

for (const first of ["signature", "cancellation"]) test("MGT-190-AC7 last signature race won by " + first, async () => {
  const f = await fixture();
  const owner = await addOwner(f, true);
  const { caseId, versionId } = await flow.send(admin, { ...await f.prepare(), pair: "owner_tenant" });
  const prior = await f.input();
  await (await signCommand(f.tenant, caseId, versionId))();
  await assert.rejects(cancelLease(admin, prior), stale);
  const sign = await signCommand(owner, caseId, versionId);
  const input = await f.input(), cancel = () => cancelLease(admin, input);
  const [winner, loser] = first === "signature" ? await race(f.leaseId, sign, cancel) : await race(f.leaseId, cancel, sign);
  if (winner.status === "rejected") throw winner.reason;
  assert.equal(loser.status, "rejected");
  const saved = await f.read(), view = await flow.signerView(owner, caseId, versionId);
  if (first === "signature") {
    assert.equal(loser.reason.key, stale.key);
    assert.equal(saved.status, "active");
    assert.equal(saved.cancellation, undefined);
    assert.equal(view.versionStatus, "completed");
  } else {
    assert.equal(saved.status, "cancelled");
    assert.equal(view.versionStatus, "voided");
    assert.ok(view.cancelled);
    assert.equal((await query("SELECT 1 FROM invoices WHERE lease_id=$1", [f.leaseId])).rowCount, 0);
  }
  assert.ok(!JSON.stringify(view).includes(privateReason));
});

test("MGT-190-AC1 a custom role losing leases.edit loses the action", async () => {
  const f = await fixture(), input = await f.input(manager);
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}' WHERE id=$1`, [ORG_ID]);
  const memberId = (await query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, manager.userId])).rows[0].id;
  const { roleId } = await governCustomRole(admin, { operation: "create", grants: ["props.view", "stmt.view"], requestId: randomUUID() });
  await governCustomRole(admin, { operation: "assign", memberId, roleId: roleId!, requestId: randomUUID() });
  const viewer = { ...manager, sessionId: await withClient(c => insertTestAuthSession(c, manager.userId)) };
  assert.equal((await f.read(viewer)).cancel, undefined);
  await assert.rejects(cancelLease(viewer, input), { key: "errors.forbidden" });
});
