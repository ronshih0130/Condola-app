// 物件 and 單位與房間: the names of each room's tenants are found by the lease's number. Before, a cast from text made PostgreSQL read
// every contact and lease party of the company for every room. A cloned disposable database, synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandProperty, PROPERTY_ROOMS_SQL } from "./b3-property";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { USERS } from "./ids";
import { readMgt175List } from "./mgt175-lists";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ORG = randomUUID(), OTHER = randomUUID(), LISTS = ["properties", "units"] as const;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const flag = async (key: string, on: boolean) => {
  await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORG]);
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG, key, on]);
};

// ---- the list's own statement, seen where it is sent --------------------------------------------------------------------
/** The two places that changed, as they are and as they were: the names, and whether a room has a tenant at all. */
const CHANGED = [
  [`FROM lease_parties lp CROSS JOIN LATERAL (SELECT c.id,c.display_name FROM contacts c WHERE c.org_id=lp.org_id AND c.id=lp.contact_id OFFSET 0) c WHERE lp.org_id=$1 AND lp.lease_id=f."leaseKey" AND`,
    `FROM lease_parties lp JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id WHERE lp.org_id=$1 AND lp.lease_id=f."leaseId"::uuid AND`],
  ["CROSS JOIN LATERAL (SELECT c.is_tenant,c.archived_at FROM contacts c WHERE c.id=lp.contact_id AND c.org_id=lp.org_id OFFSET 0) c", "JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id"],
] as const;
type Sent = { rows: Record<string, unknown>[]; people: number };
let old = false, sent: Sent[] = [];
const wire = Client.prototype as unknown as { query: (...args: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }, send = wire.query;
wire.query = function (this: unknown, ...args) {
  const sql = args[0];
  const list = typeof sql === "string" && sql.startsWith("WITH pins AS"), property = sql === PROPERTY_ROOMS_SQL;
  if (typeof sql !== "string" || (!list && !property)) return send.apply(this, args);
  // Rows of lease_parties and contacts that this statement read, by the database's own count inside the one transaction.
  const count = async () => Number((await send.call(this, "SELECT sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::float8 AS n FROM pg_stat_xact_all_tables WHERE schemaname='public' AND relname IN ('lease_parties','contacts')")).rows[0].n);
  return (async () => {
    let asked = sql;
    // One property's page, and people who may not change leases, ask for no names: only the second place is in their statement.
    if (old) for (const [now, was] of CHANGED) { if ((property || sql.includes("NULL::jsonb AS people")) && now === CHANGED[0][0]) continue; assert.equal(asked.split(now).length, 2, "each place that changed is there once"); asked = asked.replace(now, () => was); }
    const from = await count(), result = await send.call(this, asked, ...args.slice(1));
    sent.push({ rows: result.rows.map(row => { const { leaseKey: _key, ...rest } = row; void _key; return rest; }), people: await count() - from });
    return result;
  })();
};
/** The page of a property, a room or a whole home: brandProperty reads the same rooms with the same statement. */
async function page(as: Session, property: string, before: boolean) {
  old = before; sent = [];
  try { return { data: await brandProperty(as, property), sent }; } finally { old = false; }
}
async function read(as: Session, kind: (typeof LISTS)[number], before = false) {
  old = before; sent = [];
  try { return { list: await readMgt175List(as, kind), sent }; } finally { old = false; }
}

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  for (const id of [ORG, OTHER]) {
    await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','live')", [id]);
    await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active'),($1,$3,'manager','active'),($1,$4,'accountant','active'),($1,$5,'maintenance','active')", [id, USERS.admin, USERS.manager, USERS.accountant, USERS.maintenance]);
  }
  for (const key of ["brand_v2", "brand_v3", "daily_ops_panel", "daily_ops_pay_confirm", "b135b_custodian_settings"]) await flag(key, true);
  await flag("room_invite_v1", false);
});
test.after(async () => { try { await db?.end(); } finally { wire.query = send; await clone?.cleanup(); } });

