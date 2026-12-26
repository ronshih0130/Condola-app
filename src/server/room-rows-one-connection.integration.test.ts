// The page of one home with 20 rooms: the same rows as one read per room gave, and no more database connections than a home with a few rooms.
// Every expected row is written out here, so the tests of the rows say on the older code that they were the same. Synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandProperty } from "./b3-property";
import { LEASE_PARTIES_SQL } from "./b3-lease-panel";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { tx } from "./db";
import { knownStates, knowsOnly } from "./fixtures/known-tables";
import { USERS } from "./ids";
import { readMgt172RoomRows } from "./mgt172-room-rows";
import { readMgt175List } from "./mgt175-lists";
import { propertyDetail } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ORG = randomUUID();
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, admin: Session, accountant: Session;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','live')", [ORG]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active'),($1,$3,'accountant','active')", [ORG, USERS.admin, USERS.accountant]);
  for (const key of ["brand_v2", "brand_v3", "daily_ops_panel", "room_invite_v1"]) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORG]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG, key]);
  }
  admin = await decisionSession(db, USERS.admin, "staff", "admin", ORG); accountant = await decisionSession(db, USERS.accountant, "staff", "accountant", ORG);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

const person = async (name: string) => (await q("INSERT INTO contacts(org_id,display_name,is_tenant,email) VALUES($1,$2,true,$3) RETURNING id::text", [ORG, name, `${randomUUID()}@example.test`]))[0].id;
type Kind = "let" | "two tenants" | "left" | "left, owes" | "draft" | "waiting" | "invited" | "two invited" | "joined" | "free" | "two main tenants" | "draft, two tenants" | "whole, let" | "whole, free";
type Expected = { label: string; name?: string; href?: string; invite?: string; inviteAvailable: boolean; rent: string; lease: string | null };

