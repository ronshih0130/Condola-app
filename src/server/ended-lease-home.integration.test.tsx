import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import TenantHomePage from "../app/t/page";
import TenantPayPage from "../app/t/pay/page";
import { makeT } from "../i18n";
import { rentReminderPath } from "../lib/pay-link";
import { buildStoredConsent } from "./consent";
import { sessionLanding } from "./b064-notification-landing";
import { withClient } from "./db";
import { ORG_ID } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// TEN-64: without a running lease, 繳款 and 首頁 lead to the open bills of the leases that have ended; with one, 繳款 has a line
// about them. The real pages on a cloned disposable database. Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const TITLE = "已結束租約的帳單", FAILED = "目前無法載入，請再試一次。", LINK = "查看已結束合約", EMPTY = makeT("zh-TW")("i_empty");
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
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t/history" }) as never);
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
async function lease(t: Pick<Tenant, "contact">, status: string, bills = [100000], org = ORG_ID) {
  const property = (await sql("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [org, `TEN59 ${randomUUID().slice(0, 8)}`])).rows[0].id as string;
  const unit = (await sql("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Floor','by_room') RETURNING id::text", [org, property])).rows[0].id;
  const room = (await sql("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [org, unit])).rows[0].id;
  const id = (await sql(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2020-01-01','2090-12-31','TWD',0) RETURNING id::text`, [org, property, unit, room])).rows[0].id as string;
  await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, id, t.contact]);
  for (const [n, amount] of bills.entries()) {
    const invoice = (await sql("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5,$6,'open') RETURNING id::text",
      [org, property, id, randomUUID(), `2025-0${n + 3}-05`, `2025-0${n + 3}-01`])).rows[0].id;
    await sql("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3,$4)", [org, invoice, amount, amount]);
  }
  if (status !== "active") await sql("UPDATE leases SET status=$2::lease_status,start_date='2024-01-01',end_date='2025-06-30' WHERE id=$1", [id, status]);
  return id;
}
/** A second company that uses Brand 3.0, where the same person is a tenant too. */
async function company(t: Tenant): Promise<{ org: string; name: string; contact: string }> {
  const org = randomUUID(), name = `Synthetic company ${org.slice(0, 8)}`;
  await sql("INSERT INTO organizations(id,name,country_code,default_currency,environment,timezone) VALUES($1,$2,'TW','TWD','live','Asia/Taipei')", [org, name]);
  const contact = (await sql("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id::text", [org, t.user])).rows[0].id as string;
  await flags(true, true, [ORG_ID, org]);
  return { org, name, contact };
}
/** The browser: follows redirects inside the tenant's pages, and keeps the cookies the lease route sets. */
async function follow(first: string): Promise<{ at: string; html: string }> {
  let at = first;
  for (let hop = 0; hop < 6; hop++) {
    const url = new URL(at, "https://example.test"), query = Object.fromEntries(url.searchParams);
    let out: string;
    if (url.pathname === "/t/lease/open") {
      const { GET } = await import("../app/t/lease/open/route"), answer = await GET(new Request(url));
      for (const cookie of answer.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
        if (/max-age=0/i.test(cookie)) jar.delete(name); else jar.set(name, decodeURIComponent(value));
      }
      out = `redirect ${answer.headers.get("location")}`;
    } else if (url.pathname === "/t/pay") out = await pay(query);
    else if (url.pathname === "/t") out = await home(query);
    else return { at, html: "" };
    if (!out.startsWith("redirect ")) return { at, html: out };
    at = out.slice("redirect ".length);
  }
  return assert.fail(`no end after ${at}`);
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
const home = (query: Record<string, string> = {}) => outcome(() => TenantHomePage({ searchParams: Promise.resolve(query) }));
const page = (id: string) => `redirect /t/history/${id}`;
const join = (id: string, who: Tenant, role: string) => sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [ORG_ID, id, who.contact, role]);
const reported = (id: string, amount: number) => sql(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source)
  SELECT org_id,property_id,id,'TWD',$2,'2025-07-02','bank_transfer','12345','submitted','tenant_portal' FROM leases WHERE id=$1`, [id, amount]);
const paid = (id: string) => sql("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE lease_id=$1", [id]);
const rows = (html: string) => [...html.matchAll(/<a(?=[^>]*data-testid="ended-bill")[^>]*href="\/t\/history\/([^"]+)"/g)].map(m => m[1]);
const line = (html: string) => /<a(?=[^>]*data-testid="ended-bills-line")[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/.exec(html)?.slice(1) ?? null;

test("TEN-64-AC1, AC5: one ended lease with an open bill: 繳款 goes to its page, 首頁 lists it and doesn't", async () => {
  await flags(true);
  const t = await tenant(), old = await lease(t, "ended"); as(t);
  assert.equal(await pay(), page(old));
  let html = await home();
  assert.ok(html.includes(TITLE)); assert.deepEqual(rows(html), [old]); assert.match(html, /待繳 NT\$1,000/); assert.ok(!html.includes(EMPTY));
  await reported(old, 100000);
  assert.equal(await pay(), page(old), "also while everything is reported");
  assert.match(await home(), /已回報 NT\$1,000・等待[^<]+確認</);
  await sql("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE lease_id=$1", [old]);
  await paid(old);
  html = await pay();
  assert.ok(html.includes(EMPTY)); assert.ok(html.includes(LINK), "AC3: the way to the ended leases"); assert.ok(!html.includes(TITLE));
  html = await home(); assert.ok(html.includes(EMPTY)); assert.ok(!html.includes(TITLE));
  as(await tenant());
  html = await pay(); assert.ok(html.includes(EMPTY)); assert.ok(!html.includes(LINK), "nothing has ended");
});

test("TEN-64-AC2: several: a list on both pages, the oldest due date first", async () => {
  await flags(true);
  const t = await tenant(), later = await lease(t, "ended"), first = await lease(t, "ended", [50000, 70000]), settled = await lease(t, "ended", []); as(t);
  await sql("UPDATE invoices SET due_date=due_date+300 WHERE lease_id=$1", [later]);
  await reported(first, 20000);
  for (const html of [await pay(), await home()]) {
    assert.deepEqual(rows(html), [first, later]); assert.ok(!html.includes(settled));
    assert.match(html, /已回報 NT\$200・等待[^<]+確認；還差 NT\$1,000/); assert.match(html, /待繳 NT\$1,000/);
  }
});

test("TEN-64-AC4: a running lease: its own bill, and one line about the old ones while something is left to pay", async () => {
  await flags(true);
  const t = await tenant(), running = await lease(t, "active", [200000]), old = await lease(t, "ended"); as(t);
  let html = await pay();
  assert.match(html, /tenant-pay-amount"[^>]*>NT\$2,000/, "the running lease's bill");
  assert.equal(line(html)?.[0], `/t/history/${old}`); assert.match(line(html)![1], /^TEN59 .+的租約已結束，還有 NT\$1,000待繳。$/);
  assert.ok(html.indexOf("tenant-pay-bill") < html.indexOf("ended-bills-line"));
  assert.ok(!(await home()).includes("ended-bill"), "首頁 is the running lease's");
  const second = await lease(t, "ended");
  assert.deepEqual(line(await pay()), ["/t/pay?ended=1", "有 2 份已結束的租約還有帳單待繳。"]);
  html = await pay({ ended: "1" });
  assert.deepEqual(rows(html).sort(), [old, second].sort()); assert.ok(!html.includes("tenant-pay-bill"));
  for (const id of [old, second]) await reported(id, 100000);
  html = await pay();
  assert.equal(line(html), null, "nothing is left to do"); assert.ok(html.includes("tenant-pay-bill"));
  // While the payment history is off, the older body stands in the same shell and has the line too.
  await sql("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE lease_id=$1", [old]);
  await flags(true, false);
  assert.equal(line(await pay())?.[0], `/t/history/${old}`);
  assert.ok(running);
});

for (const v4 of [false, true]) {
  test(`TEN-64 (CoS, 2026-12-23): only the people who signed: no row, amount, jump or line for an occupant, a guarantor or anybody else (${v4 ? "4.0" : "3.0"})`, async () => {
    await flags(true, true, [ORG_ID], v4);
    const t = await tenant(), roommate = await tenant(), occupant = await tenant(), guarantor = await tenant(), stranger = await tenant(), old = await lease(t, "ended"), voided = await lease(t, "cancelled");
    await join(old, roommate, "co_tenant"); await join(old, occupant, "occupant"); await join(old, guarantor, "guarantor");
    as(roommate); assert.equal(await pay(), page(old)); assert.deepEqual(rows(await home()), [old]);
    const silent = (html: string) => { for (const mark of [old, TITLE, FAILED, "1,000", "待繳", "已回報", "等待", "ended-bill"]) assert.ok(!html.includes(mark), mark); };
    const nothing = async (person: Tenant, link: boolean) => {
      as(person);
      for (const html of [await pay(), await pay({ ended: "1" })]) { assert.ok(html.includes(EMPTY)); assert.equal(html.includes(LINK), link); silent(html); }
      const html = await home(); assert.ok(html.includes(EMPTY)); silent(html);
    };
    for (const pending of [0, 40000, 60000]) {
      if (pending) await reported(old, pending);
      for (const person of [occupant, guarantor]) await nothing(person, true);
      await nothing(stranger, false);
    }
    as(roommate); assert.match(await home(), v4 ? /已回報 NT\$1,000，等待[^<]+確認</ : /已回報 NT\$1,000・等待[^<]+確認</);
    // The mail's link: the lease's own page, which has no bill for them (ended-lease-pay.integration.test.tsx).
    for (const person of [occupant, guarantor]) { as(person); assert.equal(await pay({ lease: old, via: "n" }), `${page(old)}?via=n`); }
    // A bill that can't be read is not their matter either.
    await sql("UPDATE properties SET currency='USD' WHERE id=(SELECT property_id FROM leases WHERE id=$1)", [old]); await sql("UPDATE leases SET currency='USD' WHERE id=$1", [old]);
    await nothing(occupant, true); as(roommate); assert.ok((await home()).includes(FAILED));
    // Beside a running lease: its totals as before, and no line about the old one.
    const running = await lease(t, "active", [200000]); await join(running, occupant, "occupant");
    await reported(running, 200000); as(occupant);
    const html = await pay(); assert.ok(!html.startsWith("redirect")); assert.match(html, /2,000/); assert.equal(line(html), null); assert.ok(!html.includes(FAILED));
    as(t); assert.ok(!(await home()).includes(voided), "a voided lease's bill doesn't count");
    await sql("UPDATE contacts SET user_id=NULL WHERE id=$1", [t.contact]);
    assert.ok(!(await home()).includes(old), "a cancelled join");
  });
}

test("TEN-64-AC6: ended leases that can't be read are never shown as nothing; a running lease keeps its bill", async () => {
  await flags(true);
  const t = await tenant(), old = await lease(t, "ended"); as(t);
  // The property and the lease count in another currency than the lease's bill: its total has no answer.
  await sql("UPDATE properties SET currency='USD' WHERE id=(SELECT property_id FROM leases WHERE id=$1)", [old]);
  await sql("UPDATE leases SET currency='USD' WHERE id=$1", [old]);
  assert.equal((await sql("SELECT btrim(currency::text) AS currency FROM leases WHERE id=$1", [old])).rows[0].currency, "USD");
  for (const html of [await pay(), await home()]) { assert.ok(html.includes(FAILED)); assert.ok(html.includes("再試一次")); assert.ok(!html.includes(EMPTY)); }
  // One that can be read beside it: no jump to it, its row, and still the sentence about the other.
  const read = await lease(t, "ended");
  for (const html of [await pay(), await home(), await pay({ ended: "1" })]) { assert.deepEqual(rows(html), [read]); assert.ok(html.includes(FAILED)); assert.ok(html.includes("再試一次")); }
  await lease(t, "active", [200000]);
  let html = await pay();
  assert.match(html, /tenant-pay-amount"[^>]*>NT\$2,000/); assert.ok(html.includes(FAILED)); assert.equal(line(html)?.[0], `/t/history/${read}`);
  await paid(read); html = await pay();
  assert.match(html, /tenant-pay-amount"[^>]*>NT\$2,000/); assert.ok(html.includes(FAILED)); assert.equal(line(html), null);
});

test("TEN-64-AC7: a link that names a lease opens that lease, ended or one of several running ones", async () => {
  await flags(true);
  const t = await tenant(), one = await lease(t, "active", [200000]), two = await lease(t, "active", [300000]), old = await lease(t, "ended"); as(t);
  assert.match(await pay({ lease: one, via: "n" }), /tenant-pay-amount"[^>]*>NT\$2,000/);
  assert.match(await pay({ lease: two, via: "n" }), /tenant-pay-amount"[^>]*>NT\$3,000/);
  assert.equal(await pay({ lease: old, via: "n" }), `${page(old)}?via=n`);
  assert.equal(await pay(), "redirect /t?to=%2Ft%2Fpay", "several running leases: the choice is on 首頁, and leads on to 繳款");
});

test("TEN-53: a mail about another of the tenant's running leases: the form, 修改 and 撤回 are that lease's, in both looks", async () => {
  for (const v4 of [false, true]) {
    await flags(true, true, [ORG_ID], v4);
    const t = await tenant(), one = await lease(t, "active", [200000]), two = await lease(t, "active", [300000]);
    const link = (html: string, name: string) => new RegExp(`<a(?=[^>]*data-testid="${name}")[^>]*href="([^"]+)"`).exec(html)?.[1].replaceAll("&amp;", "&") ?? assert.fail(`${v4 ? "4.0" : "3.0"}: no ${name}`);
    /** What the form would send: the lease and the amount. */
    const sent = (html: string) => ["leaseId", "amount"].map(name => new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`).exec(html)?.[1]);
    for (const chosen of [one, undefined]) {
      as(t); if (chosen) jar.set("condola_lease", chosen);
      const mail = await follow(`/t/pay?lease=${two}&via=n`);
      assert.match(mail.html, /NT\$3,000/); assert.equal(jar.get("condola_lease"), chosen, "reading a mail chooses nothing");
      const form = await follow(link(mail.html, "tenant-pay-report"));
      assert.equal(form.at, "/t/pay?report=1"); assert.deepEqual(sent(form.html), [two, "3000"], "the form's own lease and amount"); assert.equal(jar.get("condola_lease"), two);
    }
    // Sent by the tenant and still waiting: both links find the report.
    const report = (await sql(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by,payer_contact_id)
      SELECT org_id,property_id,id,'TWD',50000,'2025-07-02','bank_transfer','12345','submitted','tenant_portal',$2,$3 FROM leases WHERE id=$1 RETURNING id::text`, [two, t.user, t.contact])).rows[0].id as string;
    for (const [name, part] of [["tenant-report-edit", "edit"], ["tenant-report-withdraw", "withdraw"]]) {
      as(t); jar.set("condola_lease", one);
      const opened = await follow(link((await follow(`/t/pay?lease=${two}&via=n`)).html, name));
      assert.equal(opened.at, `/t/pay?${part}=${report}`); assert.ok(opened.html.includes(`value="${report}"`), `${name}: the report's own form`);
    }
    // The rent reminder in LINE has the mail's address. LINE's messages about a payment name the lease only, and the bell chooses it: there the lease is open before the page.
    as(t); jar.set("condola_lease", one);
    const bill = (await sql("SELECT id::text FROM invoices WHERE lease_id=$1", [two])).rows[0].id as string;
    const line = await follow(rentReminderPath(two, bill)!), fromLine = await follow(link(line.html, "tenant-pay-report"));
    assert.deepEqual(sent(fromLine.html), [two, "2500"], "LINE: what the report above leaves open"); assert.equal(jar.get("condola_lease"), two);
    as(t); jar.set("condola_lease", one);
    assert.equal(link((await follow(`/t/pay?lease=${two}&payment=${report}`)).html, "tenant-pay-report"), "/t/pay?report=1"); assert.equal(jar.get("condola_lease"), two);
    as(t); jar.set("condola_lease", one);
    const bell = await sessionLanding({ kind: "tenant", leaseId: one } as never, { destination: { kind: "payment", lease: two, ref: report, month: "2025-03" }, item: { kind: "payment_rejected", occurred_at: "2025-07-03T01:00:00Z", org_timezone: "Asia/Taipei" } } as never, {} as never);
    assert.equal(bell.leaseCookie, two); jar.set("condola_lease", bell.leaseCookie!);
    assert.deepEqual(sent((await follow(link((await follow(bell.location)).html, "tenant-pay-report"))).html), [two, "2500"], "the bell");
    // On the chosen lease the links stay as they were.
    as(t); jar.set("condola_lease", two);
    assert.equal(link((await follow(`/t/pay?lease=${two}&via=n`)).html, "tenant-pay-report"), "/t/pay?report=1");
  }
});

