import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { describeInviteForPage } from "./auth";
import { leaseInviteCardsV3 } from "./invite-card";
import { signerVoidedUI3 } from "./esign/signer-ui";
import { PDFDocument } from "pdf-lib";
import { governCustomRole } from "./b017-custom-role-governance";
import { tenantLeaseView } from "./b090-tenant-lease-repair";
import { buildStoredConsent } from "./consent";
import { query, svc, tx, withClient } from "./db";
import { updateLease } from "./domain";
import { EsignFlow } from "./esign/flow";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { EsignRepo } from "./esign/repo";
import { sendSigning3 } from "./esign/send3";
import { EsignFlowV3 } from "./esign/v3";
import { ORG_ID, ORG2_ID } from "./ids";
import { renewalHarness } from "./b071-renewal-fixtures";
import { leaseTermsFactsOn, voidEditOffer } from "./lease-terms";
import { readMgt180Lease } from "./mgt180-lease-page";
import { recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { issuePortalInvite, portalInviteOrigin } from "./portal-invite";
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

async function actor(role: Session["role"], orgId: string = ORG_ID, signedIn = true): Promise<Session> {
  const userId = randomUUID();
  const email = userId + "@example.com";
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud)
    VALUES($1,$2,'{}',now(),CASE WHEN $3 THEN now() END,'authenticated','authenticated')`, [userId, email, signedIn]);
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
  const tenant = await actor(null, ORG_ID, joined); // someone who never joined has a login nobody has used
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
  const edit = async () => {
    const editor = (await read()).editor;
    assert.ok(editor?.open && editor.offer);
    return { leaseId, updatedAt: editor.version, rentMajor: 15000, depositMonths: 1.5, depositReason: "",
      voidAndSave: { signing: editor.offer.signing, reason: privateReason, idempotencyKey: randomUUID() } };
  };
  const prepare = async () => ({ leaseId, pair: "company_tenant" as const, foreign: [], pdf,
    preparedTerms: (await flow.sendForm(admin, leaseId)).preparedTerms });
  return { leaseId, property, tenant, contact, read, edit, prepare };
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

async function waitFor(blocking: number) {
  for (let i = 0; i < 250; i++) {
    const row = (await harness.db.query(`SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1`, [blocking])).rows[0];
    if (row) return row.pid as number;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("lease writer did not reach its lock");
}

async function race(leaseId: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  return withClient(async blocker => {
    await blocker.query("BEGIN");
    const { pid } = (await blocker.query("SELECT pg_backend_pid() AS pid FROM leases WHERE id=$1 FOR UPDATE", [leaseId])).rows[0];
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

async function invite(f: Fixture) {
  const issued = await issuePortalInvite(admin, { kind: "tenant", contactId: f.contact, leaseId: f.leaseId, pageId: f.leaseId }, "https://example.com");
  assert.equal(issued.activated, false);
  return issued;
}

test("MGT-188-AC2/7 nobody signed, invalid input and unauthorized callers leave the signing untouched, exact retries succeed once", async () => {
  const f = await fixture();
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  const before = await f.read(), input = await f.edit(), calls = mailCalls;
  assert.equal(before.editor?.offer?.invited, false);
  assert.equal((await f.read(manager)).editor?.offer, undefined);
  await assert.rejects(updateLease(manager, input), { key: "errors.leaseSigningOpenAskAdmin" });
  await assert.rejects(updateLease(f.tenant, input), { key: "errors.forbidden" });
  await assert.rejects(updateLease(await actor("admin", ORG2_ID), input), { key: "errors.notFound" });
  for (const bad of [{ rentMajor: 12000, depositMonths: 2 }, { rentMajor: -1 }, { rentMajor: 1.5 }, { depositMonths: 2.1 }, { depositMonths: 3 },
    { voidAndSave: { ...input.voidAndSave, reason: "  " } }, { voidAndSave: { ...input.voidAndSave, reason: "x".repeat(2001) } },
    { voidAndSave: { ...input.voidAndSave, signing: "0".repeat(64) } }]) {
    await assert.rejects(updateLease(admin, { ...input, ...bad }));
  }
  assert.deepEqual(await f.read(), before);
  const result = await updateLease(admin, input);
  const saved = await f.read();
  assert.deepEqual([saved.rentMinor, saved.depositMinor, saved.editor?.open], ["1500000", "2250000", false]);
  assert.deepEqual(await updateLease(admin, input), result);
  await assert.rejects(updateLease(admin, { ...input, rentMajor: 20000 }), stale);
  await assert.rejects(updateLease(admin, { ...input, voidAndSave: { ...input.voidAndSave, reason: "Different" } }), stale);
  assert.deepEqual(await f.read(), saved);
  assert.equal(mailCalls, calls);
  const evidence = (await query("SELECT status,voided_by,void_reason,state FROM esign_versions WHERE id=$1", [versionId])).rows[0];
  assert.equal(evidence.status, "voided");
  assert.equal(evidence.voided_by, admin.userId);
  assert.equal((await query(`SELECT 1 FROM audit_log WHERE org_id=$1 AND table_name='leases' AND row_id=$2
    AND actor_user_id=$3 AND reason=$4 AND occurred_at IS NOT NULL AND request_id LIKE 'mgt188:%'
    AND changed_cols @> ARRAY['rent_amount_minor','deposit_amount_minor']
    AND old_row->>'rent_amount_minor'='1200000' AND new_row->>'rent_amount_minor'='1500000'`,
    [ORG_ID, f.leaseId, admin.userId, privateReason])).rowCount, 1);
  const view = await flow.signerView(f.tenant, caseId, versionId);
  assert.equal(view.versionStatus, "voided");
  assert.ok(!JSON.stringify([saved, evidence, view, await tenantLeaseView(f.tenant, f.leaseId)]).includes(privateReason));
});

async function forceLeaseWriteFailure(f: Fixture, input: Awaited<ReturnType<Fixture["edit"]>>) {
  // Disposable DB. This check can fail only at the lease write following voidUnsigned.
  await query(`ALTER TABLE leases ADD CONSTRAINT mgt188_fixture_failure
    CHECK (id <> '${f.leaseId}' OR rent_amount_minor <> 1500000) NOT VALID`);
  try {
    await assert.rejects(updateLease(admin, input), { cause: { code: "23514", constraint: "mgt188_fixture_failure" } });
  } finally { await query("ALTER TABLE leases DROP CONSTRAINT mgt188_fixture_failure"); }
}

test("MGT-188-AC2/4 rollback after the void restores the invitation and its secret, one resend creates a new copyable link", async () => {
  const f = await fixture(false);
  const old = await invite(f);
  const { versionId } = await flow.send(admin, await f.prepare());
  const input = await f.edit(), before = await f.read();
  assert.equal(before.editor?.offer?.invited, true);
  await forceLeaseWriteFailure(f, input);
  assert.deepEqual(await f.read(), before);
  assert.equal((await describeInviteForPage(old.token)).view.state, "ready");
  assert.equal((await query(`SELECT 1 FROM esign_versions v JOIN invitations i ON i.signing_version_id=v.id
    JOIN portal_invite_secrets s ON s.invitation_id=i.id
    WHERE v.id=$1 AND v.status='sent' AND i.status='pending'`, [versionId])).rowCount, 1);
  await updateLease(admin, input);
  assert.equal((await describeInviteForPage(old.token)).view.state, "revoked");
  assert.equal((await leaseInviteCardsV3(admin, f.leaseId))?.[0].data.state, "none");
  // A wizard may already have provisioned a login. It still has no activation evidence.
  await query("UPDATE contacts SET user_id=$1 WHERE id=$2", [f.tenant.userId, f.contact]);
  assert.equal((await flow.sendForm(admin, f.leaseId)).tenants[0].joined, false);
  const sent = await sendSigning3(admin, await f.prepare(), "https://example.com", { flow });
  const card = (await leaseInviteCardsV3(admin, f.leaseId))?.[0].data;
  assert.ok(card?.state === "pending");
  const fresh = await invite(f);
  assert.ok(fresh.token !== old.token);
  assert.equal((await describeInviteForPage(fresh.token)).view.state, "ready");
  assert.equal((await query("SELECT 1 FROM invitations WHERE id=$1 AND signing_version_id=$2 AND status='pending'",
    [card.inviteId, sent.versionId])).rowCount, 1);
  await updateLease(admin, input);
  assert.equal((await f.read()).editor?.open, true, "replay cannot void the replacement");
});

test("MGT-188-AC4 signing mail after void uses the fresh invitation for an unused wizard login", async () => {
  const f = await fixture(false);
  const old = await invite(f);
  await flow.send(admin, await f.prepare());
  await updateLease(admin, await f.edit());
  await query("UPDATE contacts SET user_id=$1 WHERE id=$2", [f.tenant.userId, f.contact]);
  assert.equal((await flow.sendForm(admin, f.leaseId)).tenants[0].joined, false);
  const captured: { to: string; text: string }[] = [];
  const mailFlow = new EsignFlowV3({ enabled: () => true, catalog: testMailCatalog, mail: async message => {
    captured.push({ to: message.to, text: message.text ?? "" });
    return { ok: true, provider: "cloudflare", messageId: randomUUID() };
  } });
  // Exercise the real HTTPS admission check. Dispatch is exclusively the capture above.
  const previous = process.env.CONDOLA_ENV;
  process.env.CONDOLA_ENV = "staging";
  try {
    const origin = portalInviteOrigin("");
    assert.equal(new URL(origin).protocol, "https:");
    const sent = await sendSigning3(admin, await f.prepare(), "https://example.com", { flow: mailFlow });
    const fresh = await invite(f);
    assert.ok(fresh.token !== old.token);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].to, f.tenant.email);
    assert.ok(captured[0].text.endsWith(origin + "/accept/" + encodeURIComponent(fresh.token)));
    assert.equal((await query("SELECT 1 FROM invitations WHERE contact_id=$1 AND signing_version_id=$2 AND status='pending'",
      [f.contact, sent.versionId])).rowCount, 1);
  } finally {
    if (previous === undefined) delete process.env.CONDOLA_ENV;
    else process.env.CONDOLA_ENV = previous;
  }
});

test("MGT-188-AC4 an untied owner invitation on this property remains valid", async () => {
  const f = await fixture();
  await addOwner(f, false);
  const owner = (await query("SELECT owner_contact_id FROM property_owners WHERE property_id=$1", [f.property])).rows[0].owner_contact_id;
  const issued = await issuePortalInvite(admin, { kind: "owner", contactId: owner, pageId: owner }, "https://example.com");
  assert.equal(issued.activated, false);
  await flow.send(admin, await f.prepare());
  assert.equal((await f.read()).editor?.offer?.invited, false);
  await updateLease(admin, await f.edit());
  assert.equal((await describeInviteForPage(issued.token)).view.state, "ready");
});

test("MGT-188-AC4/7 acceptance during editing invalidates the offer and preserves the joined user before first consent", async () => {
  const f = await fixture(false);
  await invite(f);
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  const old = await f.edit();
  await query("UPDATE contacts SET user_id=$1 WHERE id=$2", [f.tenant.userId, f.contact]);
  await query(`UPDATE invitations SET status='accepted',accepted_by=$1,accepted_at=now()
    WHERE signing_version_id=$2 AND status='pending'`, [f.tenant.userId, versionId]);
  await assert.rejects(updateLease(admin, old), stale);
  assert.equal((await f.read()).editor?.offer?.invited, false);
  await updateLease(admin, await f.edit());
  assert.equal((await query("SELECT status FROM invitations WHERE signing_version_id=$1", [versionId])).rows[0].status, "accepted");
  const next = await sendSigning3(admin, await f.prepare(), "https://example.com", { flow });
  assert.equal((await query("SELECT 1 FROM invitations WHERE signing_version_id=$1", [next.versionId])).rowCount, 0);
  assert.equal((await flow.signerView(f.tenant, next.caseId, next.versionId)).status, "pending_consent");
  const notice = await signerVoidedUI3(f.tenant, f.leaseId, { enabled: () => true, available: async () => true, brand: async () => true,
    link: async () => caseId + "/" + versionId, flow });
  assert.deepEqual(notice, { versionStatus: "voided", cancelled: false, company: (await f.read()).companyName });
});

async function checkCaptureLocked(leaseId: string) {
  await withClient(async client => {
    await client.query("BEGIN");
    try {
      await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),
        set_config('app.env','live',true)`, [admin.userId, ORG_ID]);
      await assert.rejects(client.query("SELECT app.b008_capture_first_period($1,true)", [leaseId]),
        { code: "23514", message: "Billing source is locked" });
    } finally { await client.query("ROLLBACK"); }
  });
}

