import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import TenantHomePage from "../app/t/page";
import TenantPayPage from "../app/t/pay/page";
import { brandPayConfirm } from "./b057-pay-confirm";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";
import { tenantHomeRead } from "./b090-tenant-home-reader";
import { tenantPayRead } from "./b090-tenant-pay-reader";
import { rejectedReportHistory } from "./b169-history";
import { staffPaymentTurns } from "./b3-payment-turns";
import { buildStoredConsent } from "./consent";
import { withClient } from "./db";
import { recordPayment, reversePayment } from "./domain";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, USERS } from "./ids";
import { recordingQuestion } from "./recording-question";
import { recordSamePayment } from "./same-payment";
import { tenantPaymentHistory } from "./tenant-payment-history";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { recordedReportIds } from "./waiting-report-rows";

// MGT-226-AC6, AC8: what the tenant, somebody who lives there without signing, the owner and staff read once a report was closed
// as a payment that was already recorded. The real pages and readers on a cloned disposable database. Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sql = (q: string, values: unknown[] = []) => withClient(client => client.query(q, values));
const jar = new Map<string, string>();
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, admin: Session, manager: Session, company: string;
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React, brandEnv = process.env.BRAND_V2;
test.before(async () => {
  clone = await cloneTestDatabase();
  delete process.env.BRAND_V2; runtime.React = React;
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t/pay" }) as never);
  await withClient(async db => {
    await setOwnerPaymentFlags(db, true);
    admin = { ...await decisionSession(db, USERS.admin, "staff", "admin"), locale: "zh-TW" };
    manager = { ...await decisionSession(db, USERS.manager, "staff", "manager"), locale: "zh-TW" };
  });
  company = (await sql("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
});
test.after(async () => {
  mock.restoreAll(); runtime.React = previousReact;
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  await clone?.cleanup();
});

async function flags(v3: boolean, v4: boolean) {
  await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({ brand_v2: v3, brand_v3: v3, brand_v4: v4, tenant_payment_history: true, payee_details: false })]);
  await sql("INSERT INTO platform_settings(key,value) VALUES('tenant_payment_history',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
}
type Person = { user: string; contact: string; token: string; session: string };
async function person(): Promise<Person> {
  const user = randomUUID(), session = randomUUID(), token = randomUUID(), consent = buildStoredConsent("portal");
  await sql("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
  await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [session, user, createHash("sha256").update(token).digest("hex")]);
  await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = (await sql("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id::text", [ORG_ID, user])).rows[0].id as string;
  return { user, contact, token, session };
}
const sessionOf = (p: Person): Session => ({ userId: p.user, sessionId: p.session, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID,
  environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("portal") });
const day = (offset: number) => new Date(Date.now() + 8 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);

/** December's bill, a report of 12,000 for it by `by`, the same money recorded by staff as `recorded`, and then January's bill. */
async function story(by: "main" | "occupant", recorded: number, ownerContact?: string, reported = true) {
  const main = await person(), roommate = await person(), occupant = await person(), who = by === "main" ? main : occupant;
  const property = (await sql("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'MGT-226 pages','TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID])).rows[0].id as string;
  if (ownerContact) await sql("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)", [ORG_ID, property, ownerContact]);
  const unit = (await sql("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, property])).rows[0].id;
  const lease = (await sql(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported',current_date-90,current_date+300,'TWD',0) RETURNING id::text`, [ORG_ID, property, unit])).rows[0].id as string;
  await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary'),($1,$2,$4,'co_tenant'),($1,$2,$5,'occupant')", [ORG_ID, lease, main.contact, roommate.contact, occupant.contact]);
  const bill = async (offset: number) => {
    const id = (await sql(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,issue_date,due_date,period_start,status,created_at)
      VALUES($1,$2,$3,$4,$5,'TWD',current_date+$6::int,current_date+$6::int+9,date_trunc('month',current_date+$6::int)::date,'open',now()+$6::int*interval '1 day') RETURNING id::text`, [ORG_ID, property, lease, main.contact, randomUUID(), offset])).rows[0].id as string;
    await sql("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',1200000,1200000)", [ORG_ID, id]);
    return id;
  };
  const december = await bill(-32);
  const report = !reported ? "" : (await sql(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5,submitted_at)
    VALUES($1,$2,$3,$4,'TWD',1200000,$5,'bank_transfer','submitted','tenant_portal',$6,'12345',now()-interval '20 days') RETURNING id::text`, [ORG_ID, property, lease, who.contact, day(-20), who.user])).rows[0].id as string;
  const hand = (await recordPayment(manager, { leaseId: lease, amountMajor: recorded, paidOn: day(-19), last5: "12345", reference: "", requestId: randomUUID(), ...(reported && { reportsShown: [report] }) })).paymentId;
  const january = await bill(0);
  const same = async () => {
    const panel = await brandPayConfirm(manager, report);
    assert.ok(panel.state === "ready" && panel.recorded);
    assert.deepEqual(await recordSamePayment(manager, { paymentId: report, recordedShown: panel.recorded.shown }), { ok: true });
    return panel.recorded;
  };
  return { main, roommate, occupant, who, property, lease, december, january, report, hand, same };
}

/** Everything the server gives this person: both pages, and what the three readers return. */
async function reads(p: Person, lease: string) {
  jar.clear(); jar.set("condola_session", p.token); jar.set("condola_org", ORG_ID); jar.set("condola_portal_role", "tenant");
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never, pages: string[] = [];
  for (const page of [() => TenantHomePage({}), () => TenantPayPage({ searchParams: Promise.resolve({}) })]) {
    const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{await page() as React.ReactNode}</AppRouterContext.Provider>);
    let out = ""; for await (const chunk of prelude) out += chunk.toString();
    pages.push(out);
  }
  const s = sessionOf(p), read = [await tenantHomeRead(s, lease), await tenantPayRead(s, lease), await tenantPaymentHistory(s, lease, { view: "current", turn: true })];
  assert.deepEqual(read.map(answer => answer.state), ["ready", "ready", "ready"]);
  const answers = JSON.stringify(read);
  const text = pages.map(html => html.replace(/<(style|script|svg)[\s\S]*?<\/\1>/g, "").replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
  return { home: text[0], pay: text[1], html: pages.join(""), answers };
}
const notRefused = /未通過|重新回報|待你處理/;

for (const [version, v3, v4] of [["before 3.0", false, false], ["3.0", true, false], ["4.0", true, true]] as const) {
  test(`MGT-226-AC6 the tenant after 「確認是同一筆」, with January open (${version})`, async () => {
    await flags(v3, v4);
    const f = await story("main", 12000), sentence = `${company}已記錄此筆付款，不需要重新回報。`;
    await f.same();
    const balances = (await sql("SELECT id::text,balance_minor::int AS open FROM invoices WHERE lease_id=$1 ORDER BY due_date", [f.lease])).rows;
    assert.deepEqual(balances, [{ id: f.december, open: 0 }, { id: f.january, open: 1200000 }], "January stays unpaid");
    const mine = await reads(f.main, f.lease);
    assert.ok(mine.pay.includes(sentence), mine.pay); assert.ok(mine.pay.includes("已記錄"));
    assert.ok(mine.pay.includes("回報已繳") || !v3, mine.pay);
    for (const page of [mine.home, mine.pay]) { assert.ok(page.includes("12,000")); assert.doesNotMatch(page.replaceAll(sentence, ""), notRefused); }
    const plain = await story("main", 12000, undefined, false);
    assert.equal(mine.home, (await reads(plain.main, plain.lease)).home, "首頁 is that of a lease where nothing was reported");
    assert.doesNotMatch(mine.answers, /"rejected"|"reReport":true|"redo":true/);
    const theirs = await reads(f.roommate, f.lease);
    assert.ok(!theirs.html.includes("已記錄此筆付款") && !theirs.answers.includes('"recorded"'), "a roommate sees nothing new");
    for (const page of [theirs.home, theirs.pay]) assert.doesNotMatch(page, notRefused);

    // The recorded payment is taken back: the sentence would no longer be true.
    await reversePayment(admin, f.hand, "Synthetic");
    const later = await reads(f.main, f.lease);
    assert.ok(later.pay.includes("確認已撤銷")); assert.ok(!later.html.includes("已記錄此筆付款"));
    assert.ok(later.pay.includes("回報已繳") || !v3);
    for (const page of [later.home, later.pay]) assert.doesNotMatch(page, notRefused);
  });

  test(`MGT-226-AC6 with another amount: a tenant who signed reads it, somebody who only lives there never gets it (${version})`, async () => {
    await flags(v3, v4);
    const signed = await story("main", 11985);
    assert.equal((await signed.same()).tenantAmount, "1198500", "staff read the sentence with the amount");
    const mine = await reads(signed.main, signed.lease);
    assert.ok(mine.pay.includes(`${company}已記錄此筆付款，金額為 NT$11,985，不需要重新回報。`), mine.pay);

    const lives = await story("occupant", 11985);
    assert.equal((await lives.same()).tenantAmount, null);
    const theirs = await reads(lives.occupant, lives.lease);
    assert.ok(theirs.pay.includes(`${company}已記錄此筆付款，不需要重新回報。`), theirs.pay);
    assert.doesNotMatch(theirs.html + theirs.answers, /11,?985|金額為/);
    assert.ok(!(theirs.html + theirs.answers).includes(lives.hand), "nor which payment it is");
    // The person who does pay on that lease sees nothing about somebody else's report.
    assert.ok(!(await reads(lives.main, lives.lease)).html.includes("已記錄此筆付款"));
  });

  for (const [recorded, sentence] of [[12000, "已記錄此筆付款，不需要重新回報。"], [11985, "已記錄此筆付款，金額為 NT$11,985，不需要重新回報。"]] as const)
    test(`MGT-226-AC6 two transfers of NT$${recorded}: the sentence stays while both count; without the first the bill is open and can be reported (${version})`, async () => {
      await flags(v3, v4);
      const f = await story("main", recorded); await f.same();
      const open = async () => (await sql("SELECT sum(balance_minor)::int AS open FROM invoices WHERE lease_id=$1", [f.lease])).rows[0].open, amount = recorded * 100;
      const entry = { leaseId: f.lease, amountMajor: recorded, paidOn: day(-17) }, question = await recordingQuestion(manager, entry, "zh-TW"); assert.ok(question);
      const second = (await recordPayment(manager, { ...entry, last5: "54321", reference: "", requestId: randomUUID(), reportsShown: [], recordedShown: question.shown })).paymentId;
      const both = await reads(f.main, f.lease);
      assert.ok(both.pay.includes(company + sentence), both.pay); assert.ok(!both.pay.includes("確認已撤銷")); assert.equal(await open(), 2400000 - 2 * amount);

      await reversePayment(admin, f.hand, "Synthetic");
      assert.equal((await sql("SELECT status FROM payments WHERE id=$1", [second])).rows[0].status, "confirmed");
      const later = await reads(f.main, f.lease);
      assert.ok(later.pay.includes("確認已撤銷"), later.pay); assert.doesNotMatch(later.html + later.answers, /已記錄此筆付款|"recorded"/);
      assert.equal(await open(), 2400000 - amount); assert.ok(later.pay.includes("回報已繳") || !v3, later.pay);
      const again = (await recordPayment(sessionOf(f.main), { leaseId: f.lease, amountMajor: 12000, paidOn: day(-17), last5: "54321", reference: "" })).paymentId;
      assert.equal((await sql("SELECT status FROM payments WHERE id=$1", [again])).rows[0].status, "submitted");
    });
}

test("MGT-226-AC8: the owner's page gets the question without a word about the recorded payment", async () => {
  await flags(true, false);
  const owner = await withClient(db => syntheticOwner(db)), f = await story("main", 11985, owner.contact);
  await withClient(db => selectOwnerAccount(db, ORG_ID, f.property, f.lease, owner.contact));
  // Everything the server sends the owner before the confirmation is saved: the list, one report with its preview, and a refused answer.
  const pending = await ownerPendingPayments(owner.session, f.report), list = await ownerPendingPayments(owner.session);
  assert.ok(pending.state === "ready" && list.state === "ready"); assert.equal(pending.rows.length, 1);
  for (const row of [pending.rows[0], list.rows.find(item => item.id === f.report)!]) {
    assert.deepEqual(Object.keys(row.recorded!).sort(), ["company", "shown"]); assert.equal(row.recorded!.company, company);
    assert.ok(row.preview!.plan.length > 0);
    for (const part of row.preview!.plan) assert.deepEqual(Object.keys(part).sort(), ["invoiceId", "periodStart"], "the months, without what is left of each bill");
  }
  const refused = await decideOwnerPayment(owner.session, "confirm", { paymentId: f.report, version: pending.rows[0].preview!.version });
  assert.deepEqual(refused, { ok: false, reason: "recorded" });
  const sent = JSON.stringify([pending, list, refused]);
  for (const secret of ["11985", "11,985", '"1500"', '"15"', f.hand, day(-19)]) assert.ok(!sent.includes(secret), secret);
});

test("MGT-226-AC5: staff read which payment it was, 今天 asks nobody to report again, and a tenant's own connection learns nothing", async () => {
  await flags(true, false);
  const f = await story("main", 11985), before = await staffPaymentTurns(manager);
  assert.ok(before.state === "ready");
  await f.same();
  const panel = await brandPayConfirm(manager, f.report);
  assert.ok(panel.state === "ready"); assert.deepEqual([panel.status, panel.same, panel.recorded], ["rejected", true, undefined]);
  const turns = await staffPaymentTurns(manager);
  assert.ok(turns.state === "ready"); assert.ok(!JSON.stringify(turns).includes(f.report));
  assert.deepEqual([...await recordedReportIds(manager, [f.report, f.hand])], [f.report]);
  const month = (await sql("SELECT to_char(period_start,'YYYY-MM') AS m FROM invoices WHERE id=$1", [f.december])).rows[0].m;
  const history = await rejectedReportHistory(manager, f.lease, month);
  assert.ok(history.state === "ready"); assert.equal(history.lines.length, 1);
  assert.equal(history.lines[0].reason, "");
  assert.deepEqual(history.lines[0].same!.payments.map(p => [p.id, p.amountMinor, p.paidOn]), [[f.hand, "1198500", day(-19)]]);
  // The yes or no for staff, asked by the tenant.
  await withClient(async db => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)", [f.main.user, JSON.stringify({ sub: f.main.user, role: "authenticated" })]);
      await asApiRole(db, "authenticated");
      assert.equal((await db.query("SELECT app.staff_report_same($1,$2) AS same", [ORG_ID, f.report])).rows[0].same, false);
    } finally { await db.query("ROLLBACK"); }
  });
});
