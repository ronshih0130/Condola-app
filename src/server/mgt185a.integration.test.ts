import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildStoredConsent } from "./consent";
import { depositHoldEnabled } from "./db";
import { createLease, createProperty, signLease, uploadSignedLeasePdf } from "./domain";
import { EsignRepo } from "./esign/repo";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { commitImportBatch } from "./import-batch";
import { readBillPreview } from "./b169-bills";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { moveInPreview } from "./move-in-preview";
import { writeMonthlyRent } from "./monthly-rent-writer";
import { recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { ORG_ID, USERS, scheduleHarness } from "./r34-handover-schedule-fixtures";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";

let h: Awaited<ReturnType<typeof scheduleHarness>>;
let admin: Session;
const pdf = { bytes: Buffer.from("%PDF-1.4\nfixture\n%%EOF\n"), fileName: "signed.pdf" };
const phone = () => "09" + Math.floor(1e7 + Math.random() * 8e7);
const month = "2032-02";
const migration = readFileSync("supabase/migrations/20261231234960_mgt185a_deposit_hold.sql", "utf8");
const bothOn = () => enableFullBillForTest(h.db, ORG_ID, [ORG2_ID]);
const flags = (values: Record<string, boolean>) =>
  h.db.query("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, values]);
async function enableFlag(key: string) {
  await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
  await flags({ [key]: true });
}
test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "staff@example.com", name: "Synthetic", kind: "staff",
    role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian",
    leaseId: null, consent: buildStoredConsent("signup") };
  for (const key of ["billing_previews", "monthly_rent_posting", "id_sign_gate_v2"]) await enableFlag(key);
  await flags({ esign: true, paper_contract_v3: true });
});
test.after(async () => { await h?.cleanup(); });

async function room() {
  const property = await createProperty(admin, { name: "Test " + randomUUID(), city: "台北市", district: "大安區", street: "測試路3號",
    currency: "TWD", ownerMode: "new", ownerName: "合成屋主", ownerPhone: phone(), ownerEmail: randomUUID() + "@example.com",
    canViewTenantPhone: false, unitLabel: "3F", floor: "3", rentalMode: "by_room",
    rooms: [{ label: "A", roomType: "suite", baseRentMajor: 10000 }] } as never);
  return property.roomIds[0];
}
function make(roomId: string, startDate = "2025-05-01", tenantPhone = phone(), tenantName = "林", endDate = "2032-12-31") {
  return createLease(admin, { roomId, tenantName, tenantPhone, tenantEmail: randomUUID() + "@example.com", lineUserId: "",
    startDate, endDate, rentMajor: 10000, depositMonths: 2, depositReason: "", dueDay: 5, splitMethod: "even",
    periodStart: startDate, periodEnd: endDate, billTotalMajor: null, usageKwh: null, rateMajor: null, rateSource: "bill_average",
    overrideReason: "", subUsages: [] });
}
async function activeWithoutBill(id: string) {
  assert.deepEqual((await h.db.query(`SELECT status,
    EXISTS(SELECT FROM invoices WHERE lease_id=l.id) billed,
    EXISTS(SELECT FROM notifications WHERE lease_id=l.id AND event_type='rent_due') notified
    FROM leases l WHERE id=$1`, [id])).rows, [{ status: "active", billed: false, notified: false }]);
}
async function preview(full: boolean, id: string) {
  const p = await (full ? readFullBillPreview : readBillPreview)(admin, month);
  assert.equal(p.state, "ready");
  const row = p.rows.find(x => x.leaseId === id);
  assert.ok(row && row.state === "ready" && row.digest);
  return { digest: row.digest, amount: "parts" in row ? row.totalMinor : row.amountMinor, warning: p.held?.find(x => x.leaseId === id) };
}
async function issue(full: boolean, id: string, digest: string) {
  if (!full) return (await writeMonthlyRent(admin, { leaseId: id, requestId: randomUUID(), expectedDigest: digest, month })).status;
  const c = await h.begin();
  try {
    const out = await h.call(c, "j32_full_bill_issue", [randomUUID(), id, month + "-01", digest]);
    await c.query("COMMIT");
    return out.status;
  } finally { await h.close(c); }
}
async function stamp(id: string) {
  return (await h.db.query("SELECT deposit_hold FROM leases WHERE id=$1", [id])).rows[0].deposit_hold;
}
async function recordDeposit(leaseId: string, day: string) {
  const c = await h.begin();
  try {
    const result = await h.call(c, "b011_receipt_write", [randomUUID(), leaseId, null, null, day, "2000000", null, null, false, null, null, "0"]);
    assert.equal(result.status, "saved");
    await c.query("COMMIT");
  } finally { await h.close(c); }
}
async function rentOnly(id: string, pending = true) {
  await bothOn();
  const p = await preview(true, id);
  assert.equal(p.warning?.pending, pending);
  assert.equal(p.amount, "1000000");
  assert.equal(await issue(true, id, p.digest), "created");
  const lines = await h.db.query("SELECT charge_type,amount_minor FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id WHERE i.lease_id=$1", [id]);
  assert.deepEqual(lines.rows, [{ charge_type: "rent", amount_minor: "1000000" }]);
  const after = await readFullBillPreview(admin, month);
  assert.equal(after.state, "ready");
  assert.equal(!!after.held?.some(x => x.leaseId === id && x.pending), pending);
}

