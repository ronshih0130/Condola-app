import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
// Namespace imports only: this file loads on main, where the B-079 exports do not exist yet, so the red-on-base proof
// fails on the named `B079-RED-…` assertions below instead of on a missing export (design note r2 §5d).
import * as reader from "./b3-tenant-one";
import * as money from "./b3-money-month";
import { issuePortalInvite } from "./portal-invite";
import { governCustomRole } from "./b017-custom-role-governance";
import { tx } from "./db";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-079 S1 shared tenant reader (MGT-140-AC1, AC2, AC5, AC6; MGT-145-AC1, AC6; design note r2 §3–§5; Ron 2026-11-22
// decision 2) on a cloned disposable database, authenticated RLS, synthetic org. No outbound.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
const v3 = async () => true;
type Role = "admin" | "manager" | "accountant" | "maintenance";
type Overview = { state: string; [key: string]: unknown };
const overview = () => {
  assert.equal(typeof reader.tenantOverview, "function", "B079-RED-OVERVIEW the shared tenant reader exists");
  return reader.tenantOverview;
};
const context = () => {
  assert.equal(typeof reader.tenantContext, "function", "B079-RED-CONTEXT the 訊息 context reader exists");
  return reader.tenantContext;
};
const enabled = (orgId: string) => reader.tenantOverviewEnabledForOrg(orgId, { v3 });

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.CUSTOM_ROLES_ORG_ALLOWLIST = "";
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
});
test.after(async () => {
  await db?.end(); await clone?.cleanup();
  if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
});

const firstOfMonth = (offset: number) => {
  const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset);
  return d.toISOString().slice(0, 10);
};
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function fixture() {
  const org = (await db.query(`INSERT INTO organizations(name,country_code,default_currency,timezone,feature_flags)
    VALUES('B079 synthetic','US','USD','UTC','{"brand_v2":true,"brand_v3":true,"tenant_overview":true}'::jsonb) RETURNING id::text`)).rows[0].id as string;
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('tenant_overview',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb)||jsonb_build_array($1::text))`, [org]);
  const staff = {} as Record<Role, Session>;
  const created = Date.now();
  for (const [n, role] of (["admin", "manager", "accountant", "maintenance"] as const).entries()) {
    const user = randomUUID(), sid = randomUUID();
    await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [user, `${user}@example.test`]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status,created_at) VALUES($1,$2,$3::org_role,'active',to_timestamp($4::double precision/1000))", [org, user, role, created - (10 - n) * 1000]);
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, user, randomUUID()]);
    staff[role] = { userId: user, sessionId: sid, orgId: org, liveOrgId: org, environment: "live", kind: "staff", role, locale: "en", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
  }
  const property = (await db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'B079 property','US','USD','UTC') RETURNING id::text`, [org])).rows[0].id as string;
  const unit = (await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'5F','whole_unit') RETURNING id::text`, [org, property])).rows[0].id as string;
  const lease = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported',$4,$5,'USD',100000) RETURNING id::text`, [org, property, unit, firstOfMonth(-12), firstOfMonth(12)])).rows[0].id as string;
  const tenant = (await db.query(`INSERT INTO contacts(org_id,display_name,is_tenant,phone_e164,email) VALUES($1,'Synthetic Tenant',true,'+19995550123','tenant@example.test') RETURNING id::text`, [org])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, tenant]);
  // Bills: this month partly paid (due later), last month paid, two months ago overdue.
  let n = 0;
  const bill = async (period: string, due: string, amount: number, paid: number) => {
    const invoice = (await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status)
      VALUES($1,$2,$3,$4,'USD',$5,$6,$7,'open') RETURNING id::text`, [org, property, lease, `B079-${++n}`, due, period, addDays(period, 27)])).rows[0].id as string;
    await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Rent',$3::bigint,$3::bigint)`, [org, invoice, amount]);
    if (paid > 0) {
      const payment = (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source,status,confirmed_by,confirmed_at)
        VALUES($1,$2,$3,'USD',$4,$5,'cash','manager_entry','confirmed',$6,now()) RETURNING id::text`, [org, property, lease, paid, period, staff.admin.userId])).rows[0].id;
      await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [org, payment, invoice, paid]);
    }
  };
  await bill(firstOfMonth(0), addDays(firstOfMonth(0), 40), 100000, 40000);
  await bill(firstOfMonth(-1), addDays(firstOfMonth(-1), 4), 100000, 100000);
  await bill(firstOfMonth(-2), addDays(firstOfMonth(-2), 4), 100000, 0);
  // Repairs: one open, one closed (not listed).
  for (const [number, status] of [[1, "open"], [2, "closed"]] as const)
    await db.query(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,unit_id,lease_id,title,status) VALUES($1,$2,$3,$4,$5,$6,$7::ticket_status)`,
      [org, number, property, unit, lease, `Synthetic repair ${number}`, status]);
  const thread = (await db.query("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) RETURNING id::text", [org, lease, property])).rows[0].id as string;
  await db.query("INSERT INTO messages(org_id,thread_id,sender_contact_id,body,created_at) VALUES($1,$2,$3,'Synthetic older message',now()-interval '1 hour')", [org, thread, tenant]);
  await db.query("INSERT INTO messages(org_id,thread_id,sender_contact_id,body) VALUES($1,$2,$3,'Synthetic latest message')", [org, thread, tenant]);
  return { org, staff, property, unit, lease, tenant, thread, bill };
}
async function ready(s: Session, id: string, deps: Record<string, unknown> = {}) {
  const result = await overview()(s, id, { enabled, ...deps }) as Overview;
  assert.equal(result.state, "ready", "B079-RED-OVERVIEW ready");
  return result as Overview & { name: string; contact?: Record<string, unknown>;
    lease?: { state: string; leases?: { id: string; status: string; rentMinor: string; currency: string }[] };
    payments?: { state: string; currentMonth?: string; months?: { leaseId: string; month: string; status: string; remainingMinor: string }[] };
    repairs?: { state: string; open?: { title: string; status: string }[] }; messages?: { state: string; latest?: { preview: string; fromTenant: boolean } | null } };
}
const sections = (o: Overview) => Object.keys(o).filter(k => !["state", "id", "name"].includes(k)).sort();

