import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { Client } from "pg";
import { receiptAction } from "./b011-receipts";
import { breakdownLines } from "../components/v3/m/money/full-bills";
import { buildStoredConsent } from "./consent";
import { depositHoldEnabled, svc, tx } from "./db";
import { createLease, createProperty, signLease, uploadSignedLeasePdf } from "./domain";
import { EsignRepo } from "./esign/repo";
import { joinSigners } from "./esign/signing-party-fixture";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { commitImportBatch } from "./import-batch";
import { readBillPreview } from "./b169-bills";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { leaseTermsFactsOn } from "./lease-terms";
import { readMgt180Lease } from "./mgt180-lease-page";
import { cancelLease, cancelOfferOn } from "./mgt190";
import { moveInPreview } from "./move-in-preview";
import { writeMonthlyRent } from "./monthly-rent-writer";
import { requireOrgScope } from "./org-guard";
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
// MGT-203-AC1, MGT-170-AC8 and MGT-208 changed planners later (MGT-208 also the issuing), and MGT-157-AC9 functions of MGT-170-AC8, so they are undone before MGT-185a, the last one
// first, and applied again after it. Spec-Change: so are the two of MGT-236, which changed functions of MGT-157-AC9.
const LATER = ["20261231235310_mgt203_late_bill_due.sql", "20261231235845_settlement_electricity_by_hand.sql", "20261231235850_deposit_settles_bills.sql", "20261231235855_even_split_by_days.sql",
  "20261231235860_deposit_in_owner_report.sql", "20261231235870_void_deposit_topup.sql", "20261231235890_deposit_share_after_correction.sql",
  "20261231235905_next_lease_and_short_months.sql", "20261231235910_report_fee_parts.sql", "20261231235920_rate_per_room.sql", "20261231235960_ownership_company_day.sql", "20261231235980_one_report_reader.sql"]; // Spec-Change: B-014 moved a condition out of a function MGT-236 also changed; MGT-169 item 9 changed both planners, MGT-241 two other functions last
const sqlOf = (folder: string, files: string[]) => files.map(file => readFileSync(`${folder}/${file}`, "utf8")).join("\n");
const lateBill = { undo: sqlOf("scripts/rollback", [...LATER].reverse()), apply: sqlOf("supabase/migrations", LATER) };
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

test("MGT-185a: the eleven new functions are private, run as the owner of the tables and pin their search path", async () => {
  const signatures = ["mgt185a_enabled(uuid)", "mgt185a_bill(public.leases)", "mgt185a_unanswered(public.leases,boolean)",
    "mgt185a_renewal(public.leases)", "mgt185a_coverage(public.leases)", "mgt185a_stamp()", "mgt185a_due(public.leases)",
    "mgt185a_evidence()", "mgt185a_refresh()", "mgt185a_guard_bill()", "mgt185a_signing()"];
  const rows = (await h.db.query(`SELECT s.signature, p.prosecdef, p.proowner=(SELECT relowner FROM pg_class WHERE oid='public.leases'::regclass) AS owned, p.proconfig,
      has_function_privilege('public',p.oid,'EXECUTE') OR has_function_privilege('anon',p.oid,'EXECUTE')
        OR has_function_privilege('authenticated',p.oid,'EXECUTE') OR has_function_privilege('service_role',p.oid,'EXECUTE') AS open
    FROM unnest($1::text[]) WITH ORDINALITY s(signature,n) JOIN pg_proc p ON p.oid=('app.'||s.signature)::regprocedure ORDER BY s.n`, [signatures])).rows;
  assert.deepEqual(rows, signatures.map(signature => ({ signature, prosecdef: true, owned: true, proconfig: ["search_path=pg_catalog, pg_temp"], open: false })));
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'mgt185a%'")).rows[0].n, signatures.length, "no other function");
});

