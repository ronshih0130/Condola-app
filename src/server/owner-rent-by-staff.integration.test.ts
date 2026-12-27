import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { stableStringify } from "@/idempotency";
import { proxyMoneyAudit } from "./b010-f1-audit";
import { brandPayConfirm } from "./b057-pay-confirm";
import { depositShownValue, ownerDepositPart } from "../lib/owner-deposit-part";
import { receiptAction } from "./b011-receipts";
import { ownerPaymentRecords } from "./b062-owner-payments";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags } from "./b062-owner-payments.test.fixture";
import { recordMoneyChoices } from "./b074-record-money";
import { decideBankMatch, importBankFile } from "./bank-matching";
import { tx } from "./db";
import { approveMatch, confirmPayment, dbCodeOf, generateStatement, recordPayment, reversePayment } from "./domain";
import { FlowError } from "./errors";
import { bill, insert, report, settledHome, type Home } from "./fixtures/settled-owner";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { reminderEligible } from "./reminder-foundation";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

// MGT-244. One disposable clone. Whole NT$ in the form, minor units in the checks.
const org = ORG_ID, month = "2026-01", paidOn = "2026-01-03";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let admin: Session, manager: Session, accountant: Session, fee: string;
const q = (sql: string, args: unknown[] = []) => db.query(sql, args);
async function set(on: boolean, ...keys: string[]) {
  await setOwnerPaymentFlags(db, on, keys);
  if (on) await q(`UPDATE platform_settings SET value=value||jsonb_build_object('expires_at',
    to_char((now() AT TIME ZONE 'UTC')+interval '1 day','YYYY-MM-DD"T"HH24:MI:SS"Z"'))
    WHERE key=ANY($1::text[]) AND key IN ('mgt176_payee_s1','owner_proxy_confirm')`, [keys]);
}
const refused = (key: string) => (error: unknown) => error instanceof FlowError && error.key === key;
const fetch = globalThis.fetch;
let sent = 0;
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  globalThis.fetch = async () => { sent++; throw Error("Unexpected outbound request"); };
  await q("DELETE FROM month_closes WHERE org_id=$1", [org]);
  await set(false, "owner_proxy_confirm", "notification_center_v2", "notification_events_v2", "billing_previews");
  await set(true, "mgt176_payee_s1", "payment_results_v2", "brand_v2", "brand_v3", "owner_net_ledger", "deposit_settlement");
  admin = await decisionSession(db, USERS.admin, "staff", "admin");
  manager = await decisionSession(db, USERS.manager, "staff", "manager");
  accountant = await decisionSession(db, USERS.accountant, "staff", "accountant");
  fee = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Test fee','management_fee','percent','TWD',1000)", [org]);
});
test.after(async () => {
  globalThis.fetch = fetch;
  try { await db?.end(); } finally { await clone?.cleanup(); }
  assert.equal(sent, 0);
});