for (const prorate of [true, false]) test("MGT-188-AC2/3/5/6/7 one of three signed, image retained, fresh file and three new signatures, prorate " + prorate, async () => {
  const f = await fixture(), owner = await addOwner(f, true);
  const co = { ...await actor(null), leaseId: f.leaseId };
  const contact = randomUUID();
  await query("INSERT INTO contacts(id,org_id,is_tenant,display_name,user_id,email) VALUES($1,$2,true,'Co',$3,$4)",
    [contact, ORG_ID, co.userId, co.email]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, f.leaseId, contact]);
  await query("UPDATE leases SET start_date='2030-06-16',end_date='2031-06-15' WHERE id=$1", [f.leaseId]);
  await updateLease(admin, { leaseId: f.leaseId, rentMajor: 12000, depositMonths: 2, depositReason: "",
    updatedAt: (await f.read()).editor!.version, firstPeriodProrate: prorate });
  const prepared = { ...await f.prepare(), pair: "owner_tenant" as const };
  const old = await flow.send(admin, prepared);
  const before = await f.edit();
  await (await signCommand(f.tenant, old.caseId, old.versionId))();
  await assert.rejects(updateLease(admin, before), stale);
  const evidence = async () => (await query(`SELECT count(*)::int AS parties,count(signed_at)::int AS signed,
    (SELECT count(*)::int FROM esign_signature_images WHERE version_id=$1) AS images
    FROM esign_signers WHERE version_id=$1`, [old.versionId])).rows[0];
  assert.deepEqual(await evidence(), { parties: 3, signed: 1, images: 1 });
  await checkCaptureLocked(f.leaseId);
  const input = await f.edit();
  await updateLease(admin, input);
  assert.deepEqual(await evidence(), { parties: 3, signed: 1, images: 1 });
  const corrected = await f.read();
  const basis = corrected.firstPeriodBasis as { monthlyRentMinor: number; prorateFirstPeriod: boolean };
  assert.deepEqual([basis.monthlyRentMinor, basis.prorateFirstPeriod], [1500000, prorate]);
  const view = await flow.view(admin, f.leaseId);
  assert.ok(view.mode === "online" && view.state === "voided" && view.resend?.leaseTerms === null);
  await assert.rejects(sendSigning3(admin, prepared, "https://example.com", { flow }));
  const doc = await PDFDocument.create();
  doc.addPage().drawText("Rent 15000, deposit 22500");
  const sent = await sendSigning3(admin, { ...await f.prepare(), pair: "owner_tenant", pdf: await doc.save() }, "https://example.com", { flow });
  const staleInput = await f.edit();
  for (const person of [f.tenant, co, owner]) {
    const notice = await signerVoidedUI3(person, f.leaseId, { enabled: () => true, available: async () => true, brand: async () => true,
      link: async () => old.caseId + "/" + old.versionId, flow });
    assert.deepEqual(notice, { versionStatus: "voided", cancelled: false, company: corrected.companyName });
    assert.equal((await query("SELECT 1 FROM invoices WHERE lease_id=$1", [f.leaseId])).rowCount, 0);
    await (await signCommand(person, sent.caseId, sent.versionId))();
  }
  const complete = await f.read();
  assert.equal(complete.status, "active");
  assert.equal(complete.editor, undefined);
  await assert.rejects(updateLease(admin, staleInput), stale);
  await checkCaptureLocked(f.leaseId);
  const lines = await query(`SELECT il.charge_type::text AS kind,il.amount_minor::text AS amount
    FROM invoices i JOIN invoice_lines il ON il.invoice_id=i.id
    WHERE i.org_id=$1 AND i.lease_id=$2 AND i.source='move_in' ORDER BY il.line_no`, [ORG_ID, f.leaseId]);
  assert.deepEqual(lines.rows, [{ kind: "rent", amount: prorate ? "750000" : "1500000" }, { kind: "deposit", amount: "2250000" }]);
});

