import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import TenantPayPage from "../app/t/pay/page";
import { payLinkTarget, rentReminderPath } from "../lib/pay-link";
import { buildStoredConsent } from "./consent";
import { svc, withClient } from "./db";
import { ORG_ID } from "./ids";
import { handoffReturnPath } from "./line/handoff-return";
import { runV3RentPushes } from "./line/rent-pushes";
import type { PushRequest } from "./line/transport";
import { providerUserHash } from "./line/webhook";
import { runDeliveryAttempts, type DeliveryAdapter, type DeliveryRequest } from "./notification-delivery";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// TEN-68-AC1, AC3: the link of each rent reminder, as it is really sent by LINE and by Email, followed to the page. The real
// sender, page and database functions on a cloned disposable database; synthetic data, nothing leaves the test.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sql = (q: string, values: unknown[] = []) => withClient(client => client.query(q, values));
const one = async (q: string, values: unknown[] = []) => (await sql(q, values)).rows[0].v as string;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const jar = new Map<string, string>(), pepper = "local-ten68-pepper", env = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", BRAND_V2: "true" };
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React, brandEnv = process.env.BRAND_V2, realFetch = globalThis.fetch;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, channel: string;
const addresses = new Map<string, string>();

test.before(async () => {
  clone = await cloneTestDatabase();
  delete process.env.BRAND_V2; runtime.React = React;
  globalThis.fetch = async () => { throw new Error("No network in this test"); };
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t/pay" }) as never);
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  channel = await one("SELECT id::text AS v FROM line_channels WHERE mode='platform_default' AND is_active");
  await sql("SELECT app.b033_liff_configure($1,'1234567890-Tenant','1234567890-Vendor','1234567890-Owner')", [channel]);
  await sql("SELECT app.b033_channel_verify($1)", [channel]);
});
test.after(async () => {
  mock.restoreAll(); runtime.React = previousReact; globalThis.fetch = realFetch;
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  await clone?.cleanup();
});

async function flags(orgs = [ORG_ID], v4 = false) {
  const keys = ["line_platform", "line_push", "notification_delivery_v2", "line_rent_push", "rent_reminders_v2", "handoff_notifications_v3", "line_tenant_portal", "tenant_payment_history", "tenant_report_edit"];
  await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=ANY($1::uuid[])", [orgs, JSON.stringify({ brand_v2: true, brand_v3: true, brand_v4: v4, payee_details: false, ...Object.fromEntries(keys.map(key => [key, true])) })]);
  for (const key of keys) await sql("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: orgs })]);
  for (const org of orgs) await sql("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel, org]);
}
type Tenant = { user: string; contact: string; token: string };
async function contactOf(user: string, org = ORG_ID) {
  const contact = await one("INSERT INTO contacts(org_id,user_id,is_tenant,display_name,email,locale) VALUES($1,$2,true,'Synthetic tenant',$3,'zh-TW') RETURNING id::text AS v", [org, user, `${user}@example.test`]);
  const to = `U${randomBytes(16).toString("hex")}`;
  const identity = await one(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state) VALUES($1,$2,$3,'tenant',true)
    ON CONFLICT DO NOTHING RETURNING id::text AS v`, [channel, providerUserHash("provider-demo", to, pepper), user]).catch(() => one("SELECT id::text AS v FROM app.b033_line_identities WHERE user_id=$1", [user]));
  const link = await one(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona)
    VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1','tenant') RETURNING id::text AS v`, [org, contact, channel, identity]);
  addresses.set(link, to);
  return contact;
}
async function tenant(): Promise<Tenant> {
  const user = randomUUID(), token = randomUUID(), consent = buildStoredConsent("portal");
  await sql("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
  await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [randomUUID(), user, sha(token)]);
  await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  return { user, token, contact: await contactOf(user) };
}
const as = (t: Pick<Tenant, "token">) => { jar.clear(); jar.set("condola_session", t.token); jar.set("condola_org", ORG_ID); jar.set("condola_portal_role", "tenant"); };
const day = (n: number) => new Date(Date.now() + 8 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);
async function lease(contact: string, org = ORG_ID) {
  const property = await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text AS v", [org, `TEN68 ${randomUUID().slice(0, 8)}`]);
  const unit = await one("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'2F','by_room') RETURNING id::text AS v", [org, property]);
  const room = await one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text AS v", [org, unit]);
  const id = await one(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2020-01-01','2090-12-31','TWD',0) RETURNING id::text AS v`, [org, property, unit, room]);
  await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, id, contact]);
  return id;
}
/** The two months are fixed names, so that a test never depends on the day it runs; only the due dates are near today. */
const LATE = "2026-11", NEXT = "2026-12", OVERDUE = -1, DUE = 3;
async function bill(id: string, contact: string, month: string, dueIn: number, charges: Record<string, number>, org = ORG_ID) {
  const invoice = await one(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status,source)
    SELECT org_id,property_id,id,$2,$3,'TWD',$4,$5,'open','recurring' FROM leases WHERE id=$1 RETURNING id::text AS v`, [id, contact, randomUUID(), day(dueIn), `${month}-01`]);
  for (const [i, [kind, amount]] of Object.entries(charges).entries())
    await sql("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,$3,$4::charge_type,'Synthetic',$5::bigint,$5::bigint)", [org, invoice, i + 1, kind, amount * 100]);
  return invoice;
}
const part = (invoice: string, amount: number) => sql("UPDATE invoices SET status='partially_paid',paid_minor=$2 WHERE id=$1", [invoice, amount * 100]);
const paid = (invoice: string) => sql("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE id=$1", [invoice]);
const voided = (invoice: string) => sql("UPDATE invoices SET status='void' WHERE id=$1", [invoice]);
const report = (id: string, who: Tenant, amount: number) => sql(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
  SELECT org_id,property_id,id,$3,'TWD',$2,$5,'bank_transfer','98765','submitted','tenant_portal',$4 FROM leases WHERE id=$1`, [id, amount * 100, who.contact, who.user, day(-1)]);