test("admin and manager: every section, the contact card, current lease, six months, open repairs, latest message", async () => {
  const f = await fixture();
  for (const role of ["admin", "manager"] as const) {
    const o = await ready(f.staff[role], f.tenant);
    assert.deepEqual(sections(o), ["contact", "lease", "messages", "payments", "repairs"], `B079-RED-OVERVIEW ${role} sections`);
    assert.deepEqual(o.contact, { phone: "+19995550123", email: "tenant@example.test", lineLinked: false });
    assert.deepEqual(o.lease!.leases!.map(l => [l.id, l.status, l.rentMinor, l.currency]), [[f.lease, "active", "100000", "USD"]]);
    assert.deepEqual(o.payments!.months!.map(m => [m.month, m.status, m.remainingMinor]), [
      [firstOfMonth(0).slice(0, 7), "partial", "60000"], [firstOfMonth(-1).slice(0, 7), "paid", "0"], [firstOfMonth(-2).slice(0, 7), "overdue", "100000"]]);
    assert.equal(o.payments!.currentMonth, firstOfMonth(0).slice(0, 7));
    assert.deepEqual(o.repairs!.open!.map(r => [r.title, r.status]), [["Synthetic repair 1", "open"]]);
    assert.equal(o.messages!.latest!.preview, "Synthetic latest message");
    assert.equal(o.messages!.latest!.fromTenant, true);
  }
});

test("MGT-140-AC6 / money-month parity: each month line has the money month page's status and remaining amount", async () => {
  const f = await fixture();
  const o = await ready(f.staff.accountant, f.tenant);
  for (const line of o.payments!.months!) {
    const page = await money.moneyMonthBills(f.staff.accountant, { month: line.month }, { v3, leaseEnd: async () => false } as never);
    if (page.state !== "ready") assert.fail(page.state);
    const row = page.rows.find(r => r.leaseId === line.leaseId);
    assert.ok(row, `money month row for ${line.month}`);
    assert.deepEqual([line.status, line.remainingMinor], [row!.status, row!.remainingMinor], `B079-RED-PARITY ${line.month}`);
  }
});