test("MGT-185a AC5 import, hand and renewal repros", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  const name = "Import " + randomUUID();
  const result = await commitImportBatch(admin, { fileName: "existing.xlsx", rows: [{ line: 2, propertyName: name,
    address: "台北市大安區測試路" + name, ownerName: "合成屋主", ownerEmail: "", rentalMode: "整層", unitLabel: "5F",
    rent: "10000", tenantName: "合成租客", tenantPhone: phone(), startDate: "2025-05-01", endDate: "2032-12-31",
    deposit: "20000", dueDay: "5", opening: "5000" }] });
  assert.deepEqual(result.errors, []);
  const imported = (await h.db.query("SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.name=$1", [name])).rows[0].id;
  await activeWithoutBill(imported);
  await rentOnly(imported);
  const existing = await make(await room());
  assert.ok(existing.tenantUserId);
  await signLease(admin, { leaseId: existing.leaseId, signedName: "Admin", consent: true });
  await signLease({ ...admin, kind: "tenant", role: null, userId: existing.tenantUserId,
    sessionId: await insertTestAuthSession(h.db, existing.tenantUserId) }, { leaseId: existing.leaseId, signedName: "Tenant", consent: true });
  await activeWithoutBill(existing.leaseId);
  await rentOnly(existing.leaseId);
  for (const match of ["link", "phone", "name", "unrelated"]) {
    const target = await room(), tel = phone();
    const first = await make(target, "2031-01-01", tel, "林", "2031-12-31");
    const original = await uploadSignedLeasePdf(admin, first.leaseId, pdf);
    assert.ok(original.invoiceId);
    const next = await make(target, "2032-01-01", match === "phone" ? tel : phone(), match === "name" ? "林" : "黃");
    if (match === "link") await h.db.query("UPDATE leases SET previous_lease_id=$2 WHERE id=$1", [next.leaseId, first.leaseId]);
    const activated = await uploadSignedLeasePdf(admin, next.leaseId, pdf);
    if (match === "unrelated") {
      assert.ok(activated.invoiceId);
      assert.equal((await h.db.query("SELECT total_minor FROM invoices WHERE id=$1", [activated.invoiceId])).rows[0].total_minor, "3000000");
    } else {
      await activeWithoutBill(next.leaseId);
      await rentOnly(next.leaseId);
    }
  }
});

