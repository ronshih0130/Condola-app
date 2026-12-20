import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Client, type QueryResult } from "pg";
import { svc, svcOn } from "./db";
import { sqlStateForLog } from "./errors";
import { USERS } from "./ids";
import type { PayeeAccount, TenantPayeeView } from "./payee-rules";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const number = "0000012345";
const bankCode = "013";
const bankName = "Synthetic bank";
type Direct = { status: string; account?: PayeeAccount | null };
type Wrapped = { ok: boolean; data: TenantPayeeView | null };
type Access = { attempt_id: string; bank_account_id: string | null; outcome: string };

async function assertBankAudit(q: (sql: string, args?: unknown[]) => Promise<QueryResult>, attempt: string) {
  const { rows } = await q("SELECT * FROM app.payee_access_log WHERE attempt_id=$1", [attempt]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bank_code, bankCode);
  assert.equal(rows[0].bank_name, bankName);
  assert.equal(rows[0].account_last5, number.slice(-5));
  assert.ok(!JSON.stringify(rows).includes(number), "all audit columns omit full number");
  assert.ok(!("branch_code" in rows[0]));
  assert.ok(!("holder_name" in rows[0]));
}

async function fixture(run: (f: {
  org: string; lease: string; account: string;
  direct: (target?: string, asOrg?: string) => Promise<Direct>;
  wrapped: (attempt: string, target?: string) => Promise<Wrapped>;
  logs: () => Promise<Access[]>;
  q: (sql: string, args?: unknown[]) => Promise<QueryResult>;
}) => Promise<void>) {
  // Service calls own their transactions, so each fixture needs its own clone.
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  const q = (sql: string, args: unknown[] = []) => db.query(sql, args);
  const [org, property, unit, lease, contact, account, session] = Array.from({ length: 7 }, randomUUID);
  try {
    await db.connect();
    await q("BEGIN");
    await q("INSERT INTO organizations(id,name,country_code,default_currency,environment,feature_flags) VALUES($1,'Synthetic J2','TW','TWD','live',jsonb_build_object('payee_details',true,'mgt176_payee_s1',true))", [org]);
    await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [session, USERS.tenant, randomUUID()]);
    await q("INSERT INTO contacts(id,org_id,user_id,display_name,is_tenant) VALUES($1,$2,$3,'Synthetic tenant',true)", [contact, org, USERS.tenant]);
    await q("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic property','TW','TWD','Asia/Taipei')", [property, org]);
    await q("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'Synthetic unit')", [unit, org, property]);
    await q("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'active',current_date-60,current_date+365,'TWD',100000)", [lease, org, property, unit]);
    await q("INSERT INTO lease_parties(org_id,lease_id,contact_id) VALUES($1,$2,$3)", [org, lease, contact]);
    await q("INSERT INTO bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,is_default_payee,show_to_tenants,account_last5) VALUES($1,$2,'Synthetic company','Synthetic company',$3,$4,'1234','TW','TWD',true,true,'12345')", [account, org, bankName, bankCode]);
    await q("INSERT INTO payee_account_numbers(org_id,bank_account_id,account_number) VALUES($1,$2,$3)", [org, account, number]);
    for (const key of ["payee_details", "mgt176_payee_s1"]) {
      await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text),'expires_at','2027-02-01T07:59:59Z')) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, org]);
    }
    await q("COMMIT");
    async function invoke<T>(sql: string, args: unknown[], pin: string) {
      return svcOn(db, USERS.tenant, async client => {
        await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [pin]);
        return (await client.query<{ result: T }>(sql, args)).rows[0].result;
      });
    }
    const direct = (target: string = lease, asOrg: string = org) => invoke<Direct>(
      "SELECT app.m176_gateway($1,$1,'live',$2,'tenant','tenant','',$3,'{}') result", [asOrg, session, target], asOrg);
    const wrapped = (attempt: string, target: string = lease) => invoke<Wrapped>(
      "SELECT app.payee_gateway($1,$2,$3,'live',$4,'tenant',$5,'{}') result", [session, USERS.tenant, org, attempt, target], org);
    const logs = async () => (await db.query<Access>("SELECT attempt_id,actor_id,org_id,environment,actor_role,target_id,bank_account_id,account_last5,outcome,reason FROM app.payee_access_log WHERE org_id=$1 ORDER BY id", [org])).rows;
    await run({ org, lease, account, direct, wrapped, logs, q });
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); }
  }
}

