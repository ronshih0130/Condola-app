// MGT-198 / MGT-220 / MGT-158 / OWN-37 connection edge case.
// Given one available connection, when staff register or correct electricity, open an online send form,
// or an owner reads the signing or lease files, each request must finish with its usual answer.
// Keep authority, locks and money checks in the transaction. Read independent display settings outside it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { Client } from "pg";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { buildStoredConsent } from "./consent";
import { sqlStateForLog } from "./errors";
import { joinSigners } from "./esign/signing-party-fixture";
import { EsignFlowV3 } from "./esign/v3";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { monthBounds } from "./money";
import { addMonth } from "./owner-fee-rules";
import { recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";
import { confirmElectricityReview, reviewElectricity } from "./utility-correction";
import { currentUtilityPeriod, prepareUtilityRun, utilityRunDetail, voidUtilityRun, type UtilityRunInput } from "./utility-posting";

let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session;
const paper = process.env.PAPER_CONTRACT_V3_ENABLED;
const flow = new EsignFlowV3({ enabled: () => true, catalog: { code: null, signing: null }, mail: async () => assert.fail("unexpected mail") });
const month = addMonth(currentUtilityPeriod().start.slice(0, 7), -4);
const period = monthBounds(month);
const insert = async (sql: string, values: unknown[]) => (await h.db.query<{ id: string }>(sql + " RETURNING id::text", values)).rows[0].id;

test.before(async () => {
  h = await scheduleHarness(); // Disposable clone, seeded staff and real sessions.
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.test", name: "Synthetic", kind: "staff", role: "admin",
    orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") };
  process.env.PAPER_CONTRACT_V3_ENABLED = "true";
  await h.db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true,"paper_contract_v3":true,"id_sign_gate_v2":true,"billing_previews":true,"monthly_rent_posting":true}'::jsonb,
    settings=coalesce(settings,'{}') || '{"show_tenant_name":true,"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await h.db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key IN ('billing_previews','monthly_rent_posting','id_sign_gate_v2')`, [ORG_ID]);
  await h.db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await enableFullBillForTest(h.db, ORG_ID);
});
test.after(async () => {
  if (paper === undefined) delete process.env.PAPER_CONTRACT_V3_ENABLED; else process.env.PAPER_CONTRACT_V3_ENABLED = paper;
  await h?.cleanup();
});

/** Install only around the request. The fixture's client is already open and never counted. */
async function oneAtATime<T>(request: () => Promise<T>, limit = false) {
  const proto = Client.prototype as unknown as Record<"connect" | "end", (this: unknown, ...args: unknown[]) => unknown>;
  const { connect, end } = proto;
  const open = new Set<unknown>();
  let peak = 0;
  proto.connect = function (...args) {
    peak = Math.max(peak, open.size + 1);
    if (limit && open.size) throw new Error("No second connection available");
    open.add(this);
    return connect.apply(this, args);
  };
  // Given back when the request lets go of it; how long the socket then takes to close is not counted.
  proto.end = function (...args) { open.delete(this); return end.apply(this, args); };
  try {
    const result = await request();
    assert.equal(peak, 1, "peak simultaneous request connections");
    assert.equal(open.size, 0);
    return result;
  } finally { Object.assign(proto, { connect, end }); }
}

