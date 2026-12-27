// MGT-80, MGT-82, MGT-200-AC7: the first day belongs to the company, including the first report.
// Each close uses a separate company with one home and no older money in a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { Client } from "pg";
import { inRequest } from "./test-request-cache";
import { createPropertyV3 } from "./b042b-property-new";
import { decisionSession, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { closeStatus, currentCloseMonth, monthCloseReadiness } from "./b3-month-close";
import { brandProperty } from "./b3-property";
import { closeMonth, createProperty } from "./domain";
import { txOn } from "./db";
import { asApiRole } from "./esign/line-source-guard.test";
import { bill, leave, raw, saved, settledHome, settlement, staff, startSettledOwner, topUp } from "./fixtures/settled-owner";
import { ORG_ID, USERS } from "./ids";
import { commitImportBatch } from "./import-batch";
import type { ImportRequestRow } from "./owner-import";
import { ownerHome, ownerPropertyNames, statementRoster } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const moments = [
  ...["00:30", "07:59", "08:01"].map(time => ({
    zone: "Asia/Taipei", at: `2027-02-01T${time}:00+08:00`, day: "2027-02-01", previous: "2027-01",
  })),
  // The property created for this TWD company is in Taipei. Both Taipei and UTC have already entered February.
  { zone: "America/Los_Angeles", at: "2027-01-31T16:30:00-08:00", day: "2027-01-31", previous: "2026-12" },
];
const cases = moments.flatMap((moment, i) => (i === 0 ? ["v3", "legacy", "import"] : ["v3"])
  .map(writer => ({ ...moment, writer, org: randomUUID() })));
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await db.query("SET TIME ZONE 'UTC'");
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

describe("B-042b and MGT-200-AC7 at the turn of the month", () => {
  test.before(async () => {
    const flags = ["brand_v2", "brand_v3", "statement_money_check", "owner_net_ledger", "monthly_report_delivery"];
    for (const { org, zone } of cases) {
      await db.query(`INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment,feature_flags)
        VALUES($1,'Synthetic','TW','TWD',$2,'live',$3::jsonb)`, [org, zone, JSON.stringify(Object.fromEntries(flags.map(key => [key, true])))]);
      await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, USERS.admin]);
    }
    for (const key of flags) await db.query(`INSERT INTO platform_settings(key,value)
      VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',to_jsonb($2::text[])))
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [key, cases.map(c => c.org)]);

    // Only new connections in this clone see our now(). PostgreSQL's special date keywords cannot be shadowed.
    await db.query("CREATE SCHEMA test_clock");
    await db.query("CREATE TABLE test_clock.at(at timestamptz NOT NULL)");
    await db.query("INSERT INTO test_clock.at VALUES($1)", [cases[0].at]);
    await db.query("CREATE FUNCTION test_clock.now() RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS 'SELECT at FROM test_clock.at'");
    await db.query("GRANT USAGE ON SCHEMA test_clock TO PUBLIC");
    await db.query("GRANT EXECUTE ON FUNCTION test_clock.now() TO PUBLIC");
    const path = (await db.query("SHOW search_path")).rows[0].search_path;
    await db.query(`ALTER ROLE CURRENT_USER IN DATABASE "${db.database}" SET search_path = test_clock, pg_catalog, ${path}`);
    // This definer has its own path. Give it the very same instant for these six cases only.
    await db.query("ALTER FUNCTION app.is_property_owner(uuid) SET search_path=test_clock,pg_catalog,public,pg_temp");
  });
  test.after(async () => {
    await db.query("ALTER FUNCTION app.is_property_owner(uuid) SET search_path=public,pg_temp");
    await db.query(`ALTER ROLE CURRENT_USER IN DATABASE "${db.database}" RESET search_path`);
  });

  async function addHome(writer: string, admin: Session, name: string, owner: Awaited<ReturnType<typeof syntheticOwner>>) {
    if (writer === "import") {
      const row: ImportRequestRow = {
        line: 2, propertyName: name, address: "台北市大安區測試路3號", ownerName: owner.name, ownerEmail: "",
        rentalMode: "整層", unitLabel: "3F", roomLabel: "", roomType: "", area: "", rent: "20000", tenantName: "", tenantPhone: "",
        tenantEmail: "", startDate: "", endDate: "", deposit: "", dueDay: "", electricity: "", rate: "", billKwh: "", billAmount: "",
        depositReason: "", rateReason: "", notes: "",
      };
      const result = await commitImportBatch(admin, { fileName: "home.csv", rows: [row], sameOwners: { file: [], saved: [owner.contact], other: [] } });
      assert.deepEqual(result.errors.filter(issue => issue.severity === "error"), []);
      const homes = await db.query("SELECT id FROM properties WHERE org_id=$1 AND name=$2", [admin.orgId, name]);
      assert.equal(homes.rowCount, 1);
      return homes.rows[0].id as string;
    }
    if (writer === "legacy") return (await createProperty(admin, {
      name, city: "台北市", district: "大安區", street: "測試路3號", currency: "TWD", ownerMode: owner.contact,
      ownerName: "", ownerPhone: "", ownerEmail: "", canViewTenantPhone: false, unitLabel: "3F", floor: "3", rentalMode: "whole_unit",
      rooms: [{ label: "3F", roomType: "whole_home", baseRentMajor: 20000 }], submitToken: randomUUID(),
    })).propertyId;
    return (await createPropertyV3(admin, {
      name, existingPropertyId: null, unitLabel: "", rentalMode: "whole_unit", rooms: [],
      owner: { mode: "existing", id: owner.contact }, submitToken: randomUUID(),
    })).propertyId;
  }

  for (const { org, zone, at, day, previous, writer } of cases) test(`${writer} ${zone} ${at}: immediate ownership, first report in ${day.slice(0, 7)}`, async t => {
    await db.query("UPDATE test_clock.at SET at=$1", [at]);
    const admin = await decisionSession(db, USERS.admin, "staff", "admin", org);
    const owner = await syntheticOwner(db, org);
    await db.query("UPDATE auth_sessions SET expires_at='2099-01-01' WHERE id IN ($1,$2)", [admin.sessionId, owner.session.sessionId]);
    t.mock.timers.enable({ apis: ["Date"], now: new Date(at) });
    try {
      const month = day.slice(0, 7), name = "Synthetic home";
      assert.equal(await inRequest(() => currentCloseMonth(admin)), month);
      const propertyId = await inRequest(() => addHome(writer, admin, name, owner));
      const links = await db.query(`SELECT effective_from::text AS start, is_primary FROM property_owners
        WHERE org_id=$1 AND property_id=$2 AND owner_contact_id=$3`, [org, propertyId, owner.contact]);
      assert.deepEqual(links.rows, [{ start: day, is_primary: true }]);
      const page = await inRequest(() => brandProperty(admin, propertyId));
      assert.ok(page.state === "ready");
      assert.equal(page.ownerContactId, owner.contact);
      assert.equal(page.ownerName, owner.name);
      assert.deepEqual(page.rows.map(row => row.ownerReady), [true]);
      assert.deepEqual(await inRequest(() => ownerPropertyNames(owner.session)), [{ id: propertyId, name }]);

      const roster = async (period: string) => (await inRequest(() => statementRoster(admin, period))).map(row => row.owner_id);
      assert.deepEqual(await roster(previous), []);
      const before = await inRequest(() => monthCloseReadiness(admin, previous));
      assert.ok(before);
      assert.equal(before.statements, 0);
      assert.deepEqual(before.reportProblems, []);
      assert.equal(closeStatus(before).enabled, true);
      assert.equal(await inRequest(() => closeMonth(admin, previous, "")), true);
      assert.equal((await db.query("SELECT 1 FROM month_closes WHERE org_id=$1 AND period_month=$2", [org, previous + "-01"])).rowCount, 1);
      assert.deepEqual(await roster(month), [owner.contact]);
      const current = await inRequest(() => monthCloseReadiness(admin, month));
      assert.equal(current?.notEnded, true);
      assert.equal(current?.statements, 1);
      assert.deepEqual(current?.reportProblems?.map(problem => problem.ownerId), [owner.contact]);

      // Both views exclude tomorrow's link and a link whose exclusive end is today.
      for (const [startOffset, end] of [[1, null], [0, day]] as const) {
        const changed = await db.query(`UPDATE property_owners SET effective_from=$4::date+$5::int, effective_to=$6::date
          WHERE org_id=$1 AND property_id=$2 AND owner_contact_id=$3`, [org, propertyId, owner.contact, day, startOffset, end]);
        assert.equal(changed.rowCount, 1);
        const outside = await inRequest(() => brandProperty(admin, propertyId));
        assert.ok(outside.state === "ready");
        assert.equal(outside.ownerContactId, null);
        assert.deepEqual(outside.rows.map(row => row.ownerReady), [false]);
        assert.deepEqual(await inRequest(() => ownerPropertyNames(owner.session)), []);
      }
      if (writer === "v3") {
        // Re-picking an ended link takes makePrimaryOwner's insert, bypassing ensureOwner's insert.
        await db.query(`UPDATE property_owners SET effective_from=$2::date-10,effective_to=$2::date-1,
          can_view_tenant_phone=false WHERE property_id=$1`, [propertyId, day]);
        await db.query(`UPDATE organizations SET settings=coalesce(settings,'{}') || '{"show_tenant_phone":true}'::jsonb
          WHERE id=$1`, [org]);
        await inRequest(() => createPropertyV3(admin, {
          name: "", existingPropertyId: propertyId, unitLabel: "6F", rentalMode: "whole_unit", rooms: [],
          owner: { mode: "existing", id: owner.contact }, submitToken: randomUUID(),
        }));
        const relinked = await db.query(`SELECT effective_from=$2::date AS today, effective_to IS NULL AS open,
          is_primary, can_view_tenant_phone AS phone FROM property_owners
          WHERE property_id=$1 AND owner_contact_id=$3 ORDER BY effective_from`, [propertyId, day, owner.contact]);
        assert.deepEqual(relinked.rows, [
          { today: false, open: false, is_primary: false, phone: false },
          { today: true, open: true, is_primary: true, phone: true },
        ]);
      }
    } finally { t.mock.timers.reset(); }
  });
});

// Real clock, original definer paths. The two zones are 26 hours apart. At least one
// differs from UTC, and the home in the other zone always has a different day.
const east = "Pacific/Kiritimati", west = "Etc/GMT+12";
const zones = [east, west];
const opposite = (zone: string) => zone === east ? west : east;
const q = async <T extends object = { id: string }>(sql: string, args: unknown[] = []) =>
  (await db.query(sql, args)).rows as T[];

async function fixture(zone: string) {
  const org = randomUUID(), property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await q(`INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment,feature_flags)
    VALUES($1,'Synthetic','TW','TWD',$2,'live','{"brand_v2":true,"brand_v3":true,"lease_renewal":true,"mgt176_payee_s1":true}')`, [org, zone]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, USERS.admin]);
  for (const key of ["lease_renewal", "mgt176_payee_s1"]) {
    await q(`INSERT INTO platform_settings(key,value)
      VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text),'expires_at','2099-01-01T00:00:00Z'))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, org]);
  }
  const admin = await decisionSession(db, USERS.admin, "staff", "admin", org);
  const owner = await syntheticOwner(db, org);
  await q("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'One home','TW','TWD',$3)",
    [property, org, opposite(zone)]);
  await q("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'3F')", [unit, org, property]);
  const [{ today }] = await q<{ today: string }>("SELECT (now() AT TIME ZONE $1)::date::text AS today", [zone]);
  async function link(from: number, to: number | null, contact = owner.contact) {
    await q(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to,is_primary)
      VALUES($1,$2,$3,$4::date+$5::int,$4::date+$6::int,$7)`, [org, property, contact, today, from, to, contact === owner.contact]);
  }
  async function rent(start?: string) {
    await q(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      VALUES($1,$2,$3,$4,$4,'active','imported',coalesce($5::date,current_date-30),current_date+30,'TWD',100000)`,
    [lease, org, property, unit, start ?? null]);
    const [tenant] = await q("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Tenant') RETURNING id", [org]);
    await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, tenant.id]);
    await q(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status)
      VALUES($1,$2,$3,$4,$5,'TWD',current_date+7,current_date,'open')`, [org, property, lease, tenant.id, randomUUID()]);
  }
  return { org, property, unit, lease, today, admin, owner, link, rent };
}
type Home = Awaited<ReturnType<typeof fixture>>;
const asUser = <T,>(s: Session, read: (c: Client) => Promise<T>) =>
  txOn(db, s.userId, read, { orgId: s.orgId, environment: s.environment });

async function asService<T>(s: Session, sql: string, args: unknown[]) {
  await q("BEGIN");
  try {
    await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [s.userId, s.orgId]);
    await asApiRole(db, "service_role");
    const [row] = await q<{ result: T }>(sql, args);
    await q("COMMIT");
    return row.result;
  } catch (error) {
    await q("ROLLBACK");
    throw error;
  }
}

// Exercise the policies directly, without the extra filters in ownerPropertyNames.
// The owner can still see their own historical link under owner_po_read.
async function rights(h: Home, s: Session) {
  return asUser(s, async c => (await c.query(`SELECT app.is_property_owner($1) AS owns,
    EXISTS (SELECT FROM properties WHERE id=$1) AS home,
    EXISTS (SELECT FROM units WHERE id=$2) AS unit,
    EXISTS (SELECT FROM leases WHERE id=$3) AS lease,
    EXISTS (SELECT FROM invoices WHERE lease_id=$3) AS invoice,
    EXISTS (SELECT FROM owner_lease_tenants WHERE lease_id=$3) AS tenants`, [h.property, h.unit, h.lease])).rows[0]);
}
const visible = (yes: boolean) => ({ owns: yes, home: yes, unit: yes, lease: yes, invoice: yes, tenants: yes });

for (const zone of zones) {
  test(`OWN-33 is_property_owner: first day, expired, future, stranger and foreign company in ${zone}`, async () => {
    const h = await fixture(zone), other = await fixture(opposite(zone));
    const former = await syntheticOwner(db, h.org), future = await syntheticOwner(db, h.org);
    const stranger = await syntheticOwner(db, h.org), ending = await syntheticOwner(db, h.org);
    await h.link(0, 1);
    await h.link(-10, -1, former.contact);
    await h.link(-10, 0, ending.contact);
    await h.link(1, null, future.contact);
    await h.rent();
    await other.link(0, null);
    assert.deepEqual(await rights(h, h.owner.session), visible(true));
    assert.deepEqual(await ownerPropertyNames(h.owner.session), [{ id: h.property, name: "One home" }]);
    assert.deepEqual((await ownerHome(h.owner.session)).map(r => r.lease_id), [h.lease]);
    for (const denied of [former, ending, future, stranger, other.owner]) {
      assert.deepEqual(await rights(h, denied.session), visible(false));
      assert.ok(!(await ownerPropertyNames(denied.session)).some(p => p.id === h.property));
      assert.ok(!(await ownerHome(denied.session)).some(r => r.lease_id === h.lease));
    }
    assert.deepEqual(await rights(other, h.owner.session), visible(false));
  });

  test(`O_PHONE_CURRENT_OWNER owner_lease_tenants: staff lose the last link at company expiry in ${zone}`, async () => {
    const h = await fixture(zone);
    await h.link(-10, 0);
    await h.rent();
    const phones = () => asUser(h.admin, async c => {
      await c.query("SELECT set_config('TimeZone',$1,true)", [opposite(zone)]);
      return (await c.query("SELECT phone_visible FROM owner_lease_tenants WHERE lease_id=$1", [h.lease])).rows;
    });
    assert.deepEqual(await phones(), []);
    await q("UPDATE property_owners SET effective_to=effective_to+1 WHERE property_id=$1", [h.property]);
    assert.deepEqual(await phones(), [{ phone_visible: true }]);
  });

  test(`B-014 statement_document: the issued report and all its properties in ${zone}`, async () => {
    const h = await fixture(zone);
    await h.link(0, 1);
    const [statement] = await q(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at)
      VALUES($1,$2,'TWD',date_trunc('month',$3::date)::date,(date_trunc('month',$3::date)+interval '1 month')::date-1,
        'issued',now()) RETURNING id`, [h.org, h.owner.contact, h.today]);
    await q(`INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor)
      VALUES($1,$2,$3,'adjustment','Synthetic',0)`, [h.org, statement.id, h.property]);
    const document = (s: Session) => asUser(s, async c => (await c.query(
      "SELECT app.statement_document($1,'owner',$2,'detail') AS doc", [statement.id, s.sessionId])).rows[0].doc);
    assert.equal((await document(h.owner.session))?.properties, "One home");
    assert.equal(await document((await syntheticOwner(db, h.org)).session), null);
    const [second] = await q(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
      VALUES($1,'Second home','TW','TWD',$2) RETURNING id`, [h.org, opposite(zone)]);
    await q(`INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor)
      VALUES($1,$2,$3,'adjustment','Second',0)`, [h.org, statement.id, second.id]);
    await q(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from)
      VALUES($1,$2,$3,$4::date+1)`, [h.org, second.id, h.owner.contact, h.today]);
    assert.equal(await document(h.owner.session), null, "one future property denies the whole document");
    await q("UPDATE property_owners SET effective_from=$2::date WHERE property_id=$1", [second.id, h.today]);
    assert.equal((await document(h.owner.session))?.properties, "One home・Second home");
    await q("UPDATE property_owners SET effective_from=$2::date-4,effective_to=$2::date WHERE property_id=$1", [h.property, h.today]);
    assert.equal(await document(h.owner.session), null);
  });
}