test("J2 direct full account disclosure adds exactly one access event", async () => fixture(async f => {
  const before = (await f.logs()).length;
  const result = await f.direct();
  assert.equal(result.status, "ok");
  assert.ok(result.account?.account_number === number, "expected synthetic full account");
  const rows = await f.logs();
  assert.equal(rows.length - before, 1, "J2 direct full account disclosure adds exactly one access event");
  const event = rows.at(-1);
  assert.ok(event?.attempt_id, "J2 generated a direct attempt ID");
  assert.deepEqual(event, {
    attempt_id: event.attempt_id, actor_id: USERS.tenant, org_id: f.org, environment: "live",
    actor_role: "tenant", target_id: f.lease, bank_account_id: f.account, account_last5: "12345",
    outcome: "allowed", reason: "ok",
  });
  assert.ok(!JSON.stringify(rows).includes(number), "audit omits full number");
  await assertBankAudit(f.q, event.attempt_id);
}));

test("J2 wrapped full account preserves attempt and logs once", async () => fixture(async f => {
  const attempt = randomUUID();
  const before = (await f.logs()).length;
  const result = await f.wrapped(attempt);
  assert.ok(result.data?.account?.account_number === number);
  const rows = (await f.logs()).slice(before);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].attempt_id, attempt);
  assert.equal(rows[0].bank_account_id, f.account);
  await assertBankAudit(f.q, attempt);
}));

test("J2 / TEN-06 direct and delegated disclosures each snapshot one F21 suffix and redact embedded digits", async () => fixture(async f => {
  const short = "56-983";
  await f.q("UPDATE public.payee_account_numbers SET account_number=$1 WHERE org_id=$2 AND bank_account_id=$3", [short, f.org, f.account]);
  const attempt = randomUUID();
  for (const direct of [true, false]) {
    const name = direct ? bankName : "Synthetic bank 5 698-3";
    await f.q("UPDATE public.bank_accounts SET bank_name=$1 WHERE org_id=$2 AND id=$3", [name, f.org, f.account]);
    const before = (await f.logs()).length;
    const account = direct ? (await f.direct()).account : (await f.wrapped(attempt)).data?.account;
    assert.ok(account?.account_number === short);
    assert.equal(account.account_last5, "83");
    assert.equal(account.bank_name, direct ? bankName : null);
    const rows = (await f.logs()).slice(before);
    assert.equal(rows.length, 1, "exactly one access row per disclosure, including across attempt IDs");
    if (!direct) assert.equal(rows[0].attempt_id, attempt);
    const snapshot = await f.q(`SELECT bank_account_id,bank_code,bank_name,account_last5,outcome,reason
      FROM app.payee_access_log WHERE attempt_id=$1`, [rows[0].attempt_id]);
    assert.deepEqual(snapshot.rows, [{
      bank_account_id: f.account, bank_code: bankCode, bank_name: direct ? bankName : null,
      account_last5: "83", outcome: "allowed", reason: "ok",
    }]);
  }
  // Cache repairs fire the ordinary bank audit too. An existing bank name
  // containing the number must not be copied into either audit image.
  await f.q("UPDATE public.bank_accounts SET nickname='Synthetic edit' WHERE org_id=$1 AND id=$2", [f.org, f.account]);
  const audit = await f.q(`SELECT old_row->>'bank_name' AS old_name, new_row->>'bank_name' AS new_name
    FROM public.audit_log WHERE org_id=$1 AND table_name='bank_accounts' AND row_id=$2 ORDER BY id DESC LIMIT 1`,
  [f.org, f.account]);
  assert.deepEqual(audit.rows, [{ old_name: null, new_name: null }]);
}));

