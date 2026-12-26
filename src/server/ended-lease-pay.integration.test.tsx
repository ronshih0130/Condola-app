import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import TenantHistoryPage from "../app/t/history/[leaseId]/page";
import TenantPayPage from "../app/t/pay/page";
import { actionRecordPayment } from "./actions";
import { actionEditTenantReport, actionWithdrawTenantReport } from "./b117-report-actions";
import { prepareScreenshot, uploadScreenshot } from "./b086-screenshots";
import { payeeStrings } from "../i18n/payee";
import { stopLeaseEndBill } from "./b124-lease-end";
import { buildStoredConsent } from "./consent";
import { tx, withClient } from "./db";
import { confirmPayment, recordPayment, rejectPayment } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { asApiRole } from "./esign/line-source-guard.test";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// TEN-59-AC1: while a bill of an ended lease is open, its tenant sees the bill, the payment account and the report form on
// /t/history/[leaseId], and every result leads back there. The real pages and the real server actions, on a cloned
// disposable database, for a company on Brand 3 and for one that is not. Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ACCOUNT = "1234509876", LABEL = "已退租・待收";
/** What the pages say when nobody has set an account, and the card it stands in. */
const NO_ACCOUNT = ["管理方尚未提供匯款帳戶", payeeStrings("zh-TW").notSet, "tenant-pay-account"];
const sql = (q: string, values: unknown[] = []) => withClient(client => client.query(q, values));
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const jar = new Map<string, string>();
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let admin: Session;
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React, brandEnv = process.env.BRAND_V2;

test.before(async () => {
  clone = await cloneTestDatabase();
  delete process.env.BRAND_V2; runtime.React = React;
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t/history" }) as never);
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  const consent = buildStoredConsent("signup"), sessionId = randomUUID();
  await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS.admin, randomUUID()]);
  admin = { userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, role: "admin", kind: "staff", name: "Staff", email: "", environment: "live",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
  // One account of the company, shown to tenants.
  await sql("UPDATE bank_accounts SET is_default_payee=false WHERE org_id=$1", [ORG_ID]);
  const account = randomUUID();
  await sql("INSERT INTO bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,show_to_tenants,is_default_payee) VALUES($1,$2,'Synthetic','Synthetic holder','Example','123','456','TW','TWD',true,true)", [account, ORG_ID]);
  await sql("INSERT INTO payee_account_numbers(bank_account_id,org_id,account_number) VALUES($1,$2,$3)", [account, ORG_ID, ACCOUNT]);
});
test.after(async () => {
  mock.restoreAll(); runtime.React = previousReact;
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  await clone?.cleanup();
});

