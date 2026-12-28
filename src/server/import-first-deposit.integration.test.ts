// An imported lease whose first bill asks for rent and deposit together, both paid to the owner: the import, 「產生」 and 記錄收到的錢 are the real
// ones, on a disposable clone. Made-up data. Whole NT$ in the form, cents in the checks.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags } from "./b062-owner-payments.test.fixture";
import { recordMoneyChoices } from "./b074-record-money";
import { recordPayment } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG_ID, USERS } from "./ids";
import { commitImportBatch } from "./import-batch";
import { generateFullBills } from "./j32-full-bill-generate";
import { readFullBillPreview } from "./j32-full-bill-preview";
import type { ImportRequestRow } from "./owner-import";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

const org = ORG_ID, RENT = 15_000, DEPOSIT = 30_000, cents = (amount: number) => String(amount * 100);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, admin: Session, manager: Session, today: string, start: string;
const q = async <T extends object = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows as T[];
const insert = async (sql: string, args: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, args))[0].id;
const later = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const fetch = globalThis.fetch;
let sent = 0;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url }); await db.connect();
  globalThis.fetch = async () => { sent++; throw Error("Unexpected outbound request"); };
  await q("DELETE FROM month_closes WHERE org_id=$1", [org]);
  await setOwnerPaymentFlags(db, true, ["mgt176_payee_s1", "payment_results_v2", "brand_v2", "brand_v3", "owner_net_ledger"]);
  await q("UPDATE platform_settings SET value=value||jsonb_build_object('expires_at',to_char((now() AT TIME ZONE 'UTC')+interval '1 day','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')) WHERE key='mgt176_payee_s1'");
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, org]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [org, key]);
  }
  await enableFullBillForTest(db, org);
  await q("UPDATE organizations SET feature_flags=feature_flags||'{\"b135b_custodian_settings\":true}'::jsonb WHERE id=$1", [org]);
  admin = await decisionSession(db, USERS.admin, "staff", "admin"); manager = await decisionSession(db, USERS.manager, "staff", "manager");
  // The lease begins tomorrow: a deposit of a lease that has begun is 待確認 and stands on no bill.
  today = (await q<{ d: string }>("SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text AS d FROM organizations WHERE id=$1", [org]))[0].d; start = later(today, 1);
});
test.after(async () => { globalThis.fetch = fetch; try { await db?.end(); } finally { await clone?.cleanup(); } assert.equal(sent, 0); });

/** One home, imported by the manager. Afterwards: who keeps the deposit, the owner's own account for the rent, and a fee of 10 %. */
async function imported(keeper: "owner" | "company") {
  const mark = randomUUID().slice(0, 8), name = `Synthetic ${mark}`;
  const row: ImportRequestRow = { line: 2, propertyName: name, address: `台北市大安區合成路${mark}號`, ownerName: `合成屋主${mark}`, ownerEmail: "", rentalMode: "整層", unitLabel: "5F", roomLabel: "",
    roomType: "", area: "", rent: String(RENT), tenantName: "合成租客", tenantPhone: keeper === "owner" ? "0912000351" : "0912000352", tenantEmail: "", startDate: start, endDate: later(start, 364),
    deposit: String(DEPOSIT), dueDay: "5", electricity: "", rate: "", billKwh: "", billAmount: "", depositReason: "", rateReason: "", notes: "" };
  const done = await commitImportBatch(manager, { fileName: `${mark}.csv`, rows: [row] });
  assert.deepEqual([done.errors, done.created.leases], [[], 1]);
  const [x] = await q<{ lease: string; property: string; owner: string }>(`SELECT l.id::text AS lease,p.id::text AS property,o.owner_contact_id::text AS owner
    FROM leases l JOIN properties p ON p.id=l.property_id JOIN property_owners o ON o.property_id=p.id WHERE p.org_id=$1 AND p.name=$2`, [org, name]);
  await q("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,$3,$4,$5)", [org, x.property, keeper, USERS.admin, randomUUID()]);
  const fee = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic fee','management_fee','percent','TWD',1000)", [org]);
  await q("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [org, x.owner, fee]);
  return { ...x, account: await selectOwnerAccount(db, org, x.property, x.lease, x.owner) };
}

for (const keeper of ["owner", "company"] as const) {
  test(`an imported lease's first bill, rent and deposit paid to the owner, the ${keeper} keeps the deposit: one entry by itself, 屋主直收 has the rent alone`, async () => {
    const x = await imported(keeper), month = start.slice(0, 7);
    const preview = await readFullBillPreview(admin, month); assert.ok(preview.state === "ready");
    const row = preview.rows.find(r => r.leaseId === x.lease); assert.ok(row?.digest, JSON.stringify(row));
    assert.equal((await generateFullBills(admin, { month, rows: [{ leaseId: x.lease, digest: row.digest }] })).outcomes[0].status, "issued");
    const bill = () => q("SELECT id::text,status::text,total_minor::text AS total,balance_minor::text AS open FROM invoices WHERE lease_id=$1", [x.lease]);
    const [first, ...more] = await bill();
    assert.deepEqual([more, first.status, first.total, first.open], [[], "open", cents(RENT + DEPOSIT), cents(RENT + DEPOSIT)]);
    assert.deepEqual(await q("SELECT charge_type::text AS type,amount_minor::text AS amount FROM invoice_lines WHERE invoice_id=$1 ORDER BY line_no", [first.id]),
      [{ type: "rent", amount: cents(RENT) }, { type: "deposit", amount: cents(DEPOSIT) }]);

    // [屋主直收, the company's rent, what else it collected, the fee of the month, what of it is taken now, what the owner gets]
    const report = async () => { const r = await statementPreview(admin, x.owner, today.slice(0, 7)); assert.ok(r); return [r.directRent, r.rent, r.other, r.feeOffset.assessed, r.fee, r.closing].map(String); };
    assert.deepEqual(await report(), ["0", "0", "0", "0", "0", "0"]);
    const list = await recordMoneyChoices(manager); assert.ok(list.state === "ready");
    const choice = list.ownerChoices.find(c => c.leaseId === x.lease);
    assert.deepEqual([choice?.beforeDepositMinor, choice?.depositMinor, choice?.custodian], [RENT * 100, DEPOSIT * 100, keeper], "what the question says before saving");
    const input = { leaseId: x.lease, amountMajor: RENT + DEPOSIT, paidOn: today, last5: "", method: "bank_transfer" as const, reference: "", requestId: randomUUID(),
      proxyOwnerConfirmed: true, proxyOwnerContactId: x.owner, proxyPayeeBankAccountId: x.account };
    const saved = await recordPayment(manager, input);
    assert.deepEqual(await recordPayment(manager, input), saved, "the same press again");

    assert.deepEqual((await bill()).map(b => [b.status, b.open]), [["paid", "0"]]);
    assert.deepEqual(await q("SELECT amount_minor::text AS amount,status::text FROM payments WHERE lease_id=$1", [x.lease]), [{ amount: cents(RENT + DEPOSIT), status: "confirmed" }]);
    assert.deepEqual(await q("SELECT amount_minor::text AS amount,deposit_custodian AS keeper,received_on::text AS day,source_invoice_id::text AS bill FROM app.deposit_receipts WHERE lease_id=$1", [x.lease]),
      [{ amount: cents(DEPOSIT), keeper, day: today, bill: first.id }]);
    assert.deepEqual(await report(), [cents(RENT), "0", "0", cents(RENT / 10), "0", "0"]);
  });
}
