import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import TenantHistoryPage from "../app/t/history/[leaseId]/page";
import TenantHomePage from "../app/t/page";
import TenantPayPage from "../app/t/pay/page";
import { brandV3TenantHomeCopy } from "../i18n/lanes/brand-v3-tenant-home";
import { actionRecordPayment } from "./actions";
import { prepareScreenshot } from "./b086-screenshots";
import { actionWithdrawTenantReport } from "./b117-report-actions";
import { stopLeaseEndBill } from "./b124-lease-end";
import { confirmPayment, recordPayment, rejectPayment } from "./domain";
import { tenantHomeRead } from "./b090-tenant-home-reader";
import { tenantPayRead } from "./b090-tenant-pay-reader";
import type { Session } from "./types";
import { buildStoredConsent } from "./consent";
import { tx, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// MGT-204-AC7: a lease's bill is addressed to one of the people who signed it; the others read the same total, due date and
// state, and can report. Its lines, a report and who sent it stay with the person they belong to. The real pages, actions and
// database functions on a cloned disposable database. Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sql = (q: string, values: unknown[] = []) => withClient(client => client.query(q, values));
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const jar = new Map<string, string>();
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React, brandEnv = process.env.BRAND_V2;

test.before(async () => {
  clone = await cloneTestDatabase();
  delete process.env.BRAND_V2; runtime.React = React;
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t/pay" }) as never);
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
});
test.after(async () => {
  mock.restoreAll(); runtime.React = previousReact;
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  await clone?.cleanup();
});

async function flags(v3: boolean, history = true, orgs = [ORG_ID], v4 = false) {
  const org = { brand_v2: v3, brand_v3: v3, brand_v4: v4, tenant_payment_history: history, tenant_report_edit: true, payee_details: false, mgt176_payee_s1: false, tenant_payment_screenshots: v3 };
  await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=ANY($1::uuid[])", [orgs, JSON.stringify(org)]);
  for (const key of ["tenant_payment_history", "tenant_report_edit", "payee_details", "tenant_payment_screenshots"] as const) {
    await sql("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: orgs })]);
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

let admin: Session;
const day = (n: number) => new Date(Date.now() + 8 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);
type Kind = "move_in" | "recurring" | "utility";
const CHARGE = { move_in: "deposit", recurring: "rent", utility: "utility" };
async function lease(t: Tenant, kind: Kind, dueOn: string) {
  const property = (await sql("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `P ${randomUUID().slice(0, 8)}`])).rows[0].id as string;
  const unit = (await sql("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Floor','by_room') RETURNING id::text", [ORG_ID, property])).rows[0].id;
  const room = (await sql("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, unit])).rows[0].id;
  const id = (await sql(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2020-01-01','2090-12-31','TWD',0) RETURNING id::text`, [ORG_ID, property, unit, room])).rows[0].id as string;
  await join(id, t, "primary");
  await bill(id, t, kind, dueOn);
  return id;
}
async function bill(id: string, t: Tenant, kind: Kind, dueOn: string, amount = 100000) {
  const invoice = (await sql("INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status,source) SELECT org_id,property_id,id,$2,$3,'TWD',$4,$5,'open',$6 FROM leases WHERE id=$1 RETURNING id::text",
    [id, t.contact, randomUUID(), dueOn, dueOn.slice(0, 8) + "01", kind])).rows[0].id;
  await sql("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,$3::charge_type,'Synthetic',$4::bigint,$4::bigint)", [ORG_ID, invoice, CHARGE[kind], amount]);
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
const pay = (query: Record<string, string> = {}) => outcome(() => TenantPayPage({ searchParams: Promise.resolve(query) }));
const home = () => outcome(() => TenantHomePage({}));

const join = (id: string, who: Tenant, role: string) => sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [ORG_ID, id, who.contact, role]);
const sent = async (id: string, who: Tenant, amount: number) => (await sql(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
  SELECT org_id,property_id,id,$3,'TWD',$2,$5,'bank_transfer','98765','submitted','tenant_portal',$4 FROM leases WHERE id=$1 RETURNING id::text`, [id, amount, who.contact, who.user, day(-1)])).rows[0].id as string;
const text = (html: string) => html.replace(/<(style|script|svg)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
/** The page's first sentence, with the line under it in 4.0. */
const lead = (html: string) => text(/<h1[\s\S]*?<\/h1>/.exec(html)![0]);
const status = (html: string) => { const m = /data-testid="tenant-pay-status"[^>]*>([\s\S]*?)<\/span><\/div>/.exec(html); return m && text(m[1]); };
const session = (p: Tenant): Session => ({ userId: p.user, sessionId: p.session, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("portal") });
const report = (p: Tenant, id: string, amount: number) => { as(p); const f = new FormData();
  for (const [k, v] of Object.entries({ leaseId: id, returnTo: "tenant", amount: String(amount), paidOn: day(-1), last5: "24680", reference: "" })) f.set(k, v);
  return outcome(() => actionRecordPayment(f)); };
/** The payment page from 「之前的繳款」 on. */
const historyOf = (html: string) => { const at = html.indexOf("之前的繳款"); assert.ok(at > 0); return html.slice(at); };
const REPORT = 'data-testid="tenant-pay-report"', WAIT = 'data-testid="tenant-pay-wait"', copy = brandV3TenantHomeCopy("zh-TW");
/** What a page must never tell anybody but the person it belongs to: the bill's lines and the other person's report. */
const PRIVATE = ["查看明細", "押金", "電費", "98765"];
async function household(kind: Kind = "move_in", dueOn = day(9)) {
  const main = await tenant(), second = await tenant(), occupant = await tenant(), id = await lease(main, kind, dueOn);
  await join(id, second, "co_tenant"); await join(id, occupant, "occupant");
  return { main, second, occupant, id, month: copy.month(dueOn.slice(0, 7)), by: copy.dueBy.replace("{date}", copy.date(dueOn)) };
}
/** The tenant's own page as the reminder's mail opens it, and 首頁. */
const both = async (p: Tenant, id: string) => { as(p); return { home: await home(), pay: await pay({ lease: id, via: "n" }) }; };

test.before(async () => {
  const sessionId = randomUUID();
  await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS.admin, randomUUID()]);
  admin = { userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, role: "admin", kind: "staff", name: "Staff", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
});

for (const v4 of [false, true]) {
  const brand = v4 ? "4.0" : "3.0";
  test(`MGT-204-AC7 the second signer reads the bill's month, due date and state like the main tenant, without its lines (${brand})`, async () => {
    await flags(true, true, [ORG_ID], v4);
    for (const kind of ["move_in", "recurring", "utility"] as const) {
      const h = await household(kind), { home, pay: page } = await both(h.second, h.id);
      for (const [name, html] of [["home", home], ["pay", page]] as const) {
        assert.equal(lead(html), `${h.month} 月帳單應繳 NT$1,000`, `${kind} ${name}`);
        assert.ok(text(html).includes(h.by), `${kind} ${name}: the due date`);
        for (const mark of PRIVATE) assert.ok(!html.includes(mark), `${kind} ${name}: ${mark}`);
      }
      assert.ok(page.includes(REPORT)); if (!v4) assert.equal(status(page), "待繳");
    }
    // The same sentences as the main tenant's, in every state of one bill.
    const states: [string, (h: Awaited<ReturnType<typeof household>>) => Promise<unknown>, RegExp, string | null][] = [
      ["part reported", h => sent(h.id, h.main, 40000), /還差 NT\$600/, "已送出"],
      ["part paid", async h => confirmPayment(admin, await sent(h.id, h.main, 40000)), /還差 NT\$600/, "部分已繳・還差 NT$600"],
      ["paid", async h => confirmPayment(admin, await sent(h.id, h.main, 100000)), /已繳清/, "已繳清"],
    ];
    for (const [name, step, words, badge] of states) {
      const h = await household(); await step(h);
      const mine = await both(h.main, h.id), theirs = await both(h.second, h.id);
      for (const page of ["home", "pay"] as const) {
        assert.match(lead(theirs[page]), words, `${name} ${page}`);
        assert.equal(lead(theirs[page]), lead(mine[page]), `${name} ${page}`);
        for (const mark of PRIVATE) assert.ok(!theirs[page].includes(mark), `${name} ${page}: ${mark}`);
      }
      assert.ok(!text(theirs.pay).includes("目前沒有已開立的帳單"), name);
      if (!v4) { assert.equal(status(theirs.pay), badge, name); assert.equal(status(theirs.pay), status(mine.pay), name); }
      assert.equal(theirs.pay.includes(REPORT), name !== "paid", name);
    }
    const late = await household("move_in", day(-10)), mine = await both(late.main, late.id), theirs = await both(late.second, late.id);
    for (const page of ["home", "pay"] as const) { assert.match(lead(theirs[page]), /逾期/); assert.equal(lead(theirs[page]), lead(mine[page])); }
    if (!v4) assert.equal(status(theirs.pay), "逾期");
  });

  test(`MGT-204-AC7 a full report by one signer reads as reported for the other, both ways; only the sender can change it (${brand})`, async () => {
    await flags(true, true, [ORG_ID], v4);
    for (const by of ["main", "second"] as const) {
      const h = await household(), sender = h[by], other = by === "main" ? h.second : h.main, payment = await sent(h.id, sender, 100000);
      const own = await both(sender, h.id), seen = await both(other, h.id);
      assert.match(lead(seen.pay), /^已回報 NT\$1,000，等.+確認。$/, by); assert.equal(lead(seen.home), "已回報 NT$1,000，等待確認。");
      if (!v4) { assert.equal(status(seen.pay), "已送出"); assert.equal(status(own.pay), "已送出"); }
      assert.ok(!seen.pay.includes(WAIT), `${by}: said once`); assert.ok(own.pay.includes(WAIT), `${by}: the sender's line carries the two buttons`);
      for (const mark of [payment, "98765", "?edit=", "?withdraw=", REPORT]) assert.ok(!seen.pay.includes(mark) && !seen.home.includes(mark), `${by}: ${mark}`);
      assert.ok(own.pay.includes(`?edit=${payment}`) && own.pay.includes(`?withdraw=${payment}`));
      assert.match(await report(other, h.id, 1), /error=errors\.amountOverUnreported/);
    }
  });

  test(`MGT-204-AC7a all of it reported: a signer who sent none of it reads that, then the date, and nothing that asks for money (${brand})`, async () => {
    await flags(true, true, [ORG_ID], v4);
    const reported = (h: Awaited<ReturnType<typeof household>>) => `${h.month} 月帳單已回報`;
    /** 「已回報 …」, 「{月} 月帳單已回報」 and the date, in this order, on 首頁 and the payment page. */
    const told = async (h: Awaited<ReturnType<typeof household>>, p: Tenant, label: string) => {
      const seen = await both(p, h.id);
      assert.match(lead(seen.home), /^已回報 NT\$1,000，等待確認。$/, label); assert.match(lead(seen.pay), /^已回報 NT\$1,000，等.+確認。$/, label);
      for (const [name, html] of Object.entries(seen)) {
        const words = text(html), at = [lead(html), reported(h), h.by].map(part => words.indexOf(part));
        assert.ok(at[0] >= 0 && at[0] < at[1] && at[1] < at[2], `${label} ${name}: ${at} ${words}`);
        for (const mark of ["應繳", "逾期", "去繳款", "回報已繳", "確認後此處會打勾"]) assert.ok(!words.includes(mark), `${label} ${name}: ${mark}`);
      }
    };
    /** As it reads for every signer while money is still asked for. */
    const asks = async (h: Awaited<ReturnType<typeof household>>, words: RegExp, label: string) => {
      const pages = [await both(h.main, h.id), await both(h.second, h.id)];
      for (const seen of pages) for (const [name, html] of Object.entries(seen)) {
        assert.match(text(html), words, `${label} ${name}`); assert.ok(!text(html).includes(reported(h)), `${label} ${name}`);
      }
      for (const { pay: page } of pages) assert.ok(page.includes(REPORT), label);
    };
    for (const due of [9, -10]) for (const kind of ["move_in", "recurring"] as const) for (const by of ["main", "second"] as const) {
      const h = await household(kind, day(due)), label = `${kind}, due ${due}, sent by ${by}`, other = by === "main" ? h.second : h.main;
      const payment = await sent(h.id, h[by], 100000);
      await told(h, other, label);
      // Whoever sent it keeps the page as it was: the wait, and the late date (TEN-54-AC6).
      const own = await both(h[by], h.id);
      for (const [name, html] of Object.entries(own)) { assert.equal(text(html).includes("逾期"), due < 0, `${label}: the sender's ${name}`); }
      assert.ok(own.home.includes("tenant-home-wait"), label);
      // Not accepted, or taken back: at the next load the bill asks for money again, and says that it is late.
      if (by === "main") await rejectPayment(admin, payment, "synthetic");
      else {
        as(h.second); const f = new FormData(); f.set("paymentId", payment); f.set("requestId", randomUUID());
        assert.match(await outcome(() => actionWithdrawTenantReport(f)), /^redirect \/t\/pay/, label);
      }
      await asks(h, due < 0 ? /逾期/ : /應繳|月租金/, `${label}, then not any more`);
    }
    // The main tenant's own report was taken back or not accepted, and then the second signer reports all of it: 「之前的繳款」 doesn't ask either.
    for (const due of [9, -10]) for (const how of ["taken back", "not accepted"] as const) {
      const h = await household("move_in", day(due)), label = `due ${due}, ${how}, then the other one`, state = due < 0 ? "逾期未繳" : "待繳";
      const payment = await sent(h.id, h.main, 100000), past = async () => text(historyOf((await both(h.main, h.id)).pay));
      if (how === "not accepted") await rejectPayment(admin, payment, "synthetic");
      else {
        as(h.main); const f = new FormData(); f.set("paymentId", payment); f.set("requestId", randomUUID());
        assert.match(await outcome(() => actionWithdrawTenantReport(f)), /^redirect \/t\/pay/, label);
        // 4.0 lists the reports alone, without the month's state.
        assert.equal((await past()).includes(state), !v4, `${label}: while money is asked for, the month says so`);
      }
      await sent(h.id, h.second, 100000);
      await told(h, h.main, label);
      const after = await past();
      assert.ok(after.includes(how === "taken back" ? "已撤回" : "未通過"), `${label}: ${after}`);
      for (const mark of ["待繳", "逾期未繳"]) assert.ok(!after.includes(mark), `${label}: ${after}`);
    }
    // MGT-224: part of the deposit was recorded before the signing, so the bill has the rest and a sentence that says what is due.
    for (const due of [9, -10]) for (const by of ["second", "occupant"] as const) {
      const h = await household("move_in", day(due)), label = `the rest of the deposit, due ${due}, sent by ${by}`, receipt = randomUUID();
      const rest = "押金 NT$2,400，簽約前已付 NT$1,400，這張帳單應繳 NT$1,000。";
      await sql(`BEGIN; ALTER TABLE leases DISABLE TRIGGER USER; UPDATE leases SET deposit_amount_minor=240000 WHERE id='${h.id}'; ALTER TABLE leases ENABLE TRIGGER USER; COMMIT`);
      await sql(`WITH r AS (INSERT INTO app.deposit_receipts(id,org_id,lease_id,receipt_id,revision_no,received_on,amount_minor,currency,minor_unit,created_by,actor_role,request_id)
        VALUES($1,$2,$3,$1,1,$5,140000,'TWD',2,$4,'admin',$1) RETURNING *) INSERT INTO app.deposit_receipt_heads SELECT org_id,lease_id,receipt_id,id FROM r`, [receipt, ORG_ID, h.id, USERS.admin, day(-20)]);
      await sql("INSERT INTO app.mgt224_bill_receipts(org_id,lease_id,invoice_id,receipt_id,amount_minor) SELECT org_id,lease_id,id,$2,140000 FROM invoices WHERE lease_id=$1", [h.id, receipt]);
      for (const [name, html] of Object.entries(await both(h.main, h.id))) assert.ok(text(html).includes(rest), `${label}, before the report: ${name}`);
      const payment = await sent(h.id, h[by], 100000);
      await told(h, h.main, label);
      await rejectPayment(admin, payment, "synthetic");
      for (const [name, html] of Object.entries(await both(h.main, h.id))) assert.ok(text(html).includes(rest), `${label}, not accepted: ${name}`);
    }
    // Part of it: the rest is asked for, and it is late.
    for (const due of [9, -10]) { const h = await household("move_in", day(due)); await sent(h.id, h.main, 40000); await asks(h, due < 0 ? /還差 NT\$600[^]*逾期/ : /還差 NT\$600/, `part, due ${due}`); }
    // Two reports that cover it together: both have sent one, so both keep today's page.
    const two = await household("move_in", day(-10)); await sent(two.id, two.main, 40000); await sent(two.id, two.second, 60000);
    for (const p of [two.main, two.second]) for (const html of Object.values(await both(p, two.id))) { assert.match(text(html), /已回報 NT\$1,000/); assert.ok(text(html).includes("逾期")); assert.ok(!text(html).includes(reported(two))); }
  });

  test(`MGT-204-AC7 only a running lease: ended, it reads for the second signer as without the function, also on a database that hasn't got it (${brand})`, async () => {
    await flags(true, true, [ORG_ID], v4);
    const without = async <T,>(work: () => Promise<T>) => {
      await sql("ALTER FUNCTION app.signer_lease_bill(uuid,uuid) RENAME TO signer_lease_bill_away");
      try { return await work(); } finally { await sql("ALTER FUNCTION app.signer_lease_bill_away(uuid,uuid) RENAME TO signer_lease_bill"); }
    };
    const old = (id: string) => outcome(() => TenantHistoryPage({ params: Promise.resolve({ leaseId: id }), searchParams: Promise.resolve({}) }));
    for (const reportedToo of [false, true]) {
      const h = await household("move_in", day(-40)); if (reportedToo) await sent(h.id, h.main, 100000);
      const running = await without(() => both(h.second, h.id));
      assert.equal(lead(running.pay).startsWith(reportedToo ? "已回報 NT$1,000" : "應繳總額 NT$1,000"), true, "a new page on the old database");
      for (const html of Object.values(running)) assert.ok(!text(html).includes(`${h.month} 月帳單應繳`) && !text(html).includes("逾期"));
      if (!reportedToo) assert.match(lead((await both(h.second, h.id)).pay), /逾期/, "while it runs");
      await sql("UPDATE leases SET status='ended',end_date=$2 WHERE id=$1", [h.id, day(-1)]);
      as(h.second);
      const page = text(await old(h.id));
      assert.equal(page, text(await without(() => old(h.id))));
      assert.match(page, /NT\$1,000/); assert.ok(page.includes(reportedToo ? "已回報 NT$1,000" : v4 ? "應繳總額" : "待繳"), page);
      for (const mark of ["逾期", "月帳單", h.by]) assert.ok(!page.includes(mark), `${mark}: ${page}`);
    }
  });

  test(`MGT-204-AC7 bills of two months: the total and the first due date (${brand})`, async () => {
    await flags(true, true, [ORG_ID], v4);
    const h = await household(); await bill(h.id, h.main, "utility", day(45), 25000);
    const seen = await both(h.second, h.id);
    for (const html of [seen.home, seen.pay]) { assert.equal(lead(html), "應繳總額 NT$1,250"); assert.ok(text(html).includes(h.by)); for (const mark of PRIVATE) assert.ok(!html.includes(mark), mark); }
    const late = await household("move_in", day(-40)); await bill(late.id, late.main, "utility", day(9), 25000);
    const page = (await both(late.second, late.id)).pay;
    assert.equal(lead(page), "應繳總額 NT$1,250"); assert.ok(text(page).includes("逾期未繳")); if (!v4) assert.equal(status(page), "逾期");
  });

  test(`MGT-204-AC7 bills of two months, one of them late: only who may read the bills reads which; all of it reported by the other signer, nobody else reads that it is late (${brand})`, async () => {
    await flags(true, true, [ORG_ID], v4);
    // Every element apart, so that an amount never runs into the month after it, and 11 月 is never read as 1 月.
    const spaced = (html: string) => html.replace(/<(style|script|svg)[\s\S]*?<\/\1>/g, " ").replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    // Rent alone and a deposit with electricity; the first bill 40 days late, then on time as well.
    for (const [first, next] of [["recurring", "recurring"], ["move_in", "utility"]] as const) for (const due of [-40, 9]) {
      const label = `${first} and ${next}, due ${due}`, later = day(due < 0 ? 9 : 45), named = (month: string, then = "") => new RegExp(`(?<!\\d)${month} 月${then}`);
      const make = async () => { const h = await household(first, day(due)); await bill(h.id, h.main, next, later, 25000); return { ...h, next: copy.month(later.slice(0, 7)) }; };
      type Two = Awaited<ReturnType<typeof make>>;
      /** The main tenant reads which month is late, and in 4.0 the word stands beside that month alone. The second signer: the total, that it is late or the first date, no month. */
      const asks = async (h: Two, when: string) => {
        const mine = await both(h.main, h.id), theirs = await both(h.second, h.id), over = `${h.month} 月已逾期 40 天`;
        for (const [name, html] of Object.entries(mine)) {
          const words = spaced(html), at = `${label}, ${when}: the main tenant's ${name}: ${words}`;
          assert.ok(lead(html).startsWith("應繳總額 NT$1,250"), at); assert.equal(words.includes(over), due < 0, at); assert.equal(words.includes(h.by), due > 0, at);
          assert.doesNotMatch(words, named(h.next, "已逾期"), at);
          if (v4) { assert.equal(named(h.month, " 逾期未繳 NT\\$1,000").test(words), due < 0, at); assert.match(words, named(h.next, " NT\\$250"), at); }
        }
        for (const [name, html] of Object.entries(theirs)) {
          const words = spaced(html), at = `${label}, ${when}: the second signer's ${name}: ${words}`;
          assert.ok(lead(html).startsWith("應繳總額 NT$1,250"), at); assert.equal(words.includes("逾期未繳"), due < 0, at); assert.equal(words.includes(h.by), due > 0, at);
          // 「之前的繳款」 puts a signer's own report under its month, as before; the bill itself has none.
          const bills = when === "open" ? words : words.split("之前的繳款")[0];
          assert.doesNotMatch(bills, named(h.month), at); assert.doesNotMatch(bills, named(h.next), at); assert.ok(!words.includes("已逾期"), at);
          for (const mark of [...PRIVATE, "NT$1,000", "NT$250"]) assert.ok(!html.includes(mark), `${at}: ${mark}`);
        }
        assert.ok(mine.pay.includes(REPORT) && theirs.pay.includes(REPORT), label);
      };
      for (const by of ["main", "second"] as const) {
        const h = await make(), other = by === "main" ? h.second : h.main; await asks(h, "open");
        const payment = await sent(h.id, h[by], 125000), seen = await both(other, h.id), own = await both(h[by], h.id);
        for (const [name, html] of Object.entries(seen)) {
          const words = spaced(html), at = `${label}, sent by ${by}: the other one's ${name}: ${words}`;
          assert.match(lead(html), /^已回報 NT\$1,250，等.*確認。$/, at); assert.ok(words.indexOf(h.by) > words.indexOf("已回報 NT$1,250"), at);
          for (const mark of ["應繳", "逾期", "待繳", "月帳單已回報", "去繳款", "回報已繳", "確認後此處會打勾"]) assert.ok(!words.includes(mark), `${at}: ${mark}`);
          if (by === "main") { assert.doesNotMatch(words, named(h.month), at); assert.doesNotMatch(words, named(h.next), at); }
        }
        for (const [name, html] of Object.entries(own)) assert.equal(text(html).includes("逾期"), due < 0, `${label}: the sender's ${name}`);
        await rejectPayment(admin, payment, "synthetic"); await asks(h, "not accepted");
        for (const html of Object.values(await both(h.occupant, h.id))) { assert.equal(lead(html), "應繳總額 NT$1,250"); assert.doesNotMatch(spaced(html), named(h.month)); assert.doesNotMatch(spaced(html), named(h.next)); assert.ok(!text(html).includes("逾期") && !text(html).includes(h.by), label); }
      }
    }
  });

  test(`MGT-204-AC7 somebody who lives there without having signed sees the total and what waits, as before (${brand})`, async () => {
    await flags(true, true, [ORG_ID], v4);
    const h = await household(); let seen = await both(h.occupant, h.id);
    for (const html of [seen.home, seen.pay]) { assert.equal(lead(html), "應繳總額 NT$1,000"); assert.ok(!text(html).includes(h.by)); assert.ok(!text(html).includes(`${h.month} 月帳單`)); }
    await confirmPayment(admin, await sent(h.id, h.main, 100000));
    seen = await both(h.occupant, h.id);
    for (const html of [seen.home, seen.pay]) assert.equal(lead(html), "目前沒有已開立的帳單。");
  });
}

/** Somebody who lives there without having signed: the server's whole answer and both whole pages, with this run's ids and days named. */
async function occupantSees(dueOn: string, step: (h: Awaited<ReturnType<typeof household>>) => Promise<unknown>) {
  const h = await household("move_in", dueOn); await step(h);
  const names: [string, string][] = [[day(0), "today"], [dueOn, "due day"], [day(-1), "yesterday"]];
  const named = (value: string) => names.reduce((out, [from, to]) => out.replaceAll(from, to), value).replace(/P [\da-f]{8}/g, "place");
  const { home, pay: page } = await both(h.occupant, h.id);
  return { home: JSON.parse(named(JSON.stringify(await tenantHomeRead(session(h.occupant), h.id)))), pay: JSON.parse(named(JSON.stringify(await tenantPayRead(session(h.occupant), h.id)))), pages: [named(text(home)), named(text(page))] };
}
const OCCUPANT: [string, number, (h: Awaited<ReturnType<typeof household>>) => Promise<unknown>][] = [
  ["open", 9, async () => {}], ["reported", 9, h => sent(h.id, h.main, 100000)], ["overdue", -10, async () => {}], ["paid", 9, async h => confirmPayment(admin, await sent(h.id, h.main, 100000))],
];
/** Their answer from the server before this change, recorded on the commit before it. An open and an overdue bill read the same to them. */
const OCCUPANT_ANSWER = (name: string) => {
  const bill = name === "paid" ? {state: "no_invoice", overdue: false, balanceMinor: 0, paidMinor: 0, currency: "TWD"} : {state: "due", balanceMinor: 100000, paidMinor: 0, overdue: false, currency: "TWD"};
  const facts = { pendingMinor: name === "reported" ? 100000 : 0, nextDue: null, overdue: null, paidMonth: null, ...(name !== "paid" && { leaseTotalOnly: true }) };
  return { home: { state: "ready", bill, facts, redo: false }, pay: { state: "ready", bill, facts, pay: {lastLast5: null, today: "today", months: [], ownOnly: true, olderMonths: false, ownPending: [], billMonths: [], redoReason: null} } };
};
/** And their 首頁 and payment page, every word of them: 3.0, then 4.0. */
const OCCUPANT_PAGES: Record<string, string[][]> = {
  open: [
    ["應繳總額 NT$1,000", "應繳總額 NT$1,000物件place Floor A金額NT$1,000狀態待繳回報已繳匯到這個帳戶帳號末碼 21請直接匯入上面的帳戶，租多啦不經手款項。之前的繳款此處只列出記在你名下的繳款。同一租約的其他繳款不在此列出，但會算在帳單的已繳金額內。"],
    ["應繳總額 NT$1,000去繳款", "應繳總額 NT$1,000回報已繳匯到這個帳戶帳號末碼 21請直接匯入上面的帳戶，租多啦不經手款項。之前的繳款此處只列出記在你名下的繳款。同一租約的其他繳款不在此列出，但會算在帳單的已繳金額內。"],
  ],
  reported: [
    ["已回報 NT$1,000，等待確認。確認後此處會打勾。", "已回報 NT$1,000，等松信住宅管理確認。已回報 NT$1,000・等待松信住宅管理確認物件place Floor A金額NT$1,000狀態已送出匯到這個帳戶帳號末碼 21請直接匯入上面的帳戶，租多啦不經手款項。之前的繳款此處只列出記在你名下的繳款。同一租約的其他繳款不在此列出，但會算在帳單的已繳金額內。"],
    ["已回報 NT$1,000，等待確認。確認後此處會打勾。", "已回報 NT$1,000，等松信住宅管理確認。匯到這個帳戶帳號末碼 21請直接匯入上面的帳戶，租多啦不經手款項。之前的繳款此處只列出記在你名下的繳款。同一租約的其他繳款不在此列出，但會算在帳單的已繳金額內。"],
  ],
  overdue: [
    ["應繳總額 NT$1,000", "應繳總額 NT$1,000物件place Floor A金額NT$1,000狀態待繳回報已繳匯到這個帳戶帳號末碼 21請直接匯入上面的帳戶，租多啦不經手款項。之前的繳款此處只列出記在你名下的繳款。同一租約的其他繳款不在此列出，但會算在帳單的已繳金額內。"],
    ["應繳總額 NT$1,000去繳款", "應繳總額 NT$1,000回報已繳匯到這個帳戶帳號末碼 21請直接匯入上面的帳戶，租多啦不經手款項。之前的繳款此處只列出記在你名下的繳款。同一租約的其他繳款不在此列出，但會算在帳單的已繳金額內。"],
  ],
  paid: [
    ["目前沒有已開立的帳單。", "目前沒有已開立的帳單。物件place Floor A狀態目前沒有已開立的帳單。匯到這個帳戶帳號末碼 21請直接匯入上面的帳戶，租多啦不經手款項。之前的繳款此處只列出記在你名下的繳款。同一租約的其他繳款不在此列出，但會算在帳單的已繳金額內。"],
    ["目前沒有已開立的帳單。看繳款紀錄", "目前沒有已開立的帳單。匯到這個帳戶帳號末碼 21請直接匯入上面的帳戶，租多啦不經手款項。之前的繳款此處只列出記在你名下的繳款。同一租約的其他繳款不在此列出，但會算在帳單的已繳金額內。"],
  ],
};
for (const v4 of [false, true]) test(`somebody who lives there without having signed: the server's answer and both pages are what they were before (${v4 ? "4.0" : "3.0"})`, async () => {
  await flags(true, true, [ORG_ID], v4);
  for (const [name, due, step] of OCCUPANT) assert.deepEqual(await occupantSees(day(due), step), { ...OCCUPANT_ANSWER(name), pages: OCCUPANT_PAGES[name][v4 ? 1 : 0] }, name);
});

// TEN-59-AC2 beside MGT-204-AC7: a bill that was stopped keeps a line for the person it was addressed to. Everybody else reads the
// lease as if that bill had never been there. The tenants moved out, the lease still runs: that is when a bill can be stopped.
for (const v4 of [false, true]) test(`TEN-59-AC2 a stopped bill says nothing to the second signer or to somebody who only lives there (${v4 ? "4.0" : "3.0"})`, async () => {
  await flags(true, true, [ORG_ID], v4);
  await sql("INSERT INTO platform_settings(key,value) VALUES('lease_end_invoices',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"lease_end_invoices\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  // Stopping a bill checks the staff member's session in the database.
  const staff: Session = { ...admin, sessionId: randomUUID() };
  await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [staff.sessionId, staff.userId, randomUUID()]);
  type Home = Awaited<ReturnType<typeof household>>;
  const old = day(-40), LINE = 'data-testid="tenant-pay-stopped"', AMOUNT = /NT\$300(?!\d)/;
  const moved = async (kind: "void" | "written_off" | null, step: (h: Home) => Promise<unknown> = async () => {}) => {
    const h = await household(); await sql("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [h.id, day(-5)]);
    const stop = async (month: string, how: string) => {
      const ids = (await sql("SELECT id::text FROM invoices WHERE lease_id=$1 AND status='open' AND period_start=$2::date", [h.id, `${month}-01`])).rows.map(row => row.id as string);
      assert.deepEqual(await stopLeaseEndBill(staff, { leaseId: h.id, month, kind: how, reason: "Synthetic secret reason", requestId: randomUUID(), invoiceIds: ids }), { ok: true, status: "stopped", replayed: false });
    };
    await step(h);
    if (kind) { await bill(h.id, h.main, "utility", old, 30000); await stop(old.slice(0, 7), kind); }
    return { ...h, stop };
  };
  /** The server's whole answer and both whole pages. */
  const sees = async (who: Tenant, id: string) => {
    const pages = await both(who, id), server = [await tenantHomeRead(session(who), id), await tenantPayRead(session(who), id)];
    for (const value of [pages.home, pages.pay, JSON.stringify(server)]) assert.ok(!value.includes("Synthetic secret reason"));
    return { pages: [text(pages.home), text(pages.pay)].map(value => value.replace(/P [\da-f]{8}/g, "place")), server, line: pages.pay.includes(LINE) };
  };
  const paid = async (h: Home) => confirmPayment(admin, await sent(h.id, h.main, 100000));
  for (const [name, step] of Object.entries({ open: async () => {}, paid })) {
    const never = await moved(null, step), second = await sees(never.second, never.id), occupant = await sees(never.occupant, never.id);
    assert.ok(second.pages[1].includes(name === "paid" ? "已繳清" : never.by), `${name}: ${second.pages[1]}`);
    for (const kind of ["void", "written_off"] as const) {
      const h = await moved(kind, step), label = `${name}, ${kind}`, mine = await sees(h.main, h.id);
      assert.ok(mine.line && AMOUNT.test(mine.pages[1]), `${label}: the person it was addressed to keeps the line`);
      assert.deepEqual(await sees(h.second, h.id), second, `${label}: the second signer`);
      assert.deepEqual(await sees(h.occupant, h.id), occupant, `${label}: somebody who lives there`);
    }
  }
  // Every bill was stopped: nobody is told that one was paid, and the others learn no month, date or amount.
  const none = await moved("written_off"); await none.stop(day(9).slice(0, 7), "written_off");
  assert.equal(lead((await both(none.main, none.id)).pay), "目前沒有要繳的。");
  for (const who of [none.second, none.occupant]) {
    const seen = await sees(who, none.id); assert.equal(seen.line, false);
    for (const page of seen.pages) { assert.ok(page.startsWith("目前沒有已開立的帳單。"), page); assert.doesNotMatch(page, /已繳清|月帳單|NT\$|停止向你收取|已作廢/); }
  }
  // A bill without an addressee was open to the second signer before it was stopped, so the line is too. Still not to the occupant.
  const open = await moved(null); await bill(open.id, open.main, "utility", old, 30000);
  await sql("UPDATE invoices SET bill_to_contact_id=NULL WHERE lease_id=$1", [open.id]); await open.stop(old.slice(0, 7), "void");
  assert.equal((await sees(open.second, open.id)).line, true);
  const occupant = await sees(open.occupant, open.id); assert.equal(occupant.line, false); assert.doesNotMatch(occupant.pages.join(), AMOUNT);
});

test("MGT-204-AC7 what the database hands out: one row of state, month and due date, to the other signers of a running lease only", async () => {
  const h = await household(), guarantor = await tenant(), stranger = await tenant(); await join(h.id, guarantor, "guarantor");
  const ask = (p: Tenant, org = ORG_ID) => tx(p.user, async c => (await c.query("SELECT * FROM app.signer_lease_bill($1,$2)", [org, h.id])).rows, { orgId: ORG_ID, environment: "live" }, { isolation: "repeatable read", readOnly: true });
  const [row, ...more] = await ask(h.second);
  assert.equal(more.length, 0); assert.deepEqual(Object.keys(row), ["state", "month", "due_on"]);
  assert.deepEqual([row.state, row.month], ["due", day(9).slice(0, 7)]);
  for (const [name, person] of Object.entries({ main: h.main, occupant: h.occupant, guarantor, stranger })) assert.deepEqual(await ask(person), [], name);
  assert.deepEqual(await ask(h.second, randomUUID()), [], "another company");
  for (const status of ["draft", "pending_signature", "ended", "terminated", "cancelled"]) {
    await sql("UPDATE leases SET status=$2::lease_status WHERE id=$1", [h.id, status]);
    assert.deepEqual(await ask(h.second), [], status);
  }
  await sql("UPDATE leases SET status='active' WHERE id=$1", [h.id]); assert.equal((await ask(h.second)).length, 1);
  for (const role of ["anon", "service_role", "public"]) assert.equal((await sql("SELECT has_function_privilege($1,'app.signer_lease_bill(uuid,uuid)','EXECUTE') AS ok", [role])).rows[0].ok, false, role);
  // The invoice itself stays with the person it is addressed to.
  const visible = (p: Tenant) => tx(p.user, async c => (await c.query("SELECT 1 FROM invoices WHERE lease_id=$1", [h.id])).rowCount, { orgId: ORG_ID, environment: "live" }, { isolation: "repeatable read", readOnly: true });
  assert.deepEqual([await visible(h.main), await visible(h.second)], [1, 0]);
});

test("MGT-204-AC7 two signers report the full amount at the same moment: one is taken, the other is told", async () => {
  await flags(true);
  for (let round = 0; round < 3; round++) {
    const h = await household(), send = (p: Tenant) => recordPayment(session(p), { leaseId: h.id, amountMajor: 1000, paidOn: day(-1), last5: "24680", reference: "" });
    const results = await Promise.allSettled([send(h.main), send(h.second)]);
    assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
    assert.match(String((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason?.message), /errors\.amountOverUnreported/);
    assert.deepEqual((await sql("SELECT status::text,amount_minor::int AS amount FROM payments WHERE lease_id=$1", [h.id])).rows, [{ status: "submitted", amount: 100000 }]);
  }
});

test("MGT-204-AC7 the second signer reports with and without a screenshot", async () => {
  await flags(true);
  const h = await household();
  assert.match(await report(h.second, h.id, 400), /^redirect \/t\/pay\?done=1$/);
  assert.ok((await prepareScreenshot(session(h.second), { requestId: randomUUID(), leaseId: h.id, mime: "image/png", size: 9 })).intentId);
  assert.match(lead((await both(h.main, h.id)).pay), /還差 NT\$600/);
});
