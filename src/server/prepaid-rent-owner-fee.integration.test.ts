// MGT-245 with MGT-59: the owner pays a percentage and a fixed amount each month, the tenant pays three months at once.
// The real writers on a cloned disposable database, synthetic data only. Whole NT$.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, setOwnerPaymentFlags } from "./b062-owner-payments.test.fixture";
import { tx } from "./db";
import { generateStatement } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG_ID, USERS } from "./ids";
import { saveOwnerFee } from "./owner-fee";
import { statementPdfForSession } from "./pdf-download";
import { readPrepaid, savePrepaid } from "./prepaid-rent";
import { addMonths } from "./prepaid-rent-rules";
import { statementDetail } from "./queries";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

const org = ORG_ID, nt = (amount: number) => String(amount * 100);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, admin: Session, today: string, now: string;
const q = async <T extends object = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows as T[];
const insert = async (sql: string, args: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, args))[0].id;
const switchOn = async (key: string) => {
  await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, org]);
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [org, key]);
};

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url }); await db.connect();
  await q("DELETE FROM month_closes WHERE org_id=$1", [org]);
  await setOwnerPaymentFlags(db, true, ["payment_results_v2", "brand_v2", "brand_v3"]);
  for (const key of ["billing_previews", "monthly_rent_posting", "owner_net_ledger", "monthly_report_delivery"]) await switchOn(key);
  await enableFullBillForTest(db, org);
  admin = await decisionSession(db, USERS.admin, "staff", "admin");
  today = (await q<{ d: string }>("SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text AS d FROM organizations WHERE id=$1", [org]))[0].d; now = today.slice(0, 7);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

type Home = { property: string; lease: string; tenant: string };
/** 5 percent of the rent received and NT$500 a month. */
async function newOwner() {
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [org]);
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: owner, kind: "both", percent: "5", amount: "500" }), { ok: true });
  return owner;
}
async function home(owner: string, rent: number): Promise<Home> {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [org, `Synthetic ${randomUUID().slice(0, 8)}`]);
  await q("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [org, property, USERS.admin, randomUUID()]);
  await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [org, property, owner]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'5F','whole_unit','by_reading')", [org, property]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','imported','2024-01-01','TWD',$4,0,28)`, [org, property, unit, nt(rent)]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [org]);
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, tenant]);
  return { property, lease, tenant };
}
/** 「記錄預繳租金」: makes the bills of this month and the following ones and records the one payment. */
async function paysAhead(x: Home, months: number, amountMajor: number) {
  const read = await readPrepaid(admin, x.lease); assert.ok(read.state === "ready", JSON.stringify(read));
  const { month: until, shown } = read.months[months - 1];
  const saved = await savePrepaid(admin, { leaseId: x.lease, until, amountMajor, paidOn: today, last5: "12345", reference: "", method: "bank_transfer", requestId: randomUUID(), shown }, "zh-TW");
  assert.ok(saved.ok && saved.step === "saved" && saved.bills === months, JSON.stringify(saved));
}
/** Issues the report. What is stored in whole NT$, the fee on the page, and every line of the PDF with an amount of the whole owner. */
async function issue(owner: string, month: string) {
  const { fingerprint } = await tx(admin.userId, client => calculateStatement(client, org, owner, month), { orgId: org, environment: "live" });
  const { statementId } = await generateStatement(admin, { ownerContactId: owner, month, previewFingerprint: fingerprint });
  const [stored] = await q(`SELECT (s.rent_received_minor/100)::int AS rent,(s.closing_balance_minor/100)::int AS owner_gets,
    (a.assessed_minor/100)::int AS fee,(a.applied_minor/100)::int AS deducted,(a.open_minor/100)::int AS open
    FROM owner_statements s JOIN app.owner_statement_offsets a ON a.org_id=s.org_id AND a.statement_id=s.id AND a.version_id IS NULL AND a.expense_id IS NULL
    WHERE s.org_id=$1 AND s.id=$2`, [org, statementId]);
  const page = await statementDetail(admin, statementId), pdf = await statementPdfForSession(admin, statementId);
  assert.ok(page && pdf);
  const rows = pdf.blocks.flatMap(block => block.kind === "rows" ? block.rows : []);
  const line = (label: string) => { const found = rows.filter(row => row.label === label); assert.equal(found.length, 1, label); return found[0].value; };
  return { stored, page: Number(page.statement.fee) / 100, pdf: { rent: line("Rent"), fee: line("Management fee"), rule: line("5% of confirmed rent plus NT$500 a month"), gets: line("Amount to transfer (closing balance)") } };
}

test("MGT-245 / MGT-59: three months paid at once: the fixed fee once and the percentage of the whole sum; the two months without rent deduct nothing and leave the fixed fee open", async () => {
  const owner = await newOwner();
  await paysAhead(await home(owner, 20_000), 3, 60_000);
  assert.deepEqual(await issue(owner, now), {
    stored: { rent: 60_000, owner_gets: 56_500, fee: 3_500, deducted: 3_500, open: 0 }, page: 3_500,
    pdf: { rent: "NT$60,000", fee: "−NT$3,500", rule: "−NT$3,500", gets: "NT$56,500" },
  });
  // Nothing was transferred to the owner here, so the balance stays the same.
  for (const count of [1, 2]) assert.deepEqual(await issue(owner, addMonths(now, count)), {
    stored: { rent: 0, owner_gets: 56_500, fee: 500, deducted: 0, open: 500 }, page: 0,
    pdf: { rent: "NT$0", fee: "NT$0", rule: "NT$0", gets: "NT$56,500" },
  }, `month ${count}`);
});

test("MGT-245 / MGT-59: in a month in which another home of the same owner brings rent, the fixed fee is taken in full", async () => {
  const owner = await newOwner(), other = await home(owner, 10_000);
  await paysAhead(await home(owner, 20_000), 3, 60_000);
  assert.deepEqual((await issue(owner, now)).stored, { rent: 60_000, owner_gets: 56_500, fee: 3_500, deducted: 3_500, open: 0 });
  // Recorded after this month's report, so it counts in the next one (MGT-200).
  await paysAhead(other, 1, 10_000);
  assert.deepEqual(await issue(owner, addMonths(now, 1)), {
    stored: { rent: 10_000, owner_gets: 65_500, fee: 1_000, deducted: 1_000, open: 0 }, page: 1_000,
    pdf: { rent: "NT$10,000", fee: "−NT$1,000", rule: "−NT$1,000", gets: "NT$65,500" },
  });
  assert.deepEqual((await issue(owner, addMonths(now, 2))).stored, { rent: 0, owner_gets: 65_500, fee: 500, deducted: 0, open: 500 });
});
