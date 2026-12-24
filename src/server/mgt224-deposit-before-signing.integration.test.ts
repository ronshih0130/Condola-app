// MGT-224 on a disposable clone, with the real writers: a deposit recorded while the lease waits for its signatures is not
// billed again by the first bill, and what was paid on the bill and before it adds up at move-out.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantBillDetails, tenantHomeSentence } from "../components/v3/tenant/home";
import { BillFacts } from "../components/v4/tenant-bill";
import { tenantHomeView } from "./b090-tenant-home";
import { tenantPayView } from "./b090-tenant-pay";
import { readReceipts, receiptAction, type BillDepositState } from "./b011-receipts";
import { buildStoredConsent } from "./consent";
import { openSettlement } from "./deposit-settlement";
import { confirmPayment, createLease, createProperty, uploadSignedLeasePdf } from "./domain";
import { EsignRepo } from "./esign/repo";
import { joinSigners } from "./esign/signing-party-fixture";
import { confirmedPayment } from "./mgt195-after-confirm";
import { issueMoveInInvoice } from "./move-in-invoice";
import { moveInPreview } from "./move-in-preview";
import { recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { ORG_ID, USERS, scheduleHarness } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
let h: Awaited<ReturnType<typeof scheduleHarness>>;
let admin: Session;
const pdf = { bytes: Buffer.from("%PDF-1.4\nfixture\n%%EOF\n"), fileName: "signed.pdf" };
const RENT = 1000000, DEPOSIT = 2000000;
const phone = () => "09" + Math.floor(1e7 + Math.random() * 8e7);
const flags = (values: Record<string, boolean>) => h.db.query("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, values]);

test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "staff@example.com", name: "Synthetic", kind: "staff", role: "admin",
    orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
  for (const key of ["billing_previews", "monthly_rent_posting", "id_sign_gate_v2", "deposit_settlement", "tenant_payment_history"]) {
    await h.db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
    await flags({ [key]: true });
  }
  await flags({ esign: true, paper_contract_v3: true });
});
test.after(async () => { await h?.cleanup(); });