async function owner(name = "Test owner") {
  const user = randomUUID();
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
  await q("INSERT INTO profiles(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name", [user, name]);
  const contact = await insert("INSERT INTO contacts(org_id,display_name,is_owner,user_id) VALUES($1,$2,true,$3)", [org, name, user]);
  return { contact, session: await decisionSession(db, user, "owner") };
}
async function home(keeper?: "owner" | "company" | null) {
  const person = await owner(), deposit = keeper === undefined ? 0 : 40000;
  const x = await settledHome({ owner: person.contact, deposit, received: 0, keeper });
  await q("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [org, x.owner, fee]);
  const account = await selectOwnerAccount(db, org, x.property, x.lease, x.owner);
  const invoice = await bill(x, month, ["rent", 20000]);
  if (deposit) {
    await q(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
      VALUES($1,$2,2,'deposit','Deposit',4000000,4000000)`, [org, invoice]);
    // A recurring first bill as read by app.j32_qualifying_deposit.
    await q(`INSERT INTO app.j32_full_bill_occurrences(org_id,lease_id,month_start,invoice_id,ledger_transaction_id,plan_digest,total_minor,currency,issuer_user_id,snapshot)
      VALUES($1,$2,'2026-01-01',$3,$4,repeat('a',64),6000000,'TWD',$5,'{"plan":{"firstBill":true}}')`, [org, x.lease, invoice, randomUUID(), admin.userId]);
  }
  return { ...x, account, invoice, person };
}
type Fixture = Awaited<ReturnType<typeof home>>;
const company = (x: Home) => q("UPDATE leases SET payee_bank_account_id=NULL WHERE org_id=$1 AND id=$2", [org, x.lease]);
async function coOwner(x: Home) {
  const other = await owner("Second owner");
  await q("UPDATE property_owners SET ownership_bp=5000 WHERE property_id=$1", [x.property]);
  await q(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from)
    VALUES($1,$2,$3,5000,false,'2020-01-01')`, [org, x.property, other.contact]);
  return other;
}
async function list(x: Home, actor = manager) {
  const result = await recordMoneyChoices(actor);
  assert.ok(result.state === "ready");
  return { ordinary: result.choices.find(r => r.leaseId === x.lease), direct: result.ownerChoices.find(r => r.leaseId === x.lease) };
}
const payment = (x: Home, amountMajor = 20000) => ({ leaseId: x.lease, amountMajor, paidOn, last5: "12345",
  method: "bank_transfer" as const, reference: "January", requestId: randomUUID() });
const acknowledge = (x: Fixture, amountMajor = 20000) => ({ ...payment(x, amountMajor), last5: "", proxyOwnerConfirmed: true,
  proxyOwnerContactId: x.owner, proxyPayeeBankAccountId: x.account });
const count = async (x: Home) => (await q("SELECT 1 FROM payments WHERE lease_id=$1", [x.lease])).rowCount;
const attribution = async (id: string) => (await q("SELECT collector,owner_contact_id FROM app.m176_payment_attributions WHERE payment_id=$1", [id])).rows;
async function balance(invoice: string, status: string, remaining: number) {
  const row = (await q(`SELECT i.status,i.balance_minor::int AS balance,i.due_date::text,l.status AS lease_status,
    EXISTS(SELECT 1 FROM invoice_lines WHERE invoice_id=i.id AND charge_type='rent') AS rent
    FROM invoices i JOIN leases l ON l.id=i.lease_id WHERE i.id=$1`, [invoice])).rows[0];
  assert.deepEqual([row.status, row.balance], [status, remaining]);
  assert.equal(reminderEligible({ leaseStatus: row.lease_status, terminatedOn: null, invoiceStatus: row.status, balanceMinor: row.balance,
    hasRent: row.rent, dueDate: row.due_date, timeZone: "Asia/Taipei" }), remaining > 0);
}
async function directRent(x: Home, period = month) {
  const s = await report(x.owner, period);
  assert.deepEqual([s.directRent, s.rent, s.other, s.feeOffset.assessed, s.fee, s.closing].map(String), ["2000000", "0", "0", "200000", "0", "0"]);
  assert.ok(s.payments.every(p => p.collector === "owner_direct"));
}

test("MGT-244-AC1/3/4/5/6: current owner, confirmed rent, real day, one staff receipt and one result", async () => {
  const x = await home();
  for (const actor of [manager, accountant, admin]) {
    const { ordinary, direct } = await list(x, actor);
    assert.ok(!ordinary && direct);
    assert.deepEqual([direct.ownerName, direct.ownerContactId, direct.payeeBankAccountId], ["Test owner", x.owner, x.account]);
    assert.ok(!JSON.stringify(direct).includes("0000054321"));
  }
  assert.equal(await ownerPaymentRecords(x.person.session), null);
  await assert.rejects(recordPayment(manager, payment(x)), refused("errors.proxyOwnerConfirmRequired"));
  const input = acknowledge(x);
  await assert.rejects(recordPayment(manager, { ...input, proxyOwnerConfirmed: false }), refused("errors.proxyOwnerConfirmRequired"));
  await assert.rejects(recordPayment(manager, { ...input, proxyOwnerContactId: undefined }), refused("errors.proxyCollectorChanged"));
  await assert.rejects(recordPayment(manager, { ...input, proxyPayeeBankAccountId: undefined }), refused("errors.proxyCollectorChanged"));
  await assert.rejects(recordPayment(manager, { ...input, last5: "1234" }), refused("errors.last5"));
  assert.equal(await count(x), 0);
  const result = await recordPayment(manager, input), id = result.paymentId;
  assert.equal(result.status, "confirmed");
  assert.deepEqual(await recordPayment(manager, input), result);
  assert.equal(await count(x), 1);
  assert.deepEqual(await attribution(id), [{ collector: "owner", owner_contact_id: x.owner }]);
  const rows = (await q(`SELECT p.source,p.status,p.paid_on::text,p.payer_account_last5,p.confirmed_by,a.actor_user_id,a.actor_role,
    a.confirmed_via,a.on_behalf_of_owner_contact_id,a.source AS via,a.from_status,a.to_status,a.created_at=p.confirmed_at AS stamped
    FROM payments p JOIN app.b010_payment_confirmations a ON a.payment_id=p.id WHERE p.id=$1`, [id])).rows;
  assert.deepEqual(rows, [{ source: "manager_entry", status: "confirmed", paid_on: paidOn, payer_account_last5: null,
    confirmed_by: manager.userId, actor_user_id: manager.userId, actor_role: "manager", confirmed_via: "staff_proxy",
    on_behalf_of_owner_contact_id: x.owner, via: "staff_ui", from_status: "none", to_status: "confirmed", stamped: true }]);
  const audit = (await proxyMoneyAudit(manager, [x.lease], month))?.byLease[x.lease];
  assert.ok(audit?.some(row => row.payment_id === id && row.actor_role === "manager" && row.actor_name && row.confirmed_at));
  assert.deepEqual((await q("SELECT kind,source FROM app.b010_source_events WHERE payment_id=$1", [id])).rows,
    [{ kind: "payment_confirmed", source: "payment_result" }]);
  assert.equal((await q("SELECT 1 FROM app.owner_payment_reminders WHERE payment_id=$1", [id])).rowCount, 0);
  await balance(x.invoice, "paid", 0);
  await directRent(x);
  for (const change of [{ proxyPayeeBankAccountId: randomUUID() }, { proxyOwnerContactId: randomUUID() }, { last5: "12345" }])
    await assert.rejects(recordPayment(manager, { ...input, ...change }));
  await company(x);
  assert.deepEqual(await recordPayment(manager, input), result);
  assert.deepEqual(await attribution(id), [{ collector: "owner", owner_contact_id: x.owner }]);
  assert.equal(await count(x), 1);
});

test("MGT-244-AC3/8: same request at once, partial balance, final payment and reversal with a reason", async () => {
  const x = await home(), first = { ...acknowledge(x, 8000), last5: "00123" };
  const [a, b] = await Promise.all([recordPayment(accountant, first), recordPayment(accountant, first)]);
  assert.deepEqual(a, b); assert.equal(await count(x), 1);
  await balance(x.invoice, "partially_paid", 1200000);
  const rest = await recordPayment(admin, { ...acknowledge(x, 12000), method: "cash" });
  await balance(x.invoice, "paid", 0); await directRent(x);
  await assert.rejects(reversePayment(manager, rest.paymentId, "Correction"), refused("errors.forbidden"));
  await assert.rejects(reversePayment(admin, rest.paymentId, " "), refused("errors.required"));
  await reversePayment(accountant, rest.paymentId, "Correction");
  await balance(x.invoice, "partially_paid", 1200000);
  assert.equal(String((await report(x.owner, month)).directRent), "800000");
});

for (const to of ["another owner", "another account", "company"] as const) {
  test(`MGT-244-AC7: changed to ${to}, stale dialog refused, old date follows current account`, async () => {
    const x = await home(), prior = (await list(x)).direct!;
    const old = { ...acknowledge(x), proxyOwnerContactId: prior.ownerContactId, proxyPayeeBankAccountId: prior.payeeBankAccountId };
    const next = to === "another owner" ? (await coOwner(x)).contact : x.owner;
    const account = to === "company" ? null : await selectOwnerAccount(db, org, x.property, x.lease, next);
    if (!account) await company(x);
    await assert.rejects(recordPayment(manager, old), refused("errors.proxyCollectorChanged"));
    assert.equal(await count(x), 0); await balance(x.invoice, "open", 2000000);
    const { ordinary, direct } = await list(x);
    if (account) {
      assert.ok(!ordinary && direct);
      assert.deepEqual([direct.ownerContactId, direct.payeeBankAccountId], [next, account]);
      const saved = await recordPayment(manager, { ...old, proxyOwnerContactId: direct.ownerContactId, proxyPayeeBankAccountId: direct.payeeBankAccountId });
      assert.deepEqual(await attribution(saved.paymentId), [{ collector: "owner", owner_contact_id: next }]);
    } else {
      assert.ok(ordinary && !direct);
      const saved = await recordPayment(manager, payment(x));
      assert.deepEqual(await attribution(saved.paymentId), [{ collector: "management", owner_contact_id: null }]);
    }
  });
}

test("MGT-244-AC1/7: no proxy on a company lease, ordinary transfer and stored ordinary request", async () => {
  const x = await home(); await company(x);
  await assert.rejects(recordPayment(admin, acknowledge(x)), refused("errors.proxyCollectorChanged"));
  const plain = payment(x);
  await assert.rejects(recordPayment(admin, { ...plain, last5: "" }), refused("errors.last5"));
  const saved = await recordPayment(admin, plain);
  const legacy = { leaseId: x.lease, amount: 2000000, paidOn, last5: plain.last5, reference: plain.reference };
  const digest = createHash("sha256").update(stableStringify(legacy)).digest("hex"), requestId = randomUUID();
  await q("INSERT INTO app.b010_payment_commands(org_id,actor_id,request_id,payload_digest,payment_id) VALUES($1,$2,$3,$4,$5)",
    [org, admin.userId, requestId, digest, saved.paymentId]);
  assert.deepEqual(await recordPayment(admin, { ...plain, requestId }), saved);
  assert.equal(await count(x), 1);
  assert.equal((await q("SELECT 1 FROM app.b010_payment_confirmations WHERE payment_id=$1", [saved.paymentId])).rowCount, 0);
  const s = await report(x.owner, month);
  assert.deepEqual([s.rent, s.directRent, s.fee, s.closing].map(String), ["2000000", "0", "200000", "1800000"]);
});

test("MGT-244-AC1: role and firm checked on both reads and saves", async () => {
  const x = await home();
  const away = await decisionSession(db, USERS.coastAdmin, "staff", "admin", ORG2_ID);
  const maintenance = await decisionSession(db, USERS.maintenance, "staff", "maintenance");
  const tenant = await decisionSession(db, USERS.tenant, "tenant");
  await assert.rejects(recordPayment(tenant, { ...acknowledge(x), method: undefined }), refused("errors.forbidden"));
  for (const actor of [maintenance, tenant, away]) {
    if (actor === away) assert.deepEqual(await list(x, away), { ordinary: undefined, direct: undefined });
    else assert.equal((await recordMoneyChoices(actor)).state, "forbidden");
    const rows = await tx(actor.userId, async client => (await client.query("SELECT * FROM app.b074_record_owner($1,$2)", [org, x.lease])).rows,
      { orgId: actor.orgId, environment: "live" }, { readOnly: true });
    assert.deepEqual(rows, []);
    await assert.rejects(recordPayment(actor, acknowledge(x)), actor === away ? refused("errors.notFound") : refused("errors.forbidden"));
  }
  assert.equal(await count(x), 0);
});

for (const key of ["payment_results_v2", "mgt176_payee_s1"]) {
  test(`MGT-244-AC1: ${key} off`, async () => {
    const x = await home();
    await set(false, key);
    try {
      assert.equal((await list(x)).direct, undefined);
      await assert.rejects(recordPayment(admin, acknowledge(x)), refused("errors.proxyCollectorChanged"));
      assert.equal(await count(x), 0);
    } finally { await set(true, key); }
  });
}

for (const keeper of ["owner", "company"] as const) {
  test(`MGT-244-AC4/8: 20,000 rent, 40,000 deposit held by ${keeper}, void receipt then reverse`, async () => {
    const x = await home(keeper), { direct } = await list(x);
    assert.deepEqual([direct?.beforeDepositMinor, direct?.depositMinor, direct?.custodian], [2000000, 4000000, keeper]);
    const result = await recordPayment(admin, acknowledge(x, 60000));
    await balance(x.invoice, "paid", 0);
    const receipts = (await q(`SELECT receipt_id,deposit_custodian,amount_minor::text,received_on::text FROM app.deposit_receipts
      WHERE lease_id=$1 AND source_invoice_id=$2`, [x.lease, x.invoice])).rows;
    assert.equal(receipts.length, 1);
    const { receipt_id: receiptId, ...facts } = receipts[0];
    assert.deepEqual(facts, { deposit_custodian: keeper, amount_minor: "4000000", received_on: paidOn });
    await directRent(x);
    await assert.rejects(reversePayment(admin, result.paymentId, "Correction"), refused("errors.firstBillDepositReversalRefused"));
    const voided = await receiptAction(admin, async () => ({ action: "void", form: {
      requestId: randomUUID(), leaseId: x.lease, receiptId, expectedRevision: 1, reason: "Correction",
    } }));
    assert.equal(voided.status, "saved");
    await reversePayment(admin, result.paymentId, "Correction");
    await balance(x.invoice, "open", 6000000);
  });
}

// The dialog's sentence and the function that writes the entry each ask for themselves; here the real writer decides who is right.
for (const before of ["none", "voided", "part", "whole", "recorded again"] as const) {
  test(`MGT-244-AC4: the dialog says "by hand" exactly when no deposit entry is written: ${before}`, async () => {
    const x = await home("company");
    const entry = async (amountMinor: string) => {
      const saved = await receiptAction(admin, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: x.lease, amountMinor, receivedOn: paidOn } }));
      assert.equal(saved.status, "saved");
      return String(saved.receiptId);
    };
    const takeBack = async (receiptId: string) => assert.equal((await receiptAction(admin, async () => ({ action: "void", form: {
      requestId: randomUUID(), leaseId: x.lease, receiptId, expectedRevision: 1, reason: "Correction" } }))).status, "saved");
    const written = async () => (await q("SELECT receipt_id FROM app.deposit_receipts WHERE lease_id=$1 AND source_invoice_id=$2 AND event_type='receipt'", [x.lease, x.invoice])).rows;
    if (before === "voided") await takeBack(await entry("4000000"));
    if (before === "part") await entry("1000000");
    if (before === "whole") await entry("4000000");
    if (before === "recorded again") {
      const first = await recordPayment(admin, acknowledge(x, 60000));
      await takeBack((await written())[0].receipt_id);
      await reversePayment(admin, first.paymentId, "Wrong day");
    }
    const { direct } = await list(x), earlier = (await written()).length;
    assert.ok(direct);
    assert.equal(direct.depositMinor, 4000000);
    await recordPayment(admin, acknowledge(x, 60000));
    await balance(x.invoice, "paid", 0);
    assert.equal(direct.depositByHand, (await written()).length === earlier);
    assert.equal(direct.depositByHand, before !== "none");
    await directRent(x);
  });
}

