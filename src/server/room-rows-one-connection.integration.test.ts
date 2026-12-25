// The page of one home with 20 rooms: the same rows as one read per room gave, and no more database connections than a home with a few rooms.
// Every expected row is written out here, so the same test says on the older code that the rows were the same. Synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandProperty } from "./b3-property";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { USERS } from "./ids";
import { readMgt172RoomRows } from "./mgt172-room-rows";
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
type Kind = "let" | "two tenants" | "left" | "left, owes" | "draft" | "waiting" | "invited" | "two invited" | "free";
type Expected = { label: string; name?: string; href?: string; invite?: string; inviteAvailable: boolean; rent: string; lease: string | null };

/** One home, a room per kind, and what each row has to say. */
async function home(kinds: Kind[]) {
  const property = (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG, `Synthetic ${randomUUID().slice(0, 6)}`]))[0].id;
  const unit = (await q("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','by_room') RETURNING id::text", [ORG, property]))[0].id;
  const expected = new Map<string, Expected>();
  for (const [n, kind] of kinds.entries()) {
    const label = `R${String(n + 1).padStart(3, "0")}`, name = `租客${n + 1}`, rent = String(1200000 + n * 100);
    const room = (await q("INSERT INTO rooms(org_id,unit_id,label,base_rent_minor) VALUES($1,$2,$3,1300000) RETURNING id::text", [ORG, unit, label]))[0].id;
    const free: Expected = { label, inviteAvailable: true, rent: "1300000", lease: null };
    if (kind === "free") { expected.set(room, free); continue; }
    if (kind === "invited" || kind === "two invited") {
      const people = kind === "invited" ? [name] : [name, `${name}乙`];
      for (const one of people) await q(`INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,expires_at,invited_by)
        VALUES($1,'tenant',$2,$3,$4,now()+interval '7 days',$5)`, [ORG, await person(one), room, randomUUID(), USERS.admin]);
      // Two open invitations name nobody in the row, and a third one is not offered.
      expected.set(room, { ...free, inviteAvailable: false, ...(people.length === 1 ? { invite: name } : {}) }); continue;
    }
    const left = kind.startsWith("left"), first = await person(name);
    const lease = (await q(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
      VALUES($1,$2,$3,$4,$5::lease_status,'imported',current_date-200,current_date+100,CASE WHEN $6::boolean THEN current_date-5 END,'TWD',$7) RETURNING id::text`,
      [ORG, property, unit, room, kind === "draft" ? "draft" : kind === "waiting" ? "pending_signature" : "active", left, rent]))[0].id;
    // The second tenant was written first: the main tenant still names the row.
    if (kind === "two tenants") await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role,created_at) VALUES($1,$2,$3,'co_tenant',now()-interval '1 day')", [ORG, lease, await person(`${name}乙`)]);
    await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG, lease, first]);
    if (kind === "left, owes") await q("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor) VALUES($1,$2,$3,$4,'TWD',current_date-20,date_trunc('month',current_date-20)::date,'open',500000)", [ORG, property, lease, randomUUID()]);
    expected.set(room, left ? { ...free, ...(kind === "left, owes" ? { name } : {}) }
      : { label, name, href: kind === "two tenants" ? `/m/leases/${lease}#tenant-invite` : `/m/tenants/${first}`, inviteAvailable: false, rent, lease });
  }
  return { property, expected };
}
/** The page's read, how many connections it opened, how many were open at once, and how many statements it sent. */
async function read(as: Session, property: string, fail?: (sql: string) => boolean) {
  const data = await brandProperty(as, property), detail = await propertyDetail(as, property, true); assert.ok(data.state === "ready" && detail);
  const proto = Client.prototype as unknown as Record<"connect" | "end" | "query", (this: unknown, ...args: unknown[]) => unknown>;
  const { connect, end, query } = proto, count = { opened: 0, atOnce: 0, statements: 0 }; let open = 0;
  proto.connect = function (...args) { count.opened += 1; count.atOnce = Math.max(count.atOnce, open += 1); return connect.apply(this, args); };
  proto.end = function (...args) { open -= 1; return end.apply(this, args); };
  proto.query = function (...args) { count.statements += 1; if (fail?.(String(args[0]))) return Promise.reject(new Error("synthetic")); return query.apply(this, args); };
  try { const rows = await readMgt172RoomRows(as, data, detail, true); assert.ok(rows); return { rows: rows.rows, ...count }; }
  finally { Object.assign(proto, { connect, end, query }); }
}
const says = (row: Awaited<ReturnType<typeof read>>["rows"][number]): Expected => ({ label: row.label, ...(row.personName ? { name: row.personName } : {}), ...(row.tenantHref ? { href: row.tenantHref } : {}),
  ...(row.invite ? { invite: row.invite.name } : {}), inviteAvailable: row.inviteAvailable === true, rent: row.rent?.amount ?? "none", lease: row.leaseId ?? null });

const FEW: Kind[] = ["let", "two tenants", "left", "left, owes", "draft", "waiting", "invited", "two invited", "free"];
const TWENTY: Kind[] = [...FEW, "let", "draft", "free", "let", "two tenants", "invited", "let", "left", "free", "waiting", "let"];

test("20 rooms: every row says what it said with one read per room", async () => {
  const { property, expected } = await home(TWENTY), { rows } = await read(admin, property);
  assert.deepEqual(rows.map(row => [row.id, says(row)]), [...expected], "the same names, links and rents, in the same order");
});

test("20 rooms ask for as many connections and statements as nine rooms do", async () => {
  const few = await read(admin, (await home(FEW)).property), many = await read(admin, (await home(TWENTY)).property);
  assert.deepEqual([many.opened, many.atOnce, many.statements], [few.opened, few.atOnce, few.statements]);
});

test("會計 gets the rents, also of drafts, and no name, link or invitation", async () => {
  const { property, expected } = await home(TWENTY), { rows } = await read(accountant, property);
  assert.deepEqual(rows.map(row => [row.id, row.rent?.amount]), [...expected].map(([id, row]) => [id, row.rent]));
  for (const row of rows) assert.deepEqual([row.tenantHref, row.invite, row.inviteAvailable], [undefined, undefined, false], row.label);
});

test("the tenants can't be read: those rows lose the name and the link, all others stay", async () => {
  const { property, expected } = await home(TWENTY), error = console.error; console.error = () => {};
  try {
    const { rows } = await read(admin, property, sql => sql.includes('"missingEmail"'));
    assert.deepEqual(rows.map(row => [row.id, says(row)]), [...expected].map(([id, { name, href, ...row }]) => [id, row.lease ? row : { ...row, ...(name ? { name } : {}), ...(href ? { href } : {}) }]));
  } finally { console.error = error; }
});
