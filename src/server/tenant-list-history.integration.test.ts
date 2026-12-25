// 租客: each person's lease is found by the person's number. Before, a cast from text made PostgreSQL read every lease of the
// company for every person, under the access rules. A cloned disposable database, synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { USERS } from "./ids";
import { hashInviteToken } from "./portal-invite";
import { readMgt175List } from "./mgt175-lists";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ORG = randomUUID(), OTHER = randomUUID();
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const flag = async (key: string, on: boolean) => {
  await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORG]);
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG, key, on]);
};

// ---- the list's own statement, seen where it is sent --------------------------------------------------------------------
/** What changed, as it is and as it was: the person's number once as a number, and the places that look something up by it. */
const CHANGED = [['lp.contact_id=br."contactKey" AND', "lp.contact_id=br.id::uuid AND"], ['i.contact_id=br."contactKey" AND', "i.contact_id=br.id::uuid AND"]] as const;
type Sent = { rows: Record<string, unknown>[]; leases: number };
let old = false, sent: Sent[] = [];
const wire = Client.prototype as unknown as { query: (...args: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }, send = wire.query;
wire.query = function (this: unknown, ...args) {
  const sql = args[0];
  if (typeof sql !== "string" || !sql.startsWith("WITH pins AS")) return send.apply(this, args);
  // Rows of leases and lease_parties that this statement read, by the database's own count inside the one transaction.
  const count = async () => Number((await send.call(this, "SELECT sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::float8 AS n FROM pg_stat_xact_all_tables WHERE schemaname='public' AND relname IN ('lease_parties','leases')")).rows[0].n);
  return (async () => {
    let asked = sql;
    // The invitation is looked up only for people who may change leases.
    if (old) for (const [now, was] of CHANGED) { if (now === CHANGED[1][0] && !sql.includes("i.id IS NOT NULL AS invited")) continue; assert.equal(asked.split(now).length, 2, "each place that changed is there once"); asked = asked.replace(now, () => was); }
    const from = await count(), result = await send.call(this, asked, ...args.slice(1));
    sent.push({ rows: result.rows.map(row => { const { contactKey: _key, ...rest } = row; void _key; return rest; }), leases: await count() - from });
    return result;
  })();
};
async function read(as: Session, before = false) {
  old = before; sent = [];
  try { return { list: await readMgt175List(as, "tenants"), sent }; } finally { old = false; }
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
test("管理員, 經理 and 會計 read the same people in the same order as before, with room invitations and the directory off and on; 維修 may not open the list", async () => {
  const at = await home(12, ORG, "Synthetic cases"), rooms = at.rooms, names = ["A living", "B with a next lease", "C moved out", "D same", "D same", "E co-tenant", "F ended", "G later", "H draft", "I no lease", "J invited", "K guarantor"];
  const [living, next, left, twin, other, second, ended, later, draft, , invited, guarantor] = await Promise.all(names.map(name => person(`Synthetic ${name}`)));
  await person("Synthetic archived", ORG, true);
  await lease(at, rooms[0], { people: [[living, "primary"], [second, "co_tenant"], [guarantor, "guarantor"]] });
  await lease(at, rooms[1], { to: 9, people: [[next, "primary"]] }); await lease(at, rooms[2], { status: "pending_signature", from: 10, to: 300, people: [[next, "primary"]] });
  await lease(at, rooms[3], { left: -1, people: [[left, "primary"]] });
  await lease(at, rooms[4], { people: [[twin, "primary"]] }); await lease(at, rooms[5], { people: [[other, "primary"]] });
  await lease(at, rooms[6], { status: "ended", from: -800, to: -400, left: -400, people: [[ended, "primary"]] }); await lease(at, rooms[7], { status: "ended", from: -300, to: -40, left: -40, people: [[ended, "primary"]] });
  await lease(at, rooms[8], { status: "pending_signature", from: 20, to: 300, people: [[later, "primary"]] });
  await lease(at, rooms[9], { status: "draft", from: 20, to: 300, people: [[draft, "primary"]] });
  const asked = await lease(at, rooms[10], { people: [[invited, "primary"]] });
  await q("INSERT INTO invitations(org_id,kind,contact_id,lease_id,code_hash,status,expires_at,invited_by) VALUES($1,'tenant',$2,$3,$4,'pending',clock_timestamp()+interval '1 day',$5)", [ORG, invited, asked, hashInviteToken(randomUUID()), USERS.admin]);
  await plain(5);
  const staff = { "管理員": await decisionSession(db, USERS.admin, "staff", "admin", ORG), "經理": await decisionSession(db, USERS.manager, "staff", "manager", ORG), "會計": await decisionSession(db, USERS.accountant, "staff", "accountant", ORG) };
  for (const invitations of [false, true]) for (const directory of [false, true]) {
    await flag("room_invite_v1", invitations); await flag("tenant_directory_edit", directory);
    for (const [who, as] of Object.entries(staff)) {
      const what = `${who}, room invitations ${invitations}, directory ${directory}`, now = await read(as), before = await read(as, true);
      assert.equal(now.list.state, "ready", what); assert.equal(now.sent.length, 1, what);
      assert.deepEqual(now.list, before.list, what); assert.deepEqual(now.sent[0].rows, before.sent[0].rows, `${what}: the database's own rows`);
      const status = new Map(now.sent[0].rows.map(row => [row.id, row.leaseStatus]));
      assert.deepEqual([living, next, twin, other, ended, later].map(id => status.get(id)), ["active", "active", "active", "active", "ended", "pending_signature"], what);
      if (directory) assert.equal(status.get(second), "active", `${what}: a co-tenant's lease`);
      assert.ok(now.sent[0].rows.every(row => row.name !== "Synthetic archived"), what);
      if (who !== "會計") assert.equal(now.sent[0].rows.find(row => row.id === invited)?.invited, true, what);
      if (now.list.state === "ready" && who === "會計") assert.ok(now.list.rows.every(row => row.phone === undefined), what);
    }
    const { list, sent: refused } = await read(await decisionSession(db, USERS.maintenance, "staff", "maintenance", ORG)); assert.deepEqual([list.state, refused.length], ["forbidden", 0]);
  }
  await flag("room_invite_v1", false); await flag("tenant_directory_edit", false);
});

test("a person costs no more leases in a larger company", async t => {
  const accountant = await decisionSession(db, USERS.accountant, "staff", "accountant", ORG), found: number[] = [];
  // Both sizes are large enough for PostgreSQL to use its indexes; it may read a small table whole.
  for (const more of [160, 40]) {
    await plain(more); await q("ANALYZE");
    const { list, sent: [one] } = await read(accountant); assert.equal(list.state, "ready"); found.push(Math.round(one.leases / one.rows.length * 10) / 10);
  }
  t.diagnostic(`rows of leases and lease_parties read per person, at about 180 and 220 people: ${JSON.stringify(found)}`);
  assert.ok(found[1] <= found[0] + 5, `${found[0]} rows per person, ${found[1]} rows per person in the larger company`);
});