async function joinedUser() {
  const id = randomUUID(), email = id + "@example.test";
  await h.db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud)
    VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`, [id, email]);
  await h.db.query("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT(id) DO NOTHING", [id]);
  return { id, email };
}

/** A lease to be signed online starts today: one that began earlier is signed on paper only (MGT-185a). */
async function home(signing = false) {
  const property = await insert(`INSERT INTO properties(org_id,name,country_code,currency,timezone,jurisdiction_id)
    SELECT $1,$2,'TW','TWD','Asia/Taipei',id FROM jurisdictions WHERE code='TW'`, [ORG_ID, "Synthetic " + randomUUID()]);
  await h.db.query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [ORG_ID, property, USERS.admin]);
  await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const unitId = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method,rate_per_kwh) VALUES($1,$2,'1F','whole_unit','by_reading',5)", [ORG_ID, property]);
  const leaseId = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,status,esign_status)
    VALUES($1,$2,$3,$3,coalesce($4::date,(now() AT TIME ZONE 'Asia/Taipei')::date),current_date+365,'TWD',1000000,$5,$6)`, [ORG_ID, property, unitId, signing ? null : period.start, signing ? "pending_signature" : "active", signing ? "sent" : "imported"]);
  const owner = await joinedUser(), tenant = await joinedUser();
  await joinSigners(h.db, leaseId, { owner: [owner.id] });
  await h.db.query("UPDATE contacts SET email=$3 WHERE org_id=$1 AND user_id=$2", [ORG_ID, owner.id, owner.email]);
  const contact = await insert("INSERT INTO contacts(org_id,display_name,is_tenant,user_id,email) VALUES($1,'Synthetic tenant',true,$2,$3)", [ORG_ID, tenant.id, tenant.email]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, leaseId, contact]);
  return { unitId, leaseId, owner: await decisionSession(h.db, owner.id, "owner") };
}

function input(unitId: string, kwh: number): UtilityRunInput {
  return { unitId, periodStart: period.start, periodEnd: period.end, rateMajor: 5, totalKwh: null, billTotalMajor: 1000, overrideReason: "",
    readings: [{ spaceId: unitId, previousKwh: 1000, currentKwh: 1000 + kwh, kwh }] };
}

test("MGT-198 new registration reads the company's payer using one connection at a time", async () => {
  const { unitId } = await home();
  const { runId } = await oneAtATime(() => prepareUtilityRun(admin, input(unitId, 120)));
  assert.equal((await utilityRunDetail(admin, runId))?.lines[0].amount, "60000");
});

async function registeredHome() {
  const homeRow = await home();
  const { runId, review } = await reviewElectricity(admin, input(homeRow.unitId, 120));
  await confirmElectricityReview(admin, runId, review);
  return { ...homeRow, runId };
}

test("MGT-220 correction review peaks at one connection and leaves the original amount", async () => {
  const { unitId, runId } = await registeredHome();
  const result = await oneAtATime(() => reviewElectricity(admin, input(unitId, 40), "correct"));
  assert.equal(result.runId, runId);
  assert.equal((await utilityRunDetail(admin, runId))?.lines[0].amount, "60000");
});

test("MGT-220 correction confirmation peaks at one connection and posts the reviewed amount", async () => {
  const { unitId, runId } = await registeredHome();
  const { review } = await reviewElectricity(admin, input(unitId, 40), "correct");
  const result = await oneAtATime(() => confirmElectricityReview(admin, runId, review));
  assert.equal(result.runId, runId);
  assert.equal((await utilityRunDetail(admin, runId))?.lines[0].amount, "20000");
});

test("MGT-220 a manager can review and confirm a correction when a second connection is refused", async () => {
  const { unitId, runId } = await registeredHome();
  const staff: Session = { ...admin, role: "manager", userId: USERS.manager, sessionId: h.sessions.manager, email: "manager@example.test" };
  const { review } = await oneAtATime(() => reviewElectricity(staff, input(unitId, 40), "correct"), true);
  const result = await oneAtATime(() => confirmElectricityReview(staff, runId, review), true);
  assert.equal(result.runId, runId);
  assert.equal((await utilityRunDetail(admin, runId))?.lines[0].amount, "20000");
});

