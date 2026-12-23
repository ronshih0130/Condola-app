import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import type LeasePageType from "../app/m/leases/[id]/page";
import { buildStoredConsent } from "./consent";
import { withClient } from "./db";
import { governCustomRole } from "./b017-custom-role-governance";
import { ORG_ID } from "./ids";
import { tenantsWithoutRentReminder } from "./rent-reminder-left-out";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-216 on the real lease page and a cloned disposable database: under an unpaid bill, one line per reason names the tenants
// who get no reminder. The page and the reminder job read the same database functions. That a named tenant really gets no mail,
// and everybody else does, is in rent-reminder-mail.integration.test.ts; LINE is in b037-line-rent-pushes.integration.test.ts.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sql = (q: string, values: unknown[] = []) => withClient(client => client.query(q, values));
const jar = new Map<string, string>(), saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
type Role = "admin" | "manager" | "accountant" | "maintenance" | "custom";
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
  for (const key of ["admin", "manager", "accountant", "maintenance", "custom"] as const) {
    const role = key === "custom" ? "manager" : key;
    const user = randomUUID(), sessionId = randomUUID(), token = randomUUID(), consent = buildStoredConsent("signup");
    await sql("INSERT INTO auth.users(id,email,email_confirmed_at,role,aud) VALUES($1,$2,now(),'authenticated','authenticated')", [user, `${user}@example.test`]);
    await sql("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [ORG_ID, user, role]);
    await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",
      [sessionId, user, createHash("sha256").update(token).digest("hex")]);
    await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
      [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
    staff[key] = { token, session: { userId: user, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, role, kind: "staff", name: "Staff", email: "",
      environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent } };
  }
});
test.after(async () => {
  mock.restoreAll(); runtime.React = previousReact;
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "BRAND_V2", "CUSTOM_ROLES_ORG_ALLOWLIST"]) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  await clone?.cleanup();
});
test.beforeEach(async () => { await reminders(true); await deliveries(true); await companyMail(true); await rule("rent_due", [-3]); await rule("rent_overdue", [1]); });

const setting = (key: string, on: boolean) => sql("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
  [key, JSON.stringify({ enabled: on, allowed_org_ids: on ? [ORG_ID] : [] })]);
