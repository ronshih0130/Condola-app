import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import type LeasePageType from "../app/m/leases/[id]/page";
import { buildStoredConsent } from "./consent";
import { withClient } from "./db";
import { ORG_ID } from "./ids";
import { tenantsWithoutRentReminder } from "./rent-reminder-left-out";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-216-AC1 on the real lease page and a cloned disposable database: one line under an unpaid bill names the tenants who
// get no reminder mail because they haven't joined. The page and the reminder job read the same database functions.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sql = (q: string, values: unknown[] = []) => withClient(client => client.query(q, values));
const jar = new Map<string, string>(), saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
type Role = "admin" | "manager" | "accountant" | "maintenance";
let LeasePage: typeof LeasePageType;
const staff = {} as Record<Role, { token: string; session: Session }>;

test.before(async () => {
  clone = await cloneTestDatabase();
  runtime.React = React;
  // The page pulls in one stylesheet, which only the build understands.
  createRequire(import.meta.url).extensions[".css"] = () => {};
  LeasePage = (await import("../app/m/leases/[id]/page")).default;
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/leases" }) as never);
  Object.assign(process.env, { DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") });
  await resetAndSeed();
  delete process.env.DEMO_MODE; delete process.env.BRAND_V2;
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    const user = randomUUID(), sessionId = randomUUID(), token = randomUUID(), consent = buildStoredConsent("signup");
    await sql("INSERT INTO auth.users(id,email,email_confirmed_at,role,aud) VALUES($1,$2,now(),'authenticated','authenticated')", [user, `${user}@example.test`]);
    await sql("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [ORG_ID, user, role]);
    await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",
      [sessionId, user, createHash("sha256").update(token).digest("hex")]);
    await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
      [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
    staff[role] = { token, session: { userId: user, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, role, kind: "staff", name: "Staff", email: "",
      environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent } };
  }
});
test.after(async () => {
  mock.restoreAll(); runtime.React = previousReact;
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "BRAND_V2"]) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  await clone?.cleanup();
});
test.beforeEach(async () => { await reminders(true); await companyMail(true); });

const setting = (key: string, on: boolean) => sql("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
  [key, JSON.stringify({ enabled: on, allowed_org_ids: on ? [ORG_ID] : [] })]);
