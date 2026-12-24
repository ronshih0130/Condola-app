import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { bankBoard, decideBankMatch, importBankFile } from "./bank-matching";
import { bankMonth } from "./b3-bank-month";
import { approveMatch, importBankCsv, recordPayment } from "./domain";
import { latestUnmatchedPayment, listMatches } from "./queries";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-078 CEO ruling 2026-11-21 16:55 PST (a): a cash payment is never a bank-match candidate. Same amount, same
// date, same property as a transfer: the transfer is still suggested, listed and approvable; the cash payment is
// never suggested, never listed and never approvable, on the B-009 path, the legacy CSV path and the v3 month page.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let admin: Session;
const savedBrandV2 = process.env.BRAND_V2;
const PAID_ON = "2026-11-02";

async function bankMatching(on: boolean) {
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('bank_matching',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='bank_matching'", [ORG_ID, on]);
}

/** One property with two leases (each with an open NT$1,000 invoice); a cash and a transfer payment of the same amount and date. */
async function pair(amountMajor: number) {
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `B078 bank ${randomUUID()}`])).rows[0].id;
  const leaseIds: string[] = [];
  for (const label of ["cash", "transfer"]) {
    const contact = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,$2) RETURNING id::text", [ORG_ID, `Synthetic ${label}`])).rows[0].id;
    const u = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,$3) RETURNING id::text", [ORG_ID, p, label])).rows[0].id;
    const l = (await db.query<{ id: string }>("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',0) RETURNING id::text", [ORG_ID, p, u])).rows[0].id;
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, l, contact]);
    const inv = (await db.query<{ id: string }>("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status) VALUES($1,$2,$3,$4,'TWD','2090-03-01','open') RETURNING id::text", [ORG_ID, p, l, randomUUID()])).rows[0].id;
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [ORG_ID, inv]);
    leaseIds.push(l);
  }
  const cash = (await recordPayment(admin, { leaseId: leaseIds[0], amountMajor, paidOn: PAID_ON, last5: "", reference: "", method: "cash" })).paymentId;
  const transfer = (await recordPayment(admin, { leaseId: leaseIds[1], amountMajor, paidOn: PAID_ON, last5: "12345", reference: "" })).paymentId;
  const account = (await db.query<{ id: string }>("INSERT INTO bank_accounts(org_id,property_id,nickname,bank_name,currency) VALUES($1,$2,'B078','Synthetic','TWD') RETURNING id::text", [ORG_ID, p])).rows[0].id;
  return { property: p, cash, transfer, account, csv: `date,amount,last5,memo\n${PAID_ON},${amountMajor}.00,,B078 ${amountMajor}` };
}
const suggestedFor = async (bankId: string) => (await db.query<{ payment: string }>(
  "SELECT payment_id::text AS payment FROM bank_match_suggestions WHERE bank_transaction_id=$1 ORDER BY payment_id", [bankId])).rows.map((r) => r.payment);
