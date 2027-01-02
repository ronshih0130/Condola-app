// The list for recording money and the lease page read each lease, and what belongs to it, by its own id. Rows, order, amounts and refusals are
// the same as before, and how much is read does not depend on what the database knows about its tables.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import { RECORD_MONEY_CHOICES_SQL, recordMoneyChoices } from "./b074-record-money";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { tx } from "./db";
import { USERS } from "./ids";
import { MGT180_LEASE_SQL, MGT180_TENANTS_SQL, readMgt180Lease } from "./mgt180-lease-page";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
/** The statements from before, word for word. */
const LEASE_BEFORE = `SELECT l.id::text, l.status::text, l.esign_status::text AS esign, btrim(l.currency::text) AS currency,
  l.rent_amount_minor::text AS "rentMinor", l.deposit_amount_minor::text AS "depositMinor", l.rent_frequency::text AS "rentFrequency",
  l.due_day AS "dueDay", l.start_date::text AS "startDate", l.end_date::text AS "endDate",
  l.terminated_on::text AS "terminatedOn", l.moved_out_on::text AS "movedOutOn", l.updated_at::text AS "updatedAt",
  (l.signed_at IS NOT NULL OR EXISTS (SELECT 1 FROM lease_signatures s WHERE s.org_id = l.org_id AND s.lease_id = l.id AND s.status = 'signed')) AS signed,
  l.deposit_months::text AS "depositMonths", l.deposit_override_reason AS "depositReason", l.first_period_basis AS "firstPeriodBasis",
  CASE WHEN l.first_period_basis IS NOT NULL THEN l.prorate_first_period END AS "savedProrate",
  p.id::text AS "propertyId", p.name AS "propertyName", u.id::text AS "unitId", u.label AS "unitLabel", u.rental_mode::text AS "rentalMode",
  r.id::text AS "roomId", r.label AS "roomLabel",
  (SELECT count(*)::int FROM units ux WHERE ux.org_id = l.org_id AND ux.property_id = p.id AND ux.archived_at IS NULL) AS "unitCount",
  CASE WHEN (l.target_room_id IS NOT NULL AND r.archived_at IS NOT NULL) OR (l.target_room_id IS NULL AND u.archived_at IS NOT NULL) THEN 'archived'
       WHEN p.archived_at IS NOT NULL OR u.archived_at IS NOT NULL THEN 'inherited' ELSE 'active' END AS "archiveState",
  (SELECT t.id::text FROM message_threads t WHERE t.org_id = l.org_id AND t.lease_id = l.id AND t.kind = 'lease' ORDER BY t.id LIMIT 1) AS "threadId",
  (statement_timestamp() AT TIME ZONE p.timezone)::date::text AS "propertyToday",
  o.name AS "companyName", o.firm_kind::text AS "firmKind",
  coalesce((SELECT array_agg(c.display_name ORDER BY po.is_primary DESC, po.id) FROM property_owners po
     JOIN contacts c ON c.org_id = po.org_id AND c.id = po.owner_contact_id
    WHERE po.org_id = l.org_id AND po.property_id = p.id AND c.archived_at IS NULL
      -- Ownership uses the company day. The propertyToday projection keeps the property calendar.
      AND po.effective_from <= (SELECT (now() AT TIME ZONE timezone)::date FROM public.organizations WHERE id = $1)
      AND (po.effective_to IS NULL OR po.effective_to >= (SELECT (now() AT TIME ZONE timezone)::date FROM public.organizations WHERE id = $1))), '{}'::text[]) AS owners
  FROM leases l
  JOIN properties p ON p.id = l.property_id AND p.org_id = l.org_id
  JOIN units u ON u.id = l.unit_id AND u.org_id = l.org_id
  LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = l.org_id
  JOIN organizations o ON o.id = l.org_id
 WHERE l.org_id = $1 AND l.id = $2::uuid`;