// Like MGT-158-AC8, use the repository's instant deadline. Never rewrite immutable
// signing evidence or disable the DB expiry guard. Sign before waiting for expiry.
async function expiredPartial(f: Fixture) {
  const repo = new EsignRepo({ check: async () => false });
  const caseId = randomUUID(), versionId = randomUUID(), signBy = new Date(Date.now() + 5000).toISOString();
  await repo.createCase3(admin, { caseId, versionId, newCase: true, leaseId: f.leaseId, previousVersionId: null,
    body: "Expiry fixture", pdfBytes: pdf, signingPair: "company_tenant", signBy, pending: [], signers: [
      { id: admin.userId, role: "company", email: admin.email, identityMethods: ["email"], documentCheckRequired: false,
        represents: { orgId: ORG_ID, name: "Fixture" } },
      { id: f.tenant.userId, role: "tenant", email: f.tenant.email, identityMethods: ["email"], documentCheckRequired: false, contactId: f.contact },
    ] });
  await repo.apply(admin, caseId, { type: "send", versionId, at: new Date().toISOString(),
    termsVersion: "esign-explicit-v1", presumedConsentDeadline: signBy });
  await (await signCommand(f.tenant, caseId, versionId))();
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(signBy) - Date.now()) + 100));
  assert.equal((await query(`SELECT 1 FROM esign_versions v JOIN esign_signers s ON s.version_id=v.id
    WHERE v.id=$1 AND v.status='partially_signed' AND v.sign_by<=clock_timestamp() AND s.signed_at IS NOT NULL`,
    [versionId])).rowCount, 1);
  return versionId;
}

