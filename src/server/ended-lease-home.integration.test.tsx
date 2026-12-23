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
import { buildStoredConsent } from "./consent";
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

async function flags(v3: boolean, history = true) {
  const org = { brand_v2: v3, brand_v3: v3, brand_v4: false, tenant_payment_history: history, tenant_report_edit: true, payee_details: false, mgt176_payee_s1: false, tenant_payment_screenshots: v3 };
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
const pay = (query: Record<string, string> = {}) => outcome(() => TenantPayPage({ searchParams: Promise.resolve(query) }));
const home = () => outcome(() => TenantHomePage());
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

test("TEN-64-AC2, TEN-52-AC3: an occupant sees totals only, a guarantor and other people nothing", async () => {
  await flags(true);
  const t = await tenant(), roommate = await tenant(), occupant = await tenant(), guarantor = await tenant(), stranger = await tenant(), old = await lease(t, "ended"), voided = await lease(t, "cancelled");
  await join(old, roommate, "co_tenant"); await join(old, occupant, "occupant"); await join(old, guarantor, "guarantor");
  await reported(old, 40000);
  as(roommate); assert.match(await home(), /已回報 NT\$400・等待[^<]+確認；還差 NT\$600/);
  as(occupant);
  assert.equal(await pay(), page(old));
  let html = await home(); assert.match(html, /待繳 NT\$1,000/); assert.ok(!html.includes("已回報"));
  await reported(old, 60000);
  html = await home(); assert.match(html, />NT\$1,000・等待[^<]+確認</); assert.ok(!html.includes("已回報"));
  as(guarantor); html = await pay(); assert.ok(html.includes(EMPTY)); assert.ok(html.includes(LINK));
  as(stranger); for (const one of [await pay(), await home()]) { assert.ok(one.includes(EMPTY)); assert.ok(!one.includes(old)); }
  as(t); assert.ok(!(await home()).includes(voided), "a voided lease's bill doesn't count");
  await sql("UPDATE contacts SET user_id=NULL WHERE id=$1", [t.contact]);
  assert.ok(!(await home()).includes(old), "a cancelled join");
});

test("TEN-64-AC6: ended leases that can't be read are never shown as nothing; a running lease keeps its bill", async () => {
  await flags(true);
  const t = await tenant(), old = await lease(t, "ended"); as(t);
  // A damaged row, which the database's own checks refuse: a lease in another currency than its bill. Its total has no answer.
  assert.match(old, /^[0-9a-f-]{36}$/);
  await sql(`DO $$ BEGIN PERFORM set_config('session_replication_role','replica',true); UPDATE public.leases SET currency='USD' WHERE id='${old}'; END $$`, []);
  assert.equal((await sql("SELECT btrim(currency::text) AS currency FROM leases WHERE id=$1", [old])).rows[0].currency, "USD");
  for (const html of [await pay(), await home()]) { assert.ok(html.includes(FAILED)); assert.ok(html.includes("再試一次")); assert.ok(!html.includes(EMPTY)); }
  await lease(t, "active", [200000]);
  const html = await pay();
  assert.match(html, /tenant-pay-amount"[^>]*>NT\$2,000/); assert.ok(html.includes(FAILED));
});

test("TEN-64-AC7: a link that names a lease opens that lease, ended or one of several running ones", async () => {
  await flags(true);
  const t = await tenant(), one = await lease(t, "active", [200000]), two = await lease(t, "active", [300000]), old = await lease(t, "ended"); as(t);
  assert.match(await pay({ lease: one, via: "n" }), /tenant-pay-amount"[^>]*>NT\$2,000/);
  assert.match(await pay({ lease: two, via: "n" }), /tenant-pay-amount"[^>]*>NT\$3,000/);
  assert.equal(await pay({ lease: old, via: "n" }), `${page(old)}?via=n`);
  assert.equal(await pay(), "redirect /t", "several running leases: the choice is on 首頁");
});

test("TEN-64: a company without Brand 3.0 keeps the page it has", async () => {
  await flags(false);
  const t = await tenant(); await lease(t, "ended"); as(t);
  for (const html of [await pay(), await home()]) { assert.ok(html.includes(EMPTY)); assert.ok(!html.includes(TITLE)); }
});