/** A normal new lease from the real form: it starts later, nothing is billed, nobody had it before, two months of deposit. */
async function newLease() {
  const property = await createProperty(admin, { name: "Test " + randomUUID(), city: "台北市", district: "大安區", street: "測試路3號", currency: "TWD", ownerMode: "new",
    ownerName: "合成屋主", ownerPhone: phone(), ownerEmail: randomUUID() + "@example.com", canViewTenantPhone: false, unitLabel: "3F", floor: "3", rentalMode: "by_room",
    rooms: [{ label: "A", roomType: "suite", baseRentMajor: RENT / 100 }] } as never);
  const { leaseId } = await createLease(admin, { roomId: property.roomIds[0], tenantName: "林", tenantPhone: phone(), tenantEmail: randomUUID() + "@example.com", lineUserId: "",
    startDate: "2032-01-01", endDate: "2032-12-31", rentMajor: RENT / 100, depositMonths: 2, depositReason: "", dueDay: 5, splitMethod: "even", periodStart: "2032-01-01",
    periodEnd: "2032-12-31", billTotalMajor: null, usageKwh: null, rateMajor: null, rateSource: "bill_average", overrideReason: "", subUsages: [] });
  assert.deepEqual((await h.db.query("SELECT status::text, deposit_hold, deposit_amount_minor::text AS deposit FROM leases WHERE id=$1", [leaseId])).rows,
    [{ status: "pending_signature", deposit_hold: null, deposit: String(DEPOSIT) }]);
  return leaseId;
}
/** 記錄收到押金, through the writer the 押金 page uses. */
async function record(leaseId: string, amount: number) {
  const c = await h.begin();
  try {
    const answer = await h.call(c, "b011_receipt_write", [randomUUID(), leaseId, null, null, "2026-12-05", String(amount), "bank_transfer", null, false, null, null, null]);
    assert.equal(answer.status, "saved");
    await c.query("COMMIT");
    return answer as unknown as { receiptId: string; revision: number };
  } finally { await h.close(c); }
}
/** Everyone but the last person has signed online; the answer completes the signing. */
async function online(leaseId: string) {
  const repo = new EsignRepo({ check: async () => true }, undefined, () => true);
  const staff = { ...admin, kind: "staff" as const }, caseId = randomUUID(), versionId = randomUUID();
  await joinSigners(h.db, leaseId, { owner: [USERS.owner], tenant: [USERS.tenant] });
  let state = await repo.createCase(staff, { leaseId, caseId, versionId, body: "Synthetic contract", pdfBytes: pdf.bytes,
    signers: [{ id: USERS.owner, role: "owner", email: "owner@example.com" }, { id: USERS.tenant, role: "tenant", email: "tenant@example.com" }] });
  const at = new Date().toISOString(), expiresAt = new Date(Date.now() + 86400000).toISOString();
  await repo.apply(staff, caseId, { type: "send", versionId, at, presumedConsentDeadline: expiresAt, termsVersion: "fixture" });
  const step = async (kind: "owner" | "tenant") => {
    const signerId = USERS[kind], actor = { ...admin, userId: signerId, sessionId: h.sessions[kind], kind, role: null };
    await repo.apply(actor, caseId, { type: "consent", versionId, signerId, kind: "explicit", at });
    await repo.apply(actor, caseId, { type: "issue_identity", versionId, signerId, method: "email", expiresAt, attemptCap: 3, at });
    await repo.recordEmailStep(actor, caseId, { versionId, signerId, response: "fixture", at });
    await repo.apply(actor, caseId, { type: "review", versionId, signerId, scrolledToEnd: true, at });
    return () => repo.recordSignature(actor, caseId, { versionId, signerId, at, documentDigest: state.versions[0].documentDigest,
      strokes: [[{ x: 0, y: 0 }, { x: 8, y: 12 }, { x: 20, y: 4 }]], imageBytes: Buffer.from("fixture-image"), ip: "127.0.0.1", device: "fixture", userAgent: "fixture",
      finalPdfBytes: kind === "tenant" ? Buffer.from("%PDF-1.4 signed") : undefined });
  };
  state = await (await step("owner"))();
  const last = await step("tenant");
  return async () => { assert.equal((await last()).versions[0].status, "completed"); };
}
/** The three ways a new lease comes into force. Each prepares everything and answers with its last step. */
const ways = {
  "a paper contract": async (leaseId: string) => {
    await flags({ brand_v3: true });
    const stage = await stagePaperFile3(admin, { requestId: randomUUID(), leaseId, ...pdf });
    assert.ok(stage.ok);
    return async () => {
      const saved = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId, signedOn: "2026-12-06", stagedIds: [stage.stagedId] });
      assert.ok(saved.ok && saved.activated);
    };
  },
  "the older paper upload": async (leaseId: string) => {
    await flags({ brand_v3: false });
    return async () => { assert.equal((await uploadSignedLeasePdf(admin, leaseId, pdf)).activated, true); };
  },
  "an online signing": async (leaseId: string) => { await flags({ brand_v3: false }); return online(leaseId); },
} as const;
type Way = keyof typeof ways;
const all = Object.keys(ways) as Way[];
/** The first bill as it is stored: its lines, its total, and what the ledger holds as deposit. */
async function firstBill(leaseId: string) {
  const rows = (await h.db.query(`SELECT i.id::text, i.status::text, i.total_minor::text AS total,
      (SELECT jsonb_object_agg(l.charge_type, l.amount_minor) FROM invoice_lines l WHERE l.invoice_id=i.id) AS lines,
      (SELECT coalesce(sum(-e.amount_minor),0)::text FROM ledger_entries e WHERE e.invoice_id=i.id AND e.account='deposits_held') AS held
    FROM invoices i WHERE i.lease_id=$1 AND i.source='move_in' AND i.status<>'void'`, [leaseId])).rows;
  assert.equal(rows.length, 1, "one first bill");
  assert.equal((await h.db.query("SELECT status::text FROM leases WHERE id=$1", [leaseId])).rows[0].status, "active");
  return rows[0] as { id: string; status: string; total: string; lines: Record<string, number>; held: string };
}
const shown = ({ total, lines, held }: Awaited<ReturnType<typeof firstBill>>) => ({ total, lines, held });

for (const way of all) test(`MGT-224: ${way}, no deposit recorded: the first bill has the whole deposit, as today`, async () => {
  const lease = await newLease();
  await (await ways[way](lease))();
  assert.deepEqual(shown(await firstBill(lease)), { total: String(RENT + DEPOSIT), lines: { rent: RENT, deposit: DEPOSIT }, held: String(DEPOSIT) });
});

for (const way of all) test(`MGT-224-AC1: ${way}, the whole deposit is recorded first: the first bill has no deposit`, async () => {
  const lease = await newLease();
  await record(lease, DEPOSIT);
  await (await ways[way](lease))();
  assert.deepEqual(shown(await firstBill(lease)), { total: String(RENT), lines: { rent: RENT }, held: "0" }, "the recorded deposit is billed again");
});

