import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query, tx, withClient } from "./db";
import { requireOrgScope } from "./org-guard";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";
import { ownerHomeV1EnabledForOrg, ownerHomeV1FlagOn, ownerMoney, ownerSummary, type OwnerMoney } from "./b062-owner-overview";
import { OwnerSummaryRow } from "../components/v3/o/overview/page";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// B-062 O-HOME summary row / O-OVW money cards (OWN-27-AC1…AC3; OWN-26-AC9, AC10) on a cloned disposable database:
// the real read under RLS as the authenticated owner, the session-org pin, the current-owner predicate and the
// ownership-start month. Another owner's or another org's properties and payments never appear; a staff session
// (P-OWN-S) is forbidden. Synthetic data only.
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const flag = async (on: boolean) => {
  await query("UPDATE organizations SET feature_flags = coalesce(feature_flags,'{}'::jsonb) || jsonb_build_object('owner_home_v1', true, 'brand_v2', true, 'brand_v3', true) WHERE id = ANY($1::uuid[])", [[ORG_ID, ORG2_ID]]);
  await query("UPDATE platform_settings SET value = jsonb_build_object('enabled', $1::boolean, 'allowed_org_ids', jsonb_build_array($2::text, $3::text)) WHERE key = 'owner_home_v1'", [on, ORG_ID, ORG2_ID]);
};
let seeded: unknown;
test.before(async () => {
  clone = await cloneTestDatabase();
  // The migration's own seed, before this file turns the flag on for its fixtures.
  seeded = (await query<{ value: unknown }>("SELECT value FROM platform_settings WHERE key='owner_home_v1'")).rows[0]?.value;
  await flag(true);
});
test.after(async () => { await clone?.cleanup(); });
const v3 = async () => true;
const TZ = "Asia/Taipei";

async function person(org: string) {
  const user = randomUUID();
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${randomUUID()}@example.test`]);
  const sessionId = await withClient(c => insertTestAuthSession(c, user));
  const contact = (await query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Synthetic owner') RETURNING id::text", [org, user])).rows[0].id;
  const s: Session = { userId: user, sessionId, orgId: org, liveOrgId: org, kind: "owner", role: null, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "", name: "Synthetic" };
  return { s, contact, user };
}
/** The property-local month `offset` months from now, as YYYY-MM-DD (first day). */
const monthStart = async (offset: number) => (await query<{ d: string }>(
  "SELECT (date_trunc('month', clock_timestamp() AT TIME ZONE $1) + make_interval(months => $2::int))::date::text d", [TZ, offset])).rows[0].d;
const monthKey = async (offset: number) => (await monthStart(offset)).slice(0, 7);
const today = async () => (await query<{ d: string }>("SELECT (clock_timestamp() AT TIME ZONE $1)::date::text d", [TZ])).rows[0].d;
async function own(org: string, property: string, contact: string, from = "2000-01-01", to: string | null = null) {
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,$4::date,$5::date)", [org, property, contact, from, to]);
}
async function property(org: string, label = "B062") {
  const p = (await query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD',$3) RETURNING id::text", [org, `${label} ${randomUUID().slice(0, 6)}`, TZ])).rows[0].id;
  const unit = async (name: string, mode: "whole_unit" | "by_room") => (await query<{ id: string }>("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,$4) RETURNING id::text", [org, p, name, mode])).rows[0].id;
  const whole = await unit("1F", "whole_unit"), split = await unit("2F", "by_room");
  const room = (await query<{ id: string }>("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [org, split])).rows[0].id;
  return { p, whole, split, room };
}
async function lease(org: string, p: string, unit: string, room: string | null, name: string, status: "active" | "ended" = "active") {
  const l = (await query<{ id: string }>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6::lease_status,'imported','2001-01-01',CASE WHEN $6::text='ended' THEN (clock_timestamp() AT TIME ZONE '${TZ}')::date - 10 ELSE '2099-12-31'::date END,'TWD',1850000) RETURNING id::text`,
  [org, p, unit, room ? null : unit, room, status])).rows[0].id;
  const tenant = (await query<{ id: string }>("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,$2) RETURNING id::text", [org, name])).rows[0].id;
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, l, tenant]);
  return l;
}
/** One invoice for the month `offset` from now; due 4 days into that month, or 5 days from today for the current month. */
async function bill(org: string, p: string, l: string, offset: number, total: number, confirmed = 0, status?: "written_off" | "draft") {
  const start = await monthStart(offset);
  const inv = (await query<{ id: string }>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status)
    VALUES($1,$2,$3,$4,'TWD',CASE WHEN $6::int = 0 THEN (clock_timestamp() AT TIME ZONE '${TZ}')::date + 5 ELSE $5::date + 4 END,
      $5::date,($5::date + interval '1 month - 1 day')::date,$7::invoice_status) RETURNING id::text`, [org, p, l, randomUUID(), start, offset, status ?? "open"])).rows[0].id;
  await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3::bigint,$3::bigint)", [org, inv, total]);
  if (confirmed > 0) {
    const pay = (await query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at)
      VALUES($1,$2,$3,'TWD',$4,(clock_timestamp() AT TIME ZONE '${TZ}')::date,'bank_transfer','confirmed','manager_entry',$5,now()) RETURNING id::text`, [org, p, l, confirmed, org === ORG_ID ? USERS.admin : USERS.coastAdmin])).rows[0].id;
    await query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [org, pay, inv, confirmed]);
  }
  return inv;
}
const mine = (money: OwnerMoney, invoices: string[]) => money.overdue.filter(row => invoices.includes(row.invoiceId));

