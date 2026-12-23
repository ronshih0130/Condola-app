import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { RECORD_MONEY_CHOICES_SQL, recordMoneyChoices } from "./b074-record-money";
import { tx } from "./db";
import { recordPayment } from "./domain";
import { FlowError } from "./errors";
import { USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const org = randomUUID(), otherOrg = randomUUID(), owner = randomUUID(), otherOwner = randomUUID();
const companyAccount = randomUUID(), ownerAccount = randomUUID(), archivedOwnerAccount = randomUUID(), hiddenCompanyAccount = randomUUID();
const manager: Session = {
  userId: USERS.manager, sessionId: randomUUID(), kind: "staff", role: "manager", orgId: org, liveOrgId: org,
  environment: "live", email: "", name: "Manager", locale: "zh-TW", calendar: "gregorian", leaseId: null,
};

// MGT-143-AC4 / MGT-176-AC1. Give the two sources conflicting answers, including on
// leases with no payment history. Authority dates and property archival do not reassign a payee.
type Fixture = {
  // archivedOwner / hiddenCompany: overrides to an account no tenant can see. The writer still uses them.
  payee: "default" | "company" | "owner" | "archivedOwner" | "hiddenCompany";
  legacy: "management" | "owner" | "missing";
  authority?: "ended" | "future";
  archived?: boolean;
  coTenant?: boolean;
};
const fixtures: Fixture[] = [
  { payee: "default", legacy: "missing" },
  { payee: "default", legacy: "owner", coTenant: true },
  { payee: "company", legacy: "owner", archived: true },
  { payee: "company", legacy: "management", coTenant: true },
  { payee: "owner", legacy: "management" },
  { payee: "owner", legacy: "missing", coTenant: true },
  { payee: "owner", legacy: "owner", authority: "ended" },
  { payee: "owner", legacy: "owner", authority: "future" },
  { payee: "owner", legacy: "owner", archived: true },
  { payee: "archivedOwner", legacy: "management" },
  { payee: "hiddenCompany", legacy: "owner" },
];
const payeeAccount: Record<Fixture["payee"], string | null> = {
  default: null, company: companyAccount, owner: ownerAccount, archivedOwner: archivedOwnerAccount, hiddenCompany: hiddenCompanyAccount,
};
const ownerPayee = (f: Fixture) => f.payee === "owner" || f.payee === "archivedOwner";
const leases = new Map<Fixture, string>();

async function createLease(f: Fixture, org: string, owner: string, leaseMap: Map<Fixture, string>) {
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID(), invoice = randomUUID();
  await db.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')`, [property, org]);
  await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from,effective_to)
    VALUES($1,$2,$3,true,current_date + $4::int,current_date + $5::int)`,
  [org, property, owner, f.authority === "future" ? 30 : -365, f.authority === "ended" ? -30 : null]);
  await db.query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'3F')", [unit, org, property]);
  await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,payee_bank_account_id)
    VALUES($1,$2,$3,$4,$4,'active','imported',current_date-60,'TWD',100000,$5)`,
  [lease, org, property, unit, payeeAccount[f.payee]]);
  for (const name of f.coTenant ? ["Alpha", "Beta"] : ["Alpha"]) {
    const tenant = randomUUID();
    await db.query("INSERT INTO contacts(id,org_id,display_name,is_tenant) VALUES($1,$2,$3,true)", [tenant, org, name]);
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, tenant]);
  }
  await db.query(`INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,status)
    VALUES($1,$2,$3,$4,$5,'TWD',current_date+10,'open')`, [invoice, org, property, lease, randomUUID()]);
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Rent',100000,100000)`, [org, invoice]);
  if (f.legacy !== "missing") {
    await db.query("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,$3,$4)",
      [org, lease, f.legacy, f.legacy === "owner" ? owner : null]);
  }
  if (f.archived) await db.query("UPDATE properties SET archived_at=now() WHERE id=$1", [property]);
  leaseMap.set(f, lease);
}
// Another organization's lease: one this manager would be offered at home (company payee, legacy management).
const crossOrg: Fixture = { payee: "default", legacy: "management" };
const otherLeases = new Map<Fixture, string>();

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await db.query(`INSERT INTO organizations(id,name,country_code,default_currency,environment,feature_flags)
    VALUES($1,'Record money','TW','TWD','live','{"brand_v2":true,"brand_v3":true}')`, [org]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [org, manager.userId]);
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
    VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [manager.sessionId, manager.userId, randomUUID()]);
  await db.query("INSERT INTO contacts(id,org_id,display_name,is_owner) VALUES($1,$2,'Owner',true)", [owner, org]);
  await db.query(`INSERT INTO bank_accounts(id,org_id,nickname,currency,is_default_payee,show_to_tenants,owner_contact_id)
    VALUES($1,$3,'Company','TWD',true,true,NULL),($2,$3,'Owner','TWD',false,true,$4),
          ($5,$3,'Old owner','TWD',false,true,$4),($6,$3,'Hidden company','TWD',false,false,NULL)`,
  [companyAccount, ownerAccount, org, owner, archivedOwnerAccount, hiddenCompanyAccount]);
  // Insert before enabling MGT-176 so its lease creation trigger cannot replace our overrides.
  for (const f of fixtures) await createLease(f, org, owner, leases);
  await db.query(`INSERT INTO organizations(id,name,country_code,default_currency,environment,feature_flags)
    VALUES($1,'Other firm','TW','TWD','live','{"brand_v2":true,"brand_v3":true}')`, [otherOrg]);
  await db.query("INSERT INTO contacts(id,org_id,display_name,is_owner) VALUES($1,$2,'Owner',true)", [otherOwner, otherOrg]);
  await db.query("UPDATE bank_accounts SET archived_at=now() WHERE id=$1", [archivedOwnerAccount]);
  await createLease(crossOrg, otherOrg, otherOwner, otherLeases);
  // pay.record is admin/manager/accountant; maintenance is a member without it. coastAdmin administers only the other firm.
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','active')", [org, USERS.maintenance]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [otherOrg, USERS.coastAdmin]);
  for (const key of ["payment_results_v2", "mgt176_payee_s1"]) {
    await db.query(`INSERT INTO platform_settings(key,value)
      VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text,$3::text),'expires_at','2027-02-01T07:59:59Z'))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, org, otherOrg]);
  }
});
test.after(async () => {
  try { await db?.end(); } finally { await clone?.cleanup(); }
});

for (const b010 of [false, true]) for (const m176 of [false, true]) {
  test(`MGT-143-AC4 list agrees with recordPayment (B-010=${b010}, MGT-176=${m176})`, async t => {
    await db.query(`UPDATE organizations SET feature_flags=feature_flags ||
      jsonb_build_object('payment_results_v2',$2::boolean,'mgt176_payee_s1',$3::boolean) WHERE id IN ($1,$4)`, [org, b010, m176, otherOrg]);
    assert.equal((await db.query("SELECT app.m176_enabled($1) AS enabled", [org])).rows[0].enabled, m176,
      "check the MGT-176 rollout expiry before testing the ON branch");
    const list = await recordMoneyChoices(manager);
    assert.equal(list.state, "ready");
    if (list.state !== "ready") return;

    // recordPayment owns its connections. Run all SQL (including deferred checks) against
    // Postgres, rolling back at each commit boundary, including the separate OFF demo notice.
    const query = Client.prototype.query as (this: Client, sql: string, params?: unknown[]) => Promise<unknown>;
    t.mock.method(Client.prototype, "query", (async function(this: Client, sql: string, params?: unknown[]) {
      if (sql === "COMMIT") {
        await query.call(this, "SET CONSTRAINTS ALL IMMEDIATE");
        return query.call(this, "ROLLBACK");
      }
      return query.call(this, sql, params);
    }) as Client["query"]);
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected outbound request"); });

    for (const [f, leaseId] of leases) {
      await t.test(JSON.stringify(f), async () => {
        const rows = list.choices.filter(row => row.leaseId === leaseId);
        let accepted = false;
        try {
          const result = await recordPayment(manager, {
            leaseId, amountMajor: 400, paidOn: "2026-12-05", method: "cash", last5: "", reference: "", requestId: randomUUID(),
          });
          assert.equal(result.status, "confirmed");
          accepted = true;
        } catch (error) {
          if (!(error instanceof FlowError && error.key === "errors.proxyOwnerConfirmRequired")) throw error;
        }
        // A missing legacy row is accepted: app.m176_payment_collector answers 'management'.
        assert.equal(accepted, m176 ? !ownerPayee(f) : !b010 || f.legacy !== "owner");
        assert.equal(rows.length, accepted ? 1 : 0, "listed exactly when recordPayment accepts");
        if (accepted && f.coTenant) assert.equal(rows[0].tenant, "Alpha、Beta");
        assert.equal((await db.query("SELECT 1 FROM payments WHERE lease_id=$1", [leaseId])).rowCount, 0);
      });
    }
    assert.equal(fetch.mock.callCount(), 0);
  });

  // The decision is bound to the signed-in caller (auth.uid() under the pinned org), never to the arguments.
  test(`MGT-143-AC4 non-members and other firms' leases read false (B-010=${b010}, MGT-176=${m176})`, async () => {
    const canRecord = (user: string, scope: string, p_org: string, p_lease: string) => tx(user, async client =>
      (await client.query<{ ok: boolean }>("SELECT app.b074_can_record_money($1,$2) AS ok", [p_org, p_lease])).rows[0].ok,
    { orgId: scope, environment: "live" }, { readOnly: true });
    const listAs = (user: string) => tx(user, async client =>
      (await client.query<{ leaseId: string }>(RECORD_MONEY_CHOICES_SQL, [org])).rows.map(row => row.leaseId),
    { orgId: org, environment: "live" }, { isolation: "repeatable read", readOnly: true });
    const home = leases.get(fixtures[0])!, away = otherLeases.get(crossOrg)!;
    // Controls: each lease is one its own staff can record against.
    assert.equal(await canRecord(manager.userId, org, org, home), true);
    assert.equal(await canRecord(USERS.coastAdmin, otherOrg, otherOrg, away), true);
    // Non-member, and a member without pay.record (the reader, run as them directly, lists nothing).
    for (const user of [USERS.accountant, USERS.maintenance]) {
      for (const lease of leases.values()) assert.equal(await canRecord(user, org, org, lease), false, user);
      assert.deepEqual(await listAs(user), [], user);
    }
    // Another firm's lease: under this org, under its own org, and with a random id, all false without an error.
    assert.equal(await canRecord(manager.userId, org, org, away), false);
    assert.equal(await canRecord(manager.userId, org, otherOrg, away), false);
    assert.equal(await canRecord(manager.userId, otherOrg, otherOrg, away), false);
    assert.equal(await canRecord(USERS.coastAdmin, otherOrg, otherOrg, home), false);
    assert.equal(await canRecord(manager.userId, org, org, randomUUID()), false);
    assert.equal(await canRecord(manager.userId, org, randomUUID(), randomUUID()), false);
    assert.ok(!(await listAs(manager.userId)).includes(away));
    const list = await recordMoneyChoices(manager);
    assert.ok(list.state === "ready" && !list.choices.some(row => row.leaseId === away));
  });
}