async function reminders(on: boolean) {
  await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true,\"brand_v4\":false,\"handoff_notifications_v3\":true,\"notification_center_v2\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await setting("handoff_notifications_v3", true);
  await setting("notification_center_v2", true);
  await setting("rent_reminder_mail", on);
}
async function deliveries(on: boolean) {
  await sql("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('notification_delivery_v2',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await setting("notification_delivery_v2", on);
}
const rule = (type: "rent_due" | "rent_overdue", days: number[], enabled = true, channel = "email") => sql(`INSERT INTO reminder_rules(org_id,event_type,offsets_days,channels,is_enabled) VALUES($1,$2,$3::smallint[],ARRAY[$4::channel_type],$5)
  ON CONFLICT(org_id,event_type) DO UPDATE SET offsets_days=excluded.offsets_days,channels=excluded.channels,is_enabled=excluded.is_enabled`, [ORG_ID, type, days, channel, enabled]);
const companyMail = (on: boolean) => sql("UPDATE organizations SET settings=settings||jsonb_build_object('email_tenant_rent_overdue',$2::boolean) WHERE id=$1", [ORG_ID, on]);
async function person(name: string) {
  return (await sql("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,$2) RETURNING id::text", [ORG_ID, name])).rows[0].id as string;
}
/** The tenant opens the invitation and signs in, with an Email on the contact or, as with LINE, without. */
async function join(contact: string, email = true) {
  const user = randomUUID();
  await sql("INSERT INTO auth.users(id,email,role,aud,last_sign_in_at) VALUES($1,$2,'authenticated','authenticated',now())", [user, `${user}@example.test`]);
  await sql("UPDATE contacts SET user_id=$2,email=$3 WHERE id=$1", [contact, user, email ? `${user}@example.test` : null]);
  return user;
}
/** The switches only the tenant's own session writes: 「輪到我」 for everything, and the older one for the mail before the due date. */
const turnOff = (contact: string) => sql("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action) VALUES($1,'tenant',$2,false)", [ORG_ID, contact]);
const turnOffBeforeDue = (user: string) => sql("INSERT INTO app.b010_tenant_due_preferences(org_id,user_id,due_enabled) VALUES($1,$2,false)", [ORG_ID, user]);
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
  let out = ""; for await (const chunk of prelude) out += chunk.toString();
  return out.replaceAll("<!-- -->", ""); // React's marks between two pieces of text
}
const lines = (html: string) => [...html.matchAll(/data-testid="bill-no-reminder"[^>]*>([^<]*)</g)].map(m => m[1].trim().replaceAll("&#x27;", "'"));
const zh = (names: string) => `${names}尚未加入租多啦，不會收到繳款提醒 Email。如需提醒，請直接聯絡。`;
const en = (name: string) => `${name} hasn't joined Condola and won't get payment reminders by Email. If a reminder is needed, contact them directly.`;
// Spec-Change: MGT-216-AC5 — the answer also has the months it is about. They have their own test; here it is who is named.
const leftOut = async (id: string, role: Role = "admin") => ({ ...await tenantsWithoutRentReminder(staff[role].session, id), months: [] as string[] });
const names = async (id: string, role: Role = "admin") => (await leftOut(id, role)).notJoined;
const nobody = { notJoined: [], turnedOff: [], noEmail: [], fillHref: null, months: [] };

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
  await companyMail(true); await deliveries(false);
  assert.deepEqual(lines(await page("admin", l.id, "pay")), [], "MGT216_DELIVERIES_OFF");
  await deliveries(true); await rule("rent_due", [-3], false);
  assert.deepEqual(await names(l.id), ["王一"], "one reminder day is enough");
  await rule("rent_overdue", [7]);
  assert.deepEqual(lines(await page("admin", l.id, "pay")), [], "MGT216_NO_REMINDER_DAY");
  await rule("rent_overdue", [1], true, "line"); assert.deepEqual(await leftOut(l.id), nobody, "MGT216_NOT_BY_EMAIL");
  await rule("rent_overdue", [1]); assert.deepEqual(await names(l.id), ["王一"]);
  await sql("UPDATE leases SET moved_out_on=current_date-3 WHERE id=$1", [l.id]);
  assert.deepEqual(await names(l.id), [], "MGT216_MOVED_OUT");
  await sql("UPDATE leases SET moved_out_on=NULL,status='ended',start_date='2024-01-01',end_date='2025-06-30' WHERE id=$1", [l.id]);
  assert.deepEqual(await names(l.id), [], "MGT216_ENDED");
});

test("MGT-216-AC2: joined without an Email is named, with the way to add it for staff who may", async () => {
  const one = await person("王一"), two = await person("陳二"), l = await lease([[one, "primary"], [two, "co_tenant"]]);
  await join(one); await join(two, false);
  const text = "陳二沒有 Email，不會收到繳款提醒。如需提醒，請直接聯絡。";
  assert.deepEqual(lines(await page("admin", l.id, "pay")).map(x => x.trim()), [text], "MGT216_NO_EMAIL");
  assert.equal((await leftOut(l.id)).fillHref, null, "the panel on 租約 isn't there for this company");
  await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"daily_ops_panel\":true,\"tenant_directory_edit\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  for (const key of ["daily_ops_panel", "tenant_directory_edit"]) await setting(key, true);
  for (const role of ["admin", "manager"] as const) assert.match(await page(role, l.id, "pay"), new RegExp(`請直接聯絡。 <a [^>]*href="/m/leases\\?lease=${l.id}"[^>]*>補資料</a>`), `MGT216_FILL ${role}`);
  const accountant = await page("accountant", l.id, "pay");
  assert.deepEqual(lines(accountant).map(x => x.trim()), [text]); assert.doesNotMatch(accountant, />補資料</, "MGT216_FILL accountant");
  assert.match(await page("admin", l.id, "ledger", "en"), new RegExp(`陳二 has no Email address and won(?:'|&#x27;)t get payment reminders\\.[^<]* <a [^>]*href="/m/leases\\?lease=${l.id}"[^>]*>Add details</a>`));
  await sql("UPDATE contacts SET email='second@example.test' WHERE id=$1", [two]);
  assert.deepEqual(await leftOut(l.id), nobody, "MGT216_EMAIL_ADDED");
});