test("MGT-244-AC1: with mgt176_payee_s1 off the three replaced functions answer as their earlier text", async () => {
  const name = "20261231235915_owner_rent_by_staff.sql";
  const facts = async (x: Fixture) => {
    const { ordinary, direct } = await list(x);
    const { paymentId } = await recordPayment(admin, payment(x));
    await balance(x.invoice, "paid", 0);
    const account = await insert("INSERT INTO bank_accounts(org_id,nickname,currency) VALUES($1,'Test company','TWD')", [org]);
    const file = await importBankFile(admin, account, new TextEncoder().encode(`date,amount,last5,memo\n${paidOn},20000,12345,${randomUUID()}`), "utf-8", "iso");
    assert.ok(file);
    const bankId = (await q("SELECT id FROM bank_transactions WHERE import_id=$1", [file.importId])).rows[0].id;
    await decideBankMatch(admin, { bankId, paymentId, decision: "match", reason: "other", requestId: randomUUID() });
    const row = (await q(`SELECT status,source,bank_transaction_id=$2 AS linked,(SELECT count(*)::int FROM app.b010_payment_confirmations a WHERE a.payment_id=p.id) AS confirmations
      FROM payments p WHERE id=$1`, [paymentId, bankId])).rows[0];
    return { listed: !!ordinary, direct: !!direct, row, owner: await ownerPaymentRecords(x.person.session) };
  };
  const homes = [await home(), await home()];
  for (const x of homes) await company(x);
  await set(true, "notification_center_v2", "owner_proxy_confirm", "bank_matching"); await set(false, "mgt176_payee_s1");
  try {
    const now = await facts(homes[0]);
    assert.deepEqual(now, { listed: true, direct: false, row: { status: "confirmed", source: "manager_entry", linked: true, confirmations: 0 }, owner: null });
    // The three earlier texts, as the undo file brings them back; the two new functions stay, because this app's form asks them.
    const undo = readFileSync(`scripts/rollback/${name}`, "utf8").split("\n").filter(line => !line.startsWith("DROP ")).join("\n");
    await q(undo);
    try { assert.deepEqual(await facts(homes[1]), now); }
    finally { await q(readFileSync(`supabase/migrations/${name}`, "utf8").replaceAll("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION")); }
  } finally { await set(false, "notification_center_v2", "owner_proxy_confirm", "bank_matching"); await set(true, "mgt176_payee_s1"); }
});

