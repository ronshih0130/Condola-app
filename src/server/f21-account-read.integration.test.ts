import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svcOn } from "./db";
import { USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";

type Account = { id: string; account_number: string | null; account_last5: string | null };
type M176Result = { status: string; account?: Account | null; accounts?: Account[] };
type PayeeResult = { ok: boolean; data: { account?: Account | null; accounts?: Account[] } | null };
type AccessRow = {
  id: string;
  attempt_id: string;
  operation: string;
  actor_id: string;
  actor_role: string;
  environment: string;
  target_id: string | null;
  bank_account_id: string;
  account_last5: string;
  outcome: string;
  reason: string;
};

// F21, legal audit 2026-12-19. The initial direct tenant gateway call exists
// on base and returns the number there, but fails the access-row count.
test("F21 every full receiving-account read writes exactly one access record", async () => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  const org = randomUUID(), property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  const tenant = randomUUID(), owner = randomUUID();
  const company = { id: randomUUID(), number: "0000011111", last5: "11111" };
  const ownerAccount = { id: randomUUID(), number: "0000054321", last5: "54321" };
  const tenantSession = randomUUID(), adminSession = randomUUID(), ownerSession = randomUUID();
  let lastLogId = "0";

  async function setM176(enabled: boolean) {
    await db.query(`UPDATE public.organizations
      SET feature_flags=feature_flags||jsonb_build_object('mgt176_payee_s1',$2::boolean) WHERE id=$1`, [org, enabled]);
    await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object(
      'enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text),
      'expires_at','2027-02-01T07:59:59Z') WHERE key='mgt176_payee_s1'`, [org, enabled]);
  }

  async function m176(persona: "tenant" | "owner" | "staff", op: "tenant" | "portal" | "read", kind: string, target: string | null) {
    const [user, session] = persona === "tenant" ? [USERS.tenant, tenantSession]
      : persona === "owner" ? [USERS.owner, ownerSession] : [USERS.admin, adminSession];
    return svcOn(db, user, async c => {
      await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [org]);
      return (await c.query<{ result: M176Result }>(
        "SELECT app.m176_gateway($1,$1,'live',$2,$3,$4,$5,$6,'{}') result",
        [org, session, persona, op, kind, target])).rows[0].result;
    }, { errorLog: "caller" });
  }

  async function ordinary(op: "tenant" | "settings" | "save", attempt: string, target: string | null, input: object = {}) {
    const [user, session] = op === "tenant" ? [USERS.tenant, tenantSession] : [USERS.admin, adminSession];
    return svcOn(db, user, async c => (await c.query<{ result: PayeeResult }>(
      "SELECT app.payee_gateway($1,$2,$3,'live',$4,$5,$6,$7::jsonb) result",
      [session, user, org, attempt, op, target, JSON.stringify(input)])).rows[0].result,
    { errorLog: "caller" });
  }

  async function newLogs() {
    const rows = (await db.query<AccessRow>(`SELECT id::text,attempt_id::text,operation,
      actor_id::text,actor_role,environment,target_id::text,bank_account_id::text,
      account_last5,outcome,reason FROM app.payee_access_log
      WHERE org_id=$1 AND id>$2::bigint ORDER BY id`, [org, lastLogId])).rows;
    if (rows.length) lastLogId = rows[rows.length - 1].id;
    return rows;
  }

  function full(account: Account | null | undefined, expected: typeof company) {
    assert.ok(account, "authorized full account is present");
    assert.equal(account.id === expected.id, true, "chosen receiving account");
    assert.equal(account.account_number === expected.number, true, "full receiving number returned");
    assert.equal(account.account_last5, expected.last5);
  }

  async function logged(op: "tenant" | "settings", accounts: (typeof company)[], attempt?: string) {
    const rows = await newLogs();
    assert.equal(rows.length, accounts.length, "F21_FULL_READ_LOG_COUNT");
    for (const account of accounts) {
      const matches = rows.filter(row => row.bank_account_id === account.id);
      assert.equal(matches.length, 1, "one record per returned account");
      const row = matches[0];
      assert.equal(row.operation, op);
      assert.equal(row.actor_id === (op === "tenant" ? USERS.tenant : USERS.admin), true, "verified actor attribution");
      assert.equal(row.actor_role, op === "tenant" ? "tenant" : "admin");
      assert.equal(row.environment, "live");
      assert.equal(row.target_id === (op === "tenant" ? lease : null), true, "read target attribution");
      assert.equal(row.account_last5, account.last5);
      assert.equal(row.outcome, "allowed");
      assert.equal(row.reason, "ok");
      assert.ok(row.attempt_id, "access attempt is present");
      if (attempt) assert.equal(row.attempt_id === attempt, true, "caller attempt ID preserved");
    }
  }

  try {
    await db.connect();
    await db.query(`INSERT INTO public.organizations(id,name,country_code,default_currency,environment,feature_flags)
      VALUES($1,'Synthetic F21','TW','TWD','live','{"payee_details":true}')`, [org]);
    await db.query("INSERT INTO public.org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, USERS.admin]);
    await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at)
      VALUES($1,$2,$3,clock_timestamp()+interval '1 hour'),
            ($4,$5,$6,clock_timestamp()+interval '1 hour'),
            ($7,$8,$9,clock_timestamp()+interval '1 hour')`,
    [tenantSession, USERS.tenant, randomUUID(), adminSession, USERS.admin, randomUUID(), ownerSession, USERS.owner, randomUUID()]);
    await db.query(`INSERT INTO public.contacts(id,org_id,user_id,display_name,is_tenant,is_owner)
      VALUES($1,$3,$4,'Synthetic tenant',true,false),($2,$3,$5,'Synthetic owner',false,true)`,
    [tenant, owner, org, USERS.tenant, USERS.owner]);
    await db.query(`INSERT INTO public.properties(id,org_id,name,country_code,currency,timezone)
      VALUES($1,$2,'Synthetic property','TW','TWD','Asia/Taipei')`, [property, org]);
    await db.query("INSERT INTO public.units(id,org_id,property_id,label) VALUES($1,$2,$3,'Synthetic unit')", [unit, org, property]);
    await db.query(`INSERT INTO public.property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from)
      VALUES($1,$2,$3,10000,true,current_date-365)`, [org, property, owner]);
    await db.query(`INSERT INTO public.leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor)
      VALUES($1,$2,$3,$4,$4,'active',current_date-1,current_date+365,'TWD',100000)`, [lease, org, property, unit]);
    await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id) VALUES($1,$2,$3)", [org, lease, tenant]);
    await db.query(`INSERT INTO public.bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,is_default_payee,owner_contact_id)
      VALUES($1,$3,'Synthetic company','Synthetic company','Synthetic bank','013','1234','TW','TWD',true,NULL),
            ($2,$3,'Synthetic owner','Synthetic owner','Synthetic bank','013','1234','TW','TWD',false,$4)`,
    [company.id, ownerAccount.id, org, owner]);
    await db.query(`INSERT INTO public.payee_account_numbers(org_id,bank_account_id,account_number)
      VALUES($1,$2,$3),($1,$4,$5)`, [org, company.id, company.number, ownerAccount.id, ownerAccount.number]);
    await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object(
      'enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='payee_details'`, [org]);
    await setM176(true);

    const direct = await m176("tenant", "tenant", "", lease);
    assert.equal(direct.status, "ok");
    full(direct.account, company);
    await logged("tenant", [company]);

    const delegatedAttempt = randomUUID();
    const delegated = await ordinary("tenant", delegatedAttempt, lease);
    assert.equal(delegated.ok, true);
    full(delegated.data?.account, company);
    await logged("tenant", [company], delegatedAttempt);

    await setM176(false);
    const legacyAttempt = randomUUID();
    const legacy = await ordinary("tenant", legacyAttempt, lease);
    assert.equal(legacy.ok, true);
    full(legacy.data?.account, company);
    await logged("tenant", [company], legacyAttempt);

    const settingsAttempt = randomUUID();
    const settings = await ordinary("settings", settingsAttempt, null);
    assert.equal(settings.ok, true);
    assert.equal(settings.data?.accounts?.length, 2);
    full(settings.data?.accounts?.find(account => account.id === company.id), company);
    full(settings.data?.accounts?.find(account => account.id === ownerAccount.id), ownerAccount);
    await logged("settings", [company, ownerAccount], settingsAttempt);

    await setM176(true);
    for (const [persona, op, kind, target] of [
      ["owner", "portal", "", null], ["staff", "read", "owner", owner],
    ] as const) {
      const masked = await m176(persona, op, kind, target);
      assert.equal(masked.status, "ok");
      assert.equal(masked.accounts?.length, 1);
      assert.equal(masked.accounts?.[0].account_number, null);
      assert.equal(masked.accounts?.[0].account_last5, ownerAccount.last5);
      assert.equal((await newLogs()).length, 0, "masked view needs no full-read record");
    }

    // The old metadata helper must stay masked even when called by its owner
    // with the historical full-number argument.
    const metadata = (await db.query<{ result: Account }>(
      "SELECT app.m176_account($1,$2,true) result", [org, company.id])).rows[0].result;
    assert.equal(metadata.account_number, null);
    assert.equal((await newLogs()).length, 0);

    // No client/application role has a direct path to either the protected
    // column or the private implementations. The public RPC remains denied.
    for (const role of ["anon", "authenticated", "service_role"]) {
      const privileges = (await db.query(`SELECT
        has_table_privilege($1,'public.payee_account_numbers','SELECT') AS table_read,
        has_column_privilege($1,'public.payee_account_numbers','account_number','SELECT') AS number_read`, [role])).rows[0];
      assert.deepEqual(privileges, { table_read: false, number_read: false });
      for (const signature of [
        "public.tenant_payee_account(uuid)",
        "app.m176_account(uuid,uuid,boolean)",
        "app.f21_read_account_number(uuid,uuid,uuid,text,uuid,text,uuid)",
        "app.m176_gateway_with_attempt(uuid,uuid,text,uuid,text,text,text,uuid,jsonb,uuid)",
      ]) {
        const { allowed } = (await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') allowed", [role, signature])).rows[0];
        assert.equal(allowed, false, `${role}: ${signature}`);
      }
    }

    // Changing only the prefix of a stored number still changes the current
    // payee notice. The save itself returns no number and keeps its one
    // ordinary write-attempt record.
    const saveAttempt = randomUUID();
    const changedNumber = "9999911111";
    const saved = await ordinary("save", saveAttempt, company.id, {
      holderName: "Synthetic company", bankName: "Synthetic bank", bankCode: "013", branchCode: "1234",
      accountNumber: changedNumber, isDefault: true, ownerContactId: null, details: {},
    });
    assert.equal(saved.ok, true);
    const saveLogs = await newLogs();
    assert.equal(saveLogs.length, 1);
    assert.equal(saveLogs[0].operation, "save");
    assert.equal(saveLogs[0].attempt_id === saveAttempt, true);
    const changes = await db.query(`SELECT count(*)::int n FROM app.m176_lease_changes
      WHERE org_id=$1 AND lease_id=$2`, [org, lease]);
    assert.equal(changes.rows[0].n, 1, "same-last5 number change still records the lease notice");
    company.number = changedNumber;
    full((await m176("tenant", "tenant", "", lease)).account, company);
    await logged("tenant", [company]);

    // Exercise both an exception and a suppressed insert. A trigger that
    // returns NULL must not let a read succeed without its audit record.
    await db.query(`CREATE FUNCTION app.f21_test_log_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_ARGV[0]='skip' THEN RETURN NULL; END IF;
        IF TG_ARGV[0]='later' AND NOT EXISTS(
          SELECT 1 FROM app.payee_access_log WHERE attempt_id=NEW.attempt_id
        ) THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'F21 synthetic audit failure' USING ERRCODE='P0001';
      END $$`);
    const auditFailure = (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === "P0001";
    for (const mode of ["raise", "skip"] as const) {
      await db.query(`CREATE TRIGGER f21_test_log_failure BEFORE INSERT ON app.payee_access_log
        FOR EACH ROW EXECUTE FUNCTION app.f21_test_log_failure('${mode}')`);
      try {
        await assert.rejects(m176("tenant", "tenant", "", lease), auditFailure);
        await assert.rejects(ordinary("tenant", randomUUID(), lease), auditFailure);
        // A masked path still works without touching the full-number reader.
        const masked = await m176("owner", "portal", "", null);
        assert.equal(masked.status, "ok");
        assert.equal(masked.accounts?.[0].account_number, null);
        await setM176(false);
        await assert.rejects(ordinary("tenant", randomUUID(), lease), auditFailure);
        await assert.rejects(ordinary("settings", randomUUID(), null), auditFailure);
        await setM176(true);
        assert.equal((await newLogs()).length, 0, "failed reads commit no access rows");
      } finally {
        await db.query("DROP TRIGGER f21_test_log_failure ON app.payee_access_log");
      }
    }
    // A settings response is atomic even if its first access insert succeeds.
    await db.query(`CREATE TRIGGER f21_test_log_failure BEFORE INSERT ON app.payee_access_log
      FOR EACH ROW EXECUTE FUNCTION app.f21_test_log_failure('later')`);
    try {
      await assert.rejects(ordinary("settings", randomUUID(), null), auditFailure);
      assert.equal((await newLogs()).length, 0, "partial settings disclosure rolls back its first log");
    } finally {
      await db.query("DROP TRIGGER f21_test_log_failure ON app.payee_access_log");
    }
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); }
  }
});