/** One home, a room per kind, and what each row has to say. */
async function home(kinds: Kind[]) {
  const property = (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG, `Synthetic ${randomUUID().slice(0, 6)}`]))[0].id;
  const unit = (await q("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','by_room') RETURNING id::text", [ORG, property]))[0].id;
  const expected = new Map<string, Expected>();
  for (const [n, kind] of kinds.entries()) {
    const whole = kind.startsWith("whole"), label = `${whole ? "9F" : "R"}${String(n + 1).padStart(3, "0")}`, name = `租客${n + 1}`, rent = String(1200000 + n * 100);
    const room = (await (whole ? q("INSERT INTO units(org_id,property_id,label,rental_mode,base_rent_minor) VALUES($1,$2,$3,'whole_unit',1300000) RETURNING id::text", [ORG, property, label])
      : q("INSERT INTO rooms(org_id,unit_id,label,base_rent_minor) VALUES($1,$2,$3,1300000) RETURNING id::text", [ORG, unit, label])))[0].id;
    const free: Expected = { label, inviteAvailable: true, rent: "1300000", lease: null };
    if (kind === "free" || kind === "whole, free") { expected.set(room, free); continue; }
    if (kind === "joined") {
      const user = randomUUID(), contact = await person(name);
      await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
      await q("INSERT INTO profiles(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name", [user, name]);
      await q("UPDATE contacts SET user_id=$2 WHERE id=$1", [contact, user]);
      await q(`INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,status,accepted_by,accepted_at,created_at,invited_by)
        VALUES($1,'tenant',$2,$3,$4,'accepted',$5,now()-interval '1 day',now()-interval '2 days',$6)`, [ORG, contact, room, randomUUID(), user, USERS.admin]);
      expected.set(room, { ...free, inviteAvailable: false, invite: name, href: `/m/tenants/${contact}` }); continue;
    }
    if (kind === "invited" || kind === "two invited") {
      const people = kind === "invited" ? [name] : [name, `${name}乙`];
      for (const one of people) await q(`INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,expires_at,invited_by)
        VALUES($1,'tenant',$2,$3,$4,now()+interval '7 days',$5)`, [ORG, await person(one), room, randomUUID(), USERS.admin]);
      // Two open invitations name nobody in the row, and a third one is not offered.
      expected.set(room, { ...free, inviteAvailable: false, ...(people.length === 1 ? { invite: name } : {}) }); continue;
    }
    const left = kind.startsWith("left"), draft = kind.startsWith("draft"), second = kind === "two main tenants" ? "primary" : /two tenants$/.test(kind) ? "co_tenant" : null, first = await person(name);
    const lease = (await q(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,target_unit_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
      VALUES($1,$2,$3,$4,$8,$5::lease_status,'imported',current_date-200,current_date+100,CASE WHEN $6::boolean THEN current_date-5 END,'TWD',$7) RETURNING id::text`,
      [ORG, property, whole ? room : unit, whole ? null : room, draft ? "draft" : kind === "waiting" ? "pending_signature" : "active", left, rent, whole ? room : null]))[0].id;
    // A co-tenant was written first and the main tenant still names the row; of two main tenants the earlier one does.
    if (second) await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role,created_at) VALUES($1,$2,$3,$4,now()+$5::interval)", [ORG, lease, await person(`${name}乙`), second, second === "primary" ? "1 day" : "-1 day"]);
    await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG, lease, first]);
    if (kind === "left, owes") await q("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor) VALUES($1,$2,$3,$4,'TWD',current_date-20,date_trunc('month',current_date-20)::date,'open',500000)", [ORG, property, lease, randomUUID()]);
    expected.set(room, left ? { ...free, ...(kind === "left, owes" ? { name } : {}) }
      : { label, name, href: second ? `/m/leases/${lease}#tenant-invite` : `/m/tenants/${first}`, inviteAvailable: false, rent, lease });
  }
  return { property, expected: [...expected].sort(([, a], [, b]) => Number(a.label.startsWith("9F")) - Number(b.label.startsWith("9F"))) };
}
/** What `run` gives, how many connections it opened, how many were open at once, and how many statements it sent. */
async function counted<T>(run: () => Promise<T>, fail?: (sql: string) => boolean) {
  const proto = Client.prototype as unknown as Record<"connect" | "end" | "query", (this: unknown, ...args: unknown[]) => unknown>;
  const { connect, end, query } = proto, count = { opened: 0, atOnce: 0, statements: 0 }; let open = 0;
  proto.connect = function (...args) { count.opened += 1; count.atOnce = Math.max(count.atOnce, open += 1); return connect.apply(this, args); };
  proto.end = function (...args) { open -= 1; return end.apply(this, args); };
  proto.query = function (...args) { count.statements += 1; if (fail?.(String(args[0]))) return Promise.reject(new Error("synthetic")); return query.apply(this, args); };
  try { const result = await run(); return { result, ...count }; }
  finally { Object.assign(proto, { connect, end, query }); }
}
/** The property page's read. */
async function read(as: Session, property: string, fail?: (sql: string) => boolean) {
  const data = await brandProperty(as, property), detail = await propertyDetail(as, property, true); assert.ok(data.state === "ready" && detail);
  const { result, ...count } = await counted(() => readMgt172RoomRows(as, data, detail, true), fail); assert.ok(result); return { rows: result.rows, ...count };
}
const says = (row: Awaited<ReturnType<typeof read>>["rows"][number]): Expected => ({ label: row.label, ...(row.personName ? { name: row.personName } : {}), ...(row.tenantHref ? { href: row.tenantHref } : {}),
  ...(row.invite ? { invite: row.invite.name } : {}), inviteAvailable: row.inviteAvailable === true, rent: row.rent?.amount ?? "none", lease: row.leaseId ?? null });

const FEW: Kind[] = ["let", "two tenants", "left", "left, owes", "draft", "waiting", "invited", "two invited", "joined", "free", "two main tenants", "draft, two tenants", "whole, let", "whole, free"];
const TWENTY: Kind[] = [...FEW, "let", "draft", "free", "two tenants", "invited", "left"];

test("20 rooms: every row says what it said with one read per room", async () => {
  const { property, expected } = await home(TWENTY), { rows } = await read(admin, property);
  assert.deepEqual(rows.map(row => [row.id, says(row)]), expected, "the same names, links and rents, in the same order");
});

test("20 rooms ask for as many connections and statements as a home with one room of each kind", async () => {
  const few = await read(admin, (await home(FEW)).property), many = await read(admin, (await home(TWENTY)).property);
  assert.deepEqual([many.opened, many.statements], [few.opened, few.statements]);
  assert.ok(many.atOnce <= 3, `${many.atOnce} connections at once: let rooms, free rooms and drafts take one each`);
});

test("單位與房間 (3.0 and 4.0 draw the same read) asks for no more with 20 rooms more", async () => {
  const list = async () => { const { result, ...count } = await counted(() => readMgt175List(admin, "units")); assert.ok(result.state === "ready"); return { rooms: result.rows.length, ...count }; };
  await home(FEW); const few = await list(); await home(TWENTY); const many = await list();
  assert.equal(many.rooms, few.rooms + TWENTY.length); assert.deepEqual([many.opened, many.atOnce, many.statements], [few.opened, few.atOnce, few.statements]);
});

test("會計 gets the rents, also of drafts, and no name, link or invitation", async () => {
  const { property, expected } = await home(TWENTY), { rows } = await read(accountant, property);
  assert.deepEqual(rows.map(row => [row.id, row.rent?.amount]), expected.map(([id, row]) => [id, row.rent]));
  for (const row of rows) assert.deepEqual([row.personName, row.tenantHref, row.invite, row.inviteAvailable], [undefined, undefined, undefined, false], row.label);
});

test("the tenants can't be read: those rows lose the name and the link, all others stay", async () => {
  const { property, expected } = await home(TWENTY), error = console.error; console.error = () => {};
  try {
    const { rows } = await read(admin, property, sql => sql.includes('"missingEmail"'));
    assert.deepEqual(rows.map(row => [row.id, says(row)]), expected.map(([id, { name, href, ...row }]) => [id, row.lease ? row : { ...row, ...(name ? { name } : {}), ...(href ? { href } : {}) }]));
  } finally { console.error = error; }
});

test("the invitations can't be read: the page's read fails, as it always did, and no room is offered as free", async () => {
  // No room whose tenant has left: those have a read of their own, which would fail first.
  const { property } = await home(["let", "draft", "free", "whole, free", "invited"]);
  await assert.rejects(read(admin, property, sql => sql.includes("mgt172_unit_qr_joined")), { key: "errors.generic" });
});

test("whatever the database knows of its tables, the people of 20 rooms are looked up one by one, never among all contacts", async t => {
  const { property } = await home(TWENTY);
  await q("INSERT INTO contacts(org_id,display_name,is_tenant) SELECT $1,'Synthetic '||n,true FROM generate_series(1,3000) n", [ORG]);
  await q("ANALYZE leases,lease_parties,contacts");
  const leases = (await q("SELECT id::text FROM leases WHERE property_id=$1", [property])).map(row => row.id), tables = ["leases", "lease_parties", "contacts"], found: [string, number][] = [];
  const contacts = "SELECT (coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::float8 AS n FROM pg_stat_xact_all_tables WHERE schemaname='public' AND relname='contacts'";
  for (const [about, known] of knownStates(tables)) found.push([about, await tx(admin.userId, async client => {
    const count = async () => Number((await client.query<{ n: number }>(contacts)).rows[0].n), from = await count();
    const { rows } = await client.query(LEASE_PARTIES_SQL, [ORG, leases]); assert.ok(rows.length >= leases.length, about);
    const spent = await count() - from; await client.query("ROLLBACK"); return spent;
  }, { orgId: ORG, environment: "live" }, { first: client => knowsOnly(client, tables, known) })]);
  t.diagnostic(`contacts read for ${leases.length} leases, more than 3000 in the company: ${JSON.stringify(found)}`);
  for (const [about, rows] of found) assert.ok(rows > 0 && rows < 1000, `${about}: ${rows}`);
});