test("MGT-244-AC4: rent first, then the deposit", async () => {
  const x = await home("company");
  await recordPayment(manager, acknowledge(x));
  const { direct } = await list(x);
  assert.deepEqual([direct?.beforeDepositMinor, direct?.depositMinor], [0, 4000000]);
  assert.equal((await q("SELECT 1 FROM app.deposit_receipts WHERE lease_id=$1", [x.lease])).rowCount, 0);
  await directRent(x);
  await recordPayment(manager, acknowledge(x, 40000));
  assert.deepEqual((await q("SELECT amount_minor::text,deposit_custodian FROM app.deposit_receipts WHERE lease_id=$1", [x.lease])).rows,
    [{ amount_minor: "4000000", deposit_custodian: "company" }]);
  await directRent(x);
});

test("MGT-244-AC4: allocation order with tied due dates and a partly paid deposit", async () => {
  const x = await home("owner"), first = await bill(x, "2025-12", ["utility", 3000]);
  await q("UPDATE invoices SET due_date='2026-01-01' WHERE id=$1", [first]);
  assert.equal((await list(x)).direct?.beforeDepositMinor, 2300000);
  await recordPayment(admin, acknowledge(x, 25000));
  await balance(first, "paid", 0);
  const { direct } = await list(x);
  assert.deepEqual([direct?.beforeDepositMinor, direct?.depositMinor], [0, 3800000]);
});