async function flags(v3: boolean, history = true) {
  const org = { brand_v2: v3, brand_v3: v3, brand_v4: false, tenant_payment_history: history, tenant_report_edit: true, payee_details: true, mgt176_payee_s1: false, tenant_payment_screenshots: v3 };
  await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(org)]);
  for (const key of ["tenant_payment_history", "tenant_report_edit", "payee_details", "tenant_payment_screenshots"] as const) {
    await sql("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  }
}
type Tenant = { user: string; contact: string; token: string; session: string };
async function tenant(): Promise<Tenant> {
  const user = randomUUID(), session = randomUUID(), token = randomUUID(), consent = buildStoredConsent("portal");
  await sql("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
  await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [session, user, sha(token)]);
  await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = (await sql("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id::text", [ORG_ID, user])).rows[0].id as string;
  return { user, contact, token, session };
}
async function lease(t: Tenant, status: string, bills = [100000]) {
  const property = (await sql("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `TEN59 ${randomUUID().slice(0, 8)}`])).rows[0].id as string;
  const unit = (await sql("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Floor','by_room') RETURNING id::text", [ORG_ID, property])).rows[0].id;
  const room = (await sql("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, unit])).rows[0].id;
  const id = (await sql(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2020-01-01','2090-12-31','TWD',0) RETURNING id::text`, [ORG_ID, property, unit, room])).rows[0].id as string;
  await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, t.contact]);
  for (const [n, amount] of bills.entries()) {
    const invoice = (await sql("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5,$6,'open') RETURNING id::text",
      [ORG_ID, property, id, randomUUID(), `2025-0${n + 3}-05`, `2025-0${n + 3}-01`])).rows[0].id;
    await sql("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3,$4)", [ORG_ID, invoice, amount, amount]);
  }
  if (status !== "active") await sql("UPDATE leases SET status=$2::lease_status,start_date='2024-01-01',end_date='2025-06-30' WHERE id=$1", [id, status]);
  return id;
}
const as = (t: Tenant) => { jar.clear(); jar.set("condola_session", t.token); jar.set("condola_org", ORG_ID); jar.set("condola_portal_role", "tenant"); };
/** Where a page or an action sent the browser, or the page's markup. */
async function outcome(work: () => Promise<unknown>): Promise<string> {
  try {
    const node = await work();
    const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
    const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node as React.ReactNode}</AppRouterContext.Provider>);
    let out = ""; for await (const chunk of prelude) out += chunk.toString(); return out;
  } catch (error) {
    const digest = String((error as { digest?: string }).digest), redirect = /^NEXT_REDIRECT;[a-z]+;([^;]+);\d+;$/.exec(digest);
    if (redirect) return `redirect ${redirect[1]}`;
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") return "404";
    throw error;
  }
}
const history = (id: string, query: Record<string, string> = {}) => outcome(() => TenantHistoryPage({ params: Promise.resolve({ leaseId: id }), searchParams: Promise.resolve(query) }));
const pay = (query: Record<string, string> = {}) => outcome(() => TenantPayPage({ searchParams: Promise.resolve(query) }));
const form = (values: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(values)) f.set(k, v); return f; };
/** What the page's own form posts: its hidden fields, and what the tenant entered. The older page opens it in a dialog, whose
 *  fields exist only once it is open (their source is pinned in b090-flag-off-sql-parity.test.ts). */
const DIALOG = 'id="report-payment"', offers = (html: string) => html.includes(DIALOG) || html.includes('name="amount"');
function filled(html: string, amount: number, leaseId: string) {
  if (!html.includes(DIALOG)) {
    assert.match(html, new RegExp(`<input[^>]*name="leaseId"[^>]*value="${leaseId}"`), "the form names this lease");
    assert.match(html, new RegExp(`<input[^>]*name="endedLease"[^>]*value="${leaseId}"`), "the form leads back to this lease");
  }
  return form({ leaseId, endedLease: leaseId, returnTo: "tenant", amount: String(amount), paidOn: "2025-07-02", last5: "12345", reference: "" });
}
const report = (f: FormData) => outcome(() => actionRecordPayment(f));
const rows = async (id: string) => (await sql("SELECT id::text,status::text,amount_minor::int AS amount FROM payments WHERE lease_id=$1 ORDER BY submitted_at,id", [id])).rows as { id: string; status: string; amount: number }[];
function closed(html: string, label: string) {
  assert.doesNotMatch(html, new RegExp(ACCOUNT), `${label}: no account`);
  for (const mark of ["tenant-pay-account", "tenant-payee", "tenant-lease-ended-due", 'name="amount"', DIALOG, "report=1"]) assert.ok(!html.includes(mark), `${label}: ${mark}`);
}

for (const mode of ["v3", "v3 without payment history", "not v3", "not v3 without payment history"] as const) {
  const v3 = mode.startsWith("v3"), list = !mode.endsWith("history");
  // Brand 3 shows the form at ?report=1; the older page has it in a dialog.
  const open = v3 && list ? { report: "1" } : {} as Record<string, string>;
  test(`TEN-59-AC1 an ended lease with an open bill: account, form, result and the last bill (${mode})`, async () => {
    await flags(v3, list);
    const t = await tenant(), old = await lease(t, "ended"), home = `/t/history/${old}`;
    as(t);
    const page = await history(old);
    assert.ok(page.includes(LABEL), "the label"); assert.match(page, new RegExp(ACCOUNT), "the account");
    assert.ok(!page.includes("/t/pay"), "no link to a page of the current lease");
    const first = await history(old, open);
    assert.equal(await report(filled(first, 600, old)), `redirect ${home}?done=1`);
    assert.deepEqual((await rows(old)).map(r => [r.status, r.amount]), [["submitted", 60000]]);

    // Waiting: its state shows, and only the rest can be reported.
    const waiting = await history(old, { done: "1" });
    assert.match(waiting, /已回報/, "the waiting state"); assert.match(waiting, new RegExp(ACCOUNT));
    assert.equal(await report(filled(first, 600, old)), `redirect ${home}?error=errors.amountOverUnreported`, "the same report again");
    assert.equal((await rows(old)).length, 1);
    assert.equal(await report(filled(await history(old, open), 400, old)), `redirect ${home}?done=1`);
    const all = await history(old, open);
    assert.ok(!offers(all), "everything is reported: no form"); assert.match(all, new RegExp(ACCOUNT), "the bill is still open");
    assert.equal(await report(filled(first, 1, old)), `redirect ${home}?error=errors.amountOverUnreported`);

    // Refused: its amount can be reported again.
    const [one, two] = await rows(old);
    await rejectPayment(admin, two.id, "Synthetic reason");
    assert.equal(await report(filled(await history(old, open), 400, old)), `redirect ${home}?done=1`);
    const again = (await rows(old)).find(r => r.status === "submitted" && r.id !== one.id)!;
    await confirmPayment(admin, one.id);
    assert.match(await history(old), new RegExp(ACCOUNT), "partly paid");
    await confirmPayment(admin, again.id);

    const done = await history(old, open);
    closed(done, "paid in full"); assert.ok(done.includes("tenant-history-detail"));
    assert.equal(await report(filled(first, 1, old)), `redirect ${home}?error=errors.noInvoice`);
  });
}

test("TEN-59-AC1 a waiting report on an ended lease can be changed and withdrawn, and leads back to its page", async () => {
  await flags(true);
  const t = await tenant(), old = await lease(t, "ended"), home = `/t/history/${old}`;
  as(t);
  assert.equal(await report(filled(await history(old, { report: "1" }), 500, old)), `redirect ${home}?done=1`);
  let id = (await rows(old))[0].id;
  assert.ok((await history(old)).includes(`${home}?edit=${id}`), "修改 opens on this page");
  const edit = await history(old, { edit: id });
  const change = filled(edit, 700, old); change.set("paymentId", id); change.set("requestId", randomUUID());
  assert.equal(await outcome(() => actionEditTenantReport(change)), `redirect ${home}?done=1`);
  id = (await rows(old)).find(r => r.status === "submitted")!.id;
  const withdraw = await history(old, { withdraw: id });
  assert.match(withdraw, new RegExp(`name="endedLease"[^>]*value="${old}"`));
  assert.equal(await outcome(() => actionWithdrawTenantReport(form({ paymentId: id, requestId: randomUUID(), endedLease: old }))), `redirect ${home}?done=1`);
  assert.deepEqual((await rows(old)).map(r => r.status).sort(), ["replaced", "withdrawn"]);
  assert.ok((await history(old, { report: "1" })).includes('name="amount"'), "nothing is waiting: the form is back");
});

for (const v3 of [true, false]) {
  test(`TEN-59-AC1 a voided lease, a cancelled join and another lease show nothing (brand_v3 ${v3 ? "on" : "off"})`, async () => {
    await flags(v3);
    const t = await tenant(), other = await tenant(), theirs = await lease(other, "ended"), cancelled = await lease(t, "cancelled"), mine = await lease(t, "ended");
    as(t);
    const post = (id: string) => form({ leaseId: id, endedLease: id, returnTo: "tenant", amount: "100", paidOn: "2025-07-02", last5: "12345", reference: "" });
    for (const [label, id] of [["voided", cancelled], ["somebody else's", theirs], ["unknown", randomUUID()], ["not an id", "x"]] as const) {
      const html = await history(id, { report: "1" });
      closed(html, label); assert.ok(!html.includes("TEN59"), `${label}: no place`);
      assert.match(await report(post(id)), /\?error=errors\./, label);
    }
    assert.deepEqual([await rows(cancelled), await rows(theirs)], [[], []]);
    // The bills of a voided lease stay out of reach also when only its status changes.
    assert.match(await history(mine), new RegExp(ACCOUNT));
    await sql("UPDATE leases SET status='cancelled' WHERE id=$1", [mine]);
    closed(await history(mine, { report: "1" }), "voided later");
    await sql("UPDATE leases SET status='ended' WHERE id=$1", [mine]);
    // A cancelled join: the person is no longer on the lease.
    await sql("UPDATE contacts SET user_id=NULL WHERE id=$1", [t.contact]);
    const gone = await history(mine, { report: "1" });
    closed(gone, "cancelled join"); assert.ok(!gone.includes("TEN59"));
    await report(post(mine));
    assert.deepEqual(await rows(mine), []);
  });
}

test("TEN-59-AC1 a running lease and an old one: each page pays its own lease, and a payment link opens the one it names", async () => {
  await flags(true);
  const t = await tenant(), other = await tenant(), theirs = await lease(other, "ended"), old = await lease(t, "ended"), running = await lease(t, "active", [200000]), paid = await lease(t, "ended", []);
  as(t);
  const current = await pay({ report: "1" });
  assert.match(current, new RegExp(`name="leaseId"[^>]*value="${running}"`)); assert.ok(!current.includes("endedLease"));
  assert.equal(await report(form({ leaseId: running, returnTo: "tenant", amount: "2000", paidOn: "2025-07-02", last5: "12345", reference: "" })), "redirect /t/pay?done=1");
  assert.equal(await report(filled(await history(old, { report: "1" }), 1000, old)), `redirect /t/history/${old}?done=1`);
  assert.deepEqual([(await rows(running)).map(r => r.amount), (await rows(old)).map(r => r.amount)], [[200000], [100000]]);
  // The result's link names the lease: the old one's page for the old one, 繳款 for the running one.
  const id = (await rows(old))[0].id;
  assert.equal(await pay({ lease: old, payment: id, month: "2025-03" }), `redirect /t/history/${old}`);
  assert.equal(await pay({ lease: old.toUpperCase(), payment: id }), `redirect /t/history/${old}`);
  assert.match(await pay({ lease: old, via: "n", nk: "payment_confirmed", nt: id }), new RegExp(`^redirect /t/history/${old}\\?via=n`));
  assert.equal(await pay({ lease: paid }), `redirect /t/history/${paid}`, "also after the last bill is paid");
  closed(await history(paid, { report: "1" }), "nothing owed");
  // The running lease, somebody else's and a broken id change nothing on 繳款.
  for (const lease of [running, theirs, randomUUID(), "x"]) {
    const html = await pay({ lease });
    assert.ok(!html.startsWith("redirect") && !html.includes(theirs), lease); assert.ok(html.includes("tenant-pay-account"));
  }
});

// Spec-Change: TEN-59-AC1 / TEN-64 (CoS, 2026-12-23) — after the end only the people who signed see the bill, the amount, the
// payment page and the account, and only they report a payment. This test and the refusal test under it take the place of the
// one that let an occupant report.
for (const [look, v3, v4] of [["4.0", true, true], ["3.0", true, false], ["before 3.0", false, false]] as const) {
  test(`TEN-59-AC1, TEN-64: an ended lease's page has no bill, amount, form or account for somebody who didn't sign (${look})`, async () => {
    await flags(v3);
    await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({ brand_v4: v4 })]);
    const t = await tenant(), roommate = await tenant(), occupant = await tenant(), guarantor = await tenant(), old = await lease(t, "ended", [123400]);
    await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant'),($1,$2,$4,'occupant'),($1,$2,$5,'guarantor')", [ORG_ID, old, roommate.contact, occupant.contact, guarantor.contact]);
    for (const signer of [t, roommate]) { as(signer); const page = await history(old); assert.match(page, new RegExp(ACCOUNT)); assert.match(page, /1,234/); assert.equal(/class="b4-/.test(page), v4, "the look under test"); }
    for (const person of [occupant, guarantor]) {
      as(person);
      for (const query of [{}, { via: "n" }, ...(v3 ? [{ report: "1" }] : [])] as Record<string, string>[]) {
        const page = await history(old, query);
        assert.ok(page.includes("TEN59"), "the lease itself is still there"); closed(page, JSON.stringify(query));
        for (const mark of [...NO_ACCOUNT, "1,234", "tenant-payment-summary", "tenant-payment-history", "tenant-pay-bill", "目前無法載入"]) assert.ok(!page.includes(mark), mark);
      }
    }
    // What they reported themselves stays theirs to read, without the lease's balance.
    await sql(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
      SELECT org_id,property_id,id,'TWD',5600,'2025-05-02','bank_transfer','12345','submitted','tenant_portal',$2 FROM leases WHERE id=$1`, [old, occupant.user]);
    as(occupant);
    const own = await history(old);
    assert.ok(own.includes("tenant-payment-history")); assert.match(own, /NT\$56(?!\d)/); closed(own, "own report");
    for (const mark of ["1,234", "1,178", "tenant-payment-summary", "tenant-payment-balance", "此餘額"]) assert.ok(!own.includes(mark), mark);
  });
}

for (const [look, v3, v4] of [["4.0", true, true], ["3.0", true, false], ["before 3.0", false, false]] as const) {
  test(`TEN-64: a report sent while the lease ran can be taken back on the ended lease's page by its sender, who sees nothing else of the lease (${look})`, async () => {
    await flags(v3);
    await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({ brand_v4: v4 })]);
    const t = await tenant(), occupant = await tenant(), second = await tenant(), id = await lease(t, "active", [123400]), home = `/t/history/${id}`;
    await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'occupant'),($1,$2,$4,'occupant')", [ORG_ID, id, occupant.contact, second.contact]);
    const send = async (p: Tenant, amount: string) => { as(p); assert.equal(await report(form({ leaseId: id, returnTo: "tenant", amount, paidOn: "2025-07-02", last5: "12345", reference: "" })), "redirect /t/pay?done=1"); };
    await send(occupant, "56"); await send(t, "78"); await send(second, "91");
    const sent = await rows(id), [own, ...others] = [5600, 7800, 9100].map(amount => sent.find(r => r.amount === amount)!.id);
    await sql("UPDATE leases SET status='ended',start_date='2024-01-01',end_date='2025-06-30' WHERE id=$1", [id]);
    as(occupant);
    /** Their own report only: no bill, balance, total of what waits, account, form, 修改, or report of somebody else. */
    const only = (html: string, label: string) => {
      closed(html, label);
      for (const mark of ["1,234", "1,009", "1,178", "NT$78", "NT$91", "NT$225", "tenant-payment-summary", "tenant-payment-balance", "tenant-pay-wait", "此餘額", "?edit=", ...others]) assert.ok(!html.includes(mark), `${label}: ${mark}`);
      assert.match(html, /NT\$56(?!\d)/, label);
    };
    const withdraw = () => form({ paymentId: own, requestId: randomUUID(), endedLease: id });
    const page = await history(id), link = `${home}?withdraw=${own}`, SHEET = "tenant-withdraw-sheet";
    only(page, "the page"); assert.match(page, v4 ? /等待確認/ : /已回報，待管理方確認/);
    // 撤回 is part of Brand 3.0, as on 繳款.
    assert.equal(page.includes(link), v3); assert.ok(!page.includes(SHEET));
    const asked = await history(id, { withdraw: own });
    only(asked, "the question"); assert.equal(asked.includes(SHEET), v3);
    if (!v3) return assert.equal(await outcome(() => actionWithdrawTenantReport(withdraw())), "404");
    assert.match(asked, new RegExp(`name="paymentId"[^>]*value="${own}"`)); assert.match(asked, new RegExp(`name="endedLease"[^>]*value="${id}"`));
    for (const other of [...others, randomUUID(), "x"]) {
      const html = (await history(id, { withdraw: other })).replaceAll(other, "");
      only(html, "another report"); assert.ok(!html.includes(SHEET), "another report");
    }
    // A failed try keeps the question open and says so once.
    const failed = await history(id, { withdraw: own, error: "errors.generic" });
    assert.ok(failed.includes("tenant-withdraw-failed")); assert.ok(!failed.includes("error-banner"));
    // Without 修改／撤回 for this company there is neither the link nor the question.
    await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"tenant_report_edit\":false}' WHERE id=$1", [ORG_ID]);
    const off = await history(id, { withdraw: own });
    only(off, "switched off"); assert.ok(!off.includes(link) && !off.includes(SHEET));
    await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"tenant_report_edit\":true}' WHERE id=$1", [ORG_ID]);
    assert.equal(await outcome(() => actionWithdrawTenantReport(withdraw())), `redirect ${home}?done=1`);
    const done = await history(id, { done: "1" });
    only(done, "withdrawn"); assert.ok(!done.includes("?withdraw="), "nothing is left to take back"); assert.ok(!(await history(id, { withdraw: own })).includes(SHEET));
    assert.deepEqual((await rows(id)).sort((a, b) => a.amount - b.amount).map(r => [r.amount, r.status]), [[5600, "withdrawn"], [7800, "submitted"], [9100, "submitted"]]);
    // Confirmed in between: the page says so.
    as(second); await confirmPayment(admin, others[1]);
    const late = await history(id, { withdraw: others[1], error: "errors.reportConfirmed" });
    assert.ok(late.includes("error-banner") && !late.includes(SHEET)); closed(late, "confirmed");
  });
}