test("MGT-216-AC3: turned off by the tenant; each person stands once: not joined, then turned off, then no Email", async () => {
  const off = await person("王一"), older = await person("陳二"), never = await person("林三"), l = await lease([[off, "primary"], [older, "co_tenant"], [never, "co_tenant"]]);
  await join(off, false); const user = await join(older); await turnOff(off); await turnOff(never);
  await turnOffBeforeDue(user);
  assert.deepEqual(await leftOut(l.id), { ...nobody, notJoined: ["林三"], turnedOff: ["王一"] }, "MGT216_OLDER_SWITCH_ONLY: the reminders still reach 陳二");
  await rule("rent_overdue", [1], false);
  // Spec-Change: TEN-65-AC1 — only 「輪到我」 decides, so the older choice names nobody, with or without an overdue reminder.
  assert.deepEqual((await leftOut(l.id)).turnedOff, ["王一"], "MGT216_OLDER_SWITCH_NO_OVERDUE");
  assert.deepEqual(lines(await page("manager", l.id, "pay")), [zh("林三"), "王一已關閉通知，不會收到繳款提醒。"]);
  await rule("rent_overdue", [1]); await turnOff(older);
  assert.deepEqual((await leftOut(l.id)).turnedOff, ["王一", "陳二"], "MGT216_BOTH_OFF");
  assert.deepEqual(lines(await page("accountant", l.id, "pay")), [zh("林三"), "王一、陳二已關閉通知，不會收到繳款提醒。"], "MGT216_OFF accountant");
});

test("MGT-216-AC4: stmt.view and props.view decide; maintenance, a custom role without them, an owner and the tenants get neither the lines nor the names", async () => {
  const never = await person("未加入甲"), off = await person("關閉乙"), empty = await person("無信箱丙");
  const l = await lease([[off, "primary"], [never, "co_tenant"], [empty, "co_tenant"]]);
  await join(off); await turnOff(off); await join(empty, false);
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await setting("custom_roles", true);
  await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"custom_roles\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  const base = ["dash.view", "tenants.contact", "tickets.update", "messages.send"];
  const roleId = (await governCustomRole(staff.admin.session, { operation: "create", grants: [...base, "props.view"], requestId: randomUUID() })).roleId!;
  const memberId = (await sql("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, staff.custom.session.userId])).rows[0].id;
  /** The custom role with these rights, and a new sign-in, since a change of role may end the old one. */
  const as = async (grants: string[]) => {
    await governCustomRole(staff.admin.session, { operation: "revise", roleId, grants, requestId: randomUUID() });
    await governCustomRole(staff.admin.session, { operation: "assign", roleId, memberId, requestId: randomUUID() });
    const sessionId = randomUUID(), token = randomUUID();
    await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, staff.custom.session.userId, createHash("sha256").update(token).digest("hex")]);
    staff.custom = { ...staff.custom, token, session: { ...staff.custom.session, sessionId } };
  };

  // Whether the names were read at all: what no query returned can't be in any page's data.
  let reads = 0;
  const query = Client.prototype.query as unknown as (...args: unknown[]) => unknown;
  const spy = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    const q = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    if (q.includes("rent_reminder_mail_left_out")) reads++;
    return query.apply(this, args);
  } as never);
  const said = /不會收到繳款提醒|won(?:'|&#x27;)t get payment reminders|bill-no-reminder/;
  try {
    const shown = await page("admin", l.id, "pay");
    assert.ok(reads > 0, "the count works"); assert.equal(lines(shown).length, 3);
    assert.equal(lines(await page("accountant", l.id, "pay")).length, 3, "MGT216_SHOWN accountant");
    // The two rights are enough, without tenants.contact.
    await as(["dash.view", "stmt.view", "props.view"]);
    assert.deepEqual(await leftOut(l.id, "custom"), { notJoined: ["未加入甲"], turnedOff: ["關閉乙"], noEmail: ["無信箱丙"], fillHref: null, months: [] }, "MGT216_BOTH_RIGHTS");
    for (const [who, grants] of [["maintenance", null], ["custom", [...base, "props.view", "props.edit", "leases.edit"]], ["custom", [...base, "stmt.view"]]] as const) {
      if (grants) await as([...grants]);
      reads = 0; assert.deepEqual(await leftOut(l.id, who), nobody, `MGT216_RIGHTS ${who} ${grants}`); assert.equal(reads, 0);
      for (const [tab, locale] of [["pay", "zh-TW"], ["summary", "zh-TW"], ["ledger", "en"]] as const) {
        reads = 0;
        const html = await page(who, l.id, tab, locale).catch(error => `error ${(error as { digest?: string }).digest ?? (error as { key?: string }).key ?? "other"}`);
        assert.equal(reads, 0, `MGT216_NOT_READ ${who} ${tab}`); assert.doesNotMatch(html, said, `MGT216_NOT_SHOWN ${who} ${tab}`);
      }
    }
    // The portals have no page that reads it (rent-reminder-left-out.test.tsx); the staff page and the reader give them nothing.
    const owner = randomUUID(); await sql("INSERT INTO auth.users(id,email,role,aud,last_sign_in_at) VALUES($1,$2,'authenticated','authenticated',now())", [owner, `${owner}@example.test`]);
    await sql("INSERT INTO contacts(org_id,is_owner,display_name,user_id) VALUES($1,true,'屋主丁',$2)", [ORG_ID, owner]);
    const tenant = (await sql("SELECT user_id::text AS id FROM contacts WHERE id=$1", [off])).rows[0].id as string;
    for (const [kind, user] of [["owner", owner], ["tenant", tenant]] as const) {
      reads = 0;
      const sessionId = randomUUID(), token = randomUUID();
      await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, user, createHash("sha256").update(token).digest("hex")]);
      staff.custom.token = token;
      for (const tab of ["pay", "ledger"]) assert.doesNotMatch(await page("custom", l.id, tab).catch(() => "refused"), said, `MGT216_PORTAL ${kind}`);
      assert.deepEqual(await tenantsWithoutRentReminder({ ...staff.admin.session, userId: user, sessionId, kind, role: null }, l.id), nobody);
      assert.equal(reads, 0, `MGT216_PORTAL_NOT_READ ${kind}`);
    }
  } finally {
    spy.mock.restore(); delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
    await setting("custom_roles", false);
  }
});