test("MGT-140-AC1: a later month that already has a bill is listed, paid or not; the list still starts five months back", async () => {
  const f = await fixture(), month = (n: number) => firstOfMonth(n).slice(0, 7);
  // The first bill of a new lease can be next month's, and it can be paid today.
  await f.bill(firstOfMonth(1), addDays(firstOfMonth(1), 4), 100000, 100000);
  await f.bill(firstOfMonth(2), addDays(firstOfMonth(2), 4), 100000, 0);
  await f.bill(firstOfMonth(-5), addDays(firstOfMonth(-5), 4), 100000, 100000);
  await f.bill(firstOfMonth(-6), addDays(firstOfMonth(-6), 4), 100000, 100000);
  const listed = [[month(2), "future", "100000"], [month(1), "paid", "0"], [month(0), "partial", "60000"], [month(-1), "paid", "0"],
    [month(-2), "overdue", "100000"], [month(-5), "paid", "0"]];
  for (const on of [false, true]) {
    const leaseEnd = async () => on, o = await ready(f.staff.accountant, f.tenant, { leaseEnd });
    assert.deepEqual(o.payments!.months!.map(m => [m.month, m.status, m.remainingMinor]), listed, `lease_end_invoices ${on}`);
    assert.equal(o.payments!.currentMonth, month(0), "the current month stays the calendar's");
    const strip = await context()(f.staff.manager, f.lease, { enabled, leaseEnd }) as Overview & { rent?: { month: { month: string } | null } };
    assert.equal(strip.rent!.month!.month, month(0), "the rent chip is still this month's");
  }
  // A later month whose only bill was stopped, as the month page shows it.
  await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,total_minor,voided_at,void_reason)
    VALUES($1,$2,$3,'B079-later-void','USD',$4,$5,$6,'void',100000,now(),'Synthetic void')`, [f.org, f.property, f.lease, addDays(firstOfMonth(3), 4), firstOfMonth(3), addDays(firstOfMonth(3), 27)]);
  const stopped = await ready(f.staff.accountant, f.tenant, { leaseEnd: async () => true });
  assert.deepEqual(stopped.payments!.months!.map(m => [m.month, m.status, m.remainingMinor]), [[month(3), "stopped", "0"], ...listed]);
});

test("accountant (decision 2; PR-063 QL = a): 租約 and 繳款, read-only; no contact details, no repairs, no messages", async () => {
  const f = await fixture();
  const o = await ready(f.staff.accountant, f.tenant);
  assert.deepEqual(sections(o), ["lease", "payments"], "B079-RED-ACC sections");
  assert.equal(o.name, "Synthetic Tenant");
  assert.deepEqual(o.lease!.leases!.map(l => l.id), [f.lease]);
  const json = JSON.stringify(o);
  for (const s of ["+19995550123", "tenant@example.test", "lineLinked", "Synthetic repair", "Synthetic latest message"]) assert.ok(!json.includes(s), s);
  assert.deepEqual(await context()(f.staff.accountant, f.lease, { enabled }), { state: "forbidden" }, "B079-RED-ACC no 訊息 context");
});

test("denials: maintenance (no tenant page unless granted), tenant, owner, another company, revoked session, sandbox-needed", async () => {
  const f = await fixture(), other = await fixture();
  const read = overview(), strip = context();
  assert.deepEqual(await read(f.staff.maintenance, f.tenant, { enabled }), { state: "forbidden" }, "B079-RED-DENY maintenance");
  assert.deepEqual(await strip(f.staff.maintenance, f.lease, { enabled }), { state: "forbidden" });
  for (const kind of ["tenant", "owner"] as const) {
    assert.deepEqual(await read({ ...f.staff.admin, kind, role: null }, f.tenant, { enabled }), { state: "forbidden" }, kind);
    assert.deepEqual(await strip({ ...f.staff.admin, kind, role: null }, f.lease, { enabled }), { state: "forbidden" }, kind);
  }
  // Another company's admin reading this tenant or lease through their own org: not found there.
  assert.deepEqual(await read(other.staff.admin, f.tenant, { enabled }), { state: "not_found" });
  assert.deepEqual(await strip(other.staff.admin, f.lease, { enabled }), { state: "not_found" });
  // Their session pointed at this org: admission refuses.
  assert.deepEqual(await read({ ...other.staff.admin, orgId: f.org, liveOrgId: f.org }, f.tenant, { enabled }), { state: "forbidden" });
  const revoked = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at,revoked_at) VALUES($1,$2,$3,now()+interval '1 hour',now())", [revoked, f.staff.admin.userId, randomUUID()]);
  assert.deepEqual(await read({ ...f.staff.admin, sessionId: revoked }, f.tenant, { enabled }), { state: "forbidden" });
  assert.deepEqual(await read({ ...f.staff.admin, needsSandbox: true }, f.tenant, { enabled }), { state: "forbidden" });
  assert.deepEqual(await read(f.staff.admin, "not-a-uuid", { enabled }), { state: "not_found" });
  assert.deepEqual(await read(f.staff.admin, randomUUID(), { enabled }), { state: "not_found" });
});

test("trial pause (B-056), custom roles OFF: a paused manager is refused by both readers; the kept admin still reads", async () => {
  const f = await fixture();
  const read = overview(), strip = context();
  const kept = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [f.org, f.staff.admin.userId])).rows[0].id;
  const before = (await db.query("SELECT value FROM platform_settings WHERE key='pricing_trial'")).rows[0]?.value;
  await db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='pricing_trial'`, [f.org]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"pricing_trial":true}'::jsonb WHERE id=$1`, [f.org]);
  await db.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at,kept_member_id)
    VALUES($1,'standard','settings',now()-interval '20 days',clock_timestamp()-interval '1 hour',$2)`, [f.org, kept]);
  try {
    assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) p", [f.org, f.staff.manager.userId])).rows[0].p, true, "fixture pauses the manager");
    assert.deepEqual(await read(f.staff.manager, f.tenant, { enabled }), { state: "forbidden" });
    assert.deepEqual(await strip(f.staff.manager, f.lease, { enabled }), { state: "forbidden" });
    assert.deepEqual(await read(f.staff.accountant, f.tenant, { enabled }), { state: "forbidden" });
    assert.equal((await read(f.staff.admin, f.tenant, { enabled })).state, "ready");
  } finally {
    await db.query("UPDATE platform_settings SET value=$1 WHERE key='pricing_trial'", [before ?? { enabled: false, allowed_org_ids: [] }]);
    await db.query("DELETE FROM app.b056_org_trials WHERE org_id=$1", [f.org]);
  }
});

test("custom roles ON: each section follows its key; the server returns nothing the role cannot read", async () => {
  const f = await fixture();
  await db.query("UPDATE org_members SET is_billing_owner=true WHERE org_id=$1 AND user_id=$2", [f.org, f.staff.admin.userId]);
  const previous = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  try {
    process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([f.org]);
    await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [f.org]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}'::jsonb WHERE id=$1`, [f.org]);
    const memberId = (await db.query("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [f.org, f.staff.manager.userId])).rows[0].id;
    const all = ["dash.view", "props.view", "props.edit", "leases.edit", "tenants.contact", "pay.record", "stmt.view", "exp.add", "tickets.update", "messages.send", "reports.export"];
    const roleId = (await governCustomRole(f.staff.admin, { operation: "create", grants: all, requestId: randomUUID() })).roleId!;
    const as = async (grants: string[]) => {
      await governCustomRole(f.staff.admin, { operation: "revise", roleId, grants, requestId: randomUUID() });
      await governCustomRole(f.staff.admin, { operation: "assign", roleId, memberId, requestId: randomUUID() });
      const sessionId = randomUUID();
      await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [sessionId, f.staff.manager.userId, randomUUID()]);
      return { ...f.staff.manager, sessionId };
    };
    const without = (key: string) => all.filter(k => k !== key);
    assert.deepEqual(sections(await ready(await as(without("tenants.contact")), f.tenant)), ["lease", "messages", "payments", "repairs"], "B079-RED-CUSTOM no tenants.contact");
    assert.deepEqual(sections(await ready(await as(without("tickets.update")), f.tenant)), ["contact", "lease", "messages", "payments"], "B079-RED-CUSTOM no tickets.update");
    const noStmt = await as(without("stmt.view"));
    assert.deepEqual(sections(await ready(noStmt, f.tenant)), ["contact", "lease", "messages", "repairs"], "B079-RED-CUSTOM no stmt.view");
    const strip = await context()(noStmt, f.lease, { enabled }) as Overview;
    assert.deepEqual(Object.keys(strip).sort(), ["leaseId", "repairs", "state"], "no rent part without stmt.view");
    // MGT-174: a custom manager without leases.edit retains admitted read sections.
    const noLeaseEdit=await as(without("leases.edit"));
    const page174=await overview()(noLeaseEdit,f.tenant,{enabled,page174:true});
    assert.equal(page174.state,"ready");
    if(page174.state!=="ready") assert.fail();
    assert.equal(page174.lease?.state,"ready");
    assert.equal(page174.invite,undefined);
    assert.equal(page174.urgency,undefined);
    await assert.rejects(()=>issuePortalInvite(noLeaseEdit,{kind:"tenant",contactId:f.tenant,pageId:f.lease,leaseId:f.lease,tenantPage:true},"https://example.invalid"),
      e=>e instanceof Error && "key" in e && e.key==="errors.forbidden");
    const noMsg = await as(without("messages.send"));
    assert.deepEqual(sections(await ready(noMsg, f.tenant)), ["contact", "lease", "payments", "repairs"], "B079-RED-CUSTOM no messages.send");
    assert.deepEqual(await context()(noMsg, f.lease, { enabled }), { state: "forbidden" });
    assert.deepEqual(await overview()(await as(without("props.view")), f.tenant, { enabled }), { state: "forbidden" }, "B079-RED-CUSTOM no props.view");
  } finally {
    if (previous === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = previous;
  }
});