for (const captured of [false, true]) test("MGT-188-AC2/7 expired partial, 3.0 roles and timestamp edits, captured " + captured, async () => {
  const f = await fixture();
  const change = { leaseId: f.leaseId, rentMajor: 13000, depositMonths: 2, depositReason: "" };
  if (captured) await updateLease(admin, { ...change, rentMajor: 12000, updatedAt: (await f.read()).updatedAt, firstPeriodProrate: false });
  const expired = await expiredPartial(f);
  const before = await f.read(), input = await f.edit();
  assert.equal(before.firstPeriodBasis !== null, captured);
  assert.equal(before.savedProrate, captured ? false : null);
  const editor = (await f.read(manager)).editor;
  assert.ok(editor?.open && !editor.offer);
  await assert.rejects(updateLease(manager, input), { key: "errors.leaseSigningOpenAskAdmin" });
  await assert.rejects(updateLease(manager, { ...change, updatedAt: editor.version }), { key: "errors.leaseSigningOpenAskAdmin" });
  await assert.rejects(updateLease(admin, { ...change, updatedAt: input.updatedAt }), stale);
  assert.deepEqual(await f.read(), before);
  for (const [i, person] of [manager, admin].entries()) {
    const legacy = { ...change, rentMajor: 13000 + i, updatedAt: (await f.read()).updatedAt };
    if (captured) {
      await assert.rejects(updateLease(person, legacy), { key: "errors.leasePreviouslySigned" });
      assert.deepEqual(await f.read(), before);
    } else {
      await updateLease(person, legacy);
      assert.equal((await f.read()).rentMinor, String(legacy.rentMajor * 100));
    }
  }
  assert.equal((await query("SELECT status FROM esign_versions WHERE id=$1", [expired])).rows[0].status, "partially_signed");
  await updateLease(admin, await f.edit());
  assert.equal((await query("SELECT status FROM esign_versions WHERE id=$1", [expired])).rows[0].status, "voided");
  const saved = await f.read();
  assert.deepEqual([saved.rentMinor, saved.depositMinor, saved.editor?.open], ["1500000", "2250000", false]);
  await updateLease(manager, { ...change, updatedAt: saved.updatedAt });
  assert.equal((await f.read()).rentMinor, "1300000");
});