/** Owner A owns property f from three months ago; one past-ownership month, one ended lease, excluded bill kinds. */
async function scenario() {
  const f = await property(ORG_ID), a = await person(ORG_ID);
  await own(ORG_ID, f.p, a.contact, await monthStart(-3));
  const l1 = await lease(ORG_ID, f.p, f.whole, null, "陳怡君");
  const ended = await lease(ORG_ID, f.p, f.split, f.room, "王小明", "ended");
  const ids = {
    current: await bill(ORG_ID, f.p, l1, 0, 1850000, 1000000), // partly paid, not yet due: counted, not overdue
    last: await bill(ORG_ID, f.p, l1, -1, 1850000, 1850000),
    overdue: await bill(ORG_ID, f.p, l1, -2, 1850000), // unpaid, past due
    endedOverdue: await bill(ORG_ID, f.p, ended, -1, 900000, 100000), // 已退租・待收 past due → 逾期未繳
    since: await bill(ORG_ID, f.p, l1, -3, 500000, 500000),
    before: await bill(ORG_ID, f.p, l1, -4, 700000, 700000), // before this owner's ownership began
    beforeOverdue: await bill(ORG_ID, f.p, l1, -5, 800000),
    writtenOff: await bill(ORG_ID, f.p, l1, -2, 300000, 100000, "written_off"), // a confirmed part of a written-off bill is not counted
    draft: await bill(ORG_ID, f.p, l1, -2, 300000, 0, "draft"),
  };
  return { f, a, ids };
}

test("OWN-27-AC1…AC3: confirmed this month, six-month receipts by invoice period and every past-due open bill, from the ownership month only", async () => {
  const { f, a, ids } = await scenario();
  const res = await ownerMoney(a.s, { v3 });
  assert.equal(res.state, "ready", JSON.stringify(res)); if (res.state !== "ready") return;
  const m = res.money;
  assert.equal(m.month, await monthKey(0));
  assert.deepEqual(m.currencies, ["TWD"]);
  assert.deepEqual(m.confirmed, [{ currency: "TWD", minor: "1000000" }]);
  assert.deepEqual(m.receipts, [
    { month: await monthKey(-3), currency: "TWD", minor: "500000" },
    { month: await monthKey(-2), currency: "TWD", minor: "0" },
    { month: await monthKey(-1), currency: "TWD", minor: "1950000" },
    { month: await monthKey(0), currency: "TWD", minor: "1000000" },
  ], "the month before ownership began is absent; written-off and draft bills count nothing");
  assert.deepEqual(m.overdue.map(row => row.invoiceId), [ids.overdue, ids.endedOverdue], "oldest due first; nothing from before the ownership month");
  const [first, second] = m.overdue;
  assert.deepEqual({ ...first, property: undefined }, { invoiceId: ids.overdue, propertyId: f.p, property: undefined, space: "1F", tenant: "陳怡君",
    month: await monthKey(-2), currency: "TWD", outstandingMinor: "1850000", dueDate: first.dueDate });
  assert.deepEqual([second.space, second.tenant, second.outstandingMinor], ["2F A", "王小明", "800000"]);
  assert.ok(first.dueDate < await today());
  assert.deepEqual(ownerSummary(m), { currency: "TWD", confirmedMinor: "1000000", overdue: 2 });
  assert.ok(!JSON.stringify(m).match(/phone|email|0912/));
});