test("MGT-145 context strip: the rent chip and repair count equal the overview's values for that lease", async () => {
  const f = await fixture();
  const o = await ready(f.staff.manager, f.tenant);
  const strip = await context()(f.staff.manager, f.lease, { enabled }) as Overview & { rent?: { state: string; month: { status: string; remainingMinor: string } | null }; repairs?: { state: string; open: number } };
  assert.equal(strip.state, "ready", "B079-RED-CONTEXT ready");
  const current = o.payments!.months!.find(m => m.month === o.payments!.currentMonth)!;
  assert.deepEqual([strip.rent!.month!.status, strip.rent!.month!.remainingMinor], [current.status, current.remainingMinor]);
  assert.equal(strip.repairs!.open, (o.repairs as unknown as { total: number }).total);
  // Paid this month: no rent chip.
  await db.query(`UPDATE payments SET amount_minor=100000 WHERE id IN (SELECT payment_id FROM payment_allocations pa JOIN invoices i ON i.id=pa.invoice_id WHERE i.lease_id=$1 AND i.period_start=$2)`, [f.lease, firstOfMonth(0)]);
  await db.query("UPDATE payment_allocations SET amount_minor=100000 WHERE invoice_id IN (SELECT id FROM invoices WHERE lease_id=$1 AND period_start=$2)", [f.lease, firstOfMonth(0)]);
  const paid = await context()(f.staff.manager, f.lease, { enabled }) as Overview & { rent?: { month: unknown } };
  assert.equal(paid.rent!.month, null);
});