const TENANTS_BEFORE = `SELECT c.id::text AS "contactId", c.display_name AS name, lp.role::text AS role,
  CASE WHEN $3::boolean THEN nullif(btrim(c.phone_e164), '') END AS phone
  FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
 WHERE lp.org_id = $1 AND lp.lease_id = $2::uuid AND lp.role IN ('primary', 'co_tenant')
   AND c.archived_at IS NULL AND c.is_tenant
 ORDER BY CASE lp.role WHEN 'primary' THEN 0 ELSE 1 END, lp.created_at, lp.id`;
const BEFORE = `SELECT l.id::text AS "leaseId", coalesce(pt.names, '') AS tenant,
  CASE WHEN r.id IS NULL THEN u.label ELSE u.label || '-' || r.label END AS "spaceLabel",
  p.name AS "propertyName", l.currency::text AS currency,
  inv.balance::text AS "balanceMinor", inv.paid::text AS "paidMinor"
  FROM leases l
  JOIN properties p ON p.id = l.property_id AND p.org_id = l.org_id
  JOIN units u ON u.id = l.unit_id AND u.org_id = l.org_id
  LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = l.org_id
  LEFT JOIN LATERAL (
    SELECT string_agg(c.display_name, '、' ORDER BY c.display_name, c.id) AS names
      FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = l.org_id
     WHERE lp.org_id = l.org_id AND lp.lease_id = l.id AND lp.role = 'primary'
  ) pt ON true
  JOIN LATERAL (
    SELECT coalesce(sum(i.balance_minor), 0) AS balance, coalesce(sum(i.paid_minor), 0) AS paid
      FROM invoices i
     WHERE i.org_id = l.org_id AND i.lease_id = l.id AND i.status IN ('open', 'partially_paid')
  ) inv ON true
 WHERE l.org_id = $1 AND l.status = 'active' AND inv.balance > 0
   AND app.b074_can_record_money(l.org_id, l.id)
 ORDER BY p.name, 3, l.id`;