async function paymentState(id: string) {
  return (await db.query("SELECT status::text, bank_transaction_id::text AS bank FROM payments WHERE id=$1", [id])).rows[0];
}
async function snapshot(paymentId: string, bankId: string) {
  return (await db.query(
    `SELECT (SELECT to_jsonb(p) FROM payments p WHERE p.id=$1) AS payment,
            (SELECT status::text FROM bank_transactions WHERE id=$2) AS bank,
            (SELECT count(*)::int FROM payment_allocations WHERE payment_id=$1) AS allocations,
            (SELECT count(*)::int FROM ledger_transactions WHERE org_id=$3) AS ledger,
            (SELECT count(*)::int FROM app.b009_decisions WHERE bank_transaction_id=$2) AS decisions`,
    [paymentId, bankId, ORG_ID],
  )).rows[0];
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  delete process.env.BRAND_V2;
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true,\"payment_results_v2\":false,\"notification_events_v2\":false,\"notification_center_v2\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS.admin, randomUUID()]);
  admin = { userId: USERS.admin, sessionId, email: "", name: "staff", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "en", calendar: "gregorian", leaseId: null };
});
test.after(async () => {
  if (savedBrandV2 === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = savedBrandV2;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("B-078 CEO (a) legacy CSV path: a same-amount, same-date cash payment is never suggested nor approvable; the transfer still is", async () => {
  await bankMatching(false);
  const p = await pair(701);
  // importBankCsv writes to the org's first bank account; make it this test's TWD account for the duration.
  const first = (await db.query<{ id: string }>("SELECT id::text FROM bank_accounts WHERE org_id=$1 AND archived_at IS NULL ORDER BY created_at LIMIT 1", [ORG_ID])).rows[0].id;
  const result = await importBankCsv(admin, p.csv);
  assert.equal(result.rows, 1);
  const line = (await db.query<{ id: string }>("SELECT id::text FROM bank_transactions WHERE import_id=$1", [result.importId])).rows[0].id;
  assert.ok(first);
  const suggested = await suggestedFor(line);
  assert.ok(suggested.includes(p.transfer), "the transfer is still suggested");
  assert.ok(!suggested.includes(p.cash), "the cash payment is never suggested");
  // A cash suggestion that exists anyway (e.g. written before this rule) is never approvable.
  const stale = (await db.query<{ id: string }>("INSERT INTO bank_match_suggestions(org_id,bank_transaction_id,payment_id,score,reasons,status) VALUES($1,$2,$3,0.6,'{}'::jsonb,'suggested') RETURNING id::text", [ORG_ID, line, p.cash])).rows[0].id;
  // Codex payment review BLOCKING: the legacy /m/bank list (ApproveForm per row) never shows it either.
  const transferSuggestionId = (await db.query<{ id: string }>("SELECT id::text FROM bank_match_suggestions WHERE bank_transaction_id=$1 AND payment_id=$2", [line, p.transfer])).rows[0].id;
  const shown = (await listMatches(admin)).map((m) => m.id);
  assert.ok(shown.includes(transferSuggestionId), "the legacy page still lists the transfer suggestion");
  assert.ok(!shown.includes(stale), "the legacy page never lists a cash suggestion");
  // The import sample on the legacy page is built from the newest unmatched payment; a newer cash payment is skipped.
  const cashLease = (await db.query<{ lease: string }>("SELECT lease_id::text AS lease FROM payments WHERE id=$1", [p.cash])).rows[0].lease;
  await recordPayment(admin, { leaseId: cashLease, amountMajor: 2, paidOn: PAID_ON, last5: "", reference: "", method: "cash" });
  const sample = await latestUnmatchedPayment(admin);
  assert.ok(sample && sample.amount_minor !== "200", "the legacy import sample is never built from a cash payment");
  const before = await snapshot(p.cash, line);
  await assert.rejects(approveMatch(admin, stale), (e: unknown) => (e as { key?: string }).key === "errors.matchState");
  assert.deepEqual(await snapshot(p.cash, line), before);
  const transferSuggestion = (await db.query<{ id: string }>("SELECT id::text FROM bank_match_suggestions WHERE bank_transaction_id=$1 AND payment_id=$2", [line, p.transfer])).rows[0].id;
  await approveMatch(admin, transferSuggestion);
  assert.deepEqual(await paymentState(p.transfer), { status: "confirmed", bank: line });
  assert.deepEqual(await paymentState(p.cash), { status: "confirmed", bank: null });
});

test("after-start 12/24 legacy path: a line suggested for a report that was closed as the recorded payment ties that payment", async () => {
  await bankMatching(false);
  const p = await pair(703);
  const report = (await db.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,payer_account_last5)
    SELECT p.org_id,p.property_id,p.lease_id,lp.contact_id,p.currency,p.amount_minor,p.paid_on,'bank_transfer','submitted','tenant_portal','12345'
      FROM payments p JOIN lease_parties lp ON lp.lease_id=p.lease_id WHERE p.id=$1 RETURNING id::text`, [p.transfer])).rows[0].id;
  const line = (await db.query<{ id: string }>("SELECT id::text FROM bank_transactions WHERE import_id=$1", [(await importBankCsv(admin, p.csv)).importId])).rows[0].id;
  await db.query("DELETE FROM bank_match_suggestions WHERE bank_transaction_id=$1 AND payment_id<>$2", [line, report]);
  const suggestion = (await db.query<{ id: string }>("SELECT id::text FROM bank_match_suggestions WHERE bank_transaction_id=$1", [line])).rows[0].id;
  await db.query("SELECT app.close_same_payment_report($1,$2,ARRAY[$3::uuid],'synthetic',$4,'admin')", [ORG_ID, report, p.transfer, USERS.admin]);
  const before = await snapshot(p.transfer, line);
  await approveMatch(admin, suggestion).catch(error => assert.fail(`approving is refused: ${error.key}`));
  assert.deepEqual(await paymentState(p.transfer), { status: "confirmed", bank: line });
  assert.deepEqual(await paymentState(report), { status: "rejected", bank: null });
  const after = await snapshot(p.transfer, line);
  assert.deepEqual([after.allocations, after.ledger], [before.allocations, before.ledger], "nothing is booked");
});

test("B-078 CEO (a) B-009 path: import suggests only the transfer; the board never lists cash; a hand-picked cash match is refused with no write", async () => {
  await bankMatching(true);
  try {
    const p = await pair(702);
    const imported = await importBankFile(admin, p.account, new TextEncoder().encode(p.csv), "utf-8");
    assert.ok(imported, "bank matching is on for this org");
    const line = (await db.query<{ id: string }>("SELECT id::text FROM bank_transactions WHERE import_id=$1", [imported.importId])).rows[0].id;
    assert.deepEqual(await suggestedFor(line), [p.transfer]);
    const board = await bankBoard(admin);
    assert.ok(board);
    const listed = board.payments.map((x) => x.id);
    assert.ok(listed.includes(p.transfer), "the transfer is listed as a candidate");
    assert.ok(!listed.includes(p.cash), "the cash payment is never listed");
    assert.ok(!board.suggestions.some((s) => s.payment === p.cash));
    const before = await snapshot(p.cash, line);
    await assert.rejects(decideBankMatch(admin, { bankId: line, paymentId: p.cash, decision: "match", reason: "other", requestId: randomUUID() }));
    assert.deepEqual(await snapshot(p.cash, line), before);
    const suggestion = board.suggestions.find((s) => s.payment === p.transfer && s.bank === line);
    assert.ok(suggestion);
    assert.equal(await decideBankMatch(admin, { bankId: line, suggestionId: suggestion.id, decision: "match", reason: "other", requestId: randomUUID() }), true);
    assert.deepEqual(await paymentState(p.transfer), { status: "confirmed", bank: line });
    assert.deepEqual(await paymentState(p.cash), { status: "confirmed", bank: null });
  } finally {
    await bankMatching(false);
  }
});

test("B-078 CEO (a) v3 month page: the bank line's candidates include the transfer and never the cash payment", async () => {
  await bankMatching(true);
  try {
    const p = await pair(703);
    const imported = await importBankFile(admin, p.account, new TextEncoder().encode(p.csv), "utf-8");
    assert.ok(imported);
    const line = (await db.query<{ id: string }>("SELECT id::text FROM bank_transactions WHERE import_id=$1", [imported.importId])).rows[0].id;
    const month = await bankMonth(admin, { month: PAID_ON.slice(0, 7), filter: "review" });
    assert.ok("rows" in month, `bank month state ${JSON.stringify(month).slice(0, 120)}`);
    const row = month.rows.find((r) => r.id === line);
    assert.ok(row, "the imported line is on the review list");
    const candidates = row.candidates.map((c) => c.paymentId);
    assert.ok(candidates.includes(p.transfer));
    assert.ok(!candidates.includes(p.cash));
  } finally {
    await bankMatching(false);
  }
});