async function payee(zone: string, end: number | null = 0) {
  const h = await fixture(zone);
  // Both endpoints are inclusive here. Only the company date matches this one-day decision.
  await h.link(0, end);
  const [account] = await q(`INSERT INTO bank_accounts(org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,owner_contact_id,show_to_tenants)
    VALUES($1,'Synthetic','Synthetic','Synthetic','013','1234','TW','TWD',$2,true) RETURNING id`, [h.org, h.owner.contact]);
  await q(`INSERT INTO app.m176_selections(org_id,kind,target_id,mode,account_id,actor_id,actor_role,actor_name,owner_contact_id,log_line)
    VALUES($1,'owner',$2,'owner',$3,$4,'admin','Synthetic',$2,'Synthetic')`, [h.org, h.owner.contact, account.id, USERS.admin]);
  return { ...h, account: account.id };
}

for (const zone of zones) {
  test(`MGT-176 m176_new_lease: inherit the first day's payee in ${zone}`, async () => {
    for (const end of [null, 0]) {
      const h = await payee(zone, end);
      await h.rent(h.today);
      assert.deepEqual(await q("SELECT payee_bank_account_id FROM leases WHERE id=$1", [h.lease]), [{ payee_bank_account_id: h.account }]);
    }
  });

  test(`MGT-176 m176_gateway_internal: the owner's portal lists the same decision in ${zone}`, async () => {
    const h = await payee(zone);
    const result = await asService<{ status: string; rows: { id: string; accountId: string }[] }>(h.owner.session,
      "SELECT app.m176_gateway($1,$1,'live',$2,'owner','portal','',NULL,'{}') AS result", [h.org, h.owner.session.sessionId]);
    assert.equal(result.status, "ok");
    assert.deepEqual(result.rows.map(r => [r.id, r.accountId]), [[h.property, h.account]]);
  });

  test(`PLT-77 plt77_payees_to_choose: the hidden account still needs replacement in ${zone}`, async () => {
    const h = await payee(zone);
    await q("UPDATE bank_accounts SET show_to_tenants=false WHERE id=$1", [h.account]);
    const choose = (id: string) => asService(h.admin, "SELECT app.plt77_payees_to_choose($1,$2) AS result", [h.org, id]);
    assert.deepEqual(await choose(h.owner.contact), [{ propertyId: h.property, name: "One home" }]);
    assert.deepEqual(await choose(randomUUID()), []);
  });

  test(`MGT-130 b071_owner_renewal_context: the current party in ${zone}`, async () => {
    const h = await fixture(zone);
    await h.link(0, 0);
    await h.rent();
    const [row] = await q<{ cards: { contactId: string }[] }>("SELECT app.b071_owner_renewal_context($1,$2,'100000','TWD') AS cards", [h.org, h.lease]);
    assert.deepEqual(row.cards.map(c => c.contactId), [h.owner.contact]);
  });

  test(`MGT-130 b071_intent_core: staff can record that party independently of the cards in ${zone}`, async () => {
    const h = await fixture(zone);
    await h.link(0, 0);
    await h.rent();
    const [{ fp }] = await q<{ fp: string }>(`SELECT md5(jsonb_build_array(l.id,l.start_date,l.end_date,l.status,l.terminated_on,l.moved_out_on,p.timezone)::text) AS fp
      FROM leases l JOIN properties p ON p.id=l.property_id WHERE l.id=$1`, [h.lease]);
    const answer = await asService<{ status: string }>(h.admin, `SELECT app.b071_record_party_intent(
      $1,$1,'live',$2,$3,$4,$5,0,0,$6,'renew','phone',$7,NULL,false) AS result`,
    [h.org, h.admin.sessionId, h.lease, randomUUID(), "owner:" + h.owner.contact, fp, h.today]);
    assert.equal(answer.status, "saved");
  });
}