test("MGT-185a AC5 import, hand and renewal repros", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  const name = "Import " + randomUUID();
  const result = await commitImportBatch(admin, { fileName: "existing.xlsx", rows: [{ line: 2, propertyName: name,
    address: "台北市大安區測試路" + name, ownerName: "合成屋主" + name, ownerEmail: "", rentalMode: "整層", unitLabel: "5F",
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

async function prepareLastSignature(leaseId: string, beforeSign = async () => {}, beforeCommit?: (c: Client) => Promise<void>) {
  const repo = new EsignRepo({ check: async () => true }, undefined, () => true);
  const staff = { ...admin, kind: "staff" as const }, caseId = randomUUID(), versionId = randomUUID();
  await joinSigners(h.db, leaseId, { owner: [USERS.owner], tenant: [USERS.tenant] });
  let state = await repo.createCase(staff, { leaseId, caseId, versionId, body: "Synthetic contract", pdfBytes: pdf.bytes,
    signers: [{ id: USERS.owner, role: "owner", email: "owner@example.com" }, { id: USERS.tenant, role: "tenant", email: "tenant@example.com" }] });
  const at = new Date().toISOString(), expiresAt = new Date(Date.now() + 86400000).toISOString();
  await repo.apply(staff, caseId, { type: "send", versionId, at, presumedConsentDeadline: expiresAt, termsVersion: "fixture" });
  await beforeSign();
  for (const kind of ["owner", "tenant"] as const) {
    const signerId = USERS[kind], actor = { ...admin, userId: signerId, sessionId: h.sessions[kind], kind, role: null };
    await repo.apply(actor, caseId, { type: "consent", versionId, signerId, kind: "explicit", at });
    await repo.apply(actor, caseId, { type: "issue_identity", versionId, signerId, method: "email", expiresAt, attemptCap: 3, at });
    await repo.recordEmailStep(actor, caseId, { versionId, signerId, response: "fixture", at });
    await repo.apply(actor, caseId, { type: "review", versionId, signerId, scrolledToEnd: true, at });
    const writer = kind === "tenant" && beforeCommit
      ? new EsignRepo({ check: async () => true }, (user, run) => svc(user, async client => {
          const result = await run(client);
          await beforeCommit(client);
          return result;
        }), () => true)
      : repo;
    const sign = () => writer.recordSignature(actor, caseId, { versionId, signerId, at, documentDigest: state.versions[0].documentDigest,
      strokes: [[{ x: 0, y: 0 }, { x: 8, y: 12 }, { x: 20, y: 4 }]], imageBytes: Buffer.from("fixture-image"),
      ip: "127.0.0.1", device: "fixture", userAgent: "fixture", finalPdfBytes: kind === "tenant" ? Buffer.from("%PDF-1.4 signed") : undefined });
    if (kind === "tenant") return sign;
    state = await sign();
  }
  throw new Error("Missing final signer");
}

test("MGT-185a AC4 a sent signing caught by the hold still completes with no invoice", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  const { leaseId } = await make(await room(), "2032-01-01");
  const sign = await prepareLastSignature(leaseId, async () => {
    await h.db.query("UPDATE leases SET previous_lease_id=$2 WHERE id=$1", [leaseId, await h.fixture()]);
  });
  const state = await sign();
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

test("MGT-185a D: same unit, signed evidence, actual departure, holdover and inclusive day 30", async () => {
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
  const { a, b } = await pair();
  const electricity = await active();
  const onTimeUtility = await active("2032-01-01");
  const zero = await h.fixture();
  const rent = await active("2032-01-01");
  const ordinary = await active("2032-01-01");
  await bothOn();
  const rollback = readFileSync("scripts/rollback/20261231234960_mgt185a_deposit_hold.sql", "utf8");
  // Out of order it refuses and changes nothing.
  await assert.rejects(h.db.query(rollback), /scalar planner drift/);
  await h.db.query("ROLLBACK");
  const reminder = "app.owner_payment_reminder_line_context(uuid,uuid,uuid,uuid)";
  const planners = async () => (await h.db.query(`SELECT oid::regprocedure::text AS fn, md5(prosrc) AS hash, proacl::text, proconfig, prosecdef, provolatile
    FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname IN ('j32_full_bill_plan','j32_full_bill_plans','owner_payment_reminder_line_context') ORDER BY 1`)).rows;
  const current = await planners();
  assert.ok(current.some(x => x.fn === reminder));
  await h.db.query(lateBill.undo);
  await h.db.query(rollback);
  await h.db.query("UPDATE leases SET esign_status='imported' WHERE id=$1", [a]);
  await h.db.query("UPDATE lease_parties SET lease_id=lease_id, role='co_tenant' WHERE lease_id=$1", [a]);
  const pins = await h.db.query(`SELECT proname,md5(prosrc) AS hash FROM pg_proc WHERE pronamespace='app'::regnamespace
    AND proname IN ('j32_full_bill_issue','j32_full_bill_plan','j32_full_bill_plans','j32_plan_row') ORDER BY proname`);
  assert.deepEqual(pins.rows.map(x => x.hash), ["0b27abfcf75a52a8cc88e7451a82ab02", "c2f3fe6088c9efd4929588c3e1af065b", "1819d4ea9fbbd5764584758d69c59799", "45af54890812eaec2edf80f532c5411f"]);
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
  assert.equal(await stamp(b), "pending");
  assert.deepEqual(await scalar(ordinary), before);
  // Reapplied in order, the planners are the same as before the undo: text, rights and settings.
  await h.db.query(lateBill.apply);
  assert.deepEqual(await planners(), current);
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
  await h.db.query(lateBill.undo);
  await h.db.query(rollback);
  await h.db.query(migration);
  await h.db.query(lateBill.apply);
  assert.equal(await stamp(rent), "pending");
});

// MGT-185a D. Both contracts initially precede any evidence of occupancy.
async function pair(name = "Lin", start = "2032-01-01") {
  const target = await room();
  const { leaseId: a } = await make(target, "2031-01-01", phone(), "Lin", "2031-12-31");
  const { leaseId: b } = await make(target, start, phone(), name);
  assert.equal(await stamp(b), null);
  return { a, b };
}

test("MGT-185a D late paper and final e-signature protect the next lease before upload", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  for (const paper of [true, false]) {
    const { a, b } = await pair();
    if (paper) assert.ok((await uploadSignedLeasePdf(admin, a, pdf)).invoiceId);
    else assert.equal((await (await prepareLastSignature(a))()).versions[0].status, "completed");
    assert.equal(await stamp(b), "pending");
    assert.equal(await moveInPreview(admin, b), null);
    assert.equal((await uploadSignedLeasePdf(admin, b, pdf)).invoiceId, null);
    await activeWithoutBill(b);
    await rentOnly(b);
  }
});

test("an imported deposit without a number of months shows as an amount on the lease page and the first bill", async () => {
  await bothOn();
  const name = "Import " + randomUUID();
  const result = await commitImportBatch(admin, { fileName: "existing.xlsx", rows: [{ line: 2, propertyName: name,
    address: "台北市大安區測試路" + name, ownerName: "屋主" + name, ownerEmail: "", rentalMode: "整層", unitLabel: "5F", rent: "13500",
    tenantName: name, tenantPhone: phone(), startDate: month + "-01", endDate: "2032-12-31", deposit: "20000", dueDay: "5" }] });
  assert.deepEqual(result.errors, []);
  const id = (await h.db.query("SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.name=$1", [name])).rows[0].id;
  assert.equal(await stamp(id), null);
  const page = await readMgt180Lease(admin, id);
  assert.equal(page.state, "ready");
  assert.deepEqual([page.lease.depositMinor, page.lease.depositMonths], ["2000000", null]);
  const view = await readFullBillPreview(admin, month);
  assert.equal(view.state, "ready");
  const bill = view.rows.find(x => x.leaseId === id);
  assert.ok(bill?.digest);
  assert.deepEqual(breakdownLines(bill, "zh-TW").lines.slice(-2).map(line => [line.label, line.amount]), [["押金", "NT$20,000"], ["合計", "NT$33,500"]]);
  assert.equal(await issue(true, id, bill.digest), "created");
  assert.deepEqual((await h.db.query(`SELECT il.charge_type,il.amount_minor FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id
    WHERE i.lease_id=$1 ORDER BY il.line_no`, [id])).rows, [{ charge_type: "rent", amount_minor: "1350000" }, { charge_type: "deposit", amount_minor: "2000000" }]);
});

test("MGT-185a D importing the earlier lease in a later file holds the existing lease", async () => {
  await bothOn();
  const name = "Import " + randomUUID(), tenantPhone = phone();
  const row = { line: 2, propertyName: name, address: "台北市大安區測試路" + name, ownerName: "合成屋主" + name,
    ownerEmail: "", rentalMode: "整層", unitLabel: "5F", rent: "10000", tenantName: name, tenantPhone, deposit: "20000", dueDay: "5" };
  const load = async (year: number) => {
    const result = await commitImportBatch(admin, { fileName: "existing.xlsx", rows: [
      { ...row, startDate: year + "-01-01", endDate: year + "-12-31" }] });
    assert.deepEqual(result.errors, []);
  };
  await load(2032);
  const b = (await h.db.query("SELECT l.id FROM leases l JOIN properties p ON p.id=l.property_id WHERE p.name=$1", [name])).rows[0].id;
  assert.equal(await stamp(b), null);
  await load(2031);
  assert.equal(await stamp(b), "pending");
  await rentOnly(b);
});

test("MGT-185a D party added or replaced, either tenant role, other tenant, 30/31 days", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  for (const kind of ["added", "replaced", "swap", "other", "30", "31"]) {
    const gap = kind === "30" || kind === "31";
    const { a, b } = await pair(gap ? "Lin" : "Chen", gap ? "2032-01-" + kind : undefined);
    await h.db.query("UPDATE leases SET esign_status='imported' WHERE id=$1", [a]);
    if (!gap) assert.equal(await stamp(b), null);
    if (kind === "added" || kind === "swap") {
      const [to, from] = kind === "added" ? [a, b] : [b, a];
      await h.db.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role)
        SELECT org_id,$1,contact_id,'occupant' FROM lease_parties WHERE lease_id=$2 AND role='primary'`, [to, from]);
      assert.equal(await stamp(b), null);
      await h.db.query("UPDATE lease_parties SET lease_id=lease_id, role='co_tenant' WHERE lease_id=$1 AND role='occupant'", [to]);
    }
    if (kind === "replaced") await h.db.query(`UPDATE lease_parties SET contact_id=
      (SELECT contact_id FROM lease_parties WHERE lease_id=$2 AND role='primary') WHERE lease_id=$1 AND role='primary'`, [a, b]);
    assert.equal(await stamp(b), ["other", "31"].includes(kind) ? null : "pending", kind);
  }
});

test("MGT-185a D room to unit, unit to room and another room in the same unit", async () => {
  await bothOn();
  for (const change of ["whole", "room", "other"]) {
    const first = await room();
    const unit = (await h.db.query("SELECT unit_id FROM rooms WHERE id=$1", [first])).rows[0].unit_id;
    if (change === "room") await h.db.query("UPDATE units SET rental_mode='whole_unit' WHERE id=$1", [unit]);
    const { leaseId: a } = await make(change === "room" ? unit : first, "2031-01-01", phone(), "Lin", "2031-12-31");
    await h.db.query("UPDATE leases SET status='ended',esign_status='imported' WHERE id=$1", [a]);
    if (change !== "other") await h.db.query("UPDATE units SET rental_mode=$2 WHERE id=$1", [unit, change === "room" ? "by_room" : "whole_unit"]);
    const target = change === "whole" ? unit : change === "room" ? first :
      (await h.db.query("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'B') RETURNING id", [ORG_ID, unit])).rows[0].id;
    assert.equal(await stamp((await make(target, "2032-01-01", phone(), "Lin")).leaseId), "pending", change);
  }
});

test("MGT-185a D evidence edits do not reopen a covered decision or a deposit already issued", async () => {
  await bothOn();
  const billed = await pair();
  assert.ok((await uploadSignedLeasePdf(admin, billed.b, pdf)).invoiceId);
  await h.db.query("UPDATE leases SET signed_at=now() WHERE id=$1", [billed.a]);
  assert.equal(await stamp(billed.b), null);
  const { a, b } = await pair();
  await h.db.query("UPDATE leases SET signed_at=now(),terminated_on='2031-10-01' WHERE id=$1", [a]);
  assert.equal(await stamp(b), null);
  await h.db.query("UPDATE leases SET terminated_on=NULL WHERE id=$1", [a]);
  assert.equal(await stamp(b), "pending");
  await h.db.query("UPDATE leases SET status='active' WHERE id=$1", [b]);
  await bothOn();
  await recordDeposit(b, "2032-01-01");
  assert.equal(await stamp(b), "covered");
  await h.db.query("UPDATE leases SET esign_status='fully_signed' WHERE id=$1", [a]);
  assert.equal(await stamp(b), "covered");
  await rentOnly(b, false);
  await h.db.query("UPDATE leases SET status='ended' WHERE id=$1", [a]);
  assert.equal(await stamp(b), "billed");
});

test("MGT-185a AC4/11 busy successor skipped during paper upload is protected by each writer", async () => {
  await bothOn();
  for (const path of ["monthly", "esign", "paper"]) {
    const { a, b } = await pair();
    const sign = path === "esign" ? await prepareLastSignature(b) : null;
    if (path === "monthly") {
      await h.db.query("UPDATE leases SET status='active' WHERE id=$1", [b]);
      await bothOn();
    }
    const stale = path === "monthly" ? await preview(true, b) : null;
    const busy = await h.begin();
    try {
      await busy.query("SELECT id FROM leases WHERE id=$1 FOR UPDATE", [b]);
      assert.ok((await uploadSignedLeasePdf(admin, a, pdf)).invoiceId);
      assert.equal(await stamp(b), null);
    } finally { await h.close(busy); }
    if (stale) {
      assert.equal(stale.amount, "3000000");
      assert.equal(await issue(true, b, stale.digest), "rejected_conflict");
    } else if (sign) assert.equal((await sign()).versions[0].status, "completed");
    else assert.equal((await uploadSignedLeasePdf(admin, b, pdf)).invoiceId, null);
    await activeWithoutBill(b);
    assert.equal(await stamp(b), "pending");
    await rentOnly(b);
  }
});

test("MGT-185a AC11 two connections: earlier signing wins while the later bill owns its lease", async () => {
  const { a, b } = await pair();
  await h.db.query("UPDATE leases SET status='active' WHERE id=$1", [b]);
  await bothOn();
  const stale = await preview(true, b);
  const billing = await h.begin();
  let pending: ReturnType<typeof h.call> | undefined;
  try {
    await billing.query("SET LOCAL statement_timeout='10s'");
    const pid = (await billing.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const sign = await prepareLastSignature(a, undefined, async signing => {
      // The real final signer has issued A's invoice and still owns the unit.
      pending = h.call(billing, "j32_full_bill_issue", [randomUUID(), b, month + "-01", stale.digest]);
      pending.catch(() => undefined);
      for (let i = 0; i < 150; i++) {
        const blocked = await signing.query("SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting", [pid]);
        if (blocked.rows[0].waiting) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail("issue must wait for signing evidence");
    });
    await billing.query("SELECT id FROM leases WHERE id=$1 FOR UPDATE", [b]);
    assert.equal((await sign()).versions[0].status, "completed");
    assert.ok(pending);
    assert.equal((await pending).status, "rejected_conflict");
    await billing.query("COMMIT");
  } finally { await h.close(billing); }
  await activeWithoutBill(b);
  assert.equal(await stamp(b), "pending");
  await rentOnly(b);
});

// Model the previous server. Its move-in writer had no recheck, so the two new
// statements never reach the database here. Everything after them, including the
// invoice insert, is unchanged from the previous release and really runs.
async function previousServer<T>(t: TestContext, attempt: () => Promise<T>, refused?: () => void) {
  const query = Client.prototype.query;
  const mock = t.mock.method(Client.prototype, "query", function (this: Client, sql: string, ...params: unknown[]) {
    if (typeof sql === "string" && (sql.includes("hashtextextended('mgt185a:'") || sql.includes("UPDATE leases SET deposit_hold=NULL")))
      return Promise.resolve({ rows: [{ held: false, org_id: ORG_ID }], rowCount: 1 });
    const result = Reflect.apply(query, this, [sql, ...params]);
    if (typeof sql === "string" && sql.includes("INSERT INTO invoices") && sql.includes("'move_in'")) {
      return result.catch((err: { code: string; message: string }) => {
        if (err.code === "23514" && err.message === "Deposit hold") refused?.();
        throw err;
      });
    }
    return result;
  });
  try { return await attempt(); } finally { mock.mock.restore(); }
}

async function legacyRefusal(t: TestContext, lease: string, attempt: () => Promise<unknown>, hold: string | null = "pending") {
  const snapshot = async () => (await h.db.query(`SELECT l.xmin::text, l.status,l.esign_status,l.signed_at,l.deposit_hold,
    (SELECT array_agg(x.xmin::text ORDER BY x.id) FROM lease_signatures x WHERE x.lease_id=l.id) signatures,
    (SELECT array_agg(x.xmin::text ORDER BY x.id) FROM esign_versions x JOIN esign_cases c ON c.id=x.case_id WHERE c.lease_id=l.id) versions,
    (SELECT array_agg(x.xmin::text ORDER BY x.id) FROM esign_signers x JOIN esign_versions v ON v.id=x.version_id
      JOIN esign_cases c ON c.id=v.case_id WHERE c.lease_id=l.id) signers,
    (SELECT array_agg(id ORDER BY id) FROM app.lease_paper_staged_files WHERE lease_id=l.id) staged,
    (SELECT count(*) FROM app.lease_paper_contracts WHERE lease_id=l.id) contracts,
    (SELECT count(*) FROM app.lease_paper_contract_files) attachments,
    (SELECT count(*) FROM lease_signed_pdfs WHERE lease_id=l.id) pdfs,
    (SELECT count(*) FROM files WHERE org_id=l.org_id) files,
    (SELECT count(*) FROM lease_signature_events) events,
    (SELECT count(*) FROM esign_signature_images) images,
    (SELECT count(*) FROM esign_audit_events) signing_audit,
    (SELECT count(*) FROM app.b001_completion_requirements) proofs,
    (SELECT count(*) FROM audit_log WHERE org_id=l.org_id) audit,
    (SELECT count(*) FROM app.usage_events WHERE org_id=l.org_id) usage_count,
    (SELECT count(*) FROM message_threads WHERE lease_id=l.id) threads,
    (SELECT count(*) FROM notifications WHERE lease_id=l.id) notices,
    (SELECT count(*) FROM invoices WHERE lease_id=l.id) invoices,
    (SELECT count(*) FROM invoice_lines WHERE org_id=l.org_id) lines,
    (SELECT count(*) FROM ledger_transactions WHERE lease_id=l.id) postings,
    (SELECT count(*) FROM ledger_entries WHERE lease_id=l.id) entries
    FROM leases l WHERE id=$1`, [lease])).rows[0];
  const before = await snapshot();
  assert.equal(before.deposit_hold, hold);
  let refused = false;
  await previousServer(t, attempt, () => { refused = true; });
  assert.ok(refused, "the database rejected the legacy move-in insert");
  assert.deepEqual(await snapshot(), before);
}

test("MGT-185a AC6 old server paper refuses cleanly, same upload retries after upgrade", async t => {
  await bothOn();
  await flags({ brand_v3: false });
  const old = (await make(await room())).leaseId;
  await legacyRefusal(t, old, () => assert.rejects(uploadSignedLeasePdf(admin, old, pdf), { cause: { code: "23514" } }));
  assert.equal((await uploadSignedLeasePdf(admin, old, pdf)).invoiceId, null);
  await activeWithoutBill(old);
  await flags({ brand_v3: true });
  const leaseId = (await make(await room())).leaseId;
  const staged = await stagePaperFile3(admin, { requestId: randomUUID(), leaseId, ...pdf });
  assert.ok(staged.ok);
  const form = { leaseId, requestId: randomUUID(), signedOn: "2025-01-01", stagedIds: [staged.stagedId] };
  await legacyRefusal(t, leaseId, async () => {
    assert.equal((await recordPaperContract3(admin, form)).ok, false);
  });
  const saved = await recordPaperContract3(admin, form);
  assert.ok(saved.ok && saved.activated && !saved.invoiceId);
  const replay = await recordPaperContract3(admin, form);
  assert.ok(replay.ok && replay.replayed && replay.contractId === saved.contractId);
  await activeWithoutBill(leaseId);
});

test("MGT-185a AC6 old final signature refuses cleanly, same signer can retry after upgrade", async t => {
  await flags({ brand_v3: false });
  await bothOn();
  const { a, b } = await pair();
  const sign = await prepareLastSignature(b);
  await uploadSignedLeasePdf(admin, a, pdf);
  await legacyRefusal(t, b, () => assert.rejects(sign(), { cause: { code: "23514" } }));
  assert.equal((await sign()).versions[0].status, "completed");
  await activeWithoutBill(b);
});

test("MGT-185a AC6 the previous server is refused even when the warning was skipped, then the new writer completes", async t => {
  await flags({ brand_v3: false });
  await bothOn();
  for (const signature of [false, true]) {
    const { a, b } = await pair();
    const sign = signature ? await prepareLastSignature(b) : null;
    const busy = await h.begin();
    try {
      await busy.query("SELECT id FROM leases WHERE id=$1 FOR UPDATE", [b]);
      await uploadSignedLeasePdf(admin, a, pdf);
    } finally { await h.close(busy); }
    await legacyRefusal(t, b, () => assert.rejects(sign ? sign() : uploadSignedLeasePdf(admin, b, pdf), { cause: { code: "23514" } }), null);
    if (sign) assert.equal((await sign()).versions[0].status, "completed");
    else assert.equal((await uploadSignedLeasePdf(admin, b, pdf)).invoiceId, null);
    await activeWithoutBill(b);
    assert.equal(await stamp(b), "pending");
  }
});

test("MGT-185a D corrected dates, status and unit are fresh evidence", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  for (const [initial, correction] of [
    // Spec-Change: MGT-202, a recorded day can't be removed while the next lease follows (refused below), so the day is corrected instead.
    ["moved_out_on='2031-10-01'", "moved_out_on='2031-12-05'"],
    ["end_date='2031-10-01'", "end_date='2031-12-31'"],
    ["status='cancelled'", "status='ended'"],
    ["status='ended',start_date='2032-01-01',end_date='2032-01-31'", "start_date='2031-12-01'"],
  ]) {
    const { a, b } = await pair();
    await h.db.query(`UPDATE leases SET signed_at=now(),${initial} WHERE id=$1`, [a]);
    assert.equal(await stamp(b), null);
    if (initial.startsWith("moved_out_on")) await assert.rejects(h.db.query("UPDATE leases SET moved_out_on=NULL WHERE id=$1", [a]), { code: "23P01" });
    await h.db.query(`UPDATE leases SET ${correction} WHERE id=$1`, [a]);
    assert.equal(await stamp(b), "pending", correction);
  }
  const target = await room();
  const { leaseId: a } = await make(await room(), "2031-01-01", phone(), "Lin", "2031-12-31");
  const { leaseId: b } = await make(target, "2032-01-01", phone(), "Lin");
  await h.db.query("UPDATE leases SET signed_at=now() WHERE id=$1", [a]);
  assert.equal(await stamp(b), null);
  await h.db.query("UPDATE leases SET target_room_id=$2 WHERE id=$1", [a, target]);
  assert.equal(await stamp(b), "pending");
});

const onUnitKey = (param: string) => `locktype='advisory' AND ((classid::bigint<<32)|objid::bigint)=hashtextextended('mgt185a:'||${param}::text,0)`;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// Run two real writers at once. The first stops at its own COMMIT, holding every
// lock it took, until the second is seen waiting for it. With `skip` the second
// already owns its lease, so the first cannot stamp it and only the unit key is left.
async function overlap<A, B>(t: TestContext, lease: string, first: () => Promise<A>, second: () => Promise<B>, skip = false) {
  const unit = (await h.db.query("SELECT unit_id FROM leases WHERE id=$1", [lease])).rows[0].unit_id;
  const query = Client.prototype.query;
  let stopped!: (pid: number) => void, commit!: () => void, parked!: () => void, resume!: () => void;
  const held = new Promise<number>(resolve => { stopped = resolve; });
  const release = new Promise<void>(resolve => { commit = resolve; });
  const atFile = new Promise<void>(resolve => { parked = resolve; });
  const unpark = new Promise<void>(resolve => { resume = resolve; });
  let taken = false, parking = skip;
  const mock = t.mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    const run = () => Reflect.apply(query, this, args);
    if (parking && typeof args[0] === "string" && args[0].includes("INSERT INTO files")) {
      parking = false;
      parked();
      return unpark.then(run);
    }
    if (args[0] !== "COMMIT" || taken) return run();
    return (async () => {
      const own = await Reflect.apply(query, this, [`SELECT pid FROM pg_locks
        WHERE pid=pg_backend_pid() AND granted AND ${onUnitKey("$1")} LIMIT 1`, [unit]]);
      if (own.rows[0] && !taken) {
        taken = true;
        stopped(own.rows[0].pid);
        await release;
      }
      return run();
    })();
  });
  const start = <T>(run: () => Promise<T>) => { const p = run(); p.catch(() => undefined); return p; };
  let running: Promise<A> | undefined, later: Promise<B> | undefined;
  try {
    if (skip) {
      later = start(second);
      await Promise.race([atFile, later.then(() => assert.fail("the second writer never reached its file"))]);
    }
    running = start(first);
    const pid = await Promise.race([held, running.then(() => assert.fail("the first writer never took the unit key"))]);
    if (skip) resume(); else later = start(second);
    let wait: { unitKey: boolean } | undefined;
    for (let i = 0; i < 250 && !wait; i++) {
      wait = (await h.db.query(`SELECT coalesce(${onUnitKey("$2")},false) AS "unitKey"
        FROM pg_locks WHERE NOT granted AND $1::int=ANY(pg_blocking_pids(pid)) LIMIT 1`, [pid, unit])).rows[0];
      if (!wait) await sleep(20);
    }
    assert.ok(wait, "the second writer must wait for the first");
    commit();
    return { first: await running, second: await later!, unitKey: wait.unitKey };
  } finally {
    commit();
    resume();
    await Promise.allSettled([running, later]);
    mock.mock.restore();
  }
}

/** The later lease `b` with no hold, and the real writer that records its earlier lease. */
async function lateRecord(kind: "paper" | "signature" | "import"): Promise<{ b: string; record: () => Promise<unknown> }> {
  if (kind !== "import") {
    const { a, b } = await pair();
    return { b, record: kind === "paper" ? () => uploadSignedLeasePdf(admin, a, pdf) : await prepareLastSignature(a) };
  }
  const name = "Import " + randomUUID();
  const load = async (year: number, tenantName: string) => {
    const result = await commitImportBatch(admin, { fileName: "existing.xlsx", rows: [{ line: 2, propertyName: name,
      address: "台北市大安區測試路" + name, ownerName: "合成屋主" + name, ownerEmail: "", rentalMode: "整層", unitLabel: "5F", rent: "10000",
      tenantName, tenantPhone: phone(), startDate: year + "-01-01", endDate: year + "-12-31", deposit: "20000", dueDay: "5" }] });
    assert.deepEqual(result.errors, []);
  };
  await load(2030, "Another tenant " + randomUUID());
  const unit = (await h.db.query("SELECT u.id FROM units u JOIN properties p ON p.id=u.property_id WHERE p.name=$1", [name])).rows[0].id;
  const { leaseId: b } = await make(unit, "2032-01-01", phone(), name);
  assert.equal(await stamp(b), null);
  return { b, record: () => load(2031, name) };
}

async function firstBill(lease: string) {
  return (await h.db.query(`SELECT i.id,i.xmin::text,i.status,i.total_minor,
    (SELECT array_agg(il.xmin::text||' '||il.charge_type||' '||il.amount_minor ORDER BY il.line_no) FROM invoice_lines il WHERE il.invoice_id=i.id) lines,
    (SELECT array_agg(e.account::text||' '||e.amount_minor ORDER BY e.id) FROM ledger_entries e WHERE e.invoice_id=i.id) entries
    FROM invoices i WHERE i.lease_id=$1 ORDER BY i.id`, [lease])).rows;
}

for (const kind of ["paper", "signature", "import"] as const) {
  test(`MGT-185a AC11 check and bill are one step, both orders: ${kind}`, async t => {
    await flags({ brand_v3: false });
    for (const monthly of [false, true]) for (const evidenceFirst of [true, false]) {
      await bothOn();
      const label = `${kind} monthly=${monthly} evidenceFirst=${evidenceFirst}`;
      const { b, record } = await lateRecord(kind);
      let digest = "";
      if (monthly) {
        await h.db.query("UPDATE leases SET status='active' WHERE id=$1", [b]);
        await bothOn();
        const p = await preview(true, b);
        assert.equal(p.amount, "3000000", label);
        digest = p.digest;
      }
      const bill = async () => monthly ? issue(true, b, digest) : (await uploadSignedLeasePdf(admin, b, pdf)).invoiceId;
      if (evidenceFirst) {
        const out = await overlap(t, b, record, bill);
        // The monthly writer waits for the unit key. The paper writer waits
        // earlier, for its own lease row, which the evidence has just stamped.
        assert.equal(out.unitKey, monthly, label);
        assert.equal(out.second, monthly ? "rejected_conflict" : null, label);
        await activeWithoutBill(b);
        assert.equal(await stamp(b), "pending", label);
      } else {
        const out = await overlap(t, b, bill, record);
        assert.equal(out.unitKey, true, label);
        if (monthly) assert.equal(out.first, "created", label); else assert.ok(out.first, label);
        const [only, ...more] = await firstBill(b);
        assert.equal(more.length, 0, label);
        assert.equal(only.total_minor, "3000000", label);
        assert.equal(only.lines.length, 2, label);
        assert.equal(await stamp(b), null, label);
      }
    }
  });
}

test("MGT-185a AC11 a paper bill that already owns its lease still waits on the unit key", async t => {
  await flags({ brand_v3: false });
  await bothOn();
  const { b, record } = await lateRecord("paper");
  const out = await overlap(t, b, record, () => uploadSignedLeasePdf(admin, b, pdf), true);
  assert.equal(out.unitKey, true);
  assert.equal(out.second.invoiceId, null);
  await activeWithoutBill(b);
  assert.equal(await stamp(b), "pending");
  await rentOnly(b);
});

test("MGT-185a AC9/11 later evidence never changes an issued deposit bill, and only a void lets the hold return", async () => {
  await enableFlag("lease_end_invoices");
  for (const kind of ["paper", "signature", "import"] as const) {
    await flags({ brand_v3: false });
    await bothOn();
    const { b, record } = await lateRecord(kind);
    const { invoiceId } = await uploadSignedLeasePdf(admin, b, pdf);
    assert.ok(invoiceId);
    const before = await firstBill(b);
    assert.equal(before[0].total_minor, "3000000");
    await record();
    assert.deepEqual(await firstBill(b), before, kind);
    assert.equal(await stamp(b), null);
    // Part 1 shows staff nothing here. This pins the known gap in the doc.
    const view = await readFullBillPreview(admin, month);
    assert.equal(view.state, "ready");
    assert.ok(!view.held?.some(x => x.leaseId === b));
    await flags({ brand_v3: true });
    const stop = async () => {
      const c = await h.begin();
      try {
        const result = await h.call(c, "b124_stop_bill", [randomUUID(), b, "2032-01-01", "void", "Test", [invoiceId]]);
        await c.query("COMMIT");
        return result;
      } finally { await h.close(c); }
    };
    assert.deepEqual({ ...await stop() }, { status: "ineligible", code: "not_ended", replayed: false });
    assert.deepEqual(await firstBill(b), before, kind);
    await h.db.query("UPDATE leases SET status='ended',end_date='2032-01-31' WHERE id=$1", [b]);
    assert.equal((await stop()).status, "stopped");
    assert.equal((await h.db.query("SELECT app.mgt185a_due(l) AS due FROM leases l WHERE id=$1", [b])).rows[0].due, true);
    await assert.rejects(previousBill(b, "deposit"), /deposit hold/i);
  }
  await flags({ brand_v3: false, lease_end_invoices: false });
});

test("MGT-185a way back: undo restores the previous functions and the previous bill writers charge the deposit again", async t => {
  await flags({ brand_v3: false });
  await bothOn();
  const undo = readFileSync("scripts/rollback/20261231234960_mgt185a_deposit_hold.sql", "utf8");
  const functions = async () => (await h.db.query(`SELECT p.oid::regprocedure::text AS name, md5(p.prosrc) AS body, pg_get_functiondef(p.oid) AS definition,
      p.proacl::text AS acl, p.proowner::regrole::text AS owner, p.proconfig AS config, p.provolatile AS volatility
    FROM pg_proc p WHERE p.pronamespace='app'::regnamespace
      AND p.proname IN ('j32_full_bill_issue','j32_full_bill_plan','j32_full_bill_plans','j32_plan_row') ORDER BY p.proname`)).rows;
  const leftovers = async () => (await h.db.query(`SELECT proname::text AS name FROM pg_proc WHERE proname LIKE '%mgt185a%'
    UNION ALL SELECT tgname::text FROM pg_trigger WHERE tgname LIKE '%mgt185a%'
    UNION ALL SELECT relname::text FROM pg_class WHERE relname LIKE '%mgt185a%'
    UNION ALL SELECT attname::text FROM pg_attribute WHERE attrelid='public.leases'::regclass AND attname='deposit_hold' AND NOT attisdropped`)).rows;
  const monthly = await active();
  assert.equal(await stamp(monthly), "pending");
  const paper = await pair(), signed = await pair();
  const sign = await prepareLastSignature(signed.b);
  for (const { a, b } of [paper, signed]) {
    await uploadSignedLeasePdf(admin, a, pdf);
    assert.equal(await stamp(b), "pending");
  }
  await bothOn();
  let applied = true;
  await h.db.query(lateBill.undo);
  try {
    await h.db.query(undo);
    applied = false;
    const previous = await functions();
    // The migration refuses to run unless it finds exactly these four bodies.
    assert.deepEqual(previous.map(f => f.body), ["0b27abfcf75a52a8cc88e7451a82ab02", "c2f3fe6088c9efd4929588c3e1af065b",
      "1819d4ea9fbbd5764584758d69c59799", "45af54890812eaec2edf80f532c5411f"]);
    assert.equal(previous[3].volatility, "i");
    assert.deepEqual(await leftovers(), []);
    await h.db.query(migration);
    applied = true;
    assert.equal(await stamp(paper.b), "pending");
    assert.notDeepEqual(await functions(), previous);
    await h.db.query(undo);
    applied = false;
    assert.deepEqual(await functions(), previous);
    assert.deepEqual(await leftovers(), []);

    const plan = (await h.db.query("SELECT app.j32_full_bill_plan($1,$2,$3,current_date) AS plan", [ORG_ID, monthly, month + "-01"])).rows[0].plan;
    assert.equal(plan.totalMinor, "3000000");
    assert.equal(await issue(true, monthly, plan.digest), "created");
    assert.ok((await previousServer(t, () => uploadSignedLeasePdf(admin, paper.b, pdf))).invoiceId);
    assert.equal((await previousServer(t, sign)).versions[0].status, "completed");
    for (const lease of [monthly, paper.b, signed.b]) {
      const bills = await firstBill(lease);
      assert.equal(bills.length, 1);
      assert.equal(bills[0].total_minor, "3000000");
      assert.ok(bills[0].lines.some((line: string) => line.endsWith(" deposit 2000000")));
      assert.ok(bills[0].entries.length >= 3);
    }
  } finally {
    if (!applied) await h.db.query(migration);
    await h.db.query(lateBill.apply);
  }
  // A deposit billed while the release was undone is not asked about again.
  for (const lease of [monthly, paper.b, signed.b]) assert.equal(await stamp(lease), null);
});

/** 「取消租約」 on the lease page (MGT-190), with the version the page would show. */
async function cancel(leaseId: string) {
  const version = await tx(admin.userId, async c => {
    const offer = await cancelOfferOn(c, ORG_ID, leaseId, await leaseTermsFactsOn(c, ORG_ID, leaseId));
    assert.ok(offer && !("blocked" in offer));
    return offer.version;
  }, requireOrgScope(admin));
  await cancelLease(admin, { leaseId, version, reason: "Test", idempotencyKey: randomUUID() });
}

test("MGT-185a D a lease cancelled before everyone signed is not an earlier lease: the new one signs in the app and gets its first bill", async () => {
  const setting = process.env.ESIGN_ENABLED;
  process.env.ESIGN_ENABLED = "true";
  try {
    for (const partlySigned of [false, true]) for (const start of ["2032-01-01", "2032-02-01"]) {
      const label = `partlySigned=${partlySigned} start=${start}`;
      await flags({ brand_v3: false });
      await bothOn();
      const target = await room(), tel = phone();
      const { leaseId: old } = await make(target, "2032-01-01", tel, "Lin");
      if (partlySigned) await prepareLastSignature(old); // The owner has signed, the tenant has not.
      await flags({ brand_v3: true });
      await cancel(old);
      assert.equal((await h.db.query("SELECT status FROM leases WHERE id=$1", [old])).rows[0].status, "cancelled", label);
      await flags({ brand_v3: false });
      const { leaseId } = await make(target, start, tel, "Lin");
      assert.equal(await stamp(leaseId), null, label);
      assert.equal((await (await prepareLastSignature(leaseId))()).versions[0].status, "completed", label);
      assert.equal(await stamp(leaseId), null, label);
      const bills = await firstBill(leaseId);
      assert.equal(bills.length, 1, label);
      assert.equal(bills[0].status, "open", label);
      assert.equal(bills[0].total_minor, "3000000", label);
      assert.deepEqual(bills[0].lines.map((line: string) => line.replace(/^\d+ /, "")), ["rent 1000000", "deposit 2000000"], label);
    }
  } finally {
    if (setting === undefined) delete process.env.ESIGN_ENABLED; else process.env.ESIGN_ENABLED = setting;
  }
});

test("MGT-185a D/AC7 two people with one name: 押金 tab, 「記錄收到押金」 settles the hold for that lease only", async () => {
  await flags({ brand_v3: false });
  await bothOn();
  // Same name and unit, different contact and phone. Nothing says they are one person.
  const { a, b } = await pair();
  const other = await pair();
  for (const earlier of [a, other.a]) await uploadSignedLeasePdf(admin, earlier, pdf);
  for (const held of [b, other.b]) assert.equal(await stamp(held), "pending");
  await bothOn(); // The property now has an active lease, so the fixture names who keeps its deposits.
  // 查看租約 in the bill preview opens the 押金 tab. Its button 「記錄收到押金」 has 收到日期 and 金額, then 「儲存」.
  const saved = await receiptAction(admin, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: b,
    receivedOn: "2032-01-01", amountMinor: "2000000", expectedSourceRevision: "0" } }));
  assert.equal(saved.status, "saved");
  assert.equal(await stamp(b), "covered");
  assert.equal(await stamp(other.b), "pending");
  // The answer settles the deposit. In part 1 it does not reopen in-app signing.
  await assert.rejects(prepareLastSignature(b), { reason: "Held lease requires paper" });
  assert.equal((await uploadSignedLeasePdf(admin, b, pdf)).invoiceId, null);
  await rentOnly(b, false);
  assert.equal(await stamp(b), "billed");
  assert.equal(await stamp(other.b), "pending");
  const view = await readFullBillPreview(admin, month);
  assert.equal(view.state, "ready");
  assert.ok(!view.held?.some(x => x.leaseId === b));
  assert.ok(view.held?.some(x => x.leaseId === other.b && x.pending));
  assert.equal((await uploadSignedLeasePdf(admin, other.b, pdf)).invoiceId, null);
});