test("MGT-188-AC2 halted partial still needs a void and MGT-190 retains its unexpired rule", async () => {
  const f = await fixture();
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  await (await signCommand(f.tenant, caseId, versionId))();
  await flow.step(admin, { type: "object", caseId, versionId });
  const before = await f.read();
  assert.ok(before.cancel && "open" in before.cancel && before.cancel.open);
  assert.equal((await query(`SELECT 1 FROM esign_versions WHERE id=$1 AND status='partially_signed'
    AND state->>'halted'='objection'`, [versionId])).rowCount, 1);
  await updateLease(admin, await f.edit());
  assert.equal((await query("SELECT status FROM esign_versions WHERE id=$1", [versionId])).rows[0].status, "voided");
  assert.equal((await f.read()).rentMinor, "1500000");
});

test("MGT-188-AC2 a halted version with only an image still needs confirmation", async () => {
  const f = await fixture();
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  await signCommand(f.tenant, caseId, versionId); // stop after review, before the signer update
  const before = await f.edit();
  await svc(f.tenant.userId, c => c.query(`INSERT INTO esign_signature_images
    (version_id,signer_id,image_bytes,image_digest,document_digest,signed_at,ip_address,device_id,user_agent)
    SELECT id,$2,$3::bytea,encode(sha256($3::bytea),'hex'),content_digest,now(),'127.0.0.1','fixture','fixture'
    FROM esign_versions WHERE id=$1`, [versionId, f.tenant.userId, Buffer.from("fixture image")]));
  await assert.rejects(updateLease(admin, before), stale);
  await flow.step(admin, { type: "object", caseId, versionId });
  assert.equal((await query(`SELECT 1 FROM esign_versions v WHERE v.id=$1 AND v.state->>'halted'='objection'
    AND NOT EXISTS (SELECT 1 FROM esign_signers s WHERE s.version_id=v.id AND s.signed_at IS NOT NULL)`, [versionId])).rowCount, 1);
  const input = await f.edit();
  await updateLease(admin, input);
  assert.equal((await query(`SELECT 1 FROM esign_versions v JOIN esign_signature_images i ON i.version_id=v.id
    WHERE v.id=$1 AND v.status='voided'`, [versionId])).rowCount, 1);
  assert.equal((await f.read()).depositMinor, "2250000");
});

