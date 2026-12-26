import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import TenantHistoryPage from "../app/t/history/[leaseId]/page";
import TenantHistoryListPage from "../app/t/history/page";
import TenantHomePage from "../app/t/page";
import TenantPayPage from "../app/t/pay/page";
import { buildStoredConsent } from "./consent";
import { withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// Brand 4.0, leases that have ended (hub wave6 te-past-*): the person who moved out reads nothing of the lease that follows in the same
// room, on each of the pages: no name, date, amount, message or address. The real pages on a cloned disposable database. Synthetic data only.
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

async function flags(v4: boolean) {
  const org = { brand_v2: true, brand_v3: true, brand_v4: v4, tenant_payment_history: true, tenant_report_edit: true, payee_details: false, mgt176_payee_s1: false, tenant_payment_screenshots: true };
  await sql("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(org)]);
  for (const key of ["tenant_payment_history", "tenant_report_edit", "tenant_payment_screenshots"]) {
    await sql("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  }
}
type Tenant = { user: string; contact: string; token: string };
async function tenant(name: string): Promise<Tenant> {
  const user = randomUUID(), token = randomUUID(), consent = buildStoredConsent("portal");
  await sql("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
  await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [randomUUID(), user, sha(token)]);
  await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = (await sql("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,$3) RETURNING id::text", [ORG_ID, user, name])).rows[0].id as string;
  return { user, contact, token };
}
type Room = { property: string; unit: string; room: string };
async function room(): Promise<Room> {
  const property = (await sql("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'合成物件信義','TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID])).rows[0].id as string;
  const unit = (await sql("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'5F','by_room') RETURNING id::text", [ORG_ID, property])).rows[0].id as string;
  return { property, unit, room: (await sql("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, unit])).rows[0].id as string };
}
async function lease(at: Room, who: Tenant, from: string, to: string, rent: number, due: string) {
  const id = (await sql(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported',$5,$6,'TWD',$7) RETURNING id::text`, [ORG_ID, at.property, at.unit, at.room, from, to, rent])).rows[0].id as string;
  await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, who.contact]);
  const invoice = (await sql("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5,$6,'open') RETURNING id::text",
    [ORG_ID, at.property, id, randomUUID(), due, `${due.slice(0, 7)}-01`])).rows[0].id;
  await sql("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3::bigint,$3::bigint)", [ORG_ID, invoice, rent]);
  return id;
}
const reported = (id: string, who: Tenant, amount: number, on: string) => sql(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
  SELECT org_id,property_id,id,$3,'TWD',$2,$5,'bank_transfer','98765','submitted','tenant_portal',$4 FROM leases WHERE id=$1`, [id, amount, who.contact, who.user, on]);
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
const list = () => outcome(() => TenantHistoryListPage({ searchParams: Promise.resolve({}) }));
const past = (id: string, query: Record<string, string> = {}) => outcome(() => TenantHistoryPage({ params: Promise.resolve({ leaseId: id }), searchParams: Promise.resolve(query) }));

const NEXT = "下一位租客乙", MESSAGE = "合成訊息，只給下一位租客";
for (const v4 of [true, false]) test(`moved out: nothing of the lease that follows in the same room, on any page (${v4 ? "4.0" : "3.0"})`, async () => {
  await flags(v4);
  const former = await tenant("前一位租客甲"), roommate = await tenant("前一位同住人"), next = await tenant(NEXT), at = await room();
  const old = await lease(at, former, "2024-01-01", "2025-06-30", 123_400, "2025-03-05");
  await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'occupant')", [ORG_ID, old, roommate.contact]);
  await reported(old, roommate, 5_600, "2025-03-02");
  await sql("UPDATE leases SET status='ended' WHERE id=$1", [old]);
  const now = await lease(at, next, "2025-07-15", "2031-08-16", 777_700, "2025-10-09");
  await reported(now, next, 444_400, "2025-10-08");
  await sql("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) ON CONFLICT DO NOTHING", [ORG_ID, now, at.property]);
  await sql("INSERT INTO messages(org_id,thread_id,sender_contact_id,body) SELECT $1,id,$3,$4 FROM message_threads WHERE lease_id=$2", [ORG_ID, now, next.contact, MESSAGE]);
  const marks = [NEXT, MESSAGE, now, next.contact, next.user, "7,777", "4,444", "3,333", "98765", "2025/7/15", "2025-07-15", "7/15", "2031-08", "2031/8", "10/9", "10/8", "10 月"];
  const silent = (html: string, page: string) => { for (const mark of marks) assert.ok(!html.includes(mark), `${page}: ${mark}`); };
  // The marks are real: the next tenant reads them.
  as(next); const theirs = await pay(); for (const mark of ["3,333", "10 月"]) assert.ok(theirs.includes(mark), `the next tenant's own page: ${mark}`);

  as(former);
  const pages = async (owes: boolean) => {
    const start = await home(), money = await pay(), all = await pay({ ended: "1" }), leases = await list(), own = await past(old), form = await past(old, { report: "1" }), foreign = await past(now);
    for (const [page, html] of Object.entries({ start, money, all, leases, own, form, foreign })) silent(page === "foreign" ? html.replaceAll(now, "") : html, page);
    if (owes) { assert.match(start, /NT\$56(?!\d).*1,178/); // 1,234 less the 56 reported
      assert.equal(money, `redirect /t/history/${old}`); assert.match(form, /name="amount"/); }
    assert.ok(leases.includes(old)); assert.ok(own.includes("合成物件信義")); assert.equal(/1,234/.test(own), true, "their own bill or payment");
    // Another lease's address says the same as one that doesn't exist.
    const nobody = randomUUID(); assert.equal(foreign.replaceAll(now, ""), (await past(nobody)).replaceAll(nobody, "")); assert.ok(!foreign.includes("合成物件信義"));
    for (const html of [leases, own]) assert.equal(/class="b4-/.test(html), v4, "the look under test");
  };
  await pages(true);
  // Lived there without signing: their own report, and no bill of either lease.
  as(roommate); for (const [page, html] of Object.entries({ start: await home(), money: await pay(), leases: await list(), own: await past(old) })) { silent(html, `occupant, ${page}`); assert.doesNotMatch(html, /1,234|1,178/); }
  assert.match(await past(old), /NT\$56(?!\d)/);
  // All paid: the page stays, with the payment.
  await sql("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE lease_id=$1", [old]);
  await sql("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE lease_id=$1", [old]);
  await sql(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by,confirmed_by,confirmed_at)
    SELECT org_id,property_id,id,$2,'TWD',123400,'2025-03-04','bank_transfer','12345','confirmed','tenant_portal',$3,$4,now() FROM leases WHERE id=$1`, [old, former.contact, former.user, USERS.admin]);
  as(former); await pages(false);
});