/** What MGT-157-AC14 adds: leases that are over, in the same home after the one in force. */
const WITH_ENDED = BEFORE.replace("l.status = 'active'", "l.status IN ('active','ended','terminated')").replace("3, l.id", "3, l.status <> 'active', l.id");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
const q = <T extends object>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const TABLES = ["organizations", "org_members", "properties", "units", "rooms", "contacts", "property_owners", "leases", "lease_parties", "invoices", "bank_accounts", "app.b010_lease_collectors"];
/** Rows only: no notices, no money postings, no checks of the app. */
async function plain<T>(work: () => Promise<T>) {
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  try { return await work(); } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`); }
}
/** Writes rows as lists, one statement for each table. */
const rows = async (table: string, list: object[]) => {
  if (!list.length) return;
  const columns = Object.keys(list[0]).join(",");
  await q(`INSERT INTO ${table}(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)`, [JSON.stringify(list)]);
};
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  for (const { t } of await q<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")) await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  await q(`ALTER DATABASE "${new URL(clone.url).pathname.slice(1)}" SET track_functions='all'`);
  await q("ANALYZE"); // The statistics from before the companies of these tests.
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

/** A company with so many properties, one lease in every odd one and two in every even one (of these the second is over for one in three), and for each lease two unpaid bills after a year of paid ones. */
async function company(properties: number) {
  const org = randomUUID(), t = `app.zz_${org.slice(0, 8)}`;
  await plain(async () => {
    await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei')", [org]);
    await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [org, USERS.manager]);
    await q(`CREATE TABLE ${t}_p AS SELECT k,gen_random_uuid() p FROM generate_series(1,${properties}) k`);
    await q(`CREATE TABLE ${t} AS SELECT k,p,n,gen_random_uuid() u,gen_random_uuid() l,gen_random_uuid() c,gen_random_uuid() o FROM ${t}_p,generate_series(1,2) n WHERE n=1 OR k%2=0`);
    await q(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) SELECT p,$1,'Synthetic '||k,'TW','TWD','Asia/Taipei' FROM ${t}_p`, [org]);
    await q(`INSERT INTO units(id,org_id,property_id,label) SELECT u,$1,p,'A'||n FROM ${t}`, [org]);
    await q(`INSERT INTO contacts(id,org_id,display_name,is_tenant) SELECT c,$1,'Synthetic '||k||' '||n,true FROM ${t}`, [org]);
    await q(`INSERT INTO contacts(id,org_id,display_name,is_owner) SELECT o,$1,'Owner '||k,true FROM ${t} WHERE n=1`, [org]);
    await q(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from) SELECT $1,p,o,true,'2025-01-01' FROM ${t} WHERE n=1`, [org]);
    await q(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) SELECT l,$1,p,u,u,(CASE WHEN n=2 AND k%6=0 THEN 'ended' WHEN n=2 AND k%6=2 THEN 'terminated' ELSE 'active' END)::lease_status,'imported','2025-01-01','2030-01-01','TWD',0 FROM ${t}`, [org]);
    await q(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,c,'primary' FROM ${t}`, [org]);
    await q(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor) SELECT $1,p,l,gen_random_uuid()::text,'TWD',d+4,d,'open',1200000 FROM ${t},unnest(ARRAY[date '2026-11-01',date '2026-12-01']) d`, [org]);
    await q(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor) SELECT $1,p,l,gen_random_uuid()::text,'TWD',d::date+4,d,'paid',1200000,1200000 FROM ${t},generate_series(date '2025-11-01',date '2026-10-01',interval '1 month') d`, [org]);
  });
  const [{ n, lease }] = await q<{ n: string; lease: string }>(`SELECT count(*) n,min(l::text) FILTER (WHERE k=1) lease FROM ${t}`);
  const [{ over }] = await q<{ over: string }>("SELECT count(*) AS over FROM leases WHERE org_id=$1 AND status<>'active'", [org]);
  return { org, leases: Number(n), over: Number(over), lease };
}
type Cost = { rows: number; permissions: number; decisions: number };
/** How often one statement asks for the permission of a row, and for the decision about a lease, as a signed-in manager. Both counters also
 * hold what the connection did earlier. */
const cost = (org: string, sql: string, values: unknown[] = [org]) => tx(USERS.manager, async (client): Promise<Cost> => {
  const seen = async () => (await client.query<{ p: string; d: string }>(`SELECT coalesce(sum(calls) FILTER (WHERE funcname='is_member'),0) p, coalesce(sum(calls) FILTER (WHERE funcname='b074_can_record_money'),0) d
    FROM pg_stat_xact_user_functions WHERE schemaname='app'`)).rows[0];
  const from = await seen(), rows = (await client.query(sql, values)).rows.length, to = await seen();
  return { rows, permissions: Number(to.p) - Number(from.p), decisions: Number(to.d) - Number(from.d) };
}, { orgId: org, environment: "live" }, { isolation: "repeatable read", readOnly: true });

test("statistics from before the company existed: permissions are asked in step with the leases, however many properties there are", async (t) => {
  const each: number[] = [];
  for (const properties of [65, 150]) {
    const { org, leases, over } = await company(properties), now = await cost(org, RECORD_MONEY_CHOICES_SQL), old = await cost(org, BEFORE);
    t.diagnostic(`${properties} properties, ${leases} leases, ${over} of them over: before ${JSON.stringify(old)}, now ${JSON.stringify(now)}`);
    assert.equal(now.rows, leases); assert.equal(old.rows, leases - over); assert.ok(over > 20);
    assert.equal(now.decisions, leases, `${properties} properties: the decision is asked once for each lease`);
    // Two unpaid bills, the lease, its property, unit, tenant and the tenant's name, and the decision.
    assert.ok(now.permissions <= leases * 9, `${properties} properties: the permission of a row was asked ${now.permissions} times for ${leases} leases`);
    assert.ok(old.permissions > leases * 40, `${properties} properties: the statement from before stays within the limit too: ${old.permissions}`);
    each.push(now.permissions / leases);
  }
  assert.ok(Math.abs(each[1] - each[0]) < 0.5, `for each lease ${each[0]} times with 65 properties and ${each[1]} times with 150`);
});

test("the page opens within its own limit after 65 properties were added since the last statistics", async () => {
  const { org, leases, over } = await company(65), page = await recordMoneyChoices(await decisionSession(db, USERS.manager, "staff", "manager", org));
  assert.ok(page.state === "ready", page.state);
  assert.equal(page.choices.length, leases); assert.equal(page.choices.filter((row) => row.ended).length, over);
  assert.ok(page.choices.every((row) => row.balanceMinor === 2_400_000 && row.paidMinor === 0 && row.tenant && row.spaceLabel && row.propertyName));
});

test("statistics from before the company existed: one lease page asks for as many permissions with 150 properties as with 65, and opens within its own limit", async (t) => {
  const asked: number[] = [];
  for (const properties of [65, 150]) {
    const { org, leases, lease } = await company(properties), page = [cost(org, MGT180_LEASE_SQL, [org, lease]), cost(org, MGT180_TENANTS_SQL, [org, lease, true])];
    const [head, tenants] = await Promise.all(page), old = await cost(org, LEASE_BEFORE, [org, lease]);
    t.diagnostic(`${properties} properties, ${leases} leases: before ${old.permissions}, now ${head.permissions}, its tenants ${tenants.permissions}`);
    assert.deepEqual([head.rows, tenants.rows, old.rows], [1, 1, 1]);
    assert.ok(old.permissions > leases * 20, `${properties} properties: the statement from before stays within the limit too: ${old.permissions}`);
    asked.push(head.permissions + tenants.permissions);
    const read = await readMgt180Lease(await decisionSession(db, USERS.manager, "staff", "manager", org), lease);
    assert.ok(read.state === "ready", read.state); assert.equal(read.tenants.length, 1); assert.equal(read.lease.owners.length, 1);
  }
  assert.ok(asked[0] < 30, `${asked[0]} times`); assert.equal(asked[1], asked[0]);
});

/** Mistakes that a change of the list could make. Each of them has to be noticed. */
const WRONG: Record<string, [from: string, to: string]> = {
  "a paid or written-off bill counts": ["i.status IN ('open', 'partially_paid')", "i.status NOT IN ('draft', 'void')"],
  "a bill that is paid in part is left out": ["i.status IN ('open', 'partially_paid')", "i.status = 'open'"],
  "a cancelled or never formed lease is offered": ["AND l.status IN ('active', 'ended', 'terminated')", ""],
  "a terminated lease is left out": [", 'terminated')", ")"],
  "the lease in force isn't first in its home": ["l.status <> 'active', l.id", "l.id"],
  "a lease without a balance is offered": ["AND inv.balance > 0", ""],
  "the decision isn't asked": ["AND app.b074_can_record_money(l.org_id, l.id)", ""],
  "a co-tenant is named": ["AND lp.role = 'primary'", ""],
  "names in another order": ["ORDER BY c.display_name, c.id", "ORDER BY c.display_name DESC, c.id"],
  "a lease in a room is left out": ["LEFT JOIN LATERAL (SELECT r.id", "JOIN LATERAL (SELECT r.id"],
  "another order": ["ORDER BY p.name, 3, ", "ORDER BY 3, p.name, "],
};
/** The same for one lease. */
const WRONG_LEASE: Record<string, [from: string, to: string]> = {
  "a lease in no room is not found": ["LEFT JOIN LATERAL (SELECT r.id", "JOIN LATERAL (SELECT r.id"],
  "the homes of every property are counted": ["WHERE ux.property_id = p.id OFFSET 0", "OFFSET 0"],
  "an archived home is counted": ["AND ux.archived_at IS NULL", ""],
  "the owners of every property are named": ["WHERE po.property_id = p.id OFFSET 0", "OFFSET 0"],
  "an archived owner is named": ["AND c.archived_at IS NULL", ""],
  "a former owner is named": ["AND (po.effective_to IS NULL OR po.effective_to >= (SELECT (now() AT TIME ZONE timezone)::date FROM public.organizations WHERE id = $1))", ""],
};
const WRONG_TENANTS: Record<string, [from: string, to: string]> = {
  "an occupant is named": ["AND lp.role IN ('primary', 'co_tenant')", ""],
  "an archived tenant is named": ["AND c.archived_at IS NULL", ""],
};
test("random companies: the same leases, order, names and amounts as before, and the same refusal, for every role; and each lease page the same", async (t) => {
  const seed = process.env.READS_BY_ID_SEED ? Number(process.env.READS_BY_ID_SEED) : 812_1223; let state = seed;
  const pick = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; }, one = <T>(from: readonly T[]) => from[pick(from.length)];
  const told = new Map([WRONG, WRONG_LEASE, WRONG_TENANTS].flatMap((list) => Object.keys(list)).map((name) => [name, 0])), met = { offered: 0, over: 0, sameHome: 0, rooms: 0, twoNames: 0, refusedByDecision: 0, nothingForRole: 0, takenOff: 0, pages: 0, cancelled: 0, notFound: 0, ownOnly: 0, owners: 0, tenants: 0 };
  const people = [["admin", USERS.admin], ["manager", USERS.manager], ["accountant", USERS.accountant], ["maintenance", USERS.maintenance], [null, USERS.coastAdmin], ["owner", USERS.owner], ["tenant", USERS.tenant]] as const;
  /** An owner and a tenant see their own properties and leases only; the statements answer them by the same row security. */
  const portal = (role: string | null) => role === "owner" || role === "tenant";
  for (let round = 0; round < 24; round++) {
    const org = randomUUID(), other = randomUUID(), about = `round ${round}, READS_BY_ID_SEED=${seed}`, flags = { payment_results_v2: round % 2 === 0, mgt176_payee_s1: round % 4 > 1 };
    await plain(async () => {
      for (const org_id of [org, other]) {
        await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,feature_flags) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei',$2)", [org_id, flags]);
        for (const [role, user] of people) if (!portal(role) && (role || org_id === other)) await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [org_id, user, role ?? "admin"]);
        const person = (display_name: string, is_owner: boolean, id: string = randomUUID()) => ({ id, org_id, display_name, is_owner, is_tenant: !is_owner, phone_e164: pick(2) ? "+886900000000" : null, archived_at: pick(5) ? null : "2026-06-01", user_id: null as string | null });
        const owners = Array.from({ length: 4 }, () => person(`Owner ${pick(3)}`, true)), owner = owners[0];
        Object.assign(owners[1], { user_id: USERS.owner, archived_at: null });
        const accounts = [true, false].map((ours) => ({ id: randomUUID(), org_id, nickname: "Synthetic", currency: "TWD", is_default_payee: ours, show_to_tenants: true, owner_contact_id: ours ? null : owner.id }));
        // Few names, so that the order needs the space and the id too.
        const properties = Array.from({ length: 4 + pick(6) }, () => ({ id: randomUUID(), org_id, name: `Synthetic ${pick(3)}`, country_code: "TW", currency: "TWD", timezone: "Asia/Taipei", archived_at: pick(4) ? null : "2026-06-01" }));
        const units = properties.flatMap((p) => ["A", "B"].slice(pick(2)).map((label) => ({ id: randomUUID(), org_id, property_id: p.id, label, rental_mode: one(["whole_unit", "by_room"]), archived_at: pick(4) ? null : "2026-06-01" })));
        const rooms = units.flatMap((u) => ["1", "2"].slice(pick(3)).map((label) => ({ id: randomUUID(), org_id, unit_id: u.id, label })));
        const leases = [...units.map((u) => ({ u, room: null as string | null })), ...rooms.map((r) => ({ u: units.find((u) => u.id === r.unit_id)!, room: r.id as string | null }))].flatMap(({ u, room }) => ["active", one(["ended", "terminated", "cancelled", "draft"])].map((status) => ({
          id: randomUUID(), org_id, property_id: u.property_id, unit_id: u.id, target_unit_id: room ? null : u.id, target_room_id: room, status, esign_status: "imported", start_date: "2026-01-01", end_date: "2027-01-01",
          currency: pick(5) ? "TWD" : "USD", rent_amount_minor: 0, payee_bank_account_id: one([null, accounts[0].id, accounts[1].id]) })));
        const parties = leases.flatMap((l) => ["primary", "primary", "co_tenant", "occupant"].slice(pick(5)).map((role) => ({ org_id, lease_id: l.id, contact_id: randomUUID(), role }))).filter(() => pick(7) > 0 || !++met.takenOff);
        // One tenant with an account, on up to three leases.
        const me = { ...person("Synthetic 9", false), id: randomUUID(), user_id: USERS.tenant, archived_at: null }, mine = leases.filter((l) => l.status !== "draft").slice(pick(3), 4);
        parties.push(...mine.map((l) => ({ org_id, lease_id: l.id, contact_id: me.id, role: one(["primary", "co_tenant", "occupant"]) })));
        const invoices = leases.flatMap((l) => Array.from({ length: pick(5) }, () => {
          const status = one(["open", "open", "partially_paid", "paid", "draft", "written_off"]), total_minor = one([1200000, 85000, 33333, 1, 0]);
          return { id: randomUUID(), org_id, property_id: l.property_id, lease_id: l.id, invoice_number: randomUUID(), currency: l.currency, issue_date: "2026-10-01", due_date: "2026-12-05", period_start: "2026-12-01", status,
            total_minor, paid_minor: status === "paid" ? total_minor : status === "partially_paid" ? one([1, 500, 85000]) : 0, source: one(["recurring", "utility", "one_off"]), einvoice_status: "not_applicable", created_at: "2026-10-01", updated_at: "2026-10-01" };
        }));
        await q("INSERT INTO contacts(id,org_id,display_name,is_owner,is_tenant,phone_e164,archived_at,user_id) SELECT id,org_id,display_name,is_owner,is_tenant,phone_e164,archived_at,user_id FROM jsonb_populate_recordset(NULL::contacts,$1::jsonb)",
          [JSON.stringify([...owners, me, ...parties.filter((x) => x.contact_id !== me.id).map((x) => person(`Synthetic ${pick(4)}`, false, x.contact_id))])]);
        for (const a of accounts) await q("INSERT INTO bank_accounts(id,org_id,nickname,currency,is_default_payee,show_to_tenants,owner_contact_id) VALUES($1,$2,$3,$4,$5,$6,$7)", Object.values(a));
        await rows("properties", properties); await rows("units", units);
        const held = properties.flatMap((p) => owners.slice(pick(5)).map((o, n) => ({ org_id, property_id: p.id, owner_contact_id: o.id, ownership_bp: 1000, is_primary: n === 0, effective_from: one(["2025-01-01", "2025-01-01", "2030-01-01"]), effective_to: one([null, null, "2026-01-01"]) })))
          .map((x) => x.effective_from > "2026" ? { ...x, effective_to: null } : x);
        await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from,effective_to) SELECT org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from,effective_to FROM jsonb_populate_recordset(NULL::property_owners,$1::jsonb)", [JSON.stringify(held)]);
        if (rooms.length) await q("INSERT INTO rooms(id,org_id,unit_id,label) SELECT id,org_id,unit_id,label FROM jsonb_populate_recordset(NULL::rooms,$1::jsonb)", [JSON.stringify(rooms)]);
        await rows("leases", leases); await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT org_id,lease_id,contact_id,role FROM jsonb_populate_recordset(NULL::lease_parties,$1::jsonb)", [JSON.stringify(parties)]);
        for (const i of invoices) await q("INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
          [i.id, org_id, i.property_id, i.lease_id, i.invoice_number, i.currency, i.due_date, i.period_start, i.status, i.total_minor, i.paid_minor]);
        for (const l of leases) if (pick(3)) { const ours = pick(2) === 0; await q("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,$3,$4)", [org_id, l.id, ours ? "management" : "owner", ours ? null : owner.id]); }
      }
      for (const key of Object.keys(flags)) await q(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text,$3::text),'expires_at','2036-01-01T00:00:00Z'))
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [key, org, other]);
    });
    const pages = (await q<{ id: string }>("SELECT id::text FROM leases WHERE org_id=$1 ORDER BY id LIMIT 12", [org])).map((row) => row.id);
    pages.push((await q<{ id: string }>("SELECT id::text FROM leases WHERE org_id=$1 LIMIT 1", [other]))[0].id);
    for (const [role, user] of people) await tx(user, async (client) => {
      let found = 0;
      for (const lease of pages) for (const [now, was, wrongs, values] of [[MGT180_LEASE_SQL, LEASE_BEFORE, WRONG_LEASE, [org, lease]], [MGT180_TENANTS_SQL, TENANTS_BEFORE, WRONG_TENANTS, [org, lease, round % 3 > 0]]] as const) {
        const read = async (sql: string) => (await client.query<Record<string, unknown>>(sql, [...values])).rows, old = await read(was);
        assert.deepEqual(await read(now), old, `${about}, ${role ?? "somebody of another company"}, lease ${lease}`);
        if (now === MGT180_LEASE_SQL) { found += old.length; met.pages += old.length; met.notFound += old.length ? 0 : 1; met.cancelled += old[0]?.status === "cancelled" ? 1 : 0; met.owners += ((old[0]?.owners as string[] | undefined)?.length ?? 0) > 1 ? 1 : 0; } else met.tenants += old.length;
        for (const [name, [from, to]] of Object.entries(wrongs)) {
          if (told.get(name)! > 8) continue; // Noticed often enough: the time goes to the others.
          const wrong = now.replace(from, to); assert.notEqual(wrong, now, `${name}: nothing to change`);
          if (!isDeepStrictEqual(await read(wrong), old)) told.set(name, told.get(name)! + 1);
        }
      }
      if (portal(role)) met.ownOnly += found > 0 && found < pages.length - 1 ? 1 : 0;
      else assert.equal(found, role ? pages.length - 1 : 0, `${about}: the company's leases, and none of another company`);
      const ask = async (sql: string, of = org) => (await client.query<Record<string, string> & { ended?: boolean }>(sql, [of])).rows, was = await ask(BEFORE), old = await ask(RECORD_MONEY_CHOICES_SQL);
      const words = old.map(({ ended, ...row }) => { assert.equal(typeof ended, "boolean"); return row; }), who = `${about}, ${role ?? "somebody of another company"}`;
      assert.deepEqual(words.filter((_, n) => !old[n].ended), was, `${who}: the leases in force, as before`);
      assert.deepEqual(words, await ask(WITH_ENDED), `${who}: and those that are over`);
      assert.deepEqual(await ask(RECORD_MONEY_CHOICES_SQL, other), [], `${about}: another company's leases`);
      if (!role || role === "maintenance" || portal(role)) { assert.deepEqual(old, []); met.nothingForRole++; return; }
      met.offered += old.length; met.over += old.length - was.length; met.sameHome += old.filter((row, n) => row.ended && n > 0 && !old[n - 1].ended && old[n - 1].spaceLabel === row.spaceLabel && old[n - 1].propertyName === row.propertyName).length; met.rooms += old.filter((row) => row.spaceLabel.includes("-")).length; met.twoNames += old.filter((row) => row.tenant.includes("、")).length;
      met.refusedByDecision += (await ask(RECORD_MONEY_CHOICES_SQL.replace("AND app.b074_can_record_money(l.org_id, l.id)", ""))).length - old.length;
      for (const [name, [from, to]] of Object.entries(WRONG)) {
        const wrong = RECORD_MONEY_CHOICES_SQL.replace(from, to); assert.notEqual(wrong, RECORD_MONEY_CHOICES_SQL, `${name}: nothing to change`);
        if (!isDeepStrictEqual(await ask(wrong), old)) told.set(name, told.get(name)! + 1);
      }
    }, { orgId: org, environment: "live" }, { isolation: "repeatable read", readOnly: true });
  }
  t.diagnostic(`met: ${JSON.stringify(met)}; mistakes noticed: ${JSON.stringify(Object.fromEntries(told))}`);
  for (const [name, n] of Object.entries(met)) assert.ok(n > 10, `${name}: only ${n} in all companies`);
  for (const [name, times] of told) assert.ok(times > 3, `"${name}" was noticed ${times} times, READS_BY_ID_SEED=${seed}`);
});