test("MGT-244-AC4: no custodian, no receipt or payment", async () => {
  const x = await home(null);
  assert.equal((await list(x)).direct?.custodian, null);
  await assert.rejects(recordPayment(admin, acknowledge(x, 60000)), refused("errors.firstBillCustodianMissing"));
  await balance(x.invoice, "open", 6000000);
  assert.equal(await count(x), 0);
  assert.equal((await q("SELECT 1 FROM app.deposit_receipts WHERE lease_id=$1", [x.lease])).rowCount, 0);
});

test("MGT-244-AC5/6: only the named owner while still collecting and still an owner, only the payer gets a result", async () => {
  const x = await home(), other = await coOwner(x);
  const payer = randomUUID();
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [payer, `${payer}@example.test`]);
  await q("UPDATE contacts SET user_id=$1 WHERE id=$2", [payer, x.tenant]);
  await set(true, "notification_center_v2", "owner_proxy_confirm");
  try {
    const paymentId = (await recordPayment(manager, acknowledge(x, 12000))).paymentId;
    const recipients = await q(`SELECT e.kind,r.principal_user_id FROM app.b028_center_recipients r
      JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
      JOIN app.b017_occurrences n ON n.org_id=e.org_id AND n.id=e.neutral_source_id WHERE n.payment_id=$1`, [paymentId]);
    assert.deepEqual(recipients.rows, [{ kind: "payment_confirmed", principal_user_id: payer }]);
    assert.equal((await q("SELECT 1 FROM app.owner_payment_reminders WHERE payment_id=$1", [paymentId])).rowCount, 0);
    const records = async (session: Session) => {
      const rows = await ownerPaymentRecords(session);
      assert.ok(rows);
      return rows;
    };
    const own = () => records(x.person.session);
    const [entry] = await own();
    assert.equal(entry.id, paymentId);
    assert.equal(entry.actor_role, "manager");
    assert.ok(entry.actor_name && entry.confirmed_at);
    assert.deepEqual(await records(other.session), []);
    await company(x);
    assert.deepEqual(await own(), []);
    await recordPayment(manager, payment(x, 8000));
    await selectOwnerAccount(db, org, x.property, x.lease, x.owner);
    assert.deepEqual((await own()).map(row => row.id), [paymentId]);
    await q("UPDATE property_owners SET effective_to=current_date-1 WHERE property_id=$1 AND owner_contact_id=$2", [x.property, x.owner]);
    assert.deepEqual(await own(), []);
    const later = await owner("Later owner");
    await q(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from)
      VALUES($1,$2,$3,5000,true,current_date-1)`, [org, x.property, later.contact]);
    await selectOwnerAccount(db, org, x.property, x.lease, later.contact);
    assert.deepEqual(await records(later.session), []);
    assert.deepEqual(await own(), []);
  } finally { await set(false, "notification_center_v2", "owner_proxy_confirm"); }
});

test("MGT-244-AC8: an owner transfer cannot be linked to a company bank line", async () => {
  const x = await home();
  const { paymentId } = await recordPayment(admin, { ...acknowledge(x), last5: "12345" });
  const account = await insert("INSERT INTO bank_accounts(org_id,nickname,currency) VALUES($1,'Test company','TWD')", [org]);
  await set(true, "bank_matching");
  try {
    const file = await importBankFile(admin, account, new TextEncoder().encode(`date,amount,last5,memo\n${paidOn},20000,12345,Test`), "utf-8", "iso");
    assert.ok(file);
    const bankId = (await q("SELECT id FROM bank_transactions WHERE import_id=$1", [file.importId])).rows[0].id;
    const match = () => decideBankMatch(admin, { bankId, paymentId, decision: "match", reason: "other", requestId: randomUUID() });
    await assert.rejects(match(), /Bank matching unavailable/);
    await set(false, "payment_results_v2");
    await assert.rejects(match(), /Bank matching unavailable/);
    await set(false, "bank_matching");
    const suggestion = (await q("SELECT id FROM bank_match_suggestions WHERE bank_transaction_id=$1 AND payment_id=$2", [bankId, paymentId])).rows[0];
    await assert.rejects(approveMatch(admin, suggestion.id), (e: unknown) => dbCodeOf(e) === "42501");
    assert.equal((await q("SELECT status FROM bank_match_suggestions WHERE id=$1", [suggestion.id])).rows[0].status, "suggested");
    assert.equal((await q("SELECT bank_transaction_id FROM payments WHERE id=$1", [paymentId])).rows[0].bank_transaction_id, null);
  } finally { await set(false, "bank_matching"); await set(true, "payment_results_v2"); }
});

for (const reason of ["issued", "closed"]) {
  test(`MGT-244-AC4: January ${reason}, January 3 stays on the payment and February counts it`, async () => {
    const x = await home();
    if (reason === "issued") await generateStatement(admin, { ownerContactId: x.owner, month });
    else await q("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,'2026-01-01',$2)", [org, admin.userId]);
    const saved = await recordPayment(admin, acknowledge(x));
    assert.ok(saved.status === "confirmed");
    assert.equal(saved.reportMonth, "2026-02");
    assert.equal((await q("SELECT paid_on::text FROM payments WHERE id=$1", [saved.paymentId])).rows[0].paid_on, paidOn);
    assert.equal(String((await report(x.owner, month)).directRent), "0");
    await directRent(x, "2026-02");
  });
}

// MGT-120 with MGT-244's sentences: staff confirm what a tenant reported to the owner. The real writer decides what is true.
const reported = (x: Home, amount: number, source = "tenant_portal") => insert(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source)
  VALUES($1,$2,$3,$4,'TWD',$5,$6,'bank_transfer','54321','submitted',$7)`, [org, x.property, x.lease, x.tenant, amount * 100, paidOn, source]);
async function dialog(id: string, actor = manager) {
  const panel = await brandPayConfirm(actor, id);
  assert.ok(panel.state === "ready");
  return panel;
}
/** What the open dialog sends, with 「是另一筆」 where it asked about the same payment. */
const confirmFor = async (x: Home, id: string, shown?: string) => {
  const panel = await dialog(id);
  return confirmPayment(manager, id, { confirmPanel: true, proxyOwnerConfirmed: true, proxyOwnerContactId: x.owner,
    depositShown: shown ?? depositShownValue(panel.proxyDeposit), ...(panel.recorded ? { recordedShown: panel.recorded.shown } : {}) });
};
const entries = async (x: Fixture) => (await q(`SELECT deposit_custodian,amount_minor::int AS amount FROM app.deposit_receipts
  WHERE lease_id=$1 AND source_invoice_id=$2 AND event_type='receipt'`, [x.lease, x.invoice])).rows;

for (const keeper of ["owner", "company"] as const) {
  test(`MGT-120: the dialog for a tenant's report names ${keeper} as holder, and that is what confirming records`, async () => {
    const x = await home(keeper), id = await reported(x, 60000);
    for (const actor of [manager, accountant, admin]) {
      const panel = await dialog(id, actor);
      assert.equal(panel.proxyOwnerContactId, x.owner);
      assert.deepEqual(panel.proxyDeposit, { amountMinor: 4000000, paysBill: true, custodian: keeper, byHand: false });
    }
    assert.deepEqual(await entries(x), []);
    await confirmFor(x, id);
    await balance(x.invoice, "paid", 0);
    assert.deepEqual(await entries(x), [{ deposit_custodian: keeper, amount: 4000000 }]);
    assert.equal((await dialog(id)).proxyDeposit, undefined, "nothing is said about it any more");
  });
}

test("MGT-120: a lease that already has a deposit entry is told so, and confirming writes none", async () => {
  const x = await home("company");
  assert.equal((await receiptAction(admin, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: x.lease, amountMinor: "1000000", receivedOn: paidOn } }))).status, "saved");
  const id = await reported(x, 60000);
  assert.deepEqual((await dialog(id)).proxyDeposit, { amountMinor: 4000000, paysBill: true, custodian: "company", byHand: true });
  await confirmFor(x, id);
  await balance(x.invoice, "paid", 0);
  assert.deepEqual(await entries(x), []);
});