const PART = 1400000, REST = DEPOSIT - PART;
const partly = { agreedMinor: DEPOSIT, paidMinor: PART, dueMinor: REST };
/** What the preview shows, in the shape of the stored bill. */
async function preview(leaseId: string) {
  const read = await moveInPreview(admin, leaseId);
  if (!read || read.kind === "unavailable") assert.fail("no preview");
  return { kind: read.kind, total: String(read.totalMinor), lines: Object.fromEntries(read.lines.map(line => [line.type, line.amount])), deposit: read.deposit };
}
/** The 押金 tab: what is open on no bill, and the bill it still asks to record. */
async function tab(leaseId: string) {
  const view = await readReceipts(admin, async () => leaseId);
  assert.equal(view.status, "ready");
  const { openMinor, unrecordedMinor } = view.billDeposit as BillDepositState;
  return { open: openMinor, unrecorded: unrecordedMinor, bill: (view.paidDepositBill as { amountMinor: string } | undefined)?.amountMinor ?? null };
}
/** The tenant reports the first bill, all of it or `amount`, and staff confirm it. */
async function pay(leaseId: string, amount?: number) {
  const { id } = (await h.db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,payer_account_last5,submitted_by)
    SELECT l.org_id,l.property_id,l.id,lp.contact_id,l.currency,coalesce($3::bigint,i.balance_minor),'2026-12-07','bank_transfer','submitted','tenant_portal','12345',$2
    FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN invoices i ON i.lease_id=l.id AND i.status='open' WHERE l.id=$1 RETURNING id`, [leaseId, USERS.tenant, amount ?? null])).rows[0];
  await confirmPayment(admin, id, { source: "staff_ui" });
  assert.equal((await firstBill(leaseId)).status, amount ? "partially_paid" : "paid");
  return id as string;
}
const voidReceipt = async (leaseId: string, receiptId: string) => assert.equal((await receiptAction(admin, async () => ({ action: "void",
  form: { requestId: randomUUID(), leaseId, receiptId, expectedRevision: 1, reason: "Synthetic" } }))).status, "saved");
async function active(way: Way, ...amounts: number[]) {
  const lease = await newLease(), receipts: string[] = [];
  for (const amount of amounts) receipts.push((await record(lease, amount)).receiptId);
  await (await ways[way](lease))();
  return { lease, receipts };
}
const change = async (leaseId: string, receiptId: string, amount: number) => assert.equal((await receiptAction(admin, async () => ({ action: "correct",
  form: { requestId: randomUUID(), leaseId, receiptId, expectedRevision: 1, receivedOn: "2026-12-05", amountMinor: String(amount), method: "bank_transfer" } }))).status, "saved");
const afterConfirm = async (payment: string) => (await confirmedPayment(admin, payment))!.deposit;
/** Answers once `pid` holds up somebody else. */
async function holdsUp(pid: number) {
  for (let i = 0; i < 200; i++) {
    if ((await h.db.query("SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [pid])).rowCount) return;
    await new Promise(done => setTimeout(done, 50));
  }
  assert.fail("nobody waited");
}

for (const way of all) test(`MGT-224-AC1/AC2: ${way}: the preview shows what the bill then shows, before and after`, async () => {
  for (const [amount, due, deposit] of [[PART, REST, partly], [DEPOSIT, 0, { agreedMinor: DEPOSIT, paidMinor: DEPOSIT, dueMinor: 0 }]] as const) {
    const lease = await newLease();
    assert.equal((await preview(lease)).deposit, null, "nothing recorded: nothing to explain");
    await record(lease, amount);
    const last = await ways[way](lease), before = await preview(lease);
    const lines = due ? { rent: RENT, deposit: due } : { rent: RENT };
    assert.deepEqual(before, { kind: "estimate", total: String(RENT + due), lines, deposit });
    await last();
    assert.deepEqual(shown(await firstBill(lease)), { total: before.total, lines, held: String(due) });
    assert.deepEqual(await preview(lease), { ...before, kind: "issued" });
  }
});

/** More than agreed, with the page's second step. */
async function recordMore(leaseId: string, amount: number) {
  const c = await h.begin();
  try {
    const current = (await h.db.query("SELECT coalesce((SELECT source_revision FROM app.deposit_receipt_state WHERE lease_id=$1),0)::text AS revision", [leaseId])).rows[0].revision;
    assert.equal((await h.call(c, "b011_receipt_write", [randomUUID(), leaseId, null, null, "2026-12-05", String(amount), "cash", null, true, current, String(DEPOSIT), null])).status, "saved");
    await c.query("COMMIT");
  } finally { await h.close(c); }
}
/** Every amount the first bill can meet: what is recorded before the signing, and the deposit the bill then has. */
const amounts: Record<string, { before: (leaseId: string) => Promise<unknown>; deposit: number }> = {
  "nothing recorded": { before: async () => {}, deposit: DEPOSIT },
  "all recorded": { before: lease => record(lease, DEPOSIT), deposit: 0 },
  "part recorded": { before: lease => record(lease, PART), deposit: REST },
  "part recorded, in two receipts": { before: async lease => { await record(lease, 500000); await record(lease, PART - 500000); }, deposit: REST },
  "more recorded than agreed": { before: async lease => { await record(lease, PART); await recordMore(lease, PART); }, deposit: 0 },
  "recorded in full, then voided": { before: async lease => voidReceipt(lease, (await record(lease, DEPOSIT)).receiptId), deposit: DEPOSIT },
};
for (const way of all) test(`MGT-224-AC1/AC2: ${way}: what is recorded before the signing, and the first bill`, async t => {
  for (const [name, { before, deposit }] of Object.entries(amounts)) {
    const lease = await newLease();
    await before(lease);
    await (await ways[way](lease))();
    const bill = await firstBill(lease), lines = deposit ? { rent: RENT, deposit } : { rent: RENT };
    assert.deepEqual(shown(bill), { total: String(RENT + deposit), lines, held: String(deposit) }, name);
    t.diagnostic(`${way} | ${name} | deposit on the bill ${(bill.lines.deposit ?? 0) / 100} | bill ${Number(bill.total) / 100}`);
  }
});

/** Somebody on the lease with an account of their own. The first signer is the contact the lease was made with. */
async function reads(lease: string, role: "primary" | "co_tenant" | "occupant"): Promise<Session> {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await h.db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, randomUUID() + "@example.test"]);
  await h.db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await h.db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
    [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  if (role === "primary") await h.db.query("UPDATE contacts c SET user_id=$2 FROM lease_parties p WHERE p.lease_id=$1 AND p.role='primary' AND p.contact_id=c.id", [lease, userId]);
  else await h.db.query(`WITH c AS (INSERT INTO contacts(org_id,is_tenant,display_name,user_id) VALUES($1,true,'Synthetic',$2) RETURNING id)
    INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$3,c.id,$4::lease_party_role FROM c`, [ORG_ID, userId, lease, role]);
  return { ...admin, userId, sessionId, kind: "tenant", role: null, consent };
}

test("MGT-224-AC2: the tenant sees how the rest was worked out, and nothing extra on a bill with the whole deposit", async () => {
  // Loaded here, so that on code without this module only this test fails and the others show the bug itself.
  const reader = await import("./mgt224-tenant-deposit").catch(() => null);
  assert.ok(reader, "the tenant isn't told how the rest was worked out");
  const { tenantDepositRest } = reader;
  for (const [amounts, rest] of [[[PART], { paidMinor: PART, restMinor: REST }], [[], undefined]] as const) {
    const { lease, receipts } = await active("a paper contract", ...amounts);
    const tenant = await reads(lease, "primary");
    assert.deepEqual(await tenantDepositRest(tenant, lease), rest);
    for (const view of [await tenantHomeView(tenant, lease), await tenantPayView(tenant, lease)]) {
      if (view.state !== "ready") assert.fail(view.state);
      assert.equal(view.detail?.balanceMinor, RENT + (rest?.restMinor ?? DEPOSIT));
      assert.deepEqual(view.detail.depositRest, rest);
    }
    assert.deepEqual((await preview(lease)).deposit, rest ? partly : null);
    if (rest) {
      await voidReceipt(lease, receipts[0]);
      assert.equal(await tenantDepositRest(tenant, lease), undefined, "the tenant is still told that the voided part was paid");
      assert.equal((await preview(lease)).deposit, null, "staff are still told that the voided part was paid");
      await record(lease, PART);
      assert.deepEqual([await tenantDepositRest(tenant, lease), (await preview(lease)).deposit], [rest, partly], "recorded again");
    }
    assert.equal(await tenantDepositRest({ ...tenant, userId: USERS.tenant, sessionId: h.sessions.tenant }, lease), undefined, "nobody else's lease");
  }
});

test("MGT-224-AC2: on a shared lease only a signer who may read the bill reads what was paid before it", async () => {
  const { lease } = await active("a paper contract", PART);
  const people = { primary: await reads(lease, "primary"), co_tenant: await reads(lease, "co_tenant"), occupant: await reads(lease, "occupant") };
  const sentence = "押金 NT$20,000，簽約前已付 NT$14,000，這張帳單應繳 NT$6,000。";
  const bills = (await h.db.query("SELECT to_char(coalesce(period_start,due_date),'YYYY-MM') AS month,due_date::text AS due FROM invoices WHERE lease_id=$1", [lease])).rows;
  assert.equal(bills.length, 1, "the lease has exactly one bill");
  const { month, due: dueOn } = bills[0];
  /** The deposit on the bill, as one person sees it on both pages, and the sentence in both designs. Null: only the lease's total. */
  const sees = async (role: keyof typeof people) => {
    const seen = [];
    for (const view of [await tenantHomeView(people[role], lease), await tenantPayView(people[role], lease)]) {
      if (view.state !== "ready") assert.fail(`${role}: ${view.state}`);
      // Somebody else's bill: a signer reads its total, month and due date (MGT-204-AC7), anybody else the total.
      if (!view.detail?.rows.length) {
        const headline = "headline" in view ? view.headline : view.pay.headline;
        assert.deepEqual(headline, role === "co_tenant" ? { kind: "due", month, amountMinor: RENT + REST, dueOn } : { kind: "total_due", amountMinor: RENT + REST }, `${role}: the total`);
        assert.match(tenantHomeSentence(headline, "TWD", "zh-TW", "Synthetic", "Synthetic"), /NT\$16,000/, role);
        // Everything the page is drawn from: no part of the deposit is in it.
        for (const amount of [PART, DEPOSIT, REST]) assert.doesNotMatch(JSON.stringify(view), new RegExp(`\\b${amount}\\b`), `${role} gets ${amount / 100}`);
      }
      if (!view.detail) {
        seen.push(null);
        continue;
      }
      assert.equal(view.detail.balanceMinor, RENT + REST, role);
      for (const View of [TenantBillDetails, BillFacts]) {
        const html = renderToStaticMarkup(createElement(View, { detail: view.detail, currency: "TWD", locale: "zh-TW" }));
        seen.push({ deposit: view.detail.rows.find(row => row.key === "deposit")?.amountMinor, told: html.includes(sentence) });
        if (!html.includes(sentence)) assert.doesNotMatch(html, /簽約前|14,000|20,000/, role);
      }
    }
    return seen;
  };
  const told = { deposit: REST, told: true }, bill = { deposit: REST, told: false };
  // The first bill is addressed to the first signer. The others may read only the lease's total (F-20).
  assert.deepEqual(await sees("primary"), [told, told, told, told], "the signer the bill is for isn't told");
  const total = { deposit: undefined, told: false };
  assert.deepEqual(await sees("co_tenant"), [total, total, total, total], "co_tenant reads somebody else's bill");
  assert.deepEqual(await sees("occupant"), [null, null], "occupant reads somebody else's bill");
  // A bill that is addressed to nobody can be read by everybody on the lease.
  await h.db.query("UPDATE invoices SET bill_to_contact_id=NULL WHERE lease_id=$1", [lease]);
  for (const role of ["primary", "co_tenant"] as const) assert.deepEqual(await sees(role), [told, told, told, told], `${role} isn't told`);
  assert.deepEqual(await sees("occupant"), [bill, bill, bill, bill], "the occupant, who didn't sign, reads what a signer paid");
});