test("J2 legacy settings writer snapshots bank metadata", async () => fixture(async f => {
  const session = randomUUID();
  const attempt = randomUUID();
  await f.q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [f.org, USERS.admin]);
  await f.q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [session, USERS.admin, randomUUID()]);
  await f.q("UPDATE organizations SET feature_flags=feature_flags||'{\"mgt176_payee_s1\":false}' WHERE id=$1", [f.org]);
  const result = await svc(null, client => client.query(
    "SELECT app.payee_gateway($1,$2,$3,'live',$4,'settings',NULL,'{}') AS result", [session, USERS.admin, f.org, attempt]));
  assert.equal(result.rows[0].result.ok, true);
  assert.equal(result.rows[0].result.data.accounts[0].account_number, number);
  await assertBankAudit(f.q, attempt);
}));

test("J2 audit insert with missing or cross-org account leaves bank metadata NULL", async () => fixture(async f => {
  for (const [org, account] of [[f.org, randomUUID()], [randomUUID(), f.account]]) {
    const attempt = randomUUID();
    const { rows } = await f.q("INSERT INTO app.payee_access_log(attempt_id,operation,org_id,bank_account_id,outcome,reason) VALUES($1,'assign',$2,$3,'denied','invalid_input') RETURNING bank_code,bank_name", [attempt, org, account]);
    assert.deepEqual(rows, [{ bank_code: null, bank_name: null }]);
  }
  // bank_accounts has no format rules: an out-of-format legacy value is skipped, never a failed (fail-closed) insert.
  await f.q("UPDATE public.bank_accounts SET bank_code='X12', bank_name=repeat('名', 201) WHERE id=$1", [f.account]);
  const { rows } = await f.q("INSERT INTO app.payee_access_log(attempt_id,operation,org_id,bank_account_id,outcome,reason) VALUES($1,'assign',$2,$3,'denied','invalid_input') RETURNING bank_code,bank_name", [randomUUID(), f.org, f.account]);
  assert.deepEqual(rows, [{ bank_code: null, bank_name: null }], "J2_BANK_OUT_OF_FORMAT_SKIPPED");
}));

test("J2 bank snapshot omits bank names containing full account digits", async () => fixture(async f => {
  const formattedNumber = "000-00 12345";
  for (const storedNumber of [number, formattedNumber]) {
    await f.q("UPDATE public.payee_account_numbers SET account_number=$1 WHERE bank_account_id=$2 AND org_id=$3", [storedNumber, f.account, f.org]);
    for (const name of [`Synthetic bank ${number}`, `Synthetic bank ${formattedNumber}`, bankName]) {
      await f.q("UPDATE public.bank_accounts SET bank_name=$1 WHERE id=$2 AND org_id=$3", [name, f.account, f.org]);
      const attempt = randomUUID();
      assert.equal((await f.wrapped(attempt)).ok, true);
      const { rows } = await f.q("SELECT bank_code,bank_name,account_last5 FROM app.payee_access_log WHERE attempt_id=$1", [attempt]);
      assert.deepEqual(rows, [{ bank_code: bankCode, bank_name: name === bankName ? bankName : null, account_last5: number.slice(-5) }]);
    }
  }
}));

test("J2 two direct disclosures have distinct attempts", async () => fixture(async f => {
  const before = (await f.logs()).length;
  for (let i = 0; i < 2; i++) assert.ok((await f.direct()).account?.account_number === number);
  const rows = (await f.logs()).slice(before);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].attempt_id, rows[1].attempt_id);
}));