for (const full of [false, true]) {
  test(`MGT-185a AC11 stale renewal after preview, complete=${full}`, async () => {
    await flags({ full_bill_v1: false });
    const { leaseId } = await make(await room(), "2032-01-01");
    await h.db.query("UPDATE leases SET status='active',deposit_amount_minor=0,deposit_months=0 WHERE id=$1", [leaseId]);
    const prior = await h.fixture();
    await bothOn();
    const p = await preview(full, leaseId);
    assert.equal(p.amount, "1000000"); // Identical money. Only the hold changes the digest.
    await h.db.query("UPDATE leases SET previous_lease_id=$2 WHERE id=$1", [leaseId, prior]);
    const changed = await preview(full, leaseId);
    assert.notEqual(changed.digest, p.digest);
    if (!full) await flags({ full_bill_v1: false });
    // With the switches off the new stamp has no effect, so the original rent-only digest still works.
    if (!full) {
      assert.equal(await issue(false, leaseId, changed.digest), "rejected_conflict");
      assert.equal((await preview(false, leaseId)).digest, p.digest);
      assert.equal(await issue(false, leaseId, p.digest), "created");
      return;
    }
    assert.equal(await issue(full, leaseId, p.digest), "rejected_conflict");
    await activeWithoutBill(leaseId);
  });
}