test("MGT-220-AC7 billed electricity keeps its refusal even when the sync query aborts", async () => {
  const { unitId, leaseId, runId } = await registeredHome();
  const next = addMonth(month, 1) + "-01";
  const c = await h.begin();
  try {
    const preview = await h.call(c, "j32_full_bill_preview", [next]);
    const row = (preview.rows as { leaseId: string; state: string; digest: string }[]).find(r => r.leaseId === leaseId);
    assert.ok(row && row.state === "ready");
    const bill = await h.call(c, "j32_full_bill_issue", [randomUUID(), leaseId, next, row.digest]);
    assert.equal(bill.status, "created");
    await c.query("COMMIT");
  } finally { await h.close(c); }
  await oneAtATime(() => assert.rejects(reviewElectricity(admin, input(unitId, 40), "correct"), { key: "errors.utilityBilled" }), true);
  assert.equal((await utilityRunDetail(admin, runId))?.lines[0].amount, "60000");
});

test("MGT-220 a full-bill switch that can't be read stops the correction and saves nothing", async () => {
  const { unitId, runId } = await registeredHome();
  const state = async () => (await h.db.query(`SELECT r.status::text, r.computed_at::text, r.inputs, (SELECT count(*)::int FROM app.utility_reviews v WHERE v.run_id=r.id) AS reviews,
    (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM utility_allocation_lines l WHERE l.run_id=r.id) AS lines FROM utility_allocation_runs r WHERE r.id=$1`, [runId])).rows[0];
  const before = await state(), proto = Client.prototype as unknown as { query: (this: unknown, ...args: unknown[]) => unknown }, { query } = proto;
  let asked = 0;
  proto.query = function (...args) {
    if (args[0] !== DAILY_OPS_FLAG_SQL || (args[1] as unknown[])[1] !== "full_bill_v1") return query.apply(this, args);
    asked++; return query.call(this, "SELECT 1/0");
  };
  try { await assert.rejects(reviewElectricity(admin, input(unitId, 40), "correct"), { key: "errors.generic" }); } finally { proto.query = query; }
  assert.equal(asked, 1);
  assert.deepEqual(await state(), before);
});

test("MGT-220 voiding a registration uses one connection at a time", async () => {
  const { runId } = await registeredHome();
  await oneAtATime(() => voidUtilityRun(admin, runId, "Synthetic reason"), true);
  assert.equal((await h.db.query("SELECT status::text FROM utility_allocation_runs WHERE id=$1", [runId])).rows[0].status, "void");
});

async function sendForSigning(leaseId: string) {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  return flow.send(admin, { leaseId, pair: "owner_tenant", pdf: await pdf.save(), foreign: [] });
}

test("MGT-158-AC11 the send form finds a recorded paper contract with one connection at a time", async () => {
  const { leaseId } = await home(true);
  assert.equal((await oneAtATime(() => flow.sendForm(admin, leaseId))).onlineSendBlocked, false);
  const file = await stagePaperFile3(admin, { leaseId, requestId: randomUUID(), fileName: "synthetic.pdf", bytes: Buffer.from("%PDF-1.4\nSynthetic\n%%EOF\n") });
  assert.ok(file.ok);
  const recorded = await recordPaperContract3(admin, { leaseId, requestId: randomUUID(), signedOn: period.start, stagedIds: [file.stagedId] });
  assert.ok(recorded.ok);
  // A caller still holding the first form must hit the database refusal even without reading the form again.
  await assert.rejects(sendForSigning(leaseId), (error: unknown) => sqlStateForLog(error) === "23514");
  assert.equal((await oneAtATime(() => flow.sendForm(admin, leaseId))).onlineSendBlocked, true);
});

test("OWN-37 the owner's signing page and lease files each peak at one connection", async t => {
  const { leaseId, owner } = await home(true);
  const { caseId, versionId } = await sendForSigning(leaseId);
  await t.test("signing page", async () => {
    const view = await oneAtATime(() => flow.signerView(owner, caseId, versionId));
    assert.equal(view.tenantName, "Synthetic tenant");
  });
  await t.test("lease files", async () => {
    const files = await oneAtATime(() => flow.ownerLeaseFiles(owner, { leaseId }));
    assert.equal(files?.tenantName, "Synthetic tenant");
  });
});