for (const way of all) for (const [amount, due] of [[DEPOSIT, 0], [PART, REST]]) test(`MGT-224-AC4: ${way} waits for a receipt of ${amount / 100} that is being saved, and the bill counts it`, async () => {
  const lease = await newLease(), last = await ways[way](lease), c = await h.begin();
  try {
    assert.equal((await h.call(c, "b011_receipt_write", [randomUUID(), lease, null, null, "2026-12-05", String(amount), "bank_transfer", null, false, null, null, null])).status, "saved");
    const signing = last();
    signing.catch(() => {});
    await holdsUp((await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
    await c.query("COMMIT");
    await signing;
  } finally { await h.close(c); }
  assert.deepEqual(shown(await firstBill(lease)), { total: String(RENT + due), lines: due ? { rent: RENT, deposit: due } : { rent: RENT }, held: String(due) },
    "the receipt it waited for is missing");
  assert.deepEqual(await tab(lease), { open: "0", unrecorded: String(due), bill: null });
});

test("MGT-224-AC4: a receipt that arrives while the bill is being made is saved after it and counts for the bill's deposit", async () => {
  const lease = await newLease(), c = new Client({ connectionString: process.env.DATABASE_URL });
  let bill: string | null = null;
  await c.connect();
  try {
    await c.query("BEGIN");
    bill = await issueMoveInInvoice(c, lease, USERS.admin);
    const saving = record(lease, PART);
    saving.catch(() => {});
    await holdsUp((await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
    await c.query("COMMIT");
    await saving;
  } finally { await c.query("ROLLBACK").catch(() => {}); await c.end(); }
  assert.deepEqual((await h.db.query("SELECT amount_minor::text AS amount FROM invoice_lines WHERE invoice_id=$1 AND charge_type='deposit'", [bill])).rows, [{ amount: String(DEPOSIT) }]);
  assert.deepEqual(await tab(lease), { open: "0", unrecorded: String(REST), bill: null });
});

for (const way of all) test(`MGT-224-AC3/AC6: ${way}: the rest on the bill is asked for until it is recorded, and move-out counts both parts, each once`, async t => {
  const { lease } = await active(way, PART);
  assert.deepEqual(await tab(lease), { open: "0", unrecorded: String(REST), bill: null }, "not paid yet: nothing to record");
  const payment = await pay(lease);
  assert.deepEqual(await afterConfirm(payment), { amountMinor: String(REST), recordedMinor: "0", rest: true, canRecord: true });
  assert.deepEqual(await tab(lease), { open: "0", unrecorded: String(REST), bill: String(REST) });
  await record(lease, 100000);
  assert.deepEqual(await afterConfirm(payment), { amountMinor: String(REST), recordedMinor: "100000", rest: true, canRecord: true });
  await record(lease, REST - 100000);
  assert.equal(await afterConfirm(payment), null);
  assert.deepEqual(await tab(lease), { open: "0", unrecorded: "0", bill: null });
  const settlement = await openSettlement(admin, { requestId: randomUUID(), leaseId: lease });
  assert.equal(settlement.ok, true);
  const held = (await h.db.query("SELECT deposit_held_minor::text AS held FROM app.deposit_settlement_records WHERE lease_id=$1", [lease])).rows;
  assert.deepEqual(held, [{ held: String(DEPOSIT) }]);
  t.diagnostic(`${way} | ${PART / 100} before the signing, ${REST / 100} on the bill, paid and recorded | deposit at move-out ${Number(held[0].held) / 100}`);
});

test("MGT-224-AC3: a bill with the whole deposit keeps its sentence, and an earlier record is no longer in its way", async () => {
  const { lease } = await active("a paper contract");
  const payment = await pay(lease);
  assert.deepEqual(await afterConfirm(payment), { amountMinor: String(DEPOSIT), recordedMinor: "0", canRecord: true });
  await record(lease, PART);
  assert.deepEqual(await afterConfirm(payment), { amountMinor: String(DEPOSIT), recordedMinor: String(PART), canRecord: true });
  await record(lease, REST);
  assert.equal(await afterConfirm(payment), null);
});

test("MGT-224-AC5: void the part from before the signing: it is open. Void the part from the bill: it is asked for again", async () => {
  const early = await active("a paper contract", PART), paid = await pay(early.lease);
  await record(early.lease, REST);
  await voidReceipt(early.lease, early.receipts[0]);
  assert.deepEqual(await tab(early.lease), { open: String(PART), unrecorded: "0", bill: null });
  assert.equal(await afterConfirm(paid), null);
  await record(early.lease, PART);
  assert.deepEqual(await tab(early.lease), { open: "0", unrecorded: "0", bill: null }, "recorded again: nothing is open");

  const late = await active("a paper contract", PART), payment = await pay(late.lease);
  await voidReceipt(late.lease, (await record(late.lease, REST)).receiptId);
  assert.deepEqual(await tab(late.lease), { open: "0", unrecorded: String(REST), bill: String(REST) });
  assert.deepEqual(await afterConfirm(payment), { amountMinor: String(REST), recordedMinor: "0", rest: true, canRecord: true });
});

/** Only an imported lease's agreed deposit can be corrected after it began (MGT-201). Here just the amounts change, without that lease's own checks. */
const agree = (leaseId: string, rent: number, deposit: number) => h.db.query(`BEGIN; ALTER TABLE leases DISABLE TRIGGER USER;
  UPDATE leases SET rent_amount_minor=${rent}, deposit_amount_minor=${deposit} WHERE id='${leaseId}'; ALTER TABLE leases ENABLE TRIGGER USER; COMMIT`);
/** 14,000 before the signing and 6,000 on the bill, then something changes. After every step: what is open on no bill, what still comes with
 * the bill, and whether staff are asked to record it. The two amounts are always what is agreed minus everything recorded. */
type Step = [does: string, run: (lease: string, first: string) => Promise<unknown>, open: number, unrecorded: number, asks: boolean, agreed?: number];
const later: Record<string, Step[]> = {
  "the first receipt is corrected to the whole deposit": [
    ["bill paid", lease => pay(lease), 0, REST, true],
    ["corrected to 17,000", (lease, first) => change(lease, first, 1700000), 0, 300000, true]],
  "the first receipt is corrected to all of it at once": [
    ["bill paid", lease => pay(lease), 0, REST, true],
    ["corrected to 20,000", (lease, first) => change(lease, first, DEPOSIT), 0, 0, false]],
  "voided and recorded again while the bill is unpaid": [
    ["voided", voidReceipt, PART, REST, false],
    ["recorded again", lease => record(lease, PART), 0, REST, false],
    ["bill paid", lease => pay(lease), 0, REST, true],
    ["the bill's part recorded", lease => record(lease, REST), 0, 0, false]],
  "voided and recorded again after the bill was paid": [
    ["bill paid", lease => pay(lease), 0, REST, true],
    ["voided", voidReceipt, PART, REST, true],
    ["recorded again", lease => record(lease, PART), 0, REST, true]],
  "voided, nothing recorded, then the bill is paid": [
    ["voided", voidReceipt, PART, REST, false],
    ["bill paid", lease => pay(lease), PART, REST, true],
    ["the bill's part recorded", lease => record(lease, REST), PART, 0, false]],
  "voided and only 6,000 recorded, before the bill is paid": [
    ["voided", voidReceipt, PART, REST, false],
    ["recorded 6,000", lease => record(lease, REST), PART - REST, REST, false],
    ["bill paid", lease => pay(lease), PART - REST, REST, true]],
  "the bill's part recorded before its payment is confirmed, then voided": [
    ["recorded 6,000", lease => record(lease, REST), 0, 0, false],
    ["bill paid", lease => pay(lease), 0, 0, false],
    ["voided", voidReceipt, PART, 0, false]],
  "lowered to 10,000 while the bill is unpaid": [
    ["lowered", (lease, first) => change(lease, first, 1000000), 400000, REST, false],
    ["recorded 4,000", lease => record(lease, 400000), 0, REST, false],
    ["bill paid", lease => pay(lease), 0, REST, true]],
  "a bill that is paid in part": [
    ["13,000 of 16,000 paid", lease => pay(lease, 1300000), 0, REST, false],
    ["recorded 3,000", lease => record(lease, 300000), 0, 300000, false],
    ["voided", voidReceipt, PART, 300000, false]],
  "the agreed deposit is raised to 25,000": [
    ["raised, bill unpaid", lease => agree(lease, 1300000, 2500000), 500000, REST, false, 2500000],
    ["bill paid", lease => pay(lease), 500000, REST, true, 2500000],
    ["the bill's part recorded", lease => record(lease, REST), 500000, 0, false, 2500000]],
  "the agreed deposit is lowered to 18,000": [
    ["lowered, bill unpaid", lease => agree(lease, RENT, 1800000), 0, 400000, false, 1800000],
    ["bill paid", lease => pay(lease), 0, 400000, true, 1800000]],
};
for (const [name, steps] of Object.entries(later)) test(`MGT-224-AC3/AC5: ${name}: nobody is asked for more than is missing`, async t => {
  const { lease, receipts: [first] } = await active("a paper contract", PART);
  for (const [does, run, open, unrecorded, asks, agreed = DEPOSIT] of steps) {
    await run(lease, first);
    assert.deepEqual(await tab(lease), { open: String(open), unrecorded: String(unrecorded), bill: asks ? String(REST) : null }, does);
    const recorded = Number((await h.db.query(`SELECT coalesce(sum(x.amount_minor),0) AS sum FROM app.deposit_receipt_heads d
      JOIN app.deposit_receipts x ON x.id=d.current_revision_id WHERE d.lease_id=$1 AND x.event_type='receipt'`, [lease])).rows[0].sum);
    assert.equal(open + unrecorded, Math.max(agreed - recorded, 0), does);
    t.diagnostic(`${name} | ${does} | recorded ${recorded / 100} | open on no bill ${open / 100} | comes with the bill ${unrecorded / 100}${asks ? " | staff are asked to record it" : ""}`);
  }
});

test("MGT-224-AC3: the confirmed line of a corrected receipt says what is missing, not more", async () => {
  const { lease, receipts: [first] } = await active("a paper contract", PART), payment = await pay(lease);
  await change(lease, first, DEPOSIT);
  assert.equal(await afterConfirm(payment), null, "all 20,000 are recorded");
});

test("MGT-224-AC5: after a bill without a deposit, a voided or lowered receipt is open and bills nothing by itself", async () => {
  const { lease, receipts } = await active("a paper contract", DEPOSIT), bill = await firstBill(lease);
  assert.deepEqual(await tab(lease), { open: "0", unrecorded: "0", bill: null });
  assert.equal((await receiptAction(admin, async () => ({ action: "correct", form: { requestId: randomUUID(), leaseId: lease, receiptId: receipts[0], expectedRevision: 1,
    receivedOn: "2026-12-05", amountMinor: String(PART), method: "bank_transfer" } }))).status, "saved");
  assert.deepEqual(await tab(lease), { open: String(REST), unrecorded: "0", bill: null });
  assert.equal((await preview(lease)).deposit, null, "the bill's sentence would no longer be true");
  assert.equal((await receiptAction(admin, async () => ({ action: "void", form: { requestId: randomUUID(), leaseId: lease, receiptId: receipts[0], expectedRevision: 2, reason: "Synthetic" } }))).status, "saved");
  assert.deepEqual(await tab(lease), { open: String(DEPOSIT), unrecorded: "0", bill: null });
  assert.deepEqual(await firstBill(lease), bill);
});

test("MGT-224-AC5: a voided bill doesn't count, an open one does", async () => {
  const { lease } = await active("a paper contract", PART);
  assert.deepEqual(await tab(lease), { open: "0", unrecorded: String(REST), bill: null });
  // 「不再收這筆」 is the only way to void a bill, and only for a lease that has ended.
  await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='lease_end_invoices'", [ORG_ID]);
  await flags({ brand_v3: true, lease_end_invoices: true });
  await h.db.query("UPDATE leases SET status='ended', end_date='2032-01-31' WHERE id=$1", [lease]);
  assert.deepEqual(await tab(lease), { open: "0", unrecorded: String(REST), bill: null });
  const { id } = (await h.db.query("SELECT id::text FROM invoices WHERE lease_id=$1", [lease])).rows[0], c = await h.begin();
  try {
    assert.equal((await h.call(c, "b124_stop_bill", [randomUUID(), lease, "2032-01-01", "void", "Synthetic", [id]])).status, "stopped");
    await c.query("COMMIT");
  } finally { await h.close(c); }
  assert.deepEqual(await tab(lease), { open: String(REST), unrecorded: "0", bill: null });
});

test("MGT-224: a signing that is voided after a receipt keeps the receipt, and the next signing's bill takes it off", async () => {
  const lease = await newLease();
  await record(lease, PART);
  await flags({ brand_v3: false });
  await online(lease);
  const version = (await h.db.query("SELECT v.id, v.case_id FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id WHERE c.lease_id=$1", [lease])).rows[0];
  await new EsignRepo({ check: async () => true }, undefined, () => true).apply({ ...admin, kind: "staff" }, version.case_id, { type: "void", versionId: version.id, reason: "Synthetic", at: new Date().toISOString() });
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM invoices WHERE lease_id=$1", [lease])).rows[0].n, 0);
  assert.deepEqual(await tab(lease), { open: "0", unrecorded: "0", bill: null }, "it still waits for its first bill");
  await (await ways["a paper contract"](lease))();
  assert.deepEqual((await firstBill(lease)).lines, { rent: RENT, deposit: REST });
});

test("MGT-224: a lease with recorded money can't be cancelled before the receipt is voided", async () => {
  const lease = await newLease(), { receiptId } = await record(lease, PART);
  const state = async () => (await h.db.query("SELECT app.mgt190_cancel_state($1,$2) AS state", [ORG_ID, lease])).rows[0].state;
  assert.equal(await state(), "money");
  await voidReceipt(lease, receiptId);
  assert.equal(await state(), "clear");
});

test("MGT-224: the new table and functions belong to the receipts' owner and only the server may run them", async () => {
  const table = (await h.db.query(`SELECT c.relrowsecurity AS rls, c.relowner=(SELECT r.relowner FROM pg_class r WHERE r.oid='app.deposit_receipts'::regclass) AS owner,
      (SELECT count(*)::int FROM aclexplode(c.relacl) a WHERE a.grantee<>c.relowner) AS others, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid=c.oid) AS policies
    FROM pg_class c WHERE c.oid='app.mgt224_bill_receipts'::regclass`)).rows;
  assert.deepEqual(table, [{ rls: true, owner: true, others: 0, policies: 0 }]);
  const functions = (await h.db.query(`SELECT p.proname AS name, p.prosecdef AS definer, p.proowner=(SELECT relowner FROM pg_class WHERE oid='app.deposit_receipts'::regclass) AS owner,
      (SELECT string_agg(x, ' ') FROM unnest(p.proconfig) x WHERE x LIKE 'search_path=%') AS path, p.proacl IS NOT NULL AS acl,
      ARRAY(SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM aclexplode(p.proacl) a WHERE a.grantee<>p.proowner ORDER BY 1) AS runs
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'mgt224%' ORDER BY 1`)).rows;
  assert.deepEqual(functions, ["mgt224_bill_takes", "mgt224_deposit_state", "mgt224_first_bill_deposit", "mgt224_paid_before"].map(name =>
    ({ name, definer: true, owner: true, path: "search_path=pg_catalog, pg_temp", acl: true, runs: ["service_role"] })));
});

test("MGT-224: the list of what a bill took off is private, and only a first bill that is being made can write it", async () => {
  const { lease } = await active("a paper contract", PART), bill = await firstBill(lease);
  assert.deepEqual((await h.db.query("SELECT amount_minor::text AS amount FROM app.mgt224_bill_receipts WHERE invoice_id=$1", [bill.id])).rows, [{ amount: String(PART) }]);
  for (const role of ["anon", "authenticated", "service_role"]) {
    assert.equal((await h.db.query("SELECT has_table_privilege($1,'app.mgt224_bill_receipts','SELECT,INSERT,UPDATE,DELETE') AS any", [role])).rows[0].any, false, role);
    for (const fn of ["mgt224_first_bill_deposit(uuid,uuid)", "mgt224_bill_takes(uuid,uuid)", "mgt224_paid_before(uuid,uuid[])", "mgt224_deposit_state(uuid,uuid)"])
      assert.equal((await h.db.query("SELECT has_function_privilege($1,'app.'||$2,'EXECUTE') AS run", [role, fn])).rows[0].run, role === "service_role", `${role} ${fn}`);
  }
  await assert.rejects(h.db.query("SELECT app.mgt224_bill_takes($1,$2)", [ORG_ID, bill.id]), { code: "23514" });
});
