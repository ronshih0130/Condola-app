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
import { svc, tx, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { handoffReturnPath } from "./line/handoff-return";
import { runV3RentPushes } from "./line/rent-pushes";
import type { PushRequest } from "./line/transport";
import { providerUserHash } from "./line/webhook";
import { runDeliveryAttempts, type DeliveryAdapter, type DeliveryRequest } from "./notification-delivery";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { pushText } from "./test-line-text";
import { disposableDbUrl } from "./test-disposable-db";

/** The pages are searched for amounts, and a random name may contain one. */
const noDigits = (text: string) => text.replace(/\d/g, (digit) => "ghijkmnpqr"[Number(digit)]);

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
  const property = await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text AS v", [org, `TEN68 ${noDigits(randomUUID().slice(0, 8))}`]);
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
/** The rows the bill stop writes, in one transaction, so that the real b124_invoice_stop_guard admits it. */
const voided = (invoice: string) => withClient(async c => {
  const request = randomUUID(), args = [USERS.admin, request, invoice];
  await c.query("BEGIN");
  try {
    await c.query(`INSERT INTO app.b124_stop_commands(org_id,actor_id,request_id,lease_id,bill_month,kind,reason_digest,invoice_ids,outcome)
      SELECT org_id,$1,$2,lease_id,period_start,'void',repeat('a',64),ARRAY[id],'stopped' FROM invoices WHERE id=$3`, args);
    await c.query(`INSERT INTO app.b124_invoice_stops(org_id,lease_id,invoice_id,bill_month,actor_id,request_id,kind,reason,amount_minor,currency,tx_id)
      SELECT org_id,lease_id,id,period_start,$1,$2,'void','Synthetic: billed in error',total_minor,currency,txid_current() FROM invoices WHERE id=$3`, args);
    await c.query("UPDATE invoices SET status='void',voided_at=clock_timestamp(),void_reason='b124:stopped' WHERE id=$1", [invoice]);
    await c.query("COMMIT");
  } catch (error) { await c.query("ROLLBACK"); throw error; }
});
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
  const messages: PushRequest[] = [];
  await runV3RentPushes(org, new Date(), { async push(request: PushRequest) { messages.push(request); return { status: "accepted" as const }; } },
    async ({ linkId }) => addresses.has(linkId) ? { to: addresses.get(linkId)!, identityPepper: pepper } : null, env);
  for (const request of messages) {
    const text = pushText(request.messages[0]), opened = new URL(/https:\S+/.exec(text)![0]), next = opened.searchParams.get("next");
    assert.ok(next, "TEN-68-AC1 the reminder's link names its page"); assert.equal(opened.origin, "https://liff.line.me");
    assert.deepEqual([...opened.searchParams.keys()].sort(), ["next", "org"]); assert.equal(opened.searchParams.get("org"), org);
    assert.equal(handoffReturnPath("tenant", next), next, "the sign-in in LINE leads there");
    line.push({ to: [...addresses].find(([, to]) => to === request.to)![0], sentence: text.split("\n")[0], path: next });
  }
  const requests: DeliveryRequest[] = [];
  const adapter: DeliveryAdapter = { channel: "email", async deliver(request) { requests.push(request); return { result: "accepted", providerRef: "synthetic" }; } };
  await runDeliveryAttempts(org, adapter, 20, { env, origin: "https://example.test" });
  for (const { message } of requests) {
    const found = /href="https?:\/\/[^\s"/]+(\/t\/pay[^"]*)"/.exec(message!.html!); assert.ok(found, "the mail's button leads to the payment page");
    const url = new URL(found[1].replaceAll("&amp;", "&"), "https://example.test"); assert.ok(message!.text!.includes(url.pathname + url.search));
    // Signed out, or with terms to accept: the middleware keeps this address for the last step.
    assert.equal(payLinkTarget(url.pathname, url.searchParams), url.pathname + url.search);
    mail.push({ to: message!.to, sentence: message!.text!, path: url.pathname + url.search });
  }
  const failed = (await sql("SELECT status,failure_code FROM app.b028_delivery_attempts WHERE org_id=$1 AND source_kind='b136_rent' AND status NOT IN ('accepted','queued')", [org])).rows;
  if (!requests.length) assert.fail(`no mail: ${JSON.stringify(failed)}`);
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
    assert.deepEqual(details((await page(due!.path)).html), { open: true, lines: ["2026 年 12 月 · 租金 NT$18,500", "2026 年 12 月 · 電費 NT$700", "2026 年 12 月 · 合計 NT$19,200", "2026 年 11 月 · 租金 NT$18,500", "帳單金額 NT$37,700", "已繳 −NT$8,000", "還差 NT$29,700"] });
    assert.deepEqual(details((await page(overdue!.path)).html), { open: true, lines: ["2026 年 11 月 · 租金 NT$18,500", "2026 年 11 月 部分已繳・還差 NT$10,500", "2026 年 12 月 · 租金 NT$18,500", "2026 年 12 月 · 電費 NT$700", "帳單金額 NT$37,700", "已繳 −NT$8,000", "還差 NT$29,700"] });
  }
  // Without a bill in the link, as in the Emails sent before, and from any other way to the page: as before, folded and in the order of the months.
  const before = { open: false, lines: ["2026 年 11 月 · 租金 NT$18,500", "2026 年 12 月 · 租金 NT$18,500", "2026 年 12 月 · 電費 NT$700", "帳單金額 NT$37,700", "已繳 −NT$8,000", "還差 NT$29,700"] };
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
  assert.deepEqual((await open("12")).lines, ["2026 年 12 月 · 租金 NT$18,500", "2026 年 11 月 · 租金 NT$18,500", "2026 年 11 月 · 電費 NT$700", "帳單金額 NT$37,700", "已繳 −NT$5,000", "還差 NT$32,700"]);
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
  assert.deepEqual(details((await open(late)).html), { open: true, lines: ["11 月 · 租金 NT$18,500", "11 月 部分已繳・還差 NT$10,500", "12 月 · 租金 NT$18,500", "12 月 · 電費 NT$700", "帳單金額 NT$37,700", "已繳 −NT$8,000", "還差 NT$29,700"] });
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
  let seen = await h.tap("11"); assert.match(seen.text, /已回報 NT\$37,700，等.+確認/); assert.ok(!seen.html.includes('data-testid="tenant-pay-report"')); assert.doesNotMatch(seen.text, /還差/); // A late bill still says so (TEN-54-AC6).
  // The one bill in full, the other still open: the page can't know which one the report is for, so it asks for neither by its month.
  h = await make(); await part(h.late, 8000); await report(h.id, h.t, 10500);
  seen = await h.tap("11"); assert.match(seen.text, /已回報 NT\$10,500/); assert.doesNotMatch(details(seen.html).lines.join(), /還差/); assert.equal(details(seen.html).open, true);
  // Paid: 繳款 with the other bill, and nothing asked for the paid month.
  h = await make(); await paid(h.late); seen = await h.tap("11");
  assert.match(seen.text, /12 月帳單應繳 NT\$19,200/); assert.ok(!seen.text.includes(FAILED)); assert.doesNotMatch(seen.text, /11 月/);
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
  await sql("INSERT INTO reminder_rules(org_id,event_type,offsets_days,channels,is_enabled) VALUES($1,'rent_due','{-3}','{email}',true)", [other]);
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
  assert.equal((await page(rentReminderPath(mine, next)!)).text, (await page(rentReminderPath(mine)!)).text);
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

// The second signer: the bill is addressed to the main tenant, the reminder goes to both.
const join = (id: string, who: Tenant, role: string) => sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [ORG_ID, id, who.contact, role]);
const leave = (id: string, who: Tenant) => sql("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [id, who.contact]);
async function pair() {
  await flags();
  const main = await tenant(), second = await tenant(), id = await lease(main.contact); await join(id, second, "co_tenant");
  const late = await bill(id, main.contact, LATE, OVERDUE, { rent: 18500 }), next = await bill(id, main.contact, NEXT, DUE, { rent: 18500, utility: 700 });
  const messages = await remind([late, next]);
  return { main, second, id, late, next, messages };
}
/** What the database answers this person about one bill, with the names of its columns. */
const asked = async (who: Tenant | null, id: string, invoice: string, org = ORG_ID) => (await tx(who?.user ?? randomUUID(), async c => {
  await c.query("SELECT set_config('app.active_org_id',$1,true)", [org]);
  return c.query("SELECT state,month,balance_minor::text AS balance_minor,due_on::text AS due_on FROM app.signer_reminder_bill($1,$2,$3)", [org, id, invoice]);
})).rows;
const NAMED = /data-testid="tenant-named-bill">([^<]*)</;
const line = (html: string) => NAMED.exec(html)?.[1] ?? null;
const md = (n: number) => { const d = day(n); return `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`; };

test("TEN-68-AC1 the second signer's reminder: the page says the month and amount of that message, once, without the bill's lines", async () => {
  for (const v4 of [false, true]) {
    const h = await pair(); await flags([ORG_ID], v4); as(h.second);
    const mine = (await sql("SELECT id::text FROM line_account_links WHERE contact_id=$1", [h.second.contact])).rows[0].id;
    for (const sent of [h.messages.line.filter(m => m.to === mine), h.messages.mail.filter(m => m.to === `${h.second.user}@example.test`)]) {
      assert.equal(sent.length, 2);
      const overdue = await page(sent.find(m => m.sentence.includes("11 月帳單"))!.path), due = await page(sent.find(m => m.sentence.includes("12 月帳單"))!.path);
      assert.equal(line(overdue.html), "11 月帳單已逾期 1 天，應繳 NT$18,500"); assert.equal(line(due.html), `12 月帳單應繳 NT$19,200 · ${md(DUE)} 前繳。`);
      for (const { html, text } of [overdue, due]) { assert.match(text, /NT\$37,700/); for (const mark of ["查看明細", "租金", "電費", "NT$700"]) assert.ok(!text.includes(mark), mark); assert.ok(!html.includes(h.main.user)); }
      // The date of the earliest bill stands once: in this bill's sentence, or in the page's own line when it is another bill's.
      assert.equal(overdue.text.split("逾期").length - (v4 ? 1 : 2), 1, overdue.text);
    }
    // Without a bill in the link, or with one that can't be answered: the page as before.
    const plain = (await page(rentReminderPath(h.id)!)).text; assert.equal(line(plain), null);
    assert.equal((await page(rentReminderPath(h.id, randomUUID())!)).text, plain);
    await part(h.late, 8000); assert.equal(line((await page(rentReminderPath(h.id, h.late)!)).html), "11 月帳單尚差 NT$10,500，已逾期 1 天。");
  }
});

test("TEN-68-AC1 the second signer opens December while November is late: December's own line first, the late date below it on its own", async () => {
  const h = await pair(); await flags([ORG_ID], false); as(h.second);
  const { html, text } = await page(rentReminderPath(h.id, h.next)!), late = `逾期未繳 · ${md(OVERDUE)}`, december = `12 月帳單應繳 NT$19,200 · ${md(DUE)} 前繳。`;
  assert.equal(line(html), december); assert.equal(text.split(late).length, 2, "the late date stands once"); assert.ok(text.indexOf(december) >= 0 && text.indexOf(december) < text.indexOf(late), text);
  // Two blocks side by side: December's holds only its own line.
  assert.match(html, new RegExp(`<div class="t-bill-detail"><div data-testid="tenant-named-bill">${december.replace("$", "\\$")}</div></div><div class="t-bill-detail" data-testid="tenant-other-bill-when"><div>${late}</div></div>`));
});
test("TEN-68-AC1 the second signer opens the late bill itself: its own sentence only, no second date", async () => {
  const h = await pair(); await flags([ORG_ID], false); as(h.second);
  const { html, text } = await page(rentReminderPath(h.id, h.late)!);
  assert.equal(line(html), "11 月帳單已逾期 1 天，應繳 NT$18,500"); assert.ok(!html.includes("tenant-other-bill-when")); assert.ok(!text.includes("逾期未繳"));
});
test("TEN-68-AC1 the named line never carries the other bill's date or state, also when both are due on the same day", async () => {
  for (const v4 of [false, true]) for (const dueIn of [OVERDUE, DUE]) {
    await flags([ORG_ID], v4);
    const main = await tenant(), second = await tenant(), id = await lease(main.contact); await join(id, second, "co_tenant");
    const one = await bill(id, main.contact, LATE, dueIn, { rent: 18500 }), two = await bill(id, main.contact, NEXT, dueIn, { rent: 18500, utility: 700 });
    await remind([one, two]); await part(one, 8000); as(second);
    const said = async (invoice: string) => line((await page(rentReminderPath(id, invoice)!)).html);
    assert.equal(await said(one), dueIn === DUE ? `11 月還差 NT$10,500。${md(DUE)} 前繳。` : "11 月帳單尚差 NT$10,500，已逾期 1 天。");
    assert.equal(await said(two), dueIn === DUE ? `12 月帳單應繳 NT$19,200 · ${md(DUE)} 前繳。` : "12 月帳單已逾期 1 天，應繳 NT$19,200");
  }
  // One late and part paid, the other not due yet: each in its own words.
  const h = await pair(); await part(h.late, 8000); as(h.second);
  assert.equal(line((await page(rentReminderPath(h.id, h.next)!)).html), `12 月帳單應繳 NT$19,200 · ${md(DUE)} 前繳。`);
});

test("TEN-68-AC1 the second signer's function returns the state, month, open amount and due date of that bill, and nothing else", async () => {
  const h = await pair(), of = (invoice: string) => asked(h.second, h.id, invoice);
  assert.deepEqual(await of(h.late), [{ state: "due", month: LATE, balance_minor: "1850000", due_on: day(OVERDUE) }]);
  assert.deepEqual(await of(h.next), [{ state: "due", month: NEXT, balance_minor: "1920000", due_on: day(DUE) }]);
  await part(h.late, 8000); assert.deepEqual(await of(h.late), [{ state: "partial", month: LATE, balance_minor: "1050000", due_on: day(OVERDUE) }]);
  await paid(h.late); assert.deepEqual(await of(h.late), [{ state: "paid", month: LATE, balance_minor: "0", due_on: null }]);
  assert.deepEqual((await sql("SELECT pg_get_function_result('app.signer_reminder_bill(uuid,uuid,uuid)'::regprocedure) AS r")).rows[0].r, "TABLE(state text, month text, balance_minor bigint, due_on date)");
});

test("TEN-68-AC1 only a co-signer asks, and only for a bill that a reminder to them named; everything else is the same empty answer", async () => {
  const h = await pair(), stranger = await tenant(), occupant = await tenant(), guarantor = await tenant();
  await join(h.id, occupant, "occupant"); await join(h.id, guarantor, "guarantor");
  const unsaid = await bill(h.id, h.main.contact, "2026-10", 20, { rent: 1000 }), elsewhere = await lease(stranger.contact), theirs = await bill(elsewhere, stranger.contact, NEXT, DUE, { rent: 1000 });
  assert.equal((await asked(h.second, h.id, h.next)).length, 1);
  for (const [name, who, id, invoice] of [["not found", h.second, h.id, randomUUID()], ["no reminder yet", h.second, h.id, unsaid], ["another lease's bill", h.second, h.id, theirs], ["another lease", h.second, elsewhere, theirs],
    ["the main tenant reads the bill itself", h.main, h.id, h.next], ["occupant", occupant, h.id, h.next], ["guarantor", guarantor, h.id, h.next], ["another tenant", stranger, h.id, h.next], ["nobody", null, h.id, h.next]] as const)
    assert.deepEqual(await asked(who, id, invoice), [], name);
  // Another company's address, and a contact that was archived.
  const other = randomUUID(); await sql("INSERT INTO organizations(id,name,country_code,default_currency,environment,timezone) VALUES($1,'Synthetic company','TW','TWD','live','Asia/Taipei')", [other]);
  assert.deepEqual(await asked(h.second, h.id, h.next, other), []);
  await sql("UPDATE contacts SET archived_at=now() WHERE id=$1", [h.second.contact]); assert.deepEqual(await asked(h.second, h.id, h.next), [], "archived");
});

test("TEN-68-AC1 F-20: after a change of the main tenant, a bill of the one who left is answered to nobody else", async () => {
  const h = await pair(), joins = await tenant();
  // The second signer stays, the main tenant leaves, a new one comes: the old bills are private to the one who left.
  await leave(h.id, h.main); await join(h.id, joins, "primary");
  for (const who of [h.second, joins, h.main]) for (const invoice of [h.late, h.next]) assert.deepEqual(await asked(who, h.id, invoice), []);
  as(h.second); assert.equal(line((await page(rentReminderPath(h.id, h.next)!)).html), null);
  // Somebody who only lives there now doesn't sign: the same.
  await join(h.id, h.main, "occupant"); assert.deepEqual(await asked(h.second, h.id, h.next), []);
});

test("TEN-68-AC1 the two signers change places: each is answered only about what is addressed to the other and was named to them", async () => {
  const h = await pair(); for (const who of [h.main, h.second]) await leave(h.id, who); await join(h.id, h.second, "primary"); await join(h.id, h.main, "co_tenant");
  // The bills are still addressed to the first one, who reads them; the new main tenant is no co-signer any more.
  for (const invoice of [h.late, h.next]) { assert.deepEqual(await asked(h.main, h.id, invoice), []); assert.deepEqual(await asked(h.second, h.id, invoice), []); }
  as(h.main); assert.equal(details((await page(rentReminderPath(h.id, h.next)!)).html).open, true);
  // The next bill goes to the new main tenant: the first one, now the co-signer, is answered once they were reminded of it.
  const third = await bill(h.id, h.second.contact, "2027-01", DUE, { rent: 18500 });
  assert.deepEqual(await asked(h.main, h.id, third), []); await remind([third]);
  assert.deepEqual(await asked(h.main, h.id, third), [{ state: "due", month: "2027-01", balance_minor: "1850000", due_on: day(DUE) }]); assert.deepEqual(await asked(h.second, h.id, third), []);
});

test("TEN-68-AC1 a draft is answered to nobody", async () => {
  const h = await pair(); await sql("UPDATE invoices SET status='draft' WHERE id=$1", [h.next]);
  for (const who of [h.second, h.main]) assert.deepEqual(await asked(who, h.id, h.next), []);
});

test("TEN-68-AC1 / MGT-204-AC7a reported in full: the page says so and asks for nothing; a report for a part of it names no month", async () => {
  let h = await pair(); await report(h.id, h.main, 37700); as(h.second);
  assert.deepEqual((await asked(h.second, h.id, h.late)).map(r => r.state), ["reported"]);
  let seen = await page(rentReminderPath(h.id, h.late)!); assert.equal(line(seen.html), null); assert.match(seen.text, /已回報 NT\$37,700/); assert.ok(!seen.html.includes('data-testid="tenant-pay-report"')); assert.doesNotMatch(seen.text, /還差|應繳|逾期/);
  // Two open bills and a waiting report for one of them: no fact says which, so the page reads as without the bill in the link.
  h = await pair(); await report(h.id, h.main, 18500); as(h.second);
  seen = await page(rentReminderPath(h.id, h.late)!); assert.equal(line(seen.html), null); assert.equal(seen.text, (await page(rentReminderPath(h.id)!)).text); assert.match(seen.text, /已回報 NT\$18,500/);
});

test("TEN-68-AC3 a bill issued again is answered once a reminder of the new one went to this person; an ended lease leads to its own page", async () => {
  const h = await pair(); await voided(h.next); as(h.second);
  assert.deepEqual(await asked(h.second, h.id, h.next), []);
  const seen = await page(rentReminderPath(h.id, h.next)!); assert.ok(!seen.text.includes(FAILED)); assert.match(seen.text, /NT\$18,500/);
  const again = await bill(h.id, h.main.contact, NEXT, DUE, { rent: 18000 });
  assert.deepEqual(await asked(h.second, h.id, h.next), [], "no reminder of the new bill yet");
  await remind([again]);
  assert.deepEqual(await asked(h.second, h.id, h.next), [{ state: "due", month: NEXT, balance_minor: "1800000", due_on: day(DUE) }]);
  assert.equal(line((await page(rentReminderPath(h.id, h.next)!)).html), `12 月帳單應繳 NT$18,000 · ${md(DUE)} 前繳。`);
  await sql("UPDATE leases SET status='ended',start_date='2024-01-01',end_date='2025-06-30' WHERE id=$1", [h.id]);
  assert.deepEqual(await asked(h.second, h.id, again), []); assert.equal((await page(rentReminderPath(h.id, again)!)).at, `/t/history/${h.id}?via=n`);
});

// A credit is an open bill of its own with a negative balance.
const credit = (id: string, contact: string, month: string, amount: number) => bill(id, contact, month, 10, { credit: -amount });
test("TEN-68 a credit for the month: its total and what is left are what is owed, never the bill alone", async () => {
  await flags();
  const t = await tenant(), id = await lease(t.contact); await bill(id, t.contact, LATE, OVERDUE, { rent: 18500 }); const next = await bill(id, t.contact, NEXT, DUE, { rent: 18500, utility: 700 }); as(t);
  const december = async () => details((await page(rentReminderPath(id, next)!)).html).lines.filter(l => l.startsWith("2026 年 12 月"));
  await credit(id, t.contact, NEXT, 300);
  assert.deepEqual(await december(), ["2026 年 12 月 · 租金 NT$18,500", "2026 年 12 月 · 電費 NT$700", "2026 年 12 月 · 抵扣 −NT$300", "2026 年 12 月 · 合計 NT$18,900"]);
  await part(next, 8000); assert.equal((await december()).at(-1), "2026 年 12 月 部分已繳・還差 NT$10,900");
  // The rest of the month credited too: no amount is asked for under its name.
  await credit(id, t.contact, NEXT, 10900); const none = await december(); assert.ok(none.length > 0); assert.doesNotMatch(none.join(), /合計|還差/);
});

test("TEN-68 a credit of another month that leaves less than the named bill: no amount is named", async () => {
  await flags();
  const h = await pair(), other = await credit(h.id, h.main.contact, LATE, 20000); assert.ok(other); // 11 月: 1,500 more than its bill.
  as(h.main); assert.doesNotMatch(details((await page(rentReminderPath(h.id, h.next)!)).html).lines.join(), /12 月 · 合計/);
  assert.deepEqual(await asked(h.second, h.id, h.next), []);
});

test("TEN-68 a credit for the month and the second signer: the amount after it, no answer when nothing is left or when it is private to somebody who left", async () => {
  let h = await pair(); const amount = async () => (await asked(h.second, h.id, h.next)).map(r => r.balance_minor);
  await credit(h.id, h.main.contact, NEXT, 300); assert.deepEqual(await amount(), ["1890000"]);
  as(h.second); assert.equal(line((await page(rentReminderPath(h.id, h.next)!)).html), `12 月帳單應繳 NT$18,900 · ${md(DUE)} 前繳。`);
  await credit(h.id, h.main.contact, NEXT, 18900); assert.deepEqual(await amount(), []);
  const seen = await page(rentReminderPath(h.id, h.next)!); assert.equal(line(seen.html), null); assert.match(seen.text, /NT\$18,500/);
  h = await pair(); await credit(h.id, (await tenant()).contact, NEXT, 300); assert.deepEqual(await amount(), []);
});

test("PLT-55 / TEN-68 the two functions: who may run them, a fixed search path, and nothing written", async () => {
  for (const [name, runs] of [["app.signer_reminder_bill(uuid,uuid,uuid)", "authenticated"], ["app.line_rent_bill(uuid,uuid)", "service_role"]] as const) {
    const { rows: [fn] } = await sql("SELECT provolatile,prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [name]);
    assert.deepEqual(fn, { provolatile: "s", prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] }, name);
    for (const who of ["anon", "authenticated", "service_role"]) assert.equal((await sql("SELECT has_function_privilege($1,$2::regprocedure,'EXECUTE') AS ok", [who, name])).rows[0].ok, who === runs, `${name} ${who}`);
    assert.equal((await sql("SELECT count(*)::int AS n FROM pg_proc p,aclexplode(p.proacl) a WHERE p.oid=$1::regprocedure AND a.grantee=0", [name])).rows[0].n, 0, `${name} PUBLIC`);
  }
});