test("MGT-140-AC5: one failing section reads unavailable; the rest of the page still reads", async () => {
  const f = await fixture();
  const failing: typeof tx = (user, fn, scope, options) => tx(user, client => fn(new Proxy(client, {
    get(target, prop) {
      if (prop === "query") return (sql: unknown, ...rest: unknown[]) =>
        typeof sql === "string" && sql.includes("FROM maintenance_tickets t WHERE") ? Promise.reject(new Error("synthetic repairs failure"))
          : (target.query as (...a: unknown[]) => unknown)(sql, ...rest);
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  })), scope, options);
  const o = await ready(f.staff.admin, f.tenant, { transaction: failing });
  assert.deepEqual(o.repairs, { state: "unavailable" }, "B079-RED-ISOLATE repairs alone fails");
  for (const key of ["lease", "payments", "messages"] as const) assert.equal((o[key] as { state: string }).state, "ready", key);
});

test("flags: tenant_overview OFF (platform or org) or brand_v3 OFF answers off before any read", async () => {
  const f = await fixture();
  assert.equal(await reader.tenantOverviewFlagOn?.(f.org), true, "B079-RED-FLAG predicate");
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"tenant_overview\":false}'::jsonb WHERE id=$1", [f.org]);
  assert.equal(await reader.tenantOverviewFlagOn(f.org), false);
  const never = (async () => { throw new Error("no transaction expected"); }) as never;
  assert.deepEqual(await overview()(f.staff.admin, f.tenant, { enabled, transaction: never }), { state: "off" });
  assert.deepEqual(await context()(f.staff.admin, f.lease, { enabled, transaction: never }), { state: "off" });
  assert.equal(await reader.tenantOverviewEnabledForOrg(f.org, { v3: async () => false, item: async () => true }), false);
  assert.equal(await reader.tenantOverviewEnabledForOrg(f.org, { v3, item: async () => { throw new Error("lookup"); } }), false);
});

