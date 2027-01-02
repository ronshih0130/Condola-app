// 今天, the bill preview and 收款 name the same month: the one it is where the company is. Around the first of a month the database's own date
// (UTC) is another day than the company's: in Taiwan until 08:00 it is still last month, on the west coast from 16:00 it is already the next.
// A cloned disposable database with a clock of its own, synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { monthlyBillTotals } from "../lib/b3-today";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { USERS } from "./ids";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { readMoneyPage } from "./money-page";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { inRequest } from "./test-request-cache";
import { readTodayPage, readTodaySeparately } from "./today-page-load";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const COMPANIES = [{ name: "Taiwan", zone: "Asia/Taipei", utc: "+08:00" }, { name: "west coast", zone: "America/Los_Angeles", utc: "-08:00" }].map(company => ({ ...company, org: randomUUID() }));
/** December of next year and the two months after it: the tests' clock has to stay after the real one. 今天 counts the time it has left with
 * clock_timestamp(), which stays real, against now(), which is the tests': with an earlier clock every list would come too late and be cut off. */
const YEAR = new Date().getUTCFullYear() + 1, [DEC, JAN, FEB] = [`${YEAR}-12`, `${YEAR + 1}-01`, `${YEAR + 1}-02`];
const MONTHS = [DEC, JAN, FEB];
/** What a bill of the month asks, in cents, of the home and of the lease that is over: another amount for each month, and no two sums are the same,
 * so the figure tells which month each of the two bills is of. */
const RENT: Record<string, number> = { [DEC]: 1_200_000, [JAN]: 1_300_000, [FEB]: 1_400_000 };
const ENDED: Record<string, number> = { [DEC]: 50_000, [JAN]: 60_000, [FEB]: 80_000 };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  const orgs = COMPANIES.map(company => company.org);
  for (const { org, zone } of COMPANIES) {
    await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment) VALUES($1,'Synthetic','TW','TWD',$2,'live')", [org, zone]);
    await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, USERS.admin]);
  }
  for (const key of ["brand_v2", "brand_v3", "today_home", "today_dash", "lease_end_invoices", "billing_previews"]) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',to_jsonb($2::text[]))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, orgs]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=ANY($1::uuid[])", [orgs, key]);
  }
  await enableFullBillForTest(db, orgs[0], orgs.slice(1));
  for (const company of COMPANIES) await leases(company);
  // The clock of new connections: now() in a statement of the app is test_clock.now(). current_date can't be set, and nothing here may depend on it.
  await q("CREATE SCHEMA test_clock");
  await q("CREATE TABLE test_clock.at AS SELECT clock_timestamp() AS at");
  await q("CREATE FUNCTION test_clock.now() RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS 'SELECT at FROM test_clock.at'");
  await q("GRANT USAGE ON SCHEMA test_clock TO PUBLIC"); await q("GRANT EXECUTE ON FUNCTION test_clock.now() TO PUBLIC");
  const path = (await q<{ search_path: string }>("SHOW search_path"))[0].search_path;
  await q(`ALTER ROLE CURRENT_USER IN DATABASE "${db.database}" SET search_path = test_clock, pg_catalog, ${path}`);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

/** One home that has its bill every month, one entered into Condola on 15 December and never billed, and one whose lease is over but has a bill every month. */
async function leases({ org, zone, utc }: typeof COMPANIES[number]) {
  for (const kind of ["billed", "entered in December", "over"]) {
    const property = (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD',$3) RETURNING id::text", [org, `Synthetic ${kind}`, zone]))[0].id;
    const unit = (await q("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','whole_unit') RETURNING id::text", [org, property]))[0].id;
    const lease = (await q(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,rent_frequency,created_at)
      VALUES($1,$2,$3,$3,'active','imported','2025-01-01','2099-12-31','TWD',1200000,'monthly',$4) RETURNING id::text`, [org, property, unit, `${kind === "entered in December" ? `${DEC}-15` : "2025-01-01"}T00:00:00${utc}`]))[0].id;
    const contact = (await q("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true) RETURNING id::text", [org]))[0].id;
    await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, contact]);
    if (kind !== "entered in December") for (const month of MONTHS) {
      const amount = (kind === "over" ? ENDED : RENT)[month], first = `${month}-01`;
      const bill = (await q(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,period_end,status)
        VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,$5::date,($5::date+interval '1 month - 1 day')::date,'open') RETURNING id::text`, [org, property, lease, `T-${randomUUID().slice(0, 12)}`, first]))[0].id;
      await q(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,service_period)
        VALUES($1,$2,1,'rent','Synthetic',$3::bigint,$3::bigint,daterange($4::date,($4::date+interval '1 month')::date,'[)'))`, [org, bill, amount, first]);
    }
    if (kind === "over") await q("UPDATE leases SET status='ended',moved_out_on='2026-11-30' WHERE id=$1", [lease]);
  }
}
/** What each page says about "this month": 今天 as one page, 今天 of a company with custom roles, the preview without a month, 收款 without a month. */
async function said(session: Session) {
  const pages = [await inRequest(() => readTodayPage(session)), await inRequest(() => readTodaySeparately(session))].map(page => {
    assert.ok(page.monthly, "今天 has its figure");
    const [[currency, sum]] = monthlyBillTotals(page.monthly.rows, page.monthly.defaultCurrency);
    return { month: page.monthly.month, currency, due: Number(sum.due), counts: page.monthly.counts };
  });
  const preview = await inRequest(() => readFullBillPreview(session, undefined)), money = await inRequest(() => readMoneyPage(session, {}));
  assert.ok(preview.state === "ready" && money.bills.state === "ready", "the preview and 收款 are there");
  return { pages, preview: preview.month, money: money.month };
}

for (const [last, next] of [[JAN, FEB], [DEC, JAN]]) for (const company of COMPANIES)
  test(`${company.name}, ${next}-01: last month until 23:59, the new one from 00:00, on 今天, in the preview and on 收款`, async t => {
    const session = await decisionSession(db, USERS.admin, "staff", "admin", company.org);
    await q("UPDATE auth_sessions SET expires_at='2099-01-01' WHERE id=$1", [session.sessionId]);
    const lastDay = new Date(Date.parse(`${next}-01T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    for (const [day, time, month] of [[lastDay, "23:59", last], [`${next}-01`, "00:00", next], [`${next}-01`, "07:59", next], [`${next}-01`, "08:00", next]] as [string, string, string][]) {
      const at = `${day}T${time}:00${company.utc}`;
      await q("UPDATE test_clock.at SET at=$1", [at]);
      t.mock.timers.enable({ apis: ["Date"], now: new Date(at) });
      try {
        // The lease entered in December asks for no bill in December: that rent was usually collected before.
        const page = { month: Number(month.slice(5)), currency: "TWD", due: RENT[month] + ENDED[month], counts: { billed: 1, missing: month === DEC ? 0 : 1 } };
        assert.deepEqual(await said(session), { pages: [page, page], preview: month, money: month }, `${at}`);
      } finally { t.mock.timers.reset(); }
    }
  });