type Sent = { to: string; sentence: string; path: string };
const plan = (invoice: string, org = ORG_ID) => svc(null, c => c.query("SELECT app.b010_schedule_rent($1,$2,now())", [org, invoice]));
/** The daily run for these bills: what LINE and Email would get, with the address that each link opens after signing in. */
async function remind(invoices: string[], org = ORG_ID) {
  for (const invoice of invoices) await plan(invoice, org);
  return send(org);
}
async function send(org = ORG_ID): Promise<{ line: Sent[]; mail: Sent[] }> {
  const line: Sent[] = [], mail: Sent[] = [];
  await runV3RentPushes(org, new Date(), { async push(request: PushRequest) {
    const [sentence, , url] = (request.messages[0] as { text: string }).text.split("\n"), opened = new URL(url), next = opened.searchParams.get("next")!;
    assert.equal(opened.origin, "https://liff.line.me"); assert.deepEqual([...opened.searchParams.keys()].sort(), ["next", "org"]); assert.equal(opened.searchParams.get("org"), org);
    assert.equal(handoffReturnPath("tenant", next), next, "the sign-in in LINE leads there");
    line.push({ to: [...addresses].find(([, to]) => to === request.to)![0], sentence, path: next });
    return { status: "accepted" as const };
  } }, async ({ linkId }) => addresses.has(linkId) ? { to: addresses.get(linkId)!, identityPepper: pepper } : null, env);
  const adapter: DeliveryAdapter = { channel: "email", async deliver(request: DeliveryRequest) {
    const url = new URL(/https:\/\/example\.test\/t\/pay\S*/.exec(request.message!.text!)![0]);
    // Signed out, or with terms to accept: the middleware keeps this address for the last step.
    assert.equal(payLinkTarget(url.pathname, url.searchParams), url.pathname + url.search);
    mail.push({ to: request.message!.to, sentence: request.message!.text!, path: url.pathname + url.search });
    return { result: "accepted" as const, providerRef: "synthetic" };
  } };
  await runDeliveryAttempts(org, adapter, 20, { env, origin: "https://example.test" });
  return { line, mail };
}
async function page(path: string): Promise<{ at: string; html: string; text: string }> {
  let at = path;
  for (let hop = 0; hop < 6; hop++) {
    const url = new URL(at, "https://example.test");
    let html = "";
    if (url.pathname === "/t/lease/open") {
      const { GET } = await import("../app/t/lease/open/route"), answer = await GET(new Request(url));
      for (const cookie of answer.headers.getSetCookie()) { const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!; if (/max-age=0/i.test(cookie)) jar.delete(name); else jar.set(name, decodeURIComponent(value)); }
      at = answer.headers.get("location")!; continue;
    }
    if (url.pathname !== "/t/pay") return { at, html, text: "" };
    try {
      const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
      const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{await TenantPayPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) })}</AppRouterContext.Provider>);
      for await (const chunk of prelude) html += chunk.toString();
    } catch (error) {
      const redirect = /^NEXT_REDIRECT;[a-z]+;([^;]+);\d+;$/.exec(String((error as { digest?: string }).digest));
      if (!redirect) throw error;
      at = redirect[1]; continue;
    }
    return { at, html, text: words(html) };
  }
  return assert.fail(`no end after ${at}`);
}
const words = (html: string) => html.replace(/<(style|script|svg)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
/** 「查看明細」: whether it is open, and its lines. */
function details(html: string) {
  const found = /<details( open="")?><summary[^>]*>查看明細<\/summary>([\s\S]*?)<\/details>/.exec(html);
  assert.ok(found, "the page has 查看明細");
  return { open: Boolean(found[1]), lines: [...found[2].matchAll(/<div[^>]*><dt>([\s\S]*?)<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/g)].map(m => `${words(m[1])} ${words(m[2])}`).filter(line => !line.endsWith(" NT$0")) };
}
const FAILED = "目前無法載入";

test("TEN-68-AC1 one lease, last month's bill overdue and this month's coming due: each reminder's link, by LINE and by Email, opens at the month and amount it said", async () => {
  await flags();
  const t = await tenant(), id = await lease(t.contact), late = await bill(id, t.contact, LATE, OVERDUE, { rent: 18500 }), next = await bill(id, t.contact, NEXT, DUE, { rent: 18500, utility: 700 });
  await part(late, 8000);
  const { line, mail } = await remind([late, next]); assert.equal(line.length, 2); assert.equal(mail.length, 2);
  as(t);
  for (const sent of [line, mail]) {
    const overdue = sent.find(m => m.sentence.includes("11 月帳單尚欠 NT$10,500，已過繳款日")), due = sent.find(m => m.sentence.includes("12 月帳單尚欠 NT$19,200，將於"));
    assert.equal(overdue?.path, `/t/pay?lease=${id}&via=n&invoice=${late}`); assert.equal(due?.path, `/t/pay?lease=${id}&via=n&invoice=${next}`);
    // Two charges: the month's sum. Part of it paid: what is left.
    assert.deepEqual(details((await page(due!.path)).html), { open: true, lines: ["2026 年 12 月 · 租金 NT$18,500", "2026 年 12 月 · 電費 NT$700", "2026 年 12 月 · 合計 NT$19,200", "2026 年 11 月 · 租金 NT$18,500", "合計 NT$37,700"] });
    assert.deepEqual(details((await page(overdue!.path)).html), { open: true, lines: ["2026 年 11 月 · 租金 NT$18,500", "2026 年 11 月 部分已繳・還差 NT$10,500", "2026 年 12 月 · 租金 NT$18,500", "2026 年 12 月 · 電費 NT$700", "合計 NT$37,700"] });
  }
  // Without a bill in the link, as in the Emails sent before, and from any other way to the page: as before, folded and in the order of the months.
  const before = { open: false, lines: ["2026 年 11 月 · 租金 NT$18,500", "2026 年 12 月 · 租金 NT$18,500", "2026 年 12 月 · 電費 NT$700", "合計 NT$37,700"] };
  for (const path of [rentReminderPath(id)!, "/t/pay", `/t/pay?lease=${id}&invoice=${next}`, `/t/pay?lease=${id}&via=n&invoice=${randomUUID()}`, `/t/pay?lease=${id}&via=n&invoice=x`])
    assert.deepEqual(details((await page(path)).html), before, path);
});

test("TEN-68-AC1 several charges and part of it paid: only what is left; rent alone and nothing paid: its own line says it", async () => {
  await flags();
  const t = await tenant(), id = await lease(t.contact), late = await bill(id, t.contact, LATE, OVERDUE, { rent: 18500, utility: 700 }), next = await bill(id, t.contact, NEXT, DUE, { rent: 18500 });
  await part(late, 5000);
  const { line } = await remind([late, next]); as(t);
  const open = async (month: string) => details((await page(line.find(m => m.sentence.includes(`${month} 月帳單`))!.path)).html);
  assert.ok(line.some(m => m.sentence.includes("11 月帳單尚欠 NT$14,200")));
  assert.deepEqual((await open("11")).lines.filter(l => l.includes("11 月")), ["2026 年 11 月 · 租金 NT$18,500", "2026 年 11 月 · 電費 NT$700", "2026 年 11 月 部分已繳・還差 NT$14,200"]);
  assert.deepEqual((await open("12")).lines, ["2026 年 12 月 · 租金 NT$18,500", "2026 年 11 月 · 租金 NT$18,500", "2026 年 11 月 · 電費 NT$700", "合計 NT$37,700"]);
});

test("TEN-68-AC1 one open bill: the page is the same with and without the bill in the link", async () => {
  await flags();
  for (const v4 of [false, true]) {
    await flags([ORG_ID], v4);
    const t = await tenant(), id = await lease(t.contact), invoice = await bill(id, t.contact, NEXT, DUE, { rent: 18500, utility: 700 }); as(t);
    const plain = (html: string) => html.replace(/ id="[^"]*"| name="[^"]*"| value="[^"]*"/g, "");
    assert.equal(plain((await page(rentReminderPath(id, invoice)!)).html), plain((await page(rentReminderPath(id)!)).html));
    assert.equal(details((await page(rentReminderPath(id, invoice)!)).html).open, false);
  }
});

test("TEN-68-AC1 in 4.0: the months stand above with their sums; once part of it is paid the details open at that month", async () => {
  await flags([ORG_ID], true);
  const t = await tenant(), id = await lease(t.contact), late = await bill(id, t.contact, LATE, OVERDUE, { rent: 18500 }), next = await bill(id, t.contact, NEXT, DUE, { rent: 18500, utility: 700 }); as(t);
  const open = async (invoice?: string) => page(rentReminderPath(id, invoice)!);
  const shown = await open(next); assert.match(shown.text, /12 月 NT\$19,200/); assert.equal(details(shown.html).open, false); assert.deepEqual(details(shown.html), details((await open()).html));
  await part(late, 8000);
  assert.deepEqual(details((await open(late)).html), { open: true, lines: ["11 月 · 租金 NT$18,500", "11 月 部分已繳・還差 NT$10,500", "12 月 · 租金 NT$18,500", "12 月 · 電費 NT$700", "合計 NT$37,700"] });
  assert.equal(details((await open()).html).open, false);
});

test("TEN-68-AC1, AC3 between the reminder and the tap: reported, paid, voided or issued again, the page has the state of that moment and never an error", async () => {
  await flags();
  const make = async () => {
    const t = await tenant(), id = await lease(t.contact), late = await bill(id, t.contact, LATE, OVERDUE, { rent: 18500 }), next = await bill(id, t.contact, NEXT, DUE, { rent: 18500, utility: 700 });
    const { line } = await remind([late, next]); as(t);
    return { t, id, late, next, tap: (month: string) => page(line.find(m => m.sentence.includes(`${month} 月帳單`))!.path) };
  };
  // All of it reported: the page says so and has no button that asks for it again.
  let h = await make(); await report(h.id, h.t, 37700);
  let seen = await h.tap("11"); assert.match(seen.text, /已回報 NT\$37,700，等.+確認/); assert.ok(!seen.html.includes('data-testid="tenant-pay-report"')); assert.doesNotMatch(seen.text, /還差|應繳/);
  // The one bill in full, the other still open: the page can't know which one the report is for, so it asks for neither by its month.
  h = await make(); await part(h.late, 8000); await report(h.id, h.t, 10500);
  seen = await h.tap("11"); assert.match(seen.text, /已回報 NT\$10,500/); assert.doesNotMatch(details(seen.html).lines.join(), /還差/); assert.equal(details(seen.html).open, true);
  // Paid: 繳款 with the other bill, and the paid month in the list.
  h = await make(); await paid(h.late); seen = await h.tap("11");
  assert.match(seen.text, /12 月帳單應繳 NT\$19,200/); assert.ok(!seen.text.includes(FAILED)); assert.match(seen.html, /data-month="2026-11" data-status="bill_paid"/);
  await paid(h.next); seen = await h.tap("12"); assert.match(seen.text, /12 月已繳清/);
  // Voided: what is left to pay. Issued again for the same month: the new bill, also when a third one is open.
  h = await make(); await voided(h.next); seen = await h.tap("12"); assert.match(seen.text, /11 月租金尚未繳納|11 月帳單/); assert.ok(!seen.text.includes(FAILED)); assert.match(seen.text, /已作廢/);
  const again = await bill(h.id, h.t.contact, NEXT, DUE, { rent: 18000, utility: 700 }); assert.ok(again);
  assert.deepEqual(details((await h.tap("12")).html).lines.slice(0, 3), ["2026 年 12 月 · 租金 NT$18,000", "2026 年 12 月 · 電費 NT$700", "2026 年 12 月 · 合計 NT$18,700"]);
  // The lease has ended: its own page (TEN-59-AC1).
  await sql("UPDATE leases SET status='ended',start_date='2024-01-01',end_date='2025-06-30' WHERE id=$1", [h.id]);
  assert.equal((await h.tap("11")).at, `/t/history/${h.id}?via=n`);
});

test("TEN-68-AC1 two leases, one of them in another company: the link opens the bill of its own lease", async () => {
  const t = await tenant(), other = randomUUID();
  await sql("INSERT INTO organizations(id,name,country_code,default_currency,environment,timezone) VALUES($1,'Synthetic company','TW','TWD','live','Asia/Taipei')", [other]);
  await flags([ORG_ID, other]);
  const here = await lease(t.contact), near = await lease(t.contact), there = await lease(await contactOf(t.user, other), other);
  await bill(here, t.contact, NEXT, 20, { rent: 9000 });
  for (const [id, org] of [[near, ORG_ID], [there, other]] as const) {
    const contact = await one("SELECT contact_id::text AS v FROM lease_parties WHERE lease_id=$1", [id]);
    await bill(id, contact, LATE, -40, { rent: 5000 }, org); const next = await bill(id, contact, NEXT, DUE, { rent: 4000, utility: 321 }, org);
    const { line, mail } = await remind([next], org);
    as(t); jar.set("condola_lease", here);
    // The LINE entry opens the company of the message; the mail's link finds it.
    for (const { path } of [...line, ...mail]) assert.equal(details((await page(path)).html).lines[2], "2026 年 12 月 · 合計 NT$4,321");
    assert.equal(mail.length, 1);
  }
});

test("TEN-68-AC2 the address is no right: another tenant, a guarantor and somebody who only lives there see nothing of the bill, and none of them gets a reminder", async () => {
  await flags();
  const t = await tenant(), stranger = await tenant(), guarantor = await tenant(), occupant = await tenant(), id = await lease(t.contact);
  for (const [who, role] of [[guarantor, "guarantor"], [occupant, "occupant"]] as const) await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [ORG_ID, id, who.contact, role]);
  await bill(id, t.contact, LATE, -40, { rent: 5000 }); const next = await bill(id, t.contact, NEXT, DUE, { rent: 18500, utility: 743 });
  const { line, mail } = await remind([next]);
  const links = async (who: Tenant) => (await sql("SELECT id::text FROM line_account_links WHERE contact_id=$1", [who.contact])).rows.map(r => r.id as string);
  assert.deepEqual(line.map(m => m.to), await links(t), "only the person who signed"); assert.deepEqual(mail.map(m => m.to), [`${t.user}@example.test`]);
  const mine = await lease(stranger.contact); await bill(mine, stranger.contact, NEXT, DUE, { rent: 1000 });
  as(stranger); const seen = await page(line[0].path);
  for (const mark of ["19,243", "18,500", "743", "24,243", id, next]) assert.ok(!seen.html.includes(mark), mark);
  // Their own lease with somebody else's bill in the address: as without it.
  assert.equal(details((await page(rentReminderPath(mine, next)!)).html).open, false);
  // The total of the lease is what somebody who lives there sees today; never a month, a charge or this bill's amount.
  as(occupant); const lives = await page(line[0].path); for (const mark of ["19,243", "18,500", "743", "12 月", "11 月", "查看明細"]) assert.ok(!lives.html.includes(mark), mark);
  assert.equal(lives.text, (await page(rentReminderPath(id)!)).text);
  as(guarantor); const vouches = await page(line[0].path); for (const mark of ["19,243", "18,500", "743", "24,243"]) assert.ok(!vouches.html.includes(mark), mark);
});

test("TEN-68 a bill that was paid or voided after the reminder was planned gets no message, neither by LINE nor by Email", async () => {
  await flags();
  for (const change of [paid, voided]) {
    const t = await tenant(), id = await lease(t.contact), late = await bill(id, t.contact, LATE, OVERDUE, { rent: 18500 }), next = await bill(id, t.contact, NEXT, DUE, { rent: 18500 });
    for (const invoice of [late, next]) await plan(invoice);
    await change(late);
    const { line, mail } = await send();
    assert.deepEqual([line.length, mail.length], [1, 1]); for (const m of [...line, ...mail]) assert.ok(m.path.endsWith(`invoice=${next}`));
  }
});