test("TEN-64-AC7: a link to a running lease of another company opens that company, and says the lease is another one", async () => {
  await flags(true);
  const t = await tenant(), b = await company(t), here = await lease(t, "active", [200000]), there = await lease(b, "active", [300000], b.org);
  as(t); jar.set("condola_lease", here);
  assert.match(await pay(), /tenant-pay-amount"[^>]*>NT\$2,000/);
  const opened = await follow(`/t/pay?lease=${there}&via=n`);
  assert.match(opened.html, /tenant-pay-amount"[^>]*>NT\$3,000/); assert.ok(!opened.html.includes(FAILED));
  assert.equal(jar.get("condola_lease"), there); assert.equal(new URL(opened.at, "https://example.test").searchParams.get("switched"), "1");
  assert.match((await follow("/t/pay")).html, /tenant-pay-amount"[^>]*>NT\$3,000/, "that company stays open");
  assert.match((await follow(`/t/pay?lease=${here}&via=n`)).html, /tenant-pay-amount"[^>]*>NT\$2,000/, "and back");
});

test("TEN-64-AC7: a link to an ended lease of another company opens its page; 首頁 and 繳款 are the running lease's again", async () => {
  await flags(true);
  const t = await tenant(), b = await company(t), here = await lease(t, "active", [200000]), old = await lease(b, "ended", [100000], b.org);
  as(t); jar.set("condola_lease", here);
  assert.equal((await follow(`/t/pay?lease=${old}&via=n`)).at, `/t/history/${old}?via=n`);
  assert.equal(jar.get("condola_org"), b.org); assert.ok(!jar.has("condola_lease"), "the running lease is no longer the chosen one");
  const next = await follow("/t/pay");
  assert.match(next.html, /tenant-pay-amount"[^>]*>NT\$2,000/); assert.ok(!next.html.includes(FAILED)); assert.equal(jar.get("condola_lease"), here);
  // With two running leases the choice stands on 首頁, as before.
  const second = await lease(t, "active", [400000]);
  await follow(`/t/pay?lease=${old}&via=n`);
  const choice = await follow("/t/pay"); assert.equal(choice.at, "/t?to=%2Ft%2Fpay"); assert.ok(choice.html.includes("lease-picker"));
  // What the choice sends: this lease, and the page that needed one.
  assert.match(choice.html, /name="to" value="\/t\/pay"/); assert.ok(choice.html.includes(`name="lease" value="${second}"`));
  const chosen = await follow(`/t/lease/open?lease=${second}&to=%2Ft%2Fpay`); assert.equal(chosen.at, "/t/pay"); assert.match(chosen.html, /tenant-pay-amount"[^>]*>NT\$4,000/);
});

test("TEN-64-AC7: somebody else's lease and one that does not exist get the same answer, and nothing is chosen", async () => {
  await flags(true);
  const t = await tenant(), other = await tenant(), b = await company(other), here = await lease(t, "active", [200000]);
  const running = await lease(b, "active", [300000], b.org), ended = await lease(b, "ended", [100000], b.org), unknown = randomUUID();
  as(t); jar.set("condola_lease", here);
  const before = [...jar], page = (id: string) => pay({ lease: id, via: "n" }).then(html => html.replaceAll(id, "ID"));
  const none = await page(unknown); assert.ok(!none.startsWith("redirect"));
  for (const id of [running, ended]) {
    assert.equal(await page(id), none); assert.ok(!none.includes(b.name));
    assert.equal((await follow(`/t/lease/open?lease=${id}&to=%2Ft%2Fpay`)).at, "/t/notifications?denied=1");
  }
  assert.equal((await follow(`/t/lease/open?lease=${unknown}&to=%2Ft%2Fpay`)).at, "/t/notifications?denied=1");
  assert.deepEqual([...jar], before);
});

const OWNER_CONFIRMS = ["owner_proxy_confirm", "mgt176_payee_s1", "payment_results_v2", "notification_center_v2"];
async function ownerConfirms(on: boolean, keys = OWNER_CONFIRMS) {
  for (const key of keys) {
    await sql("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
      [key, JSON.stringify({ enabled: on, allowed_org_ids: [ORG_ID], expires_at: new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d+Z$/, "Z") })]);
    await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({ [key]: on })]);
  }
}
test("TEN-64-AC2: a row names the owner while the owner confirms, as the lease's own page does, without a payee read", async t0 => {
  await flags(true); await ownerConfirms(true); t0.after(() => ownerConfirms(false));
  const payeeDetails = (on: boolean) => sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({ payee_details: on })]);
  await payeeDetails(true);
  const { tenantPayView } = await import("./b090-tenant-pay"), { getSession } = await import("./session");
  const t = await tenant(), old = await lease(t, "ended"), other = await lease(t, "ended"), owner = randomUUID(), account = randomUUID();
  for (const id of [old, other]) await reported(id, 100000);
  await sql("INSERT INTO contacts(id,org_id,is_owner,display_name) VALUES($1,$2,true,'Synthetic owner')", [owner, ORG_ID]);
  await sql(`INSERT INTO bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,show_to_tenants,is_default_payee,owner_contact_id)
    VALUES($1,$2,'Owner','Synthetic owner','Example bank','013','1234','TW','TWD',true,false,$3)`, [account, ORG_ID, owner]);
  await sql("INSERT INTO payee_account_numbers(org_id,bank_account_id,account_number) VALUES($1,$2,'0000054321')", [ORG_ID, account]);
  await sql("UPDATE leases SET payee_bank_account_id=$2 WHERE id=$1", [old, account]);
  const reads = async () => Number((await sql("SELECT count(*) n FROM app.payee_access_log WHERE org_id=$1", [ORG_ID])).rows[0].n);
  const party = async (id: string) => { const view = await tenantPayView(await getSession(), id, {}, true); assert.equal(view.state, "ready"); return view.state === "ready" && view.account?.kind === "account" ? view.account.payee : "company"; };
  const row = (html: string, id: string) => new RegExp(`href="/t/history/${id}"[^]*?</a>`).exec(html)![0];
  as(t);
  const before = await reads();
  for (const html of [await pay(), await home()]) { assert.match(row(html, old), /已回報 NT\$1,000・等待屋主確認</); assert.match(row(html, other), /已回報 NT\$1,000・等待[^<]+確認</); assert.ok(!row(html, other).includes("屋主")); }
  assert.equal(await reads(), before, "the lists disclose no account");
  assert.deepEqual([await party(old), await party(other)], ["owner", "company"], "the pages say the same");
  const confirmer = async (id: string, ended: boolean) => { const v = await tenantPayView(await getSession(), id, {}, ended);
    return v.state === "ready" && v.account?.kind === "account" ? [v.account.payee, v.ownerConfirms, v.editEnabled] : v.state; };
  assert.deepEqual(await confirmer(old, true), ["owner", true, true]);
  // The account stays the owner's; without any one of the four switches staff confirm, and every place names the company.
  for (const v4 of [false, true]) {
    await flags(true, true, [ORG_ID], v4); await payeeDetails(true); await ownerConfirms(true);
    assert.match(row(await home(), old), /等待屋主確認</);
    for (const key of OWNER_CONFIRMS) {
      await ownerConfirms(false, [key]);
      const line = row(await home(), old); assert.match(line, /已回報 NT\$1,000[・，]等待[^<]+確認</, key); assert.ok(!line.includes("屋主"), key);
      assert.deepEqual(await confirmer(old, true), ["owner", undefined, true], key);
      await ownerConfirms(true, [key]);
    }
  }
  await flags(true); await payeeDetails(true); await ownerConfirms(true);
  for (const change of ["archived_at=now()", "archived_at=NULL,show_to_tenants=false"]) {
    await sql(`UPDATE bank_accounts SET ${change} WHERE id=$1`, [account]);
    assert.ok(!(await home()).includes("屋主"), change); assert.equal(await party(old), "company", change);
  }
  await sql("UPDATE bank_accounts SET show_to_tenants=true WHERE id=$1", [account]); assert.ok((await home()).includes("屋主"));
  await payeeDetails(false);
  assert.ok(!(await home()).includes("屋主")); assert.equal(await party(old), "company");
  // A running lease of the same owner follows the same four switches.
  await payeeDetails(true);
  const running = await lease(t, "active"); await sql("UPDATE leases SET payee_bank_account_id=$2 WHERE id=$1", [running, account]); await reported(running, 100000);
  assert.deepEqual(await confirmer(running, false), ["owner", true, true]);
  for (const key of OWNER_CONFIRMS) {
    await ownerConfirms(false, [key]); assert.deepEqual(await confirmer(running, false), ["owner", undefined, true], key); await ownerConfirms(true, [key]);
  }
});

test("TEN-64: a company without Brand 3.0 keeps the page it has", async () => {
  await flags(false);
  const t = await tenant(); await lease(t, "ended"); as(t);
  for (const html of [await pay(), await home()]) { assert.ok(html.includes(EMPTY)); assert.ok(!html.includes(TITLE)); }
});