test("J2 denied missing and masked paths disclose no full account", async () => fixture(async f => {
  const before = (await f.logs()).length;
  const wrongLease = randomUUID();
  assert.equal((await f.direct(wrongLease)).status, "forbidden");
  const otherOrg = randomUUID();
  await f.q("INSERT INTO organizations(id,name,country_code,default_currency,environment,feature_flags) VALUES($1,'Synthetic other','TW','TWD','live',jsonb_build_object('payee_details',true,'mgt176_payee_s1',true))", [otherOrg]);
  await f.q("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',jsonb_build_array($1::text,$2::text)) WHERE key='mgt176_payee_s1'", [f.org, otherOrg]);
  assert.equal((await f.direct(f.lease, otherOrg)).status, "forbidden");
  const privileges = await f.q(`SELECT p.proname,
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'app' AND p.oid IN (
      'app.m176_gateway(uuid,uuid,text,uuid,text,text,text,uuid,jsonb)'::regprocedure,
      'app.payee_gateway(uuid,uuid,uuid,text,uuid,text,uuid,jsonb)'::regprocedure
    ) ORDER BY p.proname`);
  assert.deepEqual(privileges.rows, [
    { proname: "m176_gateway", anon: false, authenticated: false, service: true },
    { proname: "payee_gateway", anon: false, authenticated: false, service: true },
  ]);
  assert.equal((await f.wrapped(randomUUID(), wrongLease)).ok, false);
  await f.q("UPDATE organizations SET feature_flags=feature_flags||'{\"payee_details\":false}' WHERE id=$1", [f.org]);
  assert.equal((await f.direct()).status, "disabled");
  const masked = await f.wrapped(randomUUID());
  assert.equal(masked.data?.enabled, false);
  assert.equal(masked.data?.account, null);
  await f.q("UPDATE organizations SET feature_flags=feature_flags||'{\"payee_details\":true}' WHERE id=$1", [f.org]);
  await f.q("DELETE FROM public.payee_account_numbers WHERE bank_account_id=$1", [f.account]);
  assert.equal((await f.direct()).account, null);
  assert.equal((await f.wrapped(randomUUID())).data?.account, null);
  const rows = (await f.logs()).slice(before);
  assert.ok(rows.some(r => r.outcome === "denied"));
  assert.ok(rows.some(r => r.outcome === "missing"));
  assert.ok(rows.every(r => r.outcome !== "allowed" || r.bank_account_id === null));
}));

test("J2 audit insertion failure prevents direct and wrapped disclosure", async () => fixture(async f => {
  const before = (await f.logs()).length;
  await f.q("CREATE FUNCTION app.j2_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$");
  await f.q("CREATE TRIGGER j2_test_fail BEFORE INSERT ON app.payee_access_log FOR EACH ROW EXECUTE FUNCTION app.j2_test_fail()");
  for (const read of [() => f.direct(), () => f.wrapped(randomUUID())]) {
    await assert.rejects(read, (error: unknown) => sqlStateForLog(error) === "P0001");
  }
  assert.equal((await f.logs()).length, before);
  // A BEFORE trigger can also suppress an insert without raising an error.
  await f.q("CREATE OR REPLACE FUNCTION app.j2_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$");
  for (const read of [() => f.direct(), () => f.wrapped(randomUUID())]) {
    await assert.rejects(read, (error: unknown) => sqlStateForLog(error) === "P0001");
  }
  assert.equal((await f.logs()).length, before);
}));

test("J2 private attempt correlation is inaccessible and legacy reads retain one event", async () => fixture(async f => {
  for (const role of ["anon", "authenticated", "service_role"]) {
    const result = await f.q("SELECT has_function_privilege($1,'app.m176_gateway_internal(uuid,uuid,text,uuid,text,text,text,uuid,jsonb,uuid)','EXECUTE') AS allowed", [role]);
    assert.equal(result.rows[0].allowed, false);
  }
  await f.q("UPDATE organizations SET feature_flags=feature_flags||'{\"mgt176_payee_s1\":false}' WHERE id=$1", [f.org]);
  const attempt = randomUUID();
  const before = (await f.logs()).length;
  assert.ok((await f.wrapped(attempt)).data?.account?.account_number === number);
  const rows = (await f.logs()).slice(before);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].attempt_id, attempt);
  assert.equal(rows[0].outcome, "allowed");
  await assertBankAudit(f.q, attempt);
}));
