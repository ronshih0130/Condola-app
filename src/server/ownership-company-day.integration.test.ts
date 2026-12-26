// MGT-80, MGT-82, MGT-200-AC7: the first day belongs to the company, including the first report.
// Each close is real inside a disposable clone. Each company has exactly one home and no older money.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { inRequest } from "./test-request-cache";
import { createPropertyV3 } from "./b042b-property-new";
import { decisionSession, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { closeStatus, currentCloseMonth, monthCloseReadiness } from "./b3-month-close";
import { brandProperty } from "./b3-property";
import { closeMonth, createProperty } from "./domain";
import { USERS } from "./ids";
import { commitImportBatch } from "./import-batch";
import type { ImportRequestRow } from "./owner-import";
import { ownerPropertyNames, statementRoster } from "./queries";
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
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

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
  } finally { t.mock.timers.reset(); }
});