async function reminders(on: boolean) {
  await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true,\"brand_v4\":false,\"handoff_notifications_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await setting("handoff_notifications_v3", true);
  await setting("rent_reminder_mail", on);
}
const companyMail = (on: boolean) => sql("UPDATE organizations SET settings=settings||jsonb_build_object('email_tenant_rent_overdue',$2::boolean) WHERE id=$1", [ORG_ID, on]);
async function person(name: string) {
  return (await sql("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,$2) RETURNING id::text", [ORG_ID, name])).rows[0].id as string;
}
/** The tenant opens the invitation and signs in. */
async function join(contact: string) {
  const user = randomUUID();
  await sql("INSERT INTO auth.users(id,email,role,aud,last_sign_in_at) VALUES($1,$2,'authenticated','authenticated',now())", [user, `${user}@example.test`]);
  await sql("UPDATE contacts SET user_id=$2 WHERE id=$1", [contact, user]);
}
async function lease(people: [string, "primary" | "co_tenant" | "occupant" | "guarantor"][], months = ["2026-03"]) {
  const property = (await sql("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `MGT216 ${randomUUID().slice(0, 8)}`])).rows[0].id as string;
  const unit = (await sql("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Floor','by_room') RETURNING id::text", [ORG_ID, property])).rows[0].id;
  const room = (await sql("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, unit])).rows[0].id;
  const id = (await sql(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2020-01-01','2090-12-31','TWD',100000) RETURNING id::text`, [ORG_ID, property, unit, room])).rows[0].id as string;
  for (const [contact, role] of people) await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, id, contact, role]);
  const bills: string[] = [];
  for (const month of months) {
    const invoice = (await sql("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5,$6,'open') RETURNING id::text",
      [ORG_ID, property, id, randomUUID(), `${month}-05`, `${month}-01`])).rows[0].id as string;
    await sql("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [ORG_ID, invoice]);
    bills.push(invoice);
  }
  return { id, property, bills };
}
type Lease = Awaited<ReturnType<typeof lease>>;
const money = (l: Lease, source: string, status: string, bill?: string) => withClient(async client => {
  const payment = (await client.query(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source,status,confirmed_by,confirmed_at)
    VALUES($1,$2,$3,'TWD',100000,'2026-03-04','cash',$4,$5::payment_status,$6,CASE WHEN $6::uuid IS NULL THEN NULL ELSE now() END) RETURNING id::text`,
    [ORG_ID, l.property, l.id, source, status, bill ? staff.admin.session.userId : null])).rows[0].id as string;
  if (bill) await client.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,100000)", [ORG_ID, payment, bill]);
  return payment;
});
async function page(role: Role, id: string, tab: string, locale: "zh-TW" | "en" = "zh-TW") {
  jar.clear(); jar.set("condola_session", staff[role].token); jar.set("condola_org", ORG_ID); jar.set("condola_locale", locale);
  const node = await LeasePage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ tab }) });
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
  let out = ""; for await (const chunk of prelude) out += chunk.toString(); return out;
}
const lines = (html: string) => [...html.matchAll(/data-testid="bill-no-reminder"[^>]*>([^<]*)</g)].map(m => m[1].trim().replaceAll("&#x27;", "'"));
const zh = (names: string) => `${names}尚未加入租多啦，不會收到繳款提醒 Email。如需提醒，請直接聯絡。`;
const en = (name: string) => `${name} hasn't joined Condola and won't get payment reminders by Email. If a reminder is needed, contact them directly.`;
const names = (id: string, role: Role = "admin") => tenantsWithoutRentReminder(staff[role].session, id);

test("MGT-216: administrator, manager and accountant read who gets no reminder under each unpaid bill, until they join", async () => {
  const one = await person("王一"), two = await person("陳二"), child = await person("林三"), guarantor = await person("張四");
  const l = await lease([[two, "co_tenant"], [one, "primary"], [child, "occupant"], [guarantor, "guarantor"]], ["2026-02", "2026-03"]);
  await money(l, "manager_entry", "confirmed", l.bills[0]);
  for (const role of ["admin", "manager", "accountant"] as const) {
    const html = await page(role, l.id, "pay");
    assert.deepEqual(lines(html), [zh("王一、陳二")], `MGT216_LINE ${role}: one line, under the unpaid bill only`);
    assert.match(html, /id="bill-2026-03"(?:(?!id="bill-)[\s\S])*data-testid="bill-no-reminder"/, "MGT216_UNDER_THE_BILL");
  }
  await join(one);
  assert.deepEqual(lines(await page("admin", l.id, "pay")), [zh("陳二")], "MGT216_JOINED_LEAVES");
  await join(two);
  assert.deepEqual(lines(await page("admin", l.id, "pay")), [], "MGT216_ALL_JOINED");
});

test("MGT-216: nothing while a payment report waits, and again after staff refuse it", async () => {
  const l = await lease([[await person("王一"), "primary"]]);
  const report = await money(l, "tenant_portal", "submitted");
  assert.deepEqual(lines(await page("admin", l.id, "pay")), [], "MGT216_REPORT_WAITS");
  await sql("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE id=$1", [report]);
  assert.deepEqual(lines(await page("admin", l.id, "pay")), [zh("王一")], "MGT216_REPORT_REFUSED");
});

test("MGT-216: nothing while no tenant of the company would get a reminder", async () => {
  const l = await lease([[await person("王一"), "primary"]]);
  assert.deepEqual(await names(l.id), ["王一"]);
  await reminders(false);
  assert.deepEqual(lines(await page("admin", l.id, "pay")), [], "MGT216_SWITCH_OFF");
  await reminders(true); await companyMail(false);
  assert.deepEqual(await names(l.id), [], "MGT216_COMPANY_MAIL_OFF");
  await companyMail(true);
  await sql("UPDATE leases SET moved_out_on=current_date-3 WHERE id=$1", [l.id]);
  assert.deepEqual(await names(l.id), [], "MGT216_MOVED_OUT");
  await sql("UPDATE leases SET moved_out_on=NULL,status='ended',start_date='2024-01-01',end_date='2025-06-30' WHERE id=$1", [l.id]);
  assert.deepEqual(await names(l.id), [], "MGT216_ENDED");
});

test("MGT-216: an English session reads the adopted English sentence", async () => {
  const one = await person("Ana Example"), two = await person("Ben Example");
  const l = await lease([[one, "primary"], [two, "co_tenant"]]);
  assert.deepEqual(lines(await page("admin", l.id, "ledger", "en")), [en("Ana Example"), en("Ben Example")], "MGT216_EN");
  await money(l, "manager_entry", "confirmed", l.bills[0]);
  assert.deepEqual(lines(await page("admin", l.id, "ledger", "en")), [], "MGT216_EN_PAID");
});

test("MGT-216: nobody else reads the names, and the database function is for the service only", async () => {
  const l = await lease([[await person("王一"), "primary"]]);
  assert.deepEqual(await names(l.id, "maintenance"), []);
  assert.deepEqual(await tenantsWithoutRentReminder({ ...staff.admin.session, kind: "tenant", role: null }, l.id), []);
  assert.deepEqual(await tenantsWithoutRentReminder({ ...staff.admin.session, kind: "owner", role: null }, l.id), []);
  assert.deepEqual(await tenantsWithoutRentReminder({ ...staff.admin.session, orgId: randomUUID() }, l.id), [], "another company");
  for (const role of ["anon", "authenticated"]) {
    assert.equal((await sql("SELECT has_function_privilege($1,'app.rent_reminder_mail_left_out(uuid,uuid)','execute') AS ok", [role])).rows[0].ok, false, role);
  }
});