test("MGT-188-AC2/6/7 expired partial and replacement require one confirmation, then a new signing bills corrected terms", async () => {
  const f = await fixture();
  await updateLease(admin, { leaseId: f.leaseId, rentMajor: 12000, depositMonths: 2, depositReason: "",
    updatedAt: (await f.read()).updatedAt, firstPeriodProrate: false });
  const expired = await expiredPartial(f);
  const cancel = (await f.read()).cancel;
  assert.ok(cancel && "open" in cancel && !cancel.open, "MGT-190 excludes expired versions");
  const open = await sendSigning3(admin, await f.prepare(), "https://example.com", { flow });
  const input = await f.edit();
  const facts = await tx(admin.userId, c => leaseTermsFactsOn(c, ORG_ID, f.leaseId), { orgId: ORG_ID, environment: "live" });
  const onlyOpen = voidEditOffer(facts.preparedTerms, facts.versions.filter(v => v.id === open.versionId))!;
  await assert.rejects(updateLease(admin, { ...input, voidAndSave: { ...input.voidAndSave, signing: onlyOpen.signing } }), stale);
  const statuses = async () => (await query("SELECT status FROM esign_versions WHERE id=ANY($1::uuid[]) ORDER BY status::text",
    [[expired, open.versionId]])).rows.map(row => row.status);
  assert.deepEqual(await statuses(), ["partially_signed", "sent"]);
  const before = await f.read();
  await forceLeaseWriteFailure(f, input);
  assert.deepEqual(await statuses(), ["partially_signed", "sent"]);
  assert.deepEqual(await f.read(), before);
  await updateLease(admin, input);
  assert.deepEqual(await statuses(), ["voided", "voided"]);
  const corrected = await f.read();
  assert.deepEqual([corrected.rentMinor, corrected.depositMinor], ["1500000", "2250000"]);
  const doc = await PDFDocument.create();
  doc.addPage().drawText("Rent 15000, deposit 22500");
  const fresh = await sendSigning3(admin, { ...await f.prepare(), pdf: await doc.save() }, "https://example.com", { flow });
  await (await signCommand(f.tenant, fresh.caseId, fresh.versionId))();
  assert.equal((await query("SELECT 1 FROM invoices WHERE lease_id=$1", [f.leaseId])).rowCount, 0);
  await (await signCommand(admin, fresh.caseId, fresh.versionId))();
  assert.equal((await f.read()).status, "active");
  const bill = await query(`SELECT il.charge_type::text AS kind,il.amount_minor::text AS amount
    FROM invoices i JOIN invoice_lines il ON il.invoice_id=i.id
    WHERE i.org_id=$1 AND i.lease_id=$2 AND i.source='move_in' ORDER BY il.line_no`, [ORG_ID, f.leaseId]);
  assert.deepEqual(bill.rows, [{ kind: "rent", amount: "1500000" }, { kind: "deposit", amount: "2250000" }]);
});