// Codex code r1 BLOCKING: the overview and the 訊息 chip use the money month page's EFFECTIVE population. With B-124
// (lease_end_invoices) ON, an ended lease's collectible months, and its stopped-only months, are listed exactly as the
// month page lists them; every month page row of the tenant's lease in the six months is in the overview, and back.
test("B-124 ON: completeness and parity with the money month page for an ended lease, both directions", async () => {
  const f = await fixture();
  const leaseEnd = async () => true;
  await db.query("UPDATE leases SET status='ended',end_date=$2 WHERE id=$1", [f.lease, addDays(firstOfMonth(0), 2)]);
  // A stopped-only month three months ago: a voided bill and nothing else (inserted void; the stop writer is B-124's).
  await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,total_minor,voided_at,void_reason)
    VALUES($1,$2,$3,'B079-void','USD',$4,$5,$6,'void',100000,now(),'Synthetic void')`, [f.org, f.property, f.lease, addDays(firstOfMonth(-3), 4), firstOfMonth(-3), addDays(firstOfMonth(-3), 27)]);
  const o = await ready(f.staff.accountant, f.tenant, { leaseEnd });
  const months = o.payments!.months!;
  const page: { month: string; status: string; remainingMinor: string }[] = [];
  for (let k = 0; k >= -5; k--) {
    const month = firstOfMonth(k).slice(0, 7);
    const bills = await money.moneyMonthBills(f.staff.accountant, { month }, { v3, leaseEnd } as never);
    if (bills.state !== "ready") assert.fail(bills.state);
    for (const row of bills.rows.filter(r => r.leaseId === f.lease)) page.push({ month: row.month, status: row.status, remainingMinor: row.remainingMinor });
  }
  assert.ok(page.length >= 3, "the month page lists the ended lease's months");
  assert.deepEqual(months.map(m => ({ month: m.month, status: m.status, remainingMinor: m.remainingMinor })), page,
    "B079-RED-PARITY every month page row is in the overview, and nothing else");
  assert.ok(months.some(m => m.month === firstOfMonth(0).slice(0, 7) && m.status !== "paid"), "the ended lease's unpaid current month is listed");
  assert.ok(months.some(m => m.month === firstOfMonth(-3).slice(0, 7) && m.status === "stopped"), "the stopped-only month is listed as stopped");
  // The 訊息 chip for that lease is this month's unpaid line, not null.
  const strip = await context()(f.staff.manager, f.lease, { enabled, leaseEnd }) as Overview & { rent?: { month: { status: string; remainingMinor: string } | null } };
  const current = months.find(m => m.month === firstOfMonth(0).slice(0, 7))!;
  assert.deepEqual([strip.rent!.month!.status, strip.rent!.month!.remainingMinor], [current.status, current.remainingMinor], "B079-RED-PARITY rent chip");
  // B-124 OFF: the base population (active / pending leases only), as the month page shows it with the flag OFF.
  const off = await ready(f.staff.accountant, f.tenant, { leaseEnd: async () => false });
  assert.deepEqual(off.payments!.months, []);
});

test("Codex code r1 SHOULD: 21 open repairs count as 21; the overview lists the newest 20", async () => {
  const f = await fixture();
  for (let n = 3; n <= 22; n++)
    await db.query(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,unit_id,lease_id,title,status) VALUES($1,$2,$3,$4,$5,$6,'open')`,
      [f.org, n, f.property, f.unit, f.lease, `Synthetic repair ${n}`]);
  const o = await ready(f.staff.manager, f.tenant) as Overview & { repairs?: { open: unknown[]; total: number } };
  assert.equal(o.repairs!.open.length, 20);
  assert.equal(o.repairs!.total, 21, "B079-RED-COUNT overview total");
  const strip = await context()(f.staff.manager, f.lease, { enabled }) as Overview & { repairs?: { open: number } };
  assert.equal(strip.repairs!.open, 21, "B079-RED-COUNT context strip count");
});