for (const status of ["ended", "terminated"]) {
  test(`TEN-59-AC1, TEN-64: on a lease that is ${status}, a report by somebody who didn't sign gets one refusal, whether or not an amount is open`, async () => {
    await flags(true);
    const t = await tenant(), roommate = await tenant(), occupant = await tenant(), guarantor = await tenant();
    const owed = await lease(t, "active", [123400]), clear = await lease(t, "active", []);
    for (const id of [owed, clear]) await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant'),($1,$2,$4,'occupant'),($1,$2,$5,'guarantor')", [ORG_ID, id, roommate.contact, occupant.contact, guarantor.contact]);
    const session = (p: Tenant): Session => ({ userId: p.user, sessionId: p.session, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
    /** A database function called directly, as its signed-in person; its own error comes back. */
    const gateway = (p: Tenant, call: string, values: unknown[]) => withClient(async c => {
      await c.query("BEGIN");
      try {
        await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [p.user, ORG_ID]);
        await asApiRole(c, "service_role");
        const result = (await c.query(`SELECT ${call} AS result`, [ORG_ID, p.session, ...values])).rows[0].result as Record<string, unknown>;
        await c.query("COMMIT"); return result;
      } catch (error) { await c.query("ROLLBACK"); throw error; }
    });
    const refused = { code: "42501", message: "errors.forbidden" };
    const prepare = (p: Tenant, id: string) => gateway(p, "app.b086_prepare($1,$1,'live',$2,$3,$4,NULL,'image/png',9,false)", [randomUUID(), id]);
    const change = (p: Tenant, payment: string, kind: "edit" | "withdraw", amount = 100) => gateway(p, "app.b117_change_report($1,$1,'live',$2,$3,$4,$5,$6,$7,$8,NULL,false,NULL)",
      [randomUUID(), payment, kind, ...(kind === "edit" ? [amount, "2025-07-02", "12345"] : [null, null, null])]);
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    const waiting = async (id: string, p: Tenant) => (await sql(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
      SELECT org_id,property_id,id,$2,'TWD',100,'2025-05-02','bank_transfer','12345','submitted','tenant_portal',$3 FROM leases WHERE id=$1 RETURNING id::text`, [id, p.contact, p.user])).rows[0].id as string;
    // While the lease ran, the occupant sent a report and added a picture to another one.
    const own = new Map<string, string>(), pictures = new Map<string, string>();
    for (const id of [owed, clear]) {
      own.set(id, await waiting(id, occupant));
      pictures.set(id, (await prepareScreenshot(session(occupant), { requestId: randomUUID(), leaseId: id, mime: "image/png", size: bytes.length })).intentId as string);
      await uploadScreenshot(session(occupant), pictures.get(id)!, async () => bytes, { seal: async () => {} });
      await sql("UPDATE leases SET status=$2::lease_status,start_date='2024-01-01',end_date='2025-06-30' WHERE id=$1", [id, status]);
    }
    const before = [await rows(owed), await rows(clear)];
    for (const person of [occupant, guarantor]) {
      as(person);
      for (const id of [owed, clear]) {
        const label = `${person === occupant ? "occupant" : "guarantor"}, ${id === owed ? "open" : "nothing open"}`;
        // The page's own action: under, exactly, over the amount and far over it, today or a day to come, and without the digits.
        for (const amount of ["1", "1234", "1235", "999999"]) for (const [paidOn, last5] of [["2025-07-02", "12345"], ["2999-01-01", "12345"], ["2025-07-02", ""]]) {
          assert.equal(await report(form({ leaseId: id, endedLease: id, returnTo: "tenant", amount, paidOn, last5, reference: "" })), `redirect /t/history/${id}?error=errors.forbidden`, `${label}: ${amount} ${paidOn}`);
        }
        await assert.rejects(prepareScreenshot(session(person), { requestId: randomUUID(), leaseId: id, mime: "image/png", size: bytes.length }), { message: "errors.generic" }, label);
        // The database functions themselves.
        await assert.rejects(prepare(person, id), refused, label);
        for (const amount of [100, 123400, 123500]) {
          await assert.rejects(gateway(person, "app.b086_submit($1,$1,'live',$2,$3,$4,$5,'2025-07-02','12345','',false)", [id, pictures.get(id), amount]), refused, `${label}: ${amount}`);
          await assert.rejects(change(person, own.get(id)!, "edit", amount), refused, `${label}: change to ${amount}`);
        }
      }
    }
    await assert.rejects(gateway(occupant, "app.b086_bytes($1,$1,'live',$2,$3,NULL,false)", [pictures.get(owed)]), refused);
    await assert.rejects(gateway(occupant, "app.b086_bytes($1,$1,'live',$2,$3,NULL,false)", [pictures.get(clear)]), refused);
    assert.deepEqual([await rows(owed), await rows(clear)], before, "nothing was written");
    // Their own waiting report can still be taken back, with or without an open amount.
    for (const id of [owed, clear]) assert.equal((await change(occupant, own.get(id)!, "withdraw")).status, "changed");
    // The people who signed report as before: the main tenant and the co-tenant share the amount.
    for (const [signer, amount] of [[t, "1000"], [roommate, "234"]] as const) {
      as(signer);
      assert.equal(await report(form({ leaseId: owed, endedLease: owed, returnTo: "tenant", amount, paidOn: "2025-07-02", last5: "12345", reference: "" })), `redirect /t/history/${owed}?done=1`);
      assert.equal((await prepare(signer, owed)).status, "prepared");
    }
    assert.deepEqual((await rows(owed)).filter(r => r.status === "submitted").map(r => r.amount).sort(), [100000, 23400]);
  });
}

for (const v3 of [true, false]) {
  test(`TEN-59-AC1 a running lease outside the occupant's days leaves the account out; without an account the page says so (brand_v3 ${v3 ? "on" : "off"})`, async () => {
    await flags(v3);
    const t = await tenant(), occupant = await tenant(), running = await lease(t, "active");
    await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'occupant')", [ORG_ID, running, occupant.contact]);
    as(occupant); assert.match(await pay(), new RegExp(ACCOUNT), "within the days");
    await sql("UPDATE leases SET end_date='2025-06-30' WHERE id=$1", [running]);
    const after = await pay();
    assert.ok(after.includes("1,000"), "the bill"); assert.doesNotMatch(after, new RegExp(ACCOUNT));
    for (const mark of NO_ACCOUNT) assert.ok(!after.includes(mark), mark);
    as(t); assert.match(await pay(), new RegExp(ACCOUNT), "the main tenant");
    await sql("UPDATE bank_accounts SET show_to_tenants=false WHERE org_id=$1 AND nickname='Synthetic'", [ORG_ID]);
    try { assert.ok((await pay()).includes(NO_ACCOUNT[v3 ? 0 : 1]), "nobody has set an account"); }
    finally { await sql("UPDATE bank_accounts SET show_to_tenants=true WHERE org_id=$1 AND nickname='Synthetic'", [ORG_ID]); }
  });
}

test("TEN-59-AC1 a report that waits when the last bill is paid another way can be withdrawn, by its own sender only", async () => {
  await flags(true);
  const t = await tenant(), roommate = await tenant(), old = await lease(t, "ended"), home = `/t/history/${old}`;
  await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, old, roommate.contact]);
  as(t);
  assert.equal(await report(filled(await history(old, { report: "1" }), 1000, old)), `redirect ${home}?done=1`);
  const id = (await rows(old))[0].id;
  // The company enters the money it got another way.
  const other = (await sql(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source)
    SELECT org_id,property_id,id,'TWD',100000,'2025-07-03','cash','submitted','manager_entry' FROM leases WHERE id=$1 RETURNING id::text`, [old])).rows[0].id as string;
  await confirmPayment(admin, other);
  const page = await history(old);
  assert.ok(!page.includes(LABEL), "nothing is owed"); assert.doesNotMatch(page, new RegExp(ACCOUNT)); assert.ok(!page.includes("report=1"));
  assert.ok(page.includes(`${home}?withdraw=${id}`), "the waiting report can still be withdrawn");
  const change = (kind: "edit" | "withdraw") => form({ paymentId: id, requestId: randomUUID(), endedLease: old, ...(kind === "edit" ? { amount: "500", paidOn: "2025-07-02", last5: "12345", reference: "" } : {}) });
  assert.equal(await outcome(() => actionEditTenantReport(change("edit"))), `redirect ${home}?edit=${id}&error=errors.amountOverUnreported`, "nothing is left to report, as on a running lease");
  as(roommate);
  assert.equal(await outcome(() => actionWithdrawTenantReport(change("withdraw"))), `redirect ${home}?withdraw=${id}&error=errors.forbidden`, "somebody else's report");
  as(t);
  assert.match(await history(old, { withdraw: id }), new RegExp(`name="endedLease"[^>]*value="${old}"`));
  assert.equal(await outcome(() => actionWithdrawTenantReport(change("withdraw"))), `redirect ${home}?done=1`);
  assert.deepEqual((await rows(old)).map(r => r.status).sort(), ["confirmed", "withdrawn"]);
  closed(await history(old, { done: "1" }), "withdrawn");
});

test("TEN-59-AC1 a report with a screenshot follows the same rule", async () => {
  await flags(true);
  const t = await tenant(), old = await lease(t, "ended"), voided = await lease(t, "cancelled"), clear = await lease(t, "ended", []);
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const session: Session = { userId: t.user, sessionId: t.session, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  const prepare = async (leaseId: string) => (await prepareScreenshot(session, { requestId: randomUUID(), leaseId, mime: "image/png", size: bytes.length })).intentId as string;
  const send = (screenshotIntentId: string, amountMajor: number) => recordPayment(session, { leaseId: old, screenshotIntentId, amountMajor, paidOn: "2025-07-02", last5: "12345", reference: "" });
  for (const id of [voided, clear]) await assert.rejects(prepare(id));
  const intent = await prepare(old), spare = await prepare(old);
  for (const one of [intent, spare]) await uploadScreenshot(session, one, async () => bytes, { seal: async () => {} });
  const sent = await send(intent, 1000);
  assert.equal(sent.status, "submitted");
  assert.equal((await send(intent, 1000)).paymentId, sent.paymentId, "the same press again is the same report");
  await assert.rejects(send(spare, 1), "nothing is left to report");
  assert.equal((await rows(old)).length, 1);
  await confirmPayment(admin, sent.paymentId);
  await assert.rejects(prepare(old), "the last bill is paid");
});

for (const look of ["3.0", "4.0"] as const) {
  test(`TEN-59-AC2 a stopped bill is not to pay any more and keeps one line without the reason (${look})`, async () => {
    await flags(true);
    await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({ brand_v4: look === "4.0" })]);
    const t = await tenant(), old = await lease(t, "ended", [300000, 124000, 50000]), others = await tenant(), theirs = await lease(others, "ended", [77700]);
    as(t);
    assert.ok(!(await history(old)).includes("tenant-pay-stopped"), "nothing is stopped yet");
    // The company's own 「不再收這筆」, with its reason.
    await sql("INSERT INTO platform_settings(key,value) VALUES('lease_end_invoices',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
    await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"lease_end_invoices\":true}'::jsonb WHERE id=$1", [ORG_ID]);
    const stop = async (leaseId: string, month: string, kind: string) => {
      const bill = (await sql("SELECT id::text FROM invoices WHERE lease_id=$1 AND period_start=$2::date", [leaseId, `${month}-01`])).rows[0].id;
      assert.deepEqual(await stopLeaseEndBill(admin, { leaseId, month, kind, reason: "Synthetic secret reason", requestId: randomUUID(), invoiceIds: [bill] }), { ok: true, status: "stopped", replayed: false });
    };
    await stop(old, "2025-03", "written_off"); await stop(old, "2025-04", "void"); await stop(theirs, "2025-03", "void");
    const lines = (html: string) => [...html.matchAll(/data-testid="tenant-pay-stopped"[^>]*data-status="([a-z_]+)"/g)].map(m => m[1]);
    const open = await history(old);
    assert.deepEqual(lines(open), ["void", "written_off"], "newest month first");
    assert.match(open, new RegExp(ACCOUNT), "the third bill is still open"); assert.ok(offers(await history(old, { report: "1" })));
    await stop(old, "2025-05", "written_off");
    const none = await history(old, { report: "1" });
    closed(none, "all stopped"); assert.deepEqual(lines(none), ["written_off", "void", "written_off"]);
    assert.match(none, /目前沒有要繳的。/); assert.doesNotMatch(none, /已繳清|Synthetic secret reason|NT\$777/);
    as(others);
    assert.deepEqual(lines(await history(theirs)), ["void"], "each lease has only its own");
    // As for the bill itself (TEN-64): for the people who signed, not for somebody who only lived there or stood surety.
    const roommate = await tenant(), occupant = await tenant(), guarantor = await tenant();
    await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant'),($1,$2,$4,'occupant'),($1,$2,$5,'guarantor')", [ORG_ID, old, roommate.contact, occupant.contact, guarantor.contact]);
    as(roommate); assert.deepEqual(lines(await history(old)), ["written_off", "void", "written_off"], "the second tenant");
    for (const person of [occupant, guarantor]) { as(person); const page = await history(old); closed(page, "not signed"); assert.deepEqual(lines(page), []); assert.doesNotMatch(page, /停止向你收取|已作廢|NT\$(?:3,000|1,240|500)(?!\d)/); }
    await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v4\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  });
}

test("TEN-59-AC2 after a long lease: an early stopped bill keeps its line, and every month with a payment stays in reach", async () => {
  await flags(true);
  await sql("INSERT INTO platform_settings(key,value) VALUES('lease_end_invoices',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"lease_end_invoices\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  const t = await tenant(), old = await lease(t, "ended", [300000]);
  // The bill of March 2025, and a report in each of the 15 months after it.
  const months = Array.from({ length: 15 }, (_, i) => new Date(Date.UTC(2025, 3 + i, 15)).toISOString().slice(0, 10));
  for (const day of months) await sql(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by,rejected_reason)
    SELECT org_id,property_id,id,$2,'TWD',5600,$3,'bank_transfer','12345','rejected','tenant_portal',$4,'Synthetic' FROM leases WHERE id=$1`, [old, t.contact, day, t.user]);
  const bill = (await sql("SELECT id::text FROM invoices WHERE lease_id=$1", [old])).rows[0].id;
  assert.deepEqual(await stopLeaseEndBill(admin, { leaseId: old, month: "2025-03", kind: "written_off", reason: "Synthetic secret reason", requestId: randomUUID(), invoiceIds: [bill] }), { ok: true, status: "stopped", replayed: false });
  as(t);
  const page = await history(old);
  assert.match(page, /data-testid="tenant-pay-stopped"[^>]*data-month="2025-03"[^>]*data-status="written_off"/);
  for (const day of months) assert.match(page, new RegExp(`<details[^>]*data-month="${day.slice(0, 7)}"`), day);
  assert.match(page, /目前沒有要繳的。/); assert.doesNotMatch(page, /已繳清|Synthetic secret reason/);
});