test("MGT-120: the dialog and 「記錄收到的錢」 give one answer for one bill", async () => {
  const same = async (x: Home, amount: number, expected: number | null) => {
    const { direct } = await list(x);
    assert.ok(direct);
    const form = ownerDepositPart(direct, amount * 100), panel = await dialog(await reported(x, amount));
    assert.equal(panel.proxyOwnerContactId, x.owner);
    assert.deepEqual(panel.proxyDeposit ?? null, form);
    assert.equal(form?.amountMinor ?? null, expected);
  };
  const whole = await home("company");
  await same(whole, 60000, 4000000); await same(whole, 20000, null); await same(whole, 45000, 2500000);
  const part = await home("owner");
  await recordPayment(admin, acknowledge(part, 5000));
  await same(part, 55000, 4000000); await same(part, 15000, null);
  await same(await home(null), 60000, null);
  await same(await home(), 20000, null);
});

test("MGT-120: no holder set: the dialog says nothing, and confirming is refused as before", async () => {
  const x = await home(null), id = await reported(x, 60000);
  const panel = await dialog(id);
  assert.equal(panel.proxyOwnerContactId, x.owner); assert.equal(panel.proxyDeposit, undefined);
  await assert.rejects(confirmFor(x, id), refused("errors.firstBillCustodianMissing"));
  await balance(x.invoice, "open", 6000000);
});