for (const change of ["demoted", "suspended"]) test("MGT-188-AC7 admin " + change + " during the lease wait cannot void or edit", async () => {
  const f = await fixture(), writer = await actor("admin");
  const { versionId } = await flow.send(admin, await f.prepare());
  const before = await f.read(), input = await f.edit();
  assert.equal((await f.read(writer)).editor?.offer?.signing, input.voidAndSave.signing);
  await withClient(async holder => {
    await holder.query("BEGIN");
    const { pid } = (await holder.query("SELECT pg_backend_pid() AS pid FROM leases WHERE id=$1 FOR UPDATE", [f.leaseId])).rows[0];
    const result = Promise.allSettled([updateLease(writer, input)]);
    try {
      await waitFor(pid);
      await holder.query("SET LOCAL lock_timeout='2s'");
      const changed = await holder.query(change === "demoted"
        ? "UPDATE org_members SET (role) = ROW('manager') WHERE org_id=$1 AND user_id=$2 AND role='admin'"
        : "UPDATE org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2 AND status='active'", [ORG_ID, writer.userId]);
      assert.equal(changed.rowCount, 1);
      await holder.query("COMMIT");
    } catch (error) {
      await holder.query("ROLLBACK");
      await result;
      throw error;
    }
    const [saved] = await result;
    assert.equal(saved.status, "rejected");
    assert.ok(["errors.notFound", "errors.forbidden"].includes(saved.reason.key));
  });
  assert.deepEqual(await f.read(), before);
  assert.equal((await query("SELECT status FROM esign_versions WHERE id=$1", [versionId])).rows[0].status, "sent");
});

for (const first of ["signature", "correction"]) test("MGT-188-AC7 last signature vs correction, first " + first, async () => {
  const f = await fixture(), owner = await addOwner(f, true);
  const { caseId, versionId } = await flow.send(admin, { ...await f.prepare(), pair: "owner_tenant" });
  await (await signCommand(f.tenant, caseId, versionId))();
  const sign = await signCommand(owner, caseId, versionId);
  const input = await f.edit(), save = () => updateLease(admin, input);
  const [winner, loser] = first === "signature" ? await race(f.leaseId, sign, save) : await race(f.leaseId, save, sign);
  if (winner.status === "rejected") throw winner.reason;
  assert.equal(loser.status, "rejected");
  const saved = await f.read(), view = await flow.signerView(owner, caseId, versionId);
  if (first === "signature") {
    assert.equal(loser.reason.key, stale.key);
    assert.deepEqual([saved.status, saved.rentMinor, view.versionStatus], ["active", "1200000", "completed"]);
  } else {
    assert.deepEqual([saved.status, saved.rentMinor, view.versionStatus], ["pending_signature", "1500000", "voided"]);
    assert.equal((await query("SELECT 1 FROM invoices WHERE lease_id=$1", [f.leaseId])).rowCount, 0);
  }
  assert.ok(!JSON.stringify(view).includes(privateReason));
});