async function home(rooms: number, org = ORG, name = `Synthetic ${randomUUID().slice(0, 6)}`) {
  const property = (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [org, name]))[0].id;
  const unit = (await q("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','by_room') RETURNING id::text", [org, property]))[0].id;
  const made = await q("INSERT INTO rooms(org_id,unit_id,label) SELECT $1,$2,'R'||lpad(n::text,3,'0') FROM generate_series(1,$3::int) n RETURNING id::text", [org, unit, rooms]);
  return { property, unit, rooms: made.map(row => row.id) };
}
const person = async (name: string, org = ORG, archived = false) => (await q("INSERT INTO contacts(org_id,display_name,is_tenant,archived_at) VALUES($1,$2,true,CASE WHEN $3 THEN now() END) RETURNING id::text", [org, name, archived]))[0].id;
type Kind = { status?: string; from?: number; to?: number; left?: number; people?: [string, string][] };
async function lease(at: { property: string; unit: string }, room: string, { status = "active", from = -100, to = 200, left, people = [] }: Kind) {
  const id = (await q(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,'imported',current_date+$6::int,current_date+$7::int,current_date+$8::int,'TWD',1200000) RETURNING id::text`, [ORG, at.property, at.unit, room, status, from, to, left ?? null]))[0].id;
  for (const [contact, role] of people) await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG, id, contact, role]);
  return id;
}
/** Homes with one tenant in every room, and a company next to it with the same. */
async function plain(rooms: number) {
  for (const org of [ORG, OTHER]) {
    const at = await home(rooms, org);
    await q(`WITH c AS (INSERT INTO contacts(org_id,display_name,is_tenant) SELECT $1,'Synthetic tenant '||n,true FROM generate_series(1,$4::int) n RETURNING id),
      l AS (INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        SELECT $1,$2,$3,r.id,'active','imported',current_date-100,current_date+200,'TWD',1200000 FROM rooms r WHERE r.unit_id=$3 RETURNING id)
      SELECT (SELECT array_agg(id) FROM c) AS contacts,(SELECT array_agg(id) FROM l) AS leases`, [org, at.property, at.unit, rooms]).then(([made]) => {
      const { contacts, leases } = made as unknown as { contacts: string[]; leases: string[] };
      return q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,c,'primary' FROM unnest($2::uuid[],$3::uuid[]) x(l,c)", [org, leases, contacts]);
    });
  }
}
test("管理員 and 經理 read the same rows in the same order as before, with room invitations off and on; 會計 gets no tenant's name and 維修 neither list", async () => {
  const at = await home(12, ORG, "Synthetic cases"), [several, twins, next, left, archived, nobody, ended, future, draft, guarantor, both] = at.rooms; // the twelfth stays vacant
  const first = await person("Synthetic A"), second = await person("Synthetic B"), third = await person("Synthetic C"), twin = await person("Synthetic same"), other = await person("Synthetic same");
  await lease(at, several, { people: [[third, "co_tenant"], [first, "primary"], [second, "co_tenant"]] });
  await lease(at, twins, { people: [[twin, "primary"], [other, "co_tenant"]] });
  await lease(at, next, { to: 9, people: [[first, "primary"]] }); await lease(at, next, { status: "pending_signature", from: 10, to: 300, people: [[second, "primary"]] });
  await lease(at, left, { left: -1, people: [[third, "primary"]] });
  await lease(at, archived, { people: [[await person("Synthetic archived", ORG, true), "primary"]] });
  await lease(at, nobody, {});
  await lease(at, ended, { status: "ended", from: -400, to: -40, left: -40, people: [[first, "primary"]] });
  await lease(at, future, { status: "pending_signature", from: 20, to: 300, people: [[second, "primary"]] });
  await lease(at, draft, { status: "draft", from: 20, to: 300, people: [[third, "primary"]] });
  await lease(at, guarantor, { people: [[first, "guarantor"], [second, "primary"], [third, "occupant"]] });
  await lease(at, both, { status: "ended", from: -400, to: -120, left: -120, people: [[twin, "primary"]] }); await lease(at, both, { people: [[other, "primary"]] });
  await plain(5);
  const staff = { admin: await decisionSession(db, USERS.admin, "staff", "admin", ORG), manager: await decisionSession(db, USERS.manager, "staff", "manager", ORG),
    accountant: await decisionSession(db, USERS.accountant, "staff", "accountant", ORG), maintenance: await decisionSession(db, USERS.maintenance, "staff", "maintenance", ORG) };
  const same = async (as: Session, label: string, names: boolean) => {
    for (const kind of LISTS) {
      const now = await read(as, kind), before = await read(as, kind, true), what = `${label}, ${kind}`;
      assert.deepEqual(now.list, before.list, what); assert.deepEqual(now.sent.map(x => x.rows), before.sent.map(x => x.rows), `${what}: the database's own rows`);
      assert.equal(now.list.state, "ready", what); assert.equal(now.sent.length, 1, what);
      const people = (room: string) => (now.sent[0].rows.find(row => row.id === room)!.people as { name: string; id: string }[] | null)?.map(x => x.name) ?? null;
      assert.equal(now.sent[0].rows.length, 17, what);
      if (!names) { assert.ok(now.sent[0].rows.every(row => row.people === null), what); continue; }
      assert.deepEqual([several, twins, next, left, archived, nobody, ended, future, guarantor, both].map(people), [["Synthetic A", "Synthetic C", "Synthetic B"], ["Synthetic same", "Synthetic same"],
        ["Synthetic A"], ["Synthetic C"], ["Synthetic archived"], null, null, ["Synthetic B"], ["Synthetic B"], ["Synthetic same"]], what);
    }
  };
  const samePage = async (as: Session, label: string) => {
    const now = await page(as, at.property, false), before = await page(as, at.property, true);
    assert.equal(now.data.state, "ready", label); assert.equal(now.sent.length, 1, label); assert.equal(now.sent[0].rows.length, 12, label);
    assert.deepEqual(now.data, before.data, label); assert.deepEqual(now.sent[0].rows, before.sent[0].rows, `${label}: the database's own rows`);
    const known = new Map(now.sent[0].rows.map(row => [row.id, row.tenantReady]));
    assert.deepEqual([several, archived, nobody, ended, draft, guarantor].map(room => known.get(room)), [true, null, null, null, true, true], label);
  };
  for (const invitations of [false, true]) {
    await flag("room_invite_v1", invitations); const on = `room invitations ${invitations ? "on" : "off"}`;
    await same(staff.admin, `管理員, ${on}`, true); await same(staff.manager, `經理, ${on}`, true);
    await samePage(staff.admin, `管理員, one property, ${on}`); await samePage(staff.manager, `經理, one property, ${on}`);
  }
  await flag("room_invite_v1", false);
  await samePage(staff.accountant, "會計, one property");
  await same(staff.accountant, "會計", false);
  for (const kind of LISTS) for (const before of [false, true]) { const { list, sent: asked } = await read(staff.maintenance, kind, before); assert.deepEqual([list.state, asked.length], ["forbidden", 0], `維修, ${kind}`); }
});

test("a room costs no more contacts and lease parties in a larger company", async t => {
  const admin = await decisionSession(db, USERS.admin, "staff", "admin", ORG), found: Record<(typeof LISTS)[number], number[]> = { properties: [], units: [] };
  // Both sizes are large enough for PostgreSQL to use its indexes; it may read a small table whole.
  for (const more of [120, 80]) {
    await plain(more); await q("ANALYZE");
    for (const kind of LISTS) { const { list, sent: [one] } = await read(admin, kind); assert.equal(list.state, "ready"); found[kind].push(Math.round(one.people / one.rows.length * 10) / 10); }
  }
  t.diagnostic(`rows of contacts and lease_parties read per room, at about 120 and 200 rooms: ${JSON.stringify(found)}`);
  for (const [kind, [small, large]] of Object.entries(found)) assert.ok(large <= small + 5, `${kind}: ${small} rows per room, ${large} rows per room in the larger company`);
});
