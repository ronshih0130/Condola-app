// OWN-38-AC3 / MGT-203-AC1: two late bills issued on one day share a due date. The owner's page plans a payment over them in the
// same order as the confirmation. A cloned disposable database and synthetic people, all steps through the app's own functions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { PaymentRow } from "../components/v3/owner/payment";
import * as mgt169 from "../i18n/lanes/brand-v3-mgt169";
import * as mgt226 from "../i18n/lanes/brand-v3-mgt226";
import * as ownerPayment from "../i18n/lanes/brand-v3-owner-payment";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { recordPayment } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { moneyLabel } from "./format";
import { ORG_ID, USERS } from "./ids";
import { generateFullBills } from "./j32-full-bill-generate";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
test.beforeEach(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await setOwnerPaymentFlags(db, true);
  await setOwnerPaymentFlags(db, true, ["brand_v2", "brand_v3", "billing_previews", "monthly_rent_posting"]);
});
test.afterEach(async () => {
  const done = clone;
  clone = undefined;
  if (done) try { await db.end(); } finally { await done.cleanup(); }
});

/** The owner's page as it is, without the browser's router. */
const requireHere = createRequire(import.meta.url), page: Record<string, unknown> = {};
new Function("require", "exports", ts.transpileModule(readFileSync("src/components/v3/owner/payment.tsx", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText)((name: string) => {
  if (name === "react") return { ...React, default: React };
  if (name === "next/navigation") return { useRouter: () => ({ refresh() {} }) };
  if (name === "@/components/link") return { default: ({ href, children }: React.PropsWithChildren<{ href: string }>) => <a href={href}>{children}</a> };
  if (name.includes("b062-owner-payment-actions")) return {};
  if (name.includes("brand-v3-owner-payment")) return ownerPayment;
  if (name.includes("brand-v3-mgt226")) return mgt226;
  if (name.includes("brand-v3-mgt169")) return mgt169;
  if (name.includes("server/format")) return { moneyLabel };
  return requireHere(name);
}, page);
const Rows = page.PaymentRows as React.ComponentType<{ rows: PaymentRow[] }>;
const Drawer = page.PaymentDrawer as React.ComponentType<{ row: PaymentRow; onClose: () => void; onDone: () => void }>;

const one = async (sql: string, values: unknown[]) => (await db.query<{ v: string }>(sql, values)).rows[0].v;
/** A lease whose rent the owner collects, with two late bills. Staff issue them today, the newer month first. */
async function lateBills() {
  const owner = await syntheticOwner(db);
  const payer = await decisionSession(db, USERS.tenant, "tenant");
  const staff = await decisionSession(db, USERS.admin, "staff", "admin");
  const property = await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic property','TW','TWD','Asia/Taipei') RETURNING id AS v", [ORG_ID]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)", [ORG_ID, property, owner.contact]);
  const unit = await one("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'A','whole_unit','tenant_direct') RETURNING id AS v", [ORG_ID, property]);
  const lease = await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','imported',(date_trunc('month',now())-interval '6 months')::date,'TWD',3000000,0,1) RETURNING id AS v`, [ORG_ID, property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,'primary' FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant LIMIT 1", [ORG_ID, lease, USERS.tenant]);
  await selectOwnerAccount(db, ORG_ID, property, lease, owner.contact);
  await enableFullBillForTest(db, ORG_ID);
  const [newer, older] = (await db.query<{ m: string }>(`SELECT to_char(date_trunc('month',(now() AT TIME ZONE timezone)::date)-n*interval '1 month','YYYY-MM') AS m
    FROM organizations, generate_series(1,2) n WHERE id=$1 ORDER BY n`, [ORG_ID])).rows.map(r => r.m);
  for (const month of [newer, older]) {
    const shown = await readFullBillPreview(staff, month);
    assert.equal(shown.state, "ready");
    const row = shown.state === "ready" ? shown.rows.find(r => r.leaseId === lease) : undefined;
    assert.deepEqual((await generateFullBills(staff, { month, rows: [{ leaseId: lease, digest: row?.digest }] })).outcomes, [{ leaseId: lease, status: "issued" }], month);
  }
  const bills = (await db.query<{ month: string; due: string }>("SELECT to_char(period_start,'YYYY-MM') AS month, due_date::text AS due FROM invoices WHERE lease_id=$1 ORDER BY created_at", [lease])).rows;
  assert.deepEqual(bills.map(b => b.month), [newer, older], "the newer month was issued first");
  assert.equal(bills[0].due, bills[1].due, "both are due on the same day");
  return { owner, payer, lease, newer, older };
}
/** What the owner's page holds for this payment, and its text. */
async function open(owner: Awaited<ReturnType<typeof syntheticOwner>>["session"], payment: string) {
  const read = await ownerPendingPayments(owner, payment);
  assert.equal(read.state, "ready");
  const row = read.state === "ready" ? read.rows[0] : undefined;
  assert.ok(row?.preview);
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  return { version: row.preview.version, months: row.preview.plan.map(p => p.periodStart?.slice(0, 7)),
    list: text(renderToStaticMarkup(<Rows rows={[row]} />)), panel: text(renderToStaticMarkup(<Drawer row={row} onClose={() => {}} onDone={() => {}} />)) };
}
/** The owner taps 確認收款: what they read if it is refused. */
async function confirm(owner: Awaited<ReturnType<typeof syntheticOwner>>["session"], payment: string, version: string) {
  const result = await decideOwnerPayment(owner, "confirm", { paymentId: payment, version });
  return result.ok ? "confirmed" : result.reason === "changed" ? ownerPayment.ownerPaymentCopy("zh-TW").changed : result.reason;
}
const paid = async (payment: string) => (await db.query<{ month: string; amount: string }>(`SELECT to_char(i.period_start,'YYYY-MM') AS month, a.amount_minor::text AS amount
  FROM payment_allocations a JOIN invoices i ON i.id=a.invoice_id WHERE a.payment_id=$1 ORDER BY i.period_start`, [payment])).rows;

test("OWN-38-AC3: the owner can confirm a payment over two late bills that were issued on one day, the newer month first", async () => {
  const f = await lateBills();
  const { paymentId } = await recordPayment(f.payer, { leaseId: f.lease, amountMajor: 60000, paidOn: new Date().toISOString().slice(0, 10), last5: "12345", reference: "" });
  const shown = await open(f.owner.session, paymentId);
  assert.equal(await confirm(f.owner.session, paymentId, shown.version), "confirmed");
  assert.deepEqual(shown.months, [f.older, f.newer]);
  assert.deepEqual(await paid(paymentId), [{ month: f.older, amount: "3000000" }, { month: f.newer, amount: "3000000" }]);
});

test("OWN-38-AC3: a payment that covers one of two late bills names the older month, the one it then pays", async () => {
  const f = await lateBills();
  const { paymentId } = await recordPayment(f.payer, { leaseId: f.lease, amountMajor: 30000, paidOn: new Date().toISOString().slice(0, 10), last5: "12345", reference: "" });
  const shown = await open(f.owner.session, paymentId), month = `${Number(f.older.slice(5))} 月租金`;
  assert.ok(shown.list.includes(month), `the list names ${month}: ${shown.list}`);
  assert.ok(shown.panel.includes(month), `the panel names ${month}: ${shown.panel}`);
  assert.equal(await confirm(f.owner.session, paymentId, shown.version), "confirmed");
  assert.deepEqual(await paid(paymentId), [{ month: f.older, amount: "3000000" }]);
});