for (const look of ["3.0", "4.0"] as const) for (const running of [true, false]) for (const addressed of [true, false]) {
  test(`TEN-59-AC2 / F20 who sees a stopped bill (${look}): ${running ? "moved out, lease still running" : "lease ended"}, ${addressed ? "addressed to the first tenant" : "no addressee"}`, async () => {
    await flags(true);
    await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({ brand_v4: look === "4.0" })]);
    await sql("INSERT INTO platform_settings(key,value) VALUES('lease_end_invoices',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
    await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"lease_end_invoices\":true}'::jsonb WHERE id=$1", [ORG_ID]);
    const first = await tenant(), second = await tenant(), occupant = await tenant(), guarantor = await tenant(), archived = await tenant(), removed = await tenant(), later = await tenant(), stranger = await tenant();
    // The bill of March, which gets stopped, and the one of April, which stays open.
    const id = await lease(first, running ? "active" : "ended", [300000, 90000]);
    if (running) await sql("UPDATE leases SET moved_out_on='2025-06-30' WHERE id=$1", [id]);
    await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant'),($1,$2,$4,'occupant'),($1,$2,$5,'guarantor'),($1,$2,$6,'co_tenant'),($1,$2,$7,'co_tenant')", [ORG_ID, id, second.contact, occupant.contact, guarantor.contact, archived.contact, removed.contact]);
    if (addressed) await sql("UPDATE invoices SET bill_to_contact_id=$2 WHERE lease_id=$1", [id, first.contact]);
    const [march, april] = (await sql("SELECT id::text FROM invoices WHERE lease_id=$1 ORDER BY period_start", [id])).rows.map(row => row.id as string);
    assert.deepEqual(await stopLeaseEndBill(admin, { leaseId: id, month: "2025-03", kind: "written_off", reason: "Synthetic secret reason", requestId: randomUUID(), invoiceIds: [march] }), { ok: true, status: "stopped", replayed: false });
    // One the company archived, one taken off the lease, and one who signs only now, after the bill was stopped (as MGT-204 does it: the row on the lease).
    await sql("UPDATE contacts SET archived_at=now() WHERE id=$1", [archived.contact]);
    await sql("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [id, removed.contact]);
    await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, id, later.contact]);
    /** Whether the database lets this person read the open bill of April. */
    const readsOpen = (person: Tenant) => { as(person); return tx(person.user, async c => (await c.query("SELECT 1 FROM public.invoices WHERE id=$1", [april])).rowCount === 1, { orgId: ORG_ID, environment: "live" }); };
    // `due`: the page really opened for this person and asks for the open NT$900.
    const sees = async (person: Tenant, due: boolean) => {
      as(person);
      const page = running ? await pay() : await history(id);
      assert.doesNotMatch(page, /Synthetic secret reason/); assert.equal(/NT\$900(?!\d)/.test(page), due, "the open bill, or the total due");
      const line = page.includes("tenant-pay-stopped");
      if (!line) assert.doesNotMatch(page, /停止向你收取|NT\$3,000/);
      return line;
    };
    assert.deepEqual({ first: await sees(first, true), second: await sees(second, true), occupant: await sees(occupant, running), guarantor: await sees(guarantor, false), later: await sees(later, true), archived: await sees(archived, false), removed: await sees(removed, false), stranger: await sees(stranger, false) },
      // The second signer: only a bill without an addressee, which that person could already read while it was open.
      { first: true, second: !addressed, occupant: false, guarantor: false, later: !addressed, archived: false, removed: false, stranger: false });
    // Never more than an open bill from that time: whoever gets the line may read such a bill.
    assert.deepEqual([await readsOpen(first), await readsOpen(second), await readsOpen(later)], [true, !addressed, !addressed]);
    await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v4\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  });
}