describe("MGT-236 move-out settlement", () => {
  test.before(async () => { await startSettledOwner(); });
  async function home(zone: string, deposit = 40000) {
    await q("UPDATE organizations SET timezone=$1 WHERE id=$2", [zone, ORG_ID]);
    const x = await settledHome({ owner: null, deposit });
    await q("UPDATE properties SET timezone=$1 WHERE id=$2", [opposite(zone), x.property]);
    const [{ today }] = await q<{ today: string }>("SELECT (now() AT TIME ZONE $1)::date::text AS today", [zone]);
    return { x, today };
  }
  async function draft(zone: string) {
    const { x, today } = await home(zone);
    await leave(x, "2026-02-01");
    const s = await settlement(x);
    await s.type("repair", 1000, "owner");
    return { x, s, today };
  }
  async function adjacent(property: string, today: string) {
    const owners: string[] = [];
    for (const [from, to] of [[-10, 0], [0, 1], [1, null]] as const) {
      const owner = await syntheticOwner(db, ORG_ID);
      owners.push(owner.contact);
      await q(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to,is_primary)
        VALUES($1,$2,$3,$4::date+$5::int,$4::date+$6::int,$7)`, [ORG_ID, property, owner.contact, today, from, to, from === 0]);
    }
    return owners;
  }
  for (const zone of zones) {
    test(`b011_owner_view: eligibility in ${zone} without a next-owner fallback`, async () => {
      const { x, today } = await draft(zone);
      const owner = await syntheticOwner(db, ORG_ID);
      // End yesterday if the home is behind, today if ahead (the fallback includes today's end).
      await q(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to)
        VALUES($1,$2,$3,$4::date-30,$4::date-$5::int)`, [ORG_ID, x.property, owner.contact, today, zone === east ? 1 : 0]);
      assert.equal((await raw(x)).ownerReport?.hasOwner, zone === west);
    });

    test(`b011_count_for_owner: sending assigns the entry to today's owner in ${zone}`, async () => {
      const { x, s, today } = await draft(zone);
      const owners = await adjacent(x.property, today);
      const preview = (await raw(x)).ownerReport;
      assert.deepEqual(preview?.counts.map(c => c.months), [[today.slice(0, 7)]]);
      saved(await s.send());
      assert.deepEqual(await q(`SELECT owner_ids,counted_on::text AS day FROM app.deposit_report_entries
        WHERE org_id=$1 AND lease_id=$2`, [ORG_ID, x.lease]), [{ owner_ids: [owners[1]], day: today }]);
    });

    test(`AC9 b011_count_for_owner: a correction uses the prior send instant in ${zone}`, async () => {
      const { x, today } = await home(zone);
      const owners = await adjacent(x.property, today);
      const rent = await bill(x, "2026-01", ["rent", 20000]);
      await leave(x, "2026-02-01");
      const s = await settlement(x);
      await s.take(rent);
      // Old send signature, as in deposit-in-owner-report.integration.test.ts.
      const f = await s.form();
      const first = await asService<{ status: string }>(staff, `SELECT app.b011_send(
        $1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::bigint,$8::bigint,$9::int,$10::bigint) AS result`,
      [ORG_ID, staff.sessionId, f.requestId, f.leaseId, f.settlementId, f.expectedRevision, f.expectedDepositMinor,
        f.expectedTotalDeductionMinor, f.expectedLineCount, f.expectedReceiptSourceRevision]);
      assert.equal(first.status, "saved");
      await s.correct(() => s.change(rent, 18000));
      assert.deepEqual(await q(`SELECT e.owner_ids, e.counted_on=(v.sent_at AT TIME ZONE $2)::date AS local
        FROM app.deposit_report_entries e JOIN app.deposit_settlement_versions v
          ON v.settlement_id=e.settlement_id AND v.version_no=e.version_no
        WHERE e.lease_id=$1 AND e.before_release`, [x.lease, zone]), [{ owner_ids: [owners[1]], local: true }]);
    });

    test(`AC4 b011_count_for_owner: an explicit top-up date keeps its own owner in ${zone}`, async () => {
      const { x, today } = await home(zone, 15000);
      const owners = await adjacent(x.property, today);
      const rent = await bill(x, "2026-01", ["rent", 20000]);
      await leave(x, "2026-02-01");
      const s = await settlement(x);
      await s.take(rent);
      saved(await s.send());
      const [{ yesterday }] = await q<{ yesterday: string }>("SELECT ($1::date-1)::text AS yesterday", [today]);
      await topUp(x, 5000, yesterday);
      assert.deepEqual(await q(`SELECT owner_ids,counted_on::text AS day FROM app.deposit_report_entries
        WHERE org_id=$1 AND lease_id=$2 ORDER BY seq`, [ORG_ID, x.lease]), [
        { owner_ids: [owners[1]], day: today }, { owner_ids: [owners[0]], day: yesterday },
      ]);
    });
  }
});