test("MGT-185a AC1/4/6/12 immutable, paper v3 only, receipt heads, other company and direct SQL", async () => {
  await flags({ brand_v3: true });
  await bothOn();
  const { leaseId } = await make(await room());
  await h.db.query("UPDATE leases SET deposit_hold=NULL WHERE id=$1", [leaseId]);
  const repo = new EsignRepo({ check: async () => true }, undefined, () => true);
  await assert.rejects(repo.createCase({ ...admin, kind: "staff" }, { leaseId, caseId: randomUUID(), versionId: randomUUID(),
    body: "Test", pdfBytes: pdf.bytes, signers: [{ role: "owner", id: USERS.owner, email: "owner@example.com" },
      { role: "tenant", id: USERS.tenant, email: "tenant@example.com" }] }), { reason: "Held lease requires paper" });
  const stage = await stagePaperFile3(admin, { requestId: randomUUID(), leaseId, ...pdf });
  assert.ok(stage.ok);
  const signedOn = (await h.db.query("SELECT (now() AT TIME ZONE timezone)::date::text AS day FROM organizations WHERE id=$1", [ORG_ID])).rows[0].day;
  const saved = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId, signedOn, stagedIds: [stage.stagedId] });
  assert.ok(saved.ok && saved.activated && !saved.invoiceId);
  await activeWithoutBill(leaseId);
  await bothOn();
  await recordDeposit(leaseId, signedOn);
  assert.equal((await preview(false, leaseId)).warning?.pending, false);
  const other = { ...admin, orgId: ORG2_ID, liveOrgId: ORG2_ID, userId: USERS.coastAdmin, sessionId: h.sessions.coastAdmin };
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"billing_previews\":true}' WHERE id=$1", [ORG2_ID]);
  await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text,$2::text)) WHERE key='billing_previews'", [ORG_ID, ORG2_ID]);
  const otherView = await readFullBillPreview(other, month);
  assert.ok(otherView.state === "ready" && !JSON.stringify(otherView).includes(leaseId));
  const rentView = await readBillPreview(other, month);
  assert.ok(rentView.state === "ready" && !JSON.stringify(rentView).includes(leaseId));
  await rentOnly(leaseId, false);
  const id = (await h.db.query("SELECT id FROM invoices WHERE lease_id=$1", [leaseId])).rows[0].id;
  await assert.rejects(h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,2,'deposit','Test',1,1)`, [ORG_ID, id]), /deposit hold/i);
  await assert.rejects(h.db.query("UPDATE invoice_lines SET charge_type='deposit' WHERE invoice_id=$1", [id]), /deposit hold/i);
});

test("MGT-185a AC1/6 local day, immutable ordinary stamp, zero and draft promotion", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  const day = (await h.db.query("SELECT (now() AT TIME ZONE timezone)::date::text d FROM organizations WHERE id=$1", [ORG_ID])).rows[0].d;
  const { leaseId } = await make(await room(), day);
  await h.db.query("UPDATE leases SET created_at=created_at+interval '2 days', deposit_hold='pending' WHERE id=$1", [leaseId]);
  assert.equal(await stamp(leaseId), null);
  const draft = (await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date)
    SELECT org_id,property_id,id,$2,currency,current_date FROM leases WHERE id=$1 RETURNING id`, [leaseId, randomUUID()])).rows[0].id;
  await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'deposit','Test',1,1)`, [ORG_ID, draft]);
  const zero = await h.fixture();
  await h.db.query("UPDATE leases SET previous_lease_id=$2 WHERE id=$1", [leaseId, zero]);
  const repair = await h.db.query("UPDATE invoice_lines SET description='Corrected' WHERE invoice_id=$1 RETURNING amount_minor", [draft]);
  assert.deepEqual(repair.rows, [{ amount_minor: "1" }]);
  await h.db.query("UPDATE invoices SET status='draft',due_date=due_date+1 WHERE id=$1", [draft]);
  await assert.rejects(h.db.query("UPDATE invoice_lines SET amount_minor=2 WHERE invoice_id=$1", [draft]), /deposit hold/i);
  await assert.rejects(h.db.query("UPDATE invoices SET status='open' WHERE id=$1", [draft]), /deposit hold/i);
  const rent = await readBillPreview(admin, month);
  assert.ok(rent.state === "ready" && rent.held?.some(r => r.leaseId === zero && !r.pending));
});

test("MGT-185a AC4 a sent signing caught by the hold still completes with no invoice", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  const { leaseId } = await make(await room(), "2032-01-01");
  const repo = new EsignRepo({ check: async () => true }, undefined, () => true);
  const staff = { ...admin, kind: "staff" as const }, caseId = randomUUID(), versionId = randomUUID();
  let state = await repo.createCase(staff, { leaseId, caseId, versionId, body: "Synthetic contract", pdfBytes: pdf.bytes,
    signers: [{ id: USERS.owner, role: "owner", email: "owner@example.com" }, { id: USERS.tenant, role: "tenant", email: "tenant@example.com" }] });
  const at = new Date().toISOString(), expiresAt = new Date(Date.now() + 86400000).toISOString();
  await repo.apply(staff, caseId, { type: "send", versionId, at, presumedConsentDeadline: expiresAt, termsVersion: "fixture" });
  await h.db.query("UPDATE leases SET previous_lease_id=$2 WHERE id=$1", [leaseId, await h.fixture()]);
  for (const kind of ["owner", "tenant"] as const) {
    const signerId = USERS[kind], actor = { ...admin, userId: signerId, sessionId: h.sessions[kind], kind, role: null };
    await repo.apply(actor, caseId, { type: "consent", versionId, signerId, kind: "explicit", at });
    await repo.apply(actor, caseId, { type: "issue_identity", versionId, signerId, method: "email", expiresAt, attemptCap: 3, at });
    await repo.recordEmailStep(actor, caseId, { versionId, signerId, response: "fixture", at });
    await repo.apply(actor, caseId, { type: "review", versionId, signerId, scrolledToEnd: true, at });
    state = await repo.recordSignature(actor, caseId, { versionId, signerId, at, documentDigest: state.versions[0].documentDigest,
      strokes: [[{ x: 0, y: 0 }, { x: 8, y: 12 }, { x: 20, y: 4 }]], imageBytes: Buffer.from("fixture-image"),
      ip: "127.0.0.1", device: "fixture", userAgent: "fixture", finalPdfBytes: kind === "tenant" ? Buffer.from("%PDF-1.4 signed") : undefined });
  }
  assert.equal(state.versions[0].status, "completed");
  await activeWithoutBill(leaseId);
});

async function active(start?: string) {
  const { leaseId } = await make(await room(), start);
  await h.db.query("UPDATE leases SET status='active' WHERE id=$1", [leaseId]);
  return leaseId;
}

async function previousBill(id: string, kind: "utility" | "rent" | "deposit") {
  const invoice = await h.db.query<{ id: string }>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,source)
    SELECT org_id,property_id,id,$2,currency,'2032-01-05','2032-01-01','2032-01-31','open',$3 FROM leases WHERE id=$1 RETURNING id`,
  [id, randomUUID(), kind === "utility" ? "utility" : "recurring"]);
  await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,service_period)
    VALUES($1,$2,1,$3,'Test',100,100,daterange('2032-01-01','2032-02-01','[)'))`, [ORG_ID, invoice.rows[0].id, kind]);
  return invoice.rows[0].id;
}

test("MGT-185a B/F: old signing, move-in and B-008 behavior unless both switches admit this company", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  for (const [full, previews] of [[false, false], [false, true], [true, false]]) {
    if (full) await bothOn();
    await flags({ billing_previews: previews, full_bill_v1: full });
    const { leaseId } = await make(await room());
    assert.equal((await moveInPreview(admin, leaseId))?.totalMinor, previews ? 3000000 : undefined);
    const saved = await uploadSignedLeasePdf(admin, leaseId, pdf);
    assert.ok(saved.invoiceId);
    assert.deepEqual((await h.db.query("SELECT charge_type,amount_minor FROM invoice_lines WHERE invoice_id=$1 ORDER BY line_no",
      [saved.invoiceId])).rows, [{ charge_type: "rent", amount_minor: "1000000" }, { charge_type: "deposit", amount_minor: "2000000" }]);
    const signing = await make(await room());
    const repo = new EsignRepo({ check: async () => true }, undefined, () => true);
    await repo.createCase({ ...admin, kind: "staff" }, { leaseId: signing.leaseId, caseId: randomUUID(), versionId: randomUUID(),
      body: "Test", pdfBytes: pdf.bytes, signers: [{ role: "owner", id: USERS.owner, email: "owner@example.com" },
        { role: "tenant", id: USERS.tenant, email: "tenant@example.com" }] });
    // B-008 can also be the first bill on an ordinary on-time lease.
    const id = await active(previews ? "2032-01-01" : undefined);
    if (previews) {
      const p = await preview(false, id);
      assert.equal(p.warning, undefined);
      assert.equal(p.amount, "1000000");
      assert.equal(await issue(false, id, p.digest), "created");
    } else {
      assert.equal((await readBillPreview(admin, month)).state, "unavailable");
      assert.equal(await issue(false, id, "0".repeat(64)), "rejected_disabled");
    }
    await flags({ billing_previews: true });
    await bothOn();
    const view = await readFullBillPreview(admin, month);
    assert.equal(view.state, "ready");
    assert.ok(!view.held?.some(x => x.leaseId === leaseId));
    for (const target of [id, signing.leaseId]) assert.ok(view.held?.some(x => x.leaseId === target && x.pending));
  }
  const id = await active();
  await bothOn();
  const stale = await preview(true, id);
  for (const key of ["billing_previews", "full_bill_v1"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG2_ID]);
    assert.equal(await issue(true, id, stale.digest), "rejected_disabled");
    assert.equal((await h.db.query("SELECT app.mgt185a_enabled($1) AS enabled", [ORG_ID])).rows[0].enabled, false);
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
  }
  await activeWithoutBill(id);
});

test("MGT-185a B/F: both application roles see the same flags as the private guard", async () => {
  await bothOn();
  for (const [full, previews] of [[true, false], [false, true], [true, true]]) {
    await flags({ full_bill_v1: full, billing_previews: previews });
    const expected = (await h.db.query("SELECT app.mgt185a_enabled($1) AS enabled", [ORG_ID])).rows[0].enabled;
    assert.equal(expected, full && previews);
    for (const readOnly of [true, false]) {
      const c = await h.begin("admin", readOnly);
      try {
        assert.equal(await depositHoldEnabled(ORG_ID, c), expected);
        assert.equal((await c.query("SELECT current_user AS role")).rows[0].role, readOnly ? "authenticated" : "service_role");
      } finally { await h.close(c); }
    }
  }
});

test("MGT-185a AC6 / MGT-169 Q6: a stopped move-in can be restored on a held lease without admitting a live charge", async () => {
  await bothOn();
  for (const status of ["void", "written_off"]) {
    const lease = await active();
    assert.equal(await stamp(lease), "pending");
    const bill = (await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,source,void_reason)
      SELECT org_id,property_id,id,$2,currency,'2032-01-05',$3,'move_in','Historical' FROM leases WHERE id=$1 RETURNING id`,
    [lease, randomUUID(), status])).rows[0].id;
    await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
      VALUES($1,$2,1,'deposit','Historical',100,100)`, [ORG_ID, bill]);
    assert.deepEqual((await h.db.query("SELECT status,total_minor FROM invoices WHERE id=$1", [bill])).rows, [{ status, total_minor: "100" }]);
    const live = await previousBill(lease, "rent");
    await assert.rejects(h.db.query("UPDATE invoice_lines SET invoice_id=$2,line_no=2 WHERE invoice_id=$1", [bill, live]), /deposit hold/i);
    await assert.rejects(previousBill(lease, "deposit"), /deposit hold/i);
  }
});

test("MGT-185a C: closed leases and archived ancestors leave the list but retain protection", async () => {
  await bothOn();
  for (const state of ["ended", "cancelled", "terminated", "property", "unit", "room"]) {
    const id = await active();
    assert.equal((await preview(true, id)).warning?.pending, true);
    if (state === "property") await h.db.query("UPDATE properties SET archived_at=now() WHERE id=(SELECT property_id FROM leases WHERE id=$1)", [id]);
    else if (state === "unit") await h.db.query("UPDATE units SET archived_at=now() WHERE id=(SELECT unit_id FROM leases WHERE id=$1)", [id]);
    else if (state === "room") await h.db.query("UPDATE rooms SET archived_at=now() WHERE id=(SELECT target_room_id FROM leases WHERE id=$1)", [id]);
    else await h.db.query("UPDATE leases SET status=$2 WHERE id=$1", [id, state]);
    const view = await readFullBillPreview(admin, month);
    assert.equal(view.state, "ready");
    assert.ok(!view.held?.some(x => x.leaseId === id));
    assert.equal(await stamp(id), "pending");
    await assert.rejects(previousBill(id, "deposit"), /deposit hold/i);
  }
});

test("MGT-185a D: exact space, signed evidence, actual departure, holdover and inclusive day 30", async () => {
  await bothOn();
  for (const kind of ["unsigned", "paper", "imported", "31", "30", "early", "moved", "continued"]) {
    const target = await room();
    const priorEnd = kind === "continued" ? "2024-12-31" : kind === "imported" ? "2032-01-31" : "2031-12-31";
    const prior = await make(target, kind === "continued" ? "2024-01-01" : "2031-01-01", phone(), "林", priorEnd);
    if (kind === "paper") {
      await flags({ brand_v3: true });
      const stage = await stagePaperFile3(admin, { requestId: randomUUID(), leaseId: prior.leaseId, ...pdf });
      assert.ok(stage.ok);
      const saved = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: prior.leaseId,
        signedOn: "2025-01-01", stagedIds: [stage.stagedId] });
      assert.ok(saved.ok);
    } else if (kind !== "unsigned") {
      await h.db.query(`UPDATE leases SET status=$2,esign_status='imported',
        terminated_on=CASE WHEN $3 THEN DATE '2031-11-01' END,
        moved_out_on=CASE WHEN $4 THEN DATE '2031-11-01' END WHERE id=$1`,
      [prior.leaseId, kind === "continued" ? "active" : "ended", kind === "early", kind === "moved"]);
    }
    await flags({ brand_v3: false });
    const next = await make(target, kind === "imported" ? "2032-02-15" : kind === "31" ? "2032-01-31" : "2032-01-30");
    if (kind === "imported") assert.equal(await moveInPreview(admin, next.leaseId), null);
    const signed = await uploadSignedLeasePdf(admin, next.leaseId, pdf);
    const charge = ["unsigned", "31", "early", "moved"].includes(kind);
    assert.equal(!!signed.invoiceId, charge, kind);
    if (charge) assert.equal((await h.db.query("SELECT amount_minor FROM invoice_lines WHERE invoice_id=$1 AND charge_type='deposit'",
      [signed.invoiceId])).rows[0].amount_minor, "2000000");
    else await activeWithoutBill(next.leaseId);
    // B: complete billing supports this partial first month. The signed
    // terms here specify full first-period rent, with no automatic deposit.
    if (kind === "imported") await rentOnly(next.leaseId);
  }
});

test("MGT-185a A/E: undo on a migrated clone, issue an old bill, backfill real history and reapply", async () => {
  await flags({ brand_v3: false, billing_previews: true });
  await bothOn();
  const old = await active();
  const electricity = await active();
  const onTimeUtility = await active("2032-01-01");
  const zero = await h.fixture();
  const rent = await active("2032-01-01");
  const ordinary = await active("2032-01-01");
  await bothOn();
  const rollback = readFileSync("scripts/rollback/20261231234960_mgt185a_deposit_hold.sql", "utf8");
  await h.db.query(rollback);
  const pins = await h.db.query(`SELECT proname,md5(prosrc) AS hash FROM pg_proc WHERE pronamespace='app'::regnamespace
    AND proname IN ('j32_full_bill_plan','j32_full_bill_plans','j32_plan_row') ORDER BY proname`);
  assert.deepEqual(pins.rows.map(x => x.hash), ["c2f3fe6088c9efd4929588c3e1af065b", "1819d4ea9fbbd5764584758d69c59799", "45af54890812eaec2edf80f532c5411f"]);
  const scalar = async (id: string) => (await h.db.query("SELECT app.j32_full_bill_plan($1,$2,$3,current_date) AS plan",
    [ORG_ID, id, month + "-01"])).rows[0].plan;
  const before = await scalar(ordinary);
  assert.equal(before.totalMinor, "3000000");
  assert.equal(await issue(true, old, (await scalar(old)).digest), "created");
  assert.equal((await h.db.query(`SELECT il.amount_minor FROM invoices i JOIN invoice_lines il ON il.invoice_id=i.id
    WHERE i.lease_id=$1 AND il.charge_type='deposit'`, [old])).rows[0].amount_minor, "2000000");
  for (const id of [electricity, onTimeUtility, zero]) await previousBill(id, "utility");
  await previousBill(rent, "rent");
  await h.db.query(migration);
  assert.deepEqual(await scalar(ordinary), before);
  assert.equal(await stamp(ordinary), null);
  assert.equal(await stamp(zero), "covered");
  const rentBill = await previousBill(zero, "rent");
  assert.equal(await stamp(zero), "billed");
  // MGT-157 AC8/11: only the lease-end writer can void an unpaid bill and record its stop in the same transaction.
  await h.db.query("UPDATE leases SET status='ended',end_date='2032-01-31' WHERE id=$1", [zero]);
  await enableFlag("lease_end_invoices");
  await flags({ brand_v3: true });
  await assert.rejects(h.db.query("UPDATE invoices SET status='void',void_reason='Test' WHERE id=$1", [rentBill]),
    { code: "42501", message: "Bill stop unavailable" });
  const writer = await h.begin();
  try {
    const result = await h.call(writer, "b124_stop_bill", [randomUUID(), zero, "2032-01-01", "void", "Test", [rentBill]]);
    assert.equal(result.status, "stopped");
    await writer.query("COMMIT");
  } finally { await h.close(writer); }
  await flags({ brand_v3: false, lease_end_invoices: false });
  assert.equal((await h.db.query("SELECT status FROM invoices WHERE id=$1", [rentBill])).rows[0].status, "void");
  assert.equal(await stamp(zero), "covered");
  for (const id of [electricity, onTimeUtility, rent]) {
    const p = await preview(true, id);
    assert.equal(p.warning?.pending, true);
    assert.equal(p.amount, "1000000");
    assert.equal(await issue(true, id, p.digest), "created");
    assert.equal((await h.db.query(`SELECT 1 FROM invoices i JOIN invoice_lines il ON il.invoice_id=i.id
      WHERE i.lease_id=$1 AND il.charge_type='deposit'`, [id])).rowCount, 0);
    assert.equal(await stamp(id), "pending");
  }
  await recordDeposit(electricity, "2032-02-01");
  assert.equal(await stamp(electricity), "billed");
  const view = await readFullBillPreview(admin, month);
  assert.equal(view.state, "ready");
  assert.ok(!view.held?.some(x => x.leaseId === old || x.leaseId === electricity));
  assert.ok(view.held?.some(x => x.leaseId === rent && x.pending));
  const fresh = await active("2032-01-01");
  await previousBill(fresh, "utility");
  const p = await preview(true, fresh);
  assert.equal(p.warning, undefined);
  assert.equal(p.amount, "3000000");
  assert.equal(await issue(true, fresh, p.digest), "created");
  assert.equal(await stamp(fresh), null);
  await h.db.query(rollback);
  await h.db.query(migration);
  assert.equal(await stamp(rent), "pending");
});
