import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildStoredConsent } from "./consent";
import { createLease, createProperty, signLease, uploadSignedLeasePdf } from "./domain";
import { EsignRepo } from "./esign/repo";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { commitImportBatch } from "./import-batch";
import { readBillPreview } from "./b169-bills";
import { readFullBillPreview } from "./j32-full-bill-preview";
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
const flags = (values: Record<string, boolean>) =>
  h.db.query("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, values]);
test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "staff@example.com", name: "Synthetic", kind: "staff",
    role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian",
    leaseId: null, consent: buildStoredConsent("signup") };
  for (const key of ["billing_previews", "monthly_rent_posting", "id_sign_gate_v2"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
    await flags({ [key]: true });
  }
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
async function rentOnly(full: boolean, id: string, pending = true) {
  if (full) await enableFullBillForTest(h.db, ORG_ID, [ORG2_ID]);
  const p = await preview(full, id);
  assert.equal(p.warning?.pending, pending);
  assert.equal(p.amount, "1000000");
  assert.equal(await issue(full, id, p.digest), "created");
  const lines = await h.db.query("SELECT charge_type,amount_minor FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id WHERE i.lease_id=$1", [id]);
  assert.deepEqual(lines.rows, [{ charge_type: "rent", amount_minor: "1000000" }]);
  const after = await (full ? readFullBillPreview : readBillPreview)(admin, month);
  assert.ok(after.state === "ready" && !after.held?.some(x => x.leaseId === id));
}

for (const full of [false, true]) {
  test(`MGT-185a AC5 import, hand and renewal repros, complete=${full}`, async () => {
    await flags({ brand_v3: false, full_bill_v1: false });
    const name = "Import " + randomUUID();
    const result = await commitImportBatch(admin, { fileName: "existing.xlsx", rows: [{ line: 2, propertyName: name,
      address: "台北市大安區測試路" + name, ownerName: "合成屋主", ownerEmail: "", rentalMode: "整層", unitLabel: "5F",
      rent: "10000", tenantName: "合成租客", tenantPhone: phone(), startDate: "2025-05-01", endDate: "2032-12-31",
      deposit: "20000", dueDay: "5", opening: "5000" }] });
    assert.deepEqual(result.errors, []);
    const imported = (await h.db.query("SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.name=$1", [name])).rows[0].id;
    await activeWithoutBill(imported);
    await rentOnly(full, imported);
    const existing = await make(await room());
    assert.ok(existing.tenantUserId);
    await signLease(admin, { leaseId: existing.leaseId, signedName: "Admin", consent: true });
    await signLease({ ...admin, kind: "tenant", role: null, userId: existing.tenantUserId,
      sessionId: await insertTestAuthSession(h.db, existing.tenantUserId) }, { leaseId: existing.leaseId, signedName: "Tenant", consent: true });
    await activeWithoutBill(existing.leaseId);
    await rentOnly(full, existing.leaseId);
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
        await rentOnly(full, next.leaseId);
      }
    }
  });

  test(`MGT-185a AC11 stale renewal after preview, complete=${full}`, async () => {
    await flags({ full_bill_v1: false });
    const { leaseId } = await make(await room(), "2032-01-01");
    await h.db.query("UPDATE leases SET status='active',deposit_amount_minor=0,deposit_months=0 WHERE id=$1", [leaseId]);
    const prior = await h.fixture();
    if (full) await enableFullBillForTest(h.db, ORG_ID, [ORG2_ID]);
    const p = await preview(full, leaseId);
    assert.equal(p.amount, "1000000"); // Identical money. Only the hold changes the digest.
    await h.db.query("UPDATE leases SET previous_lease_id=$2 WHERE id=$1", [leaseId, prior]);
    assert.equal(await issue(full, leaseId, p.digest), "rejected_conflict");
    await activeWithoutBill(leaseId);
  });
}

test("MGT-185a AC1/4/6/12 immutable, paper v3 only, receipt heads, other company and direct SQL", async () => {
  await flags({ brand_v3: true, full_bill_v1: false });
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
  await enableFullBillForTest(h.db, ORG_ID, [ORG2_ID]);
  const c = await h.begin();
  try {
    const result = await h.call(c, "b011_receipt_write", [randomUUID(), leaseId, null, null, signedOn, "2000000", null, null, false, null, null, "0"]);
    assert.equal(result.status, "saved");
    await c.query("COMMIT");
  } finally { await h.close(c); }
  assert.equal((await preview(false, leaseId)).warning?.pending, false);
  const other = { ...admin, orgId: ORG2_ID, liveOrgId: ORG2_ID, userId: USERS.coastAdmin, sessionId: h.sessions.coastAdmin };
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"billing_previews\":true}' WHERE id=$1", [ORG2_ID]);
  await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text,$2::text)) WHERE key='billing_previews'", [ORG_ID, ORG2_ID]);
  const otherView = await readFullBillPreview(other, month);
  assert.ok(otherView.state === "ready" && !JSON.stringify(otherView).includes(leaseId));
  const rentView = await readBillPreview(other, month);
  assert.ok(rentView.state === "ready" && !JSON.stringify(rentView).includes(leaseId));
  await rentOnly(true, leaseId, false);
  const id = (await h.db.query("SELECT id FROM invoices WHERE lease_id=$1", [leaseId])).rows[0].id;
  await assert.rejects(h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,2,'deposit','Test',1,1)`, [ORG_ID, id]), /deposit hold/i);
  await assert.rejects(h.db.query("UPDATE invoice_lines SET charge_type='deposit' WHERE invoice_id=$1", [id]), /deposit hold/i);
});

test("MGT-185a AC1/6 local day, backfill selection, immutable ordinary stamp, zero and draft promotion", async () => {
  await flags({ brand_v3: false, full_bill_v1: false });
  const day = (await h.db.query("SELECT (now() AT TIME ZONE timezone)::date::text d FROM organizations WHERE id=$1", [ORG_ID])).rows[0].d;
  const { leaseId } = await make(await room(), day);
  const migration = readFileSync("supabase/migrations/20261231234800_mgt185a_deposit_hold.sql", "utf8");
  const predicate = migration.match(/FROM public\.organizations o\nWHERE o\.id=l\.org_id[^;]+/)![0];
  const selected = async () => (await h.db.query("SELECT 1 FROM public.leases l, " + predicate.slice(5) + " AND l.id=$1", [leaseId])).rowCount;
  assert.equal(await selected(), 0);
  await h.db.query("UPDATE leases SET created_at=created_at+interval '2 days', deposit_hold='pending' WHERE id=$1", [leaseId]);
  assert.equal(await selected(), 1);
  const draft = (await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date)
    SELECT org_id,property_id,id,$2,currency,current_date FROM leases WHERE id=$1 RETURNING id`, [leaseId, randomUUID()])).rows[0].id;
  assert.equal(await selected(), 0);
  await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'deposit','Test',1,1)`, [ORG_ID, draft]);
  const zero = await h.fixture();
  await h.db.query("UPDATE leases SET previous_lease_id=$2 WHERE id=$1", [leaseId, zero]);
  await assert.rejects(h.db.query("UPDATE invoices SET status='open' WHERE id=$1", [draft]), /deposit hold/i);
  const rent = await readBillPreview(admin, month);
  assert.ok(rent.state === "ready" && rent.held?.some(r => r.leaseId === zero && !r.pending));
});

test("MGT-185a AC4 a sent signing caught by the hold still completes with no invoice", async () => {
  await flags({ brand_v3: false, full_bill_v1: false });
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