test("MGT-138: with the company's name switch off every overdue row has no tenant name", async () => {
  const { a } = await scenario();
  await query("UPDATE organizations SET settings = coalesce(settings,'{}'::jsonb) || '{\"show_tenant_name\":false}'::jsonb WHERE id = $1", [ORG_ID]);
  try {
    const res = await ownerMoney(a.s, { v3 });
    assert.equal(res.state, "ready"); if (res.state !== "ready") return;
    assert.ok(res.money.overdue.length === 2 && res.money.overdue.every(row => row.tenant === null));
  } finally {
    await query("UPDATE organizations SET settings = settings - 'show_tenant_name' WHERE id = $1", [ORG_ID]);
  }
});

test("OWN-26-AC9 / RLS: another owner's, a former owner's and another org's properties and payments never appear", async () => {
  const { a, ids } = await scenario();
  // Owner B: a different property in the same org, with its own payment and overdue bill.
  const g = await property(ORG_ID), b = await person(ORG_ID);
  await own(ORG_ID, g.p, b.contact);
  const lg = await lease(ORG_ID, g.p, g.whole, null, "林先生");
  const bPaid = await bill(ORG_ID, g.p, lg, 0, 2400000, 2400000), bOverdue = await bill(ORG_ID, g.p, lg, -1, 2400000);
  // A former owner of g (ended today) and the same user as A holding an owner contact in another org.
  const former = await person(ORG_ID); await own(ORG_ID, g.p, former.contact, "2000-01-01", await today());
  const coast = await property(ORG2_ID, "B062 coast");
  const coastContact = (await query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Synthetic owner coast') RETURNING id::text", [ORG2_ID, a.user])).rows[0].id;
  await own(ORG2_ID, coast.p, coastContact);
  const lc = await lease(ORG2_ID, coast.p, coast.whole, null, "海岸租客");
  const cPaid = await bill(ORG2_ID, coast.p, lc, 0, 3000000, 3000000), cOverdue = await bill(ORG2_ID, coast.p, lc, -1, 3000000);

  const ra = await ownerMoney(a.s, { v3 });
  assert.equal(ra.state, "ready"); if (ra.state !== "ready") return;
  assert.deepEqual(ra.money.confirmed, [{ currency: "TWD", minor: "1000000" }], "B's and the other org's payments are not counted");
  assert.deepEqual(ra.money.overdue.map(row => row.invoiceId), [ids.overdue, ids.endedOverdue]);
  assert.deepEqual(mine(ra.money, [bPaid, bOverdue, cPaid, cOverdue]), []);
  assert.ok(!JSON.stringify(ra.money).includes("林先生") && !JSON.stringify(ra.money).includes("海岸租客"));

  const rb = await ownerMoney(b.s, { v3 });
  assert.equal(rb.state, "ready"); if (rb.state !== "ready") return;
  assert.deepEqual(rb.money.confirmed, [{ currency: "TWD", minor: "2400000" }]);
  assert.deepEqual(rb.money.overdue.map(row => row.invoiceId), [bOverdue], "B sees only B's property");

  // A former owner, a future owner and an archived owner contact of g (and nothing else) are not owners of this org
  // at all: the B-092 gateway admission (app.b013_actor, PR-015) refuses them before any money read.
  const future = await person(ORG_ID); await own(ORG_ID, g.p, future.contact, "2099-01-01");
  const archived = await person(ORG_ID); await own(ORG_ID, g.p, archived.contact);
  await query("UPDATE contacts SET archived_at = now() WHERE id = $1", [archived.contact]);
  for (const who of [former, future, archived]) assert.deepEqual(await ownerMoney(who.s, { v3 }), { state: "forbidden" });
  // The same former owner, admitted through a current ownership of another property, still sees nothing of g.
  const h = await property(ORG_ID); await own(ORG_ID, h.p, former.contact);
  const rf = await ownerMoney(former.s, { v3 });
  assert.equal(rf.state, "ready"); if (rf.state !== "ready") return;
  assert.deepEqual(rf.money, { month: await monthKey(0), currencies: ["TWD"], confirmed: [], receipts: [], overdue: [] }, "nothing of g");
  assert.equal(ownerSummary(rf.money), null, "and so no summary row");

  // The same user in the other org sees only that org's property; pointed at ORG_ID with ORG2 data it sees ORG_ID's.
  const rc = await ownerMoney({ ...a.s, orgId: ORG2_ID, liveOrgId: ORG2_ID }, { v3 });
  assert.equal(rc.state, "ready"); if (rc.state !== "ready") return;
  assert.deepEqual(rc.money.overdue.map(row => row.invoiceId), [cOverdue]);
  assert.deepEqual(rc.money.confirmed, [{ currency: "TWD", minor: "3000000" }]);
});

test("OWN-26-AC10: a staff session (P-OWN-S, even one listed as an owner contact) is forbidden; OFF reads nothing", async () => {
  const { f } = await scenario();
  const staffContact = (await query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Self-managing owner') RETURNING id::text", [ORG_ID, USERS.admin])).rows[0].id;
  await own(ORG_ID, f.p, staffContact);
  const sessionId = await withClient(c => insertTestAuthSession(c, USERS.admin));
  for (const role of ["admin", "manager"] as const) {
    const staff: Session = { userId: role === "admin" ? USERS.admin : USERS.manager, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, kind: "staff", role,
      environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "", name: "Synthetic" };
    assert.deepEqual(await ownerMoney(staff, { v3 }), { state: "forbidden" }, role);
  }
  const a = await person(ORG_ID); await own(ORG_ID, f.p, a.contact);
  assert.deepEqual(await ownerMoney(a.s, { v3: async () => false }), { state: "off" });
});

test("RLS floor: as the authenticated owner (the app's own tx), the raw tables expose no other owner's invoices or payments", async () => {
  const { a, f } = await scenario();
  const g = await property(ORG_ID), b = await person(ORG_ID);
  await own(ORG_ID, g.p, b.contact);
  const lg = await lease(ORG_ID, g.p, g.whole, null, "林先生");
  await bill(ORG_ID, g.p, lg, 0, 2400000, 2400000);
  const seen = await tx(a.user, async c => ({
    invoices: (await c.query<{ property_id: string }>("SELECT DISTINCT property_id::text FROM invoices")).rows.map(r => r.property_id),
    payments: (await c.query<{ property_id: string }>("SELECT DISTINCT property_id::text FROM payments")).rows.map(r => r.property_id),
  }), requireOrgScope(a.s), { readOnly: true });
  assert.deepEqual(seen.invoices, [f.p]); assert.deepEqual(seen.payments, [f.p]);
});

test("owner_home_v1 (PENDING-RON PR-008 a): the seeded row is OFF; platform OFF or an org without the override is off", async () => {
  const { a } = await scenario();
  assert.equal(await ownerHomeV1FlagOn(ORG_ID), true);
  await flag(false);
  try {
    assert.equal(await ownerHomeV1FlagOn(ORG_ID), false);
    assert.equal(await ownerHomeV1EnabledForOrg(ORG_ID), false);
    assert.deepEqual(await ownerMoney(a.s, { v3 }), { state: "off" });
  } finally { await flag(true); }
  await query("UPDATE organizations SET feature_flags = feature_flags - 'owner_home_v1' WHERE id = $1", [ORG_ID]);
  try { assert.deepEqual(await ownerMoney(a.s, { v3 }), { state: "off" }); }
  finally { await flag(true); }
  // The migration's own seed: disabled, empty allowlist.
  assert.deepEqual(seeded, { enabled: false, allowed_org_ids: [] });
});

test("首頁 summary row: a revoked or unknown session gets no summary data (the B-092 gateway admission runs first)", async () => {
  const { a } = await scenario();
  const live = await OwnerSummaryRow({ session: a.s });
  assert.ok(live); assert.match(renderToStaticMarkup(live as React.ReactElement), /本月已確認繳款 .*，逾期未繳 2 筆。/);
  const revoked = { ...a.s, sessionId: await withClient(c => insertTestAuthSession(c, a.user)) };
  await query("UPDATE auth_sessions SET revoked_at = now() WHERE id = $1", [revoked.sessionId]);
  assert.deepEqual(await ownerMoney(revoked, { v3 }), { state: "forbidden" });
  assert.equal(await OwnerSummaryRow({ session: revoked }), null);
  assert.deepEqual(await ownerMoney({ ...a.s, sessionId: randomUUID() }, { v3 }), { state: "forbidden" }, "unknown session");
});