// Dollar-quoted prosrc bodies in 20261227090000_mgt176_payee_s1.sql, including
// the trigger, the confirmed-payment fallback and the B-010 gate behind the public entry point.
const pins = {
  "app.b010_payment_collector(uuid)": "1455187dcad83b48eda76234c3e23ced",
  "app.m176_lease_collector(uuid,uuid)": "a5ddca91c3ba5a4ab878405ceb701aba",
  "app.m176_default(uuid)": "456f16538cdbca28f9491fbee5bbd725",
  // Spec-Change: MGT-176 (CoS 12/22), 20261231235460_feature_end_dates.sql: only the fixed 2027-02-01 end date is gone.
  "app.m176_enabled(uuid)": "3f2c6370534226a193abc85a310b3575",
  "app.m176_capture_payment_attribution()": "8f19cdda8f251a864ada391e311b9caa",
  "app.m176_payment_collector(uuid,uuid)": "7952adf1214c9a51267a19646d77124d",
  "app.b010_lock_payment_context(uuid,uuid,text,uuid,uuid,text)": "9f8f291bc0084d575bbd537b7a1577fe",
  // 20261231233000_b074_can_record_money.sql: the list's copy of the decision above.
  "app.b074_can_record_money(uuid,uuid)": "febd7f028e2dcb8dd50bc104e314b2fd",
};
test("MGT-176-AC1 collector drift", async () => {
  for (const [signature, expected] of Object.entries(pins)) {
    const result = await db.query("SELECT md5(prosrc) AS hash FROM pg_catalog.pg_proc WHERE oid=to_regprocedure($1)", [signature]);
    assert.equal(result.rows[0]?.hash, expected, "record-money list filter must be re-synced with the server collector rule");
  }
});
test("B-074 record-money decision ACL and context", async () => {
  const row = (await db.query(`SELECT p.prosecdef, p.provolatile, p.proconfig,
      (SELECT array_agg(y.entry ORDER BY y.entry COLLATE "C")
         FROM (SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' WHEN x.grantee = p.proowner THEN 'OWNER' ELSE r.rolname END
                      || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN ':grantable' ELSE '' END AS entry
                 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x LEFT JOIN pg_roles r ON r.oid = x.grantee) y) AS acl
    FROM pg_catalog.pg_proc p WHERE p.oid = 'app.b074_can_record_money(uuid,uuid)'::regprocedure`)).rows[0];
  assert.deepEqual(row, {
    prosecdef: true, provolatile: "s", proconfig: ["search_path=pg_catalog, public, app"],
    acl: ["OWNER:EXECUTE", "authenticated:EXECUTE", "service_role:EXECUTE"],
  });
});