test("MGT-120: rent to the company's account: the ordinary dialog, without a word about the holder", async () => {
  const x = await home("company"); await company(x);
  const panel = await dialog(await reported(x, 60000));
  assert.equal(panel.proxyOwner, undefined); assert.equal(panel.proxyDeposit, undefined);
});

test("MGT-120-AC12: a report that pays a part: no entry yet, and the whole deposit is recorded once the bill is paid", async () => {
  const x = await home("company"), first = await reported(x, 30000);
  assert.deepEqual((await dialog(first)).proxyDeposit, { amountMinor: 1000000, paysBill: false, custodian: "company", byHand: false });
  await confirmFor(x, first);
  await balance(x.invoice, "partially_paid", 3000000);
  assert.deepEqual(await entries(x), []);
  const rest = await reported(x, 30000);
  assert.deepEqual((await dialog(rest)).proxyDeposit, { amountMinor: 3000000, paysBill: true, custodian: "company", byHand: false });
  await confirmFor(x, rest);
  await balance(x.invoice, "paid", 0);
  assert.deepEqual(await entries(x), [{ deposit_custodian: "company", amount: 4000000 }]);
});

test("MGT-120-AC13: another holder or an entry made while the dialog was open: nothing is saved until staff have read the new words", async () => {
  const keep = (x: Home, custodian: string) => q("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,$3,$4,$5)", [org, x.property, custodian, admin.userId, randomUUID()]);
  for (const [from, change] of [["company", (x: Home) => keep(x, "owner")], [null, (x: Home) => keep(x, "company")],
    ["company", (x: Home) => receiptAction(admin, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: x.lease, amountMinor: "1000000", receivedOn: paidOn } }))]] as const) {
    const x = await home(from), id = await reported(x, 60000), shown = depositShownValue((await dialog(id)).proxyDeposit);
    await change(x);
    assert.notEqual(depositShownValue((await dialog(id)).proxyDeposit), shown);
    await assert.rejects(confirmFor(x, id, shown), refused("errors.paymentPlanChanged"));
    await balance(x.invoice, "open", 6000000); assert.deepEqual(await entries(x), []); assert.deepEqual(await attribution(id), []);
    await confirmFor(x, id);
    await balance(x.invoice, "paid", 0);
  }
});

test("MGT-120-AC13: a page from before this release sends nothing about the deposit and saves as it did", async () => {
  const x = await home("owner"), id = await reported(x, 60000);
  await confirmPayment(manager, id, { confirmPanel: true, proxyOwnerConfirmed: true, proxyOwnerContactId: x.owner });
  assert.deepEqual(await entries(x), [{ deposit_custodian: "owner", amount: 4000000 }]);
});
