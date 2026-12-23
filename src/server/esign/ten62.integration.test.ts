// TEN-62-AC2. Synthetic leases in a disposable clone, local PDF and captured verification codes only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { ID_NOTICE_PATH } from "../../lib/id-notice";
import { requiredSlots, SAMPLE_JPEG_BASE64 } from "../../lib/idv";
import { embedIdWatermarkMark } from "../../lib/jpeg-size";
import { buildStoredConsent } from "../consent";
import { query, withClient } from "../db";
import { createIdNoticeAcceptance } from "../id-crypto";
import { acknowledgeIdUpload, finalizeTenantId, loadFirmNoticeContact, reviewIdCheck, storeIdPhoto } from "../id-docs";
import { ORG_ID } from "../ids";
import { insertTestAuthSession } from "../test-auth-session";
import { cloneTestDatabase } from "../test-database-clone";
import { disposableDbUrl } from "../test-disposable-db";
import type { Session } from "../types";
import { EsignFlow } from "./flow";
import { testMailCatalog } from "./mail-v3-fixture";
import { signerLeaseUI3, signerTasksUI3 } from "./signer-ui";
import { EsignFlowV3 } from "./v3";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let code = "", sends = 0;
const flow = new EsignFlowV3({
  enabled: () => true, secret: randomUUID(), catalog: { code: testMailCatalog.code, signing: null },
  font: () => readFile(new URL("../../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)),
  mail: async message => {
    sends++;
    code = /TEST (\d{6})/.exec(message.text ?? "")![1];
    return { ok: true, provider: "cloudflare", messageId: randomUUID() };
  },
});
const content = new EsignFlow({ enabled: () => true });
const reads = { flow, enabled: () => true, available: async () => true, brand: async () => true };
const missing = { key: "errors.idDocRequired" };

test.before(async () => {
  clone = await cloneTestDatabase();
  process.env.ESIGN_V3_MAIL_ENABLED = "true";
  await query(`UPDATE organizations SET feature_flags=feature_flags ||
    '{"esign":true,"brand_v2":true,"brand_v3":true,"id_sign_gate_v2":true}'::jsonb WHERE id=$1`, [ORG_ID]);
});
test.after(async () => { await clone?.cleanup(); });

async function policy(enabled: boolean, required: boolean) {
  await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text))
    WHERE key='id_sign_gate_v2'`, [enabled, ORG_ID]);
  await query(`UPDATE organizations SET settings=coalesce(settings,'{}') ||
    jsonb_build_object('collect_id',true,'require_id_before_sign',$2::boolean) WHERE id=$1`, [ORG_ID, required]);
}

async function fixture(pair: "company_tenant" | "owner_tenant", withCo = false) {
  const property = randomUUID(), unit = randomUUID(), leaseId = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')", [unit, ORG_ID, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$4,'pending_signature',current_date,current_date+365,'TWD',0,0)`, [leaseId, ORG_ID, property, unit]);
  async function party(role: "company" | "owner" | "primary" | "co_tenant") {
    const userId = randomUUID(), contactId = randomUUID(), email = userId + "@example.invalid";
    await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud)
      VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`, [userId, email]);
    await query("INSERT INTO profiles(id,display_name) VALUES($1,'Fixture') ON CONFLICT(id) DO NOTHING", [userId]);
    if (role === "company") {
      await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [ORG_ID, userId]);
    } else {
      await query(`INSERT INTO contacts(id,org_id,user_id,email,is_owner,is_tenant,display_name) VALUES($1,$2,$3,$4,$5,$6,'Fixture')`,
        [contactId, ORG_ID, userId, email, role === "owner", role !== "owner"]);
      if (role === "owner") await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-1)", [ORG_ID, property, contactId]);
      else await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, leaseId, contactId, role]);
    }
    const session: Session = { userId, sessionId: await withClient(c => insertTestAuthSession(c, userId)), orgId: ORG_ID,
      liveOrgId: ORG_ID, environment: "live", email, name: "Fixture", locale: "zh-TW", calendar: "gregorian", leaseId,
      kind: role === "company" ? "staff" : role === "owner" ? "owner" : "tenant", role: role === "company" ? "admin" : null,
      consent: buildStoredConsent("reconsent") };
    return { session, contactId };
  }
  const admin = (await party("company")).session, { session: tenant, contactId } = await party("primary");
  const other = pair === "company_tenant" ? admin : (await party("owner")).session;
  const co = withCo ? (await party("co_tenant")).session : null;
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const sent = await flow.send(admin, { pair, leaseId, pdf: await pdf.save(), foreign: [] });
  const view = (s: Session) => flow.signerView(s, sent.caseId, sent.versionId);
  const digest = (await view(tenant)).digest;
  const sign = (s: Session) => flow.step(s, { ...sent, type: "sign", digest, ip: "127.0.0.1", userAgent: "fixture",
    strokes: [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]] });
  const prepare = async (s: Session) => {
    await flow.step(s, { ...sent, type: "consent" });
    await flow.step(s, { ...sent, type: "email" });
    await flow.step(s, { ...sent, type: "confirm", response: code });
    await content.pdf(s, sent.caseId, sent.versionId, false, 1);
    await flow.step(s, { ...sent, type: "review" });
  };
  const upload = async (docType: "passport" | "arc_resident_cert") => {
    const firm = await loadFirmNoticeContact(tenant);
    const notice = await createIdNoticeAcceptance({ userId: tenant.userId, orgId: ORG_ID, leaseId, contactId },
      { firmName: firm.name, firmContact: firm.contact, fullNoticeUrl: ID_NOTICE_PATH });
    await acknowledgeIdUpload(tenant, { consent: true, leaseId, noticeSha: notice.noticeSha });
    const bytes = embedIdWatermarkMark(Buffer.from(SAMPLE_JPEG_BASE64, "base64"))!;
    for (const slot of requiredSlots(docType)) await storeIdPhoto(tenant, { leaseId, slot, bytes, mime: "image/jpeg" });
    await finalizeTenantId(tenant, { ...notice, leaseId, docType, consent: true, number: docType === "passport" ? "SAMPLE" : "ZZ00000000" });
  };
  const signatures = async () => (await query("SELECT 1 FROM esign_signature_images WHERE version_id=$1", [sent.versionId])).rowCount;
  return { admin, tenant, other, co, sent, view, prepare, sign, upload, signatures };
}

for (const pair of ["company_tenant", "owner_tenant"] as const) {
  test(`TEN-62-AC2 ${pair}: primary blocked before consent, co-tenant signs, upload unlocks activation`, async () => {
    const modern = pair === "owner_tenant";
    await policy(modern, modern); // OFF: legacy hard gate even with the sub-switch off.
    const f = await fixture(pair, true);
    const before = sends;
    await assert.rejects(flow.step(f.tenant, { ...f.sent, type: "consent" }), missing);
    assert.equal((await f.view(f.tenant)).status, "pending_consent");
    assert.equal((await f.view(f.tenant)).needsIdPhotos, true);
    assert.equal(sends, before);
    await f.prepare(f.co!);
    await f.sign(f.co!);
    await f.prepare(f.other);
    await f.upload(modern ? "passport" : "arc_resident_cert");
    assert.ok(!(await f.view(f.tenant)).needsIdPhotos);
    await f.prepare(f.tenant);
    await f.sign(f.tenant);
    assert.equal((await f.sign(f.other)).completion, "complete");
    assert.equal(await f.signatures(), 3);
    assert.equal((await query("SELECT status FROM leases WHERE id=$1", [f.sent.leaseId])).rows[0].status, "active");
  });
}

test("TEN-62: every persisted step rechecks a changed requirement and sends no code on refusal", async () => {
  await policy(true, false);
  const f = await fixture("company_tenant");
  const step = (type: "consent" | "email" | "review") => flow.step(f.tenant, { ...f.sent, type });
  await step("consent");
  const before = sends;
  await policy(true, true);
  await assert.rejects(step("email"), missing);
  assert.equal(sends, before);
  await policy(true, false);
  await step("email");
  const confirm = () => flow.step(f.tenant, { ...f.sent, type: "confirm", response: code });
  await policy(true, true);
  await assert.rejects(confirm(), missing);
  await policy(true, false);
  await confirm();
  await content.pdf(f.tenant, f.sent.caseId, f.sent.versionId, false, 1);
  await policy(true, true);
  await assert.rejects(step("review"), missing);
  await policy(true, false);
  await step("review");
  await policy(true, true);
  await assert.rejects(f.sign(f.tenant), missing);
  assert.equal(await f.signatures(), 0);
});

test("TEN-62: earlier signature survives missing and returned photos, upload then retry the final signature", async () => {
  await policy(true, false);
  const f = await fixture("company_tenant");
  await f.prepare(f.tenant);
  await f.sign(f.tenant); // Reproduce an existing partial signing without photos.
  await policy(true, true);
  await f.prepare(f.other);
  const blocked = async () => {
    const primary = await signerLeaseUI3(f.tenant, f.sent.leaseId, reads);
    assert.equal(primary?.status, "completed");
    assert.equal(primary.needsIdPhotos, true);
    assert.equal((await signerTasksUI3(f.tenant, f.sent.leaseId, reads))[0]?.needsIdPhotos, true);
    assert.equal((await f.view(f.other)).waitingForId, true);
    const summary = await flow.view(f.admin, f.sent.leaseId);
    assert.ok(summary.mode === "online" && summary.waitingForId);
    await assert.rejects(f.sign(f.other), missing);
    assert.equal(await f.signatures(), 1);
  };
  await blocked();
  await f.upload("passport");
  assert.equal(await signerLeaseUI3(f.tenant, f.sent.leaseId, reads), null);
  const document = (await query("SELECT id FROM identity_documents WHERE org_id=$1 AND lease_id=$2", [ORG_ID, f.sent.leaseId])).rows[0];
  await reviewIdCheck(f.admin, document.id, "returned", "Fixture");
  await blocked();
  await f.upload("passport");
  assert.equal((await f.sign(f.other)).completion, "complete");
  assert.equal(await f.signatures(), 2);
});

test("TEN-62: a missing card back after signing blocks the last co-tenant until the record is returned and replaced", async () => {
  await policy(true, true);
  const f = await fixture("owner_tenant", true);
  await f.upload("arc_resident_cert");
  for (const signer of [f.other, f.tenant]) {
    await f.prepare(signer);
    await f.sign(signer);
  }
  await f.prepare(f.co!);
  const removed = await query(`DELETE FROM identity_document_photos p USING identity_documents d
    WHERE p.document_id=d.id AND d.org_id=$1 AND d.lease_id=$2 AND p.slot='back' RETURNING d.id`, [ORG_ID, f.sent.leaseId]);
  assert.equal((await f.view(f.tenant)).needsIdPhotos, true);
  assert.equal((await f.view(f.co!)).waitingForId, true);
  await assert.rejects(f.sign(f.co!), missing);
  assert.equal(await f.signatures(), 2);
  await reviewIdCheck(f.admin, removed.rows[0].id, "returned", "Fixture");
  await f.upload("arc_resident_cert");
  assert.equal((await f.sign(f.co!)).completion, "complete");
});

test("TEN-62: collection without a signing requirement allows activation without photos", async () => {
  await policy(true, false);
  const f = await fixture("owner_tenant");
  await f.prepare(f.other);
  await f.sign(f.other);
  await f.prepare(f.tenant);
  assert.equal((await f.sign(f.tenant)).completion, "complete");
});

test("photos switched off (gate on, both company settings off): nobody is asked for one and signing completes", async () => {
  await policy(true, false);
  await query("UPDATE organizations SET settings=settings||'{\"collect_id\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  const f = await fixture("owner_tenant");
  await f.prepare(f.other);
  await f.sign(f.other);
  const asked = await f.view(f.tenant);
  assert.equal(asked.needsIdPhotos ?? false, false);
  assert.equal(asked.waitingForId ?? false, false);
  await f.prepare(f.tenant);
  assert.equal((await f.sign(f.tenant)).completion, "complete");
});

test("TEN-60-AC3: a tenant who has signed learns only which side is left; staff and owners aren't told", async () => {
  await policy(true, false);
  for (const [pair, side] of [["owner_tenant", "owner"], ["company_tenant", "company"]] as const) {
    const f = await fixture(pair, true);
    assert.equal((await f.view(f.tenant)).waitingFor, undefined, "nothing before they sign");
    await f.prepare(f.tenant); await f.sign(f.tenant);
    assert.equal((await f.view(f.tenant)).waitingFor, "others", "another tenant and one other side");
    await f.prepare(f.co!); await f.sign(f.co!);
    assert.equal((await f.view(f.tenant)).waitingFor, side);
    assert.equal((await f.view(f.co!)).waitingFor, side);
    if (pair === "owner_tenant") assert.equal((await f.view(f.other)).waitingFor, undefined);
  }
  const f = await fixture("owner_tenant", true);
  await f.prepare(f.tenant); await f.sign(f.tenant); await f.prepare(f.other); await f.sign(f.other);
  assert.equal((await f.view(f.tenant)).waitingFor, "others", "only another tenant is left");
});