test("MGT-140 mounted caller projection: authorized loading reach matches real manager/accountant sections; denied and OFF never announce reach", async () => {
  const f = await fixture(), other = await fixture();
  const load = async (s: Session, contactId: string, isOn = enabled) => {
    const announced: reader.OverviewReach[] = [];
    const result = await overview()(s, contactId, { enabled: isOn, onReach: reach => announced.push({ ...reach }) });
    return { result, announced };
  };
  for (const role of ["admin", "manager", "accountant"] as const) {
    const { result, announced } = await load(f.staff[role], f.tenant);
    const staff = role !== "accountant";
    assert.deepEqual(announced, [{ contact: staff, lease: true, payments: true, repairs: staff, messages: staff }]);
    assert.equal(result.state, "ready");
    if (result.state !== "ready") assert.fail();
    assert.equal(result.lease?.state, "ready");
    if (result.lease?.state !== "ready") assert.fail();
    assert.equal(result.lease.leases[0].rentFrequency, "monthly");
    assert.equal(result.contact?.phoneHistory, undefined);
    if (staff) {
      assert.equal(result.messages?.state, "ready");
      if (result.messages?.state !== "ready" || !result.messages.latest) assert.fail();
      // The fixture org uses UTC; the projected display timestamp must derive from the actual message instant.
      const latest = result.messages.latest;
      assert.equal(latest.localDate, latest.at.slice(0, 10));
      assert.equal(latest.localTime, latest.at.slice(11, 16));
    }
  }
  // Reuse the existing phone-history admission: both existing directory flags plus contact reach.
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"tenant_directory_edit\":true}'::jsonb WHERE id=$1", [f.org]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('tenant_directory_edit',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))`, [f.org]);
  const manager = await load(f.staff.manager, f.tenant);
  if (manager.result.state !== "ready") assert.fail();
  assert.equal(manager.result.contact?.phoneHistory, true);
  const accountant = await load(f.staff.accountant, f.tenant);
  if (accountant.result.state !== "ready") assert.fail();
  assert.equal(accountant.result.contact, undefined);
  for (const [s, contactId, flag, expected] of [
    [f.staff.maintenance, f.tenant, enabled, "forbidden"], [other.staff.admin, f.tenant, enabled, "not_found"],
    [{ ...f.staff.admin, kind: "tenant", role: null } as Session, f.tenant, enabled, "forbidden"],
    [{ ...f.staff.admin, role: null } as Session, f.tenant, enabled, "forbidden"],
    [f.staff.admin, f.tenant, async () => false, "off"],
  ] as const) {
    const { result, announced } = await load(s, contactId, flag);
    assert.equal(result.state, expected);
    assert.deepEqual(announced, []);
  }
});

// MGT-174: the page-only projection preserves former lease history and carries a real move-out date.
test("MGT-174 former tenant read retains historical lease",async()=>{
  const f=await fixture();
  await db.query("UPDATE leases SET status='ended',end_date=$2 WHERE id=$1",[f.lease,firstOfMonth(0)]);
  const o=await overview()(f.staff.accountant,f.tenant,{enabled,page174:true});
  assert.equal(o.state,"ready");
  if(o.state!=="ready" || o.lease?.state!=="ready") assert.fail("lease read");
  assert.equal(o.lease.leases[0]?.movedOutDate,firstOfMonth(0));
  assert.equal(o.lease.leases[0]?.status,"ended");
  assert.equal(o.invite,undefined);
});

test("MGT-174 B7: legacy shape, ended exclusion, manager and page-only admission",async()=>{
  const f=await fixture(),other=await fixture();
  const manager={...f.staff.manager,locale:"zh-TW" as const};
  const active=await overview()(manager,f.tenant,{enabled});
  assert.equal(active.state,"ready");
  if(active.state!=="ready" || active.lease?.state!=="ready") assert.fail();
  assert.deepEqual(active.lease.leases,[{id:f.lease,place:"B079 property 5F",status:"active",
    startDate:firstOfMonth(-12),endDate:firstOfMonth(12),rentMinor:"100000",currency:"USD",rentFrequency:"monthly"}]);
  const projected=await overview()(manager,f.tenant,{enabled,page174:true});
  assert.equal(projected.state,"ready");
  if(projected.state!=="ready" || projected.lease?.state!=="ready") assert.fail();
  assert.equal(projected.lease.leases[0].roomLabel,"5F");
  assert.equal(projected.lease.leases[0].status,"active");
  await db.query("UPDATE leases SET status='pending_signature' WHERE id=$1",[f.lease]);
  const pending=await overview()(manager,f.tenant,{enabled,page174:true});
  assert.equal(pending.state,"ready");
  if(pending.state!=="ready" || pending.lease?.state!=="ready") assert.fail();
  assert.equal(pending.lease.leases[0].status,"pending_signature");
  await db.query("UPDATE leases SET status='ended',end_date=$2 WHERE id=$1",[f.lease,firstOfMonth(0)]);
  const old=await overview()(manager,f.tenant,{enabled});
  assert.equal(old.state,"ready");
  if(old.state!=="ready") assert.fail();
  assert.deepEqual(Object.keys(old).sort(),["contact","id","lease","messages","name","payments","repairs","state"]);
  assert.deepEqual(old.lease,{state:"ready",leases:[]});
  const former=await overview()(manager,f.tenant,{enabled,page174:true});
  assert.equal(former.state,"ready");
  if(former.state!=="ready" || former.lease?.state!=="ready") assert.fail();
  assert.deepEqual(former.lease.leases.map(l=>[l.id,l.status,l.movedOutDate]),[[f.lease,"ended",firstOfMonth(0)]]);
  assert.equal(former.invite,undefined);assert.equal(former.urgency,undefined);
  const acc=await overview()(f.staff.accountant,f.tenant,{enabled,page174:true});
  assert.equal(acc.state,"ready");
  if(acc.state!=="ready") assert.fail();
  assert.deepEqual(Object.keys(acc).sort(),["id","lease","name","payments","state"]);
  for(const [s,flag,expected] of [[manager,async()=>false,"off"],[f.staff.maintenance,enabled,"forbidden"],
    [{...manager,kind:"owner" as const,role:null},enabled,"forbidden"],[other.staff.admin,enabled,"not_found"]] as const) {
    assert.deepEqual(await overview()(s,f.tenant,{enabled:flag,page174:true}),{state:expected});
  }
});