test("MGT-188-AC7 replacement with the same terms and a colleague's save both invalidate the open form", async () => {
  const f = await fixture();
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  const initial = await f.edit();
  await flow.step(admin, { type: "void", caseId, versionId, reason: "Fixture" });
  await flow.send(admin, await f.prepare());
  await assert.rejects(updateLease(admin, initial), stale);
  const current = await f.edit();
  await updateLease(await actor("admin"), { ...await f.edit(), rentMajor: 16000 });
  await assert.rejects(updateLease(admin, current), stale);
  assert.equal((await f.read()).rentMinor, "1600000");
});

for (const block of ["invoice", "legacy", "disposal", "paper"]) test("MGT-188-AC5 no offer and no direct correction with " + block, async () => {
  const f = await fixture();
  const { caseId, versionId } = await flow.send(admin, await f.prepare());
  const input = await f.edit();
  if (block === "invoice") {
    await query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status)
      VALUES($1,$2,$3,$4,'TWD',current_date,current_date,current_date+20,'open')`, [ORG_ID, f.property, f.leaseId, randomUUID()]);
  } else if (block === "legacy") {
    await query(`INSERT INTO lease_signatures(org_id,lease_id,signer_role,contact_id,status,signed_at,document_sha256)
      VALUES($1,$2,'tenant',$3,'signed',now(),repeat('a',64))`, [ORG_ID, f.leaseId, f.contact]);
    await checkCaptureLocked(f.leaseId);
  } else if (block === "disposal") {
    await query("INSERT INTO esign_disposals(case_id,org_id,lease_id,effective_retention,final_digests) VALUES ($1,$2,$3,now(),'{}')",
      [randomUUID(), ORG_ID, f.leaseId]);
    await checkCaptureLocked(f.leaseId);
  } else {
    await flow.step(admin, { type: "void", caseId, versionId, reason: "Paper" });
    const stage = await stagePaperFile3(admin, { leaseId: f.leaseId, requestId: randomUUID(), fileName: "contract.pdf", bytes: pdf });
    assert.ok(stage.ok);
    const today = (await query("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS day")).rows[0].day;
    assert.ok((await recordPaperContract3(admin, { leaseId: f.leaseId, requestId: randomUUID(), signedOn: today, stagedIds: [stage.stagedId] })).ok);
  }
  const locked = await f.read();
  assert.equal(locked.editor, undefined);
  await assert.rejects(updateLease(admin, input));
  assert.deepEqual(await f.read(), locked);
  assert.equal((await query("SELECT status FROM esign_versions WHERE id=$1", [versionId])).rows[0].status, block === "paper" ? "voided" : "sent");
});

test("MGT-188-AC2 custom lease editor with money access cannot void", async () => {
  const f = await fixture();
  await flow.send(admin, await f.prepare());
  const input = await f.edit();
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}' WHERE id=$1`, [ORG_ID]);
  const memberId = (await query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, manager.userId])).rows[0].id;
  const { roleId } = await governCustomRole(admin, { operation: "create", grants: ["props.view", "stmt.view", "leases.edit"], requestId: randomUUID() });
  await governCustomRole(admin, { operation: "assign", memberId, roleId: roleId!, requestId: randomUUID() });
  const viewer = { ...manager, sessionId: await withClient(c => insertTestAuthSession(c, manager.userId)) };
  const editor = (await f.read(viewer)).editor;
  assert.ok(editor?.open && !editor.offer);
  await assert.rejects(updateLease(viewer, input), { key: "errors.leaseSigningOpenAskAdmin" });
  assert.equal((await f.read()).editor?.offer?.signing, input.voidAndSave.signing);
});