test("MGT-216-AC5: nobody is named under a bill without rent, also when its month has a paid rent bill", async () => {
  const one = await person("王一"), l = await lease([[one, "primary"]], ["2026-01", "2026-02", "2026-03"]);
  await sql("UPDATE invoice_lines SET charge_type='utility',description='Synthetic electricity' WHERE invoice_id=$1", [l.bills[1]]);
  // 2026-03: the rent is paid, a second bill for electricity isn't.
  await money(l, "manager_entry", "confirmed", l.bills[2]);
  const second = (await sql("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2026-03-20','2026-03-01','open') RETURNING id::text",
    [ORG_ID, l.property, l.id, randomUUID()])).rows[0].id;
  await sql("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'utility','Synthetic electricity',5000,5000)", [ORG_ID, second]);
  const html = await page("admin", l.id, "pay"), rows = html.split(/ id="bill-(?=\d)/).slice(1);
  assert.deepEqual(rows.map(row => [row.slice(0, 7), row.includes('data-testid="bill-no-reminder"')]), [["2026-03", false], ["2026-02", false], ["2026-01", true]], "MGT216_ONLY_RENT");
  assert.ok(rows.every(row => !/data-status="paid"/.test(row)), "each of the three still has something to pay");
  assert.deepEqual((await tenantsWithoutRentReminder(staff.admin.session, l.id)).months, ["2026-01"]);
  assert.equal(lines(await page("admin", l.id, "ledger", "en")).length, 1);
  await money(l, "manager_entry", "confirmed", l.bills[0]);
  assert.deepEqual(lines(await page("admin", l.id, "pay")), [], "MGT216_NO_RENT_LEFT");
  assert.deepEqual(lines(await page("admin", l.id, "ledger", "en")), [], "MGT216_NO_RENT_LEFT in English");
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
  assert.deepEqual(await leftOut(l.id, "maintenance"), nobody);
  assert.deepEqual(await tenantsWithoutRentReminder({ ...staff.admin.session, kind: "tenant", role: null }, l.id), nobody);
  assert.deepEqual(await tenantsWithoutRentReminder({ ...staff.admin.session, kind: "owner", role: null }, l.id), nobody);
  assert.deepEqual(await tenantsWithoutRentReminder({ ...staff.admin.session, orgId: randomUUID() }, l.id), nobody, "another company");
  for (const role of ["anon", "authenticated"]) {
    for (const fn of ["app.rent_reminder_mail_left_out(uuid,uuid)", "app.rent_reminder_mail_days(uuid)", "app.rent_reminder_mail_months(uuid,uuid)", "app.rent_reminder_mail_on(uuid)", "app.rent_reminder_line_reaches(uuid,uuid)"]) {
      assert.equal((await sql("SELECT has_function_privilege($1,$2,'execute') AS ok", [role, fn])).rows[0].ok, false, `${role} ${fn}`);
    }
  }
});