const migration = "20261231235960_ownership_company_day", later = "20261231235980_one_report_reader"; // Spec-Change: `later` changed one of the same functions, so it goes first
const functions = [
  "m176_new_lease", "m176_gateway_internal", "plt77_payees_to_choose", "statement_document",
  "b071_intent_core", "b071_owner_renewal_context", "b011_count_for_owner", "b011_owner_view",
  "is_property_owner", "owner_lease_tenants",
];
const definitions = () => q<{ name: string; prosrc: string; anon: boolean; provolatile: string }>(`
  SELECT oid,proname AS name,prosrc,proowner,proconfig,prosecdef,provolatile,proacl::text,
         has_function_privilege('anon',oid,'EXECUTE') AS anon
  FROM pg_catalog.pg_proc WHERE pronamespace='app'::regnamespace AND proname=ANY($1::text[]) ORDER BY oid`, [functions]);

test("OWN-33 rollback and reapply: no earlier home, no extension for a former owner, identical catalog except bodies", async () => {
  const notes = JSON.parse(readFileSync(`supabase/migration-notes/${migration}.json`, "utf8"));
  assert.equal(notes.addOnly, false);
  const newest = await definitions();
  await db.query(readFileSync(`scripts/rollback/${later}.sql`, "utf8"));
  assert.match(notes.reason, /ownership/i);
  const head = await definitions();
  assert.deepEqual(head.map(r => r.name).sort(), [...functions].sort());
  assert.ok(head.every(r => !r.anon));
  assert.equal(head.find(r => r.name === "is_property_owner")?.provolatile, "s");
  const samples = [];
  for (const zone of ["UTC", ...zones]) {
    const h = await fixture(zone);
    await h.rent();
    for (const [from, to] of [[-5, -1], [-5, 0], [-5, 1], [0, null], [1, null]] as const) {
      const person = await syntheticOwner(db, h.org);
      await h.link(from, to, person.contact);
      const [expected] = await q<{ old: boolean; current: boolean }>(`SELECT
        effective_to IS NULL OR effective_to>current_date AS old,
        effective_from<=$2::date AND (effective_to IS NULL OR effective_to>$2::date) AS current
        FROM property_owners WHERE owner_contact_id=$1`, [person.contact, h.today]);
      samples.push({ h, session: person.session, expected, label: `${zone} [${from},${to})` });
    }
  }
  await db.query(readFileSync(`scripts/rollback/${migration}.sql`, "utf8"));
  try {
    const old = await definitions();
    assert.deepEqual(old, head.map((row, i) => ({ ...row, prosrc: old[i].prosrc })));
    for (const [i, row] of old.entries()) assert.notEqual(row.prosrc, head[i].prosrc, row.name);
    for (const { h, session, expected, label } of samples) {
      const seen = await rights(h, session);
      assert.deepEqual(seen, { ...visible(expected.old), tenants: expected.current }, label);
    }
  } finally {
    await db.query(readFileSync(`supabase/migrations/${migration}.sql`, "utf8"));
  }
  assert.deepEqual(await definitions(), head);
  await db.query(readFileSync(`supabase/migrations/${later}.sql`, "utf8"));
  assert.deepEqual(await definitions(), newest);
  for (const { h, session, expected, label } of samples) {
    assert.deepEqual(await rights(h, session), visible(expected.current), label);
  }
});