// Two unpaid months of rent only (March NT$3,000, April NT$900, both late): the total and each month, for those who may read the bills.
for (const look of ["3.0", "4.0"] as const) for (const addressed of [true, false]) {
  test(`TEN-52-AC6 / F20 two unpaid months of rent (${look}), ${addressed ? "addressed to the main tenant" : "no addressee"}: who reads what`, async () => {
    await flags(true);
    await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({ brand_v4: look === "4.0" })]);
    const first = await tenant(), second = await tenant(), occupant = await tenant(), guarantor = await tenant(), former = await tenant();
    const id = await lease(first, "active", [300000, 90000]);
    await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant'),($1,$2,$4,'occupant'),($1,$2,$5,'guarantor'),($1,$2,$6,'co_tenant')", [ORG_ID, id, second.contact, occupant.contact, guarantor.contact, former.contact]);
    if (addressed) await sql("UPDATE invoices SET bill_to_contact_id=$2 WHERE lease_id=$1", [id, first.contact]);
    await sql("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [id, former.contact]);
    const reads = async (person: Tenant) => {
      as(person);
      const page = (await pay()).replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      assert.doesNotMatch(page, /3 月租金/, "one month's name for two months");
      if (!page.includes("NT$")) return page.trim(); // the whole page, word for word
      const total = page.includes("應繳總額 NT$3,900"), months = /3 月.*NT\$3,000/.test(page) && /4 月.*NT\$900/.test(page), late = page.includes("逾期");
      if (!months) assert.doesNotMatch(page, /NT\$3,000|NT\$900(?!\d)|[34] 月/, "no part of a month either");
      if (look === "4.0" && months) assert.match(page, /3 月 逾期未繳 NT\$3,000 4 月 逾期未繳 NT\$900/);
      return { total, months, late };
    };
    const all = { total: true, months: true, late: true }, totalOnly = { total: true, months: false, late: false };
    assert.deepEqual({ first: await reads(first), second: await reads(second), occupant: await reads(occupant), guarantor: await reads(guarantor), former: await reads(former) },
      // As it was: a bill without an addressee is readable for everybody on the lease, occupants included. Every bill the system issues has one.
      // Whoever signed also reads that the total is late, without a month (MGT-204-AC7).
      { first: all, second: addressed ? { ...totalOnly, late: true } : all, occupant: addressed ? totalOnly : all, guarantor: "繳款 目前無法載入，請再試一次。 再試一次", former: "目前沒有資料。" });
    await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v4\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  });
}

test("TEN-59-AC1 the shared checks have no grants", async () => {
  for (const role of ["anon", "authenticated", "service_role"]) {
    for (const check of ["app.tenant_lease_reportable(uuid,uuid,public.lease_status)", "app.ended_lease_signer(uuid,uuid,uuid)"]) {
      assert.equal((await sql("SELECT has_function_privilege($1,$2,'EXECUTE') AS ok", [role, check])).rows[0].ok, false, `${role} ${check}`);
    }
  }
});
