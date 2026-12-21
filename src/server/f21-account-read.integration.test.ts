import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svcOn } from "./db";
import { USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";

type Account = { id: string; account_number: string | null; account_last5: string | null };
type M176Result = { status: string; account?: Account | null; accounts?: Account[]; accountId?: string; company?: Account | null; latest?: string; logs?: { line: string }[] };
type PayeeResult = { ok: boolean; reason: string; data: { account?: Account | null; accounts?: Account[]; last5?: string | null } | null };
type AccessRow = {
  id: string;
  attempt_id: string;
  operation: string;
  actor_id: string;
  actor_role: string;
  environment: string;
  target_id: string | null;
  bank_account_id: string;
  bank_code: string | null;
  bank_name: string | null;
  account_last5: string | null;
  outcome: string;
  reason: string;
};

// TEN-06 / MGT-176. J2 owns the event, including for calls through F21's reader.
test("F21 every full receiving-account read has exactly one J2 event with the masked suffix", async () => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  const org = randomUUID(), property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  const tenant = randomUUID(), owner = randomUUID();
  const company: { id: string; number: string; last5: string | null } = { id: randomUUID(), number: "0000011111", last5: "11111" };
  const ownerAccount = { id: randomUUID(), number: "0000054321", last5: "54321" };
  const tenantSession = randomUUID(), adminSession = randomUUID(), ownerSession = randomUUID();
  let lastLogId = "0";

  async function setM176(enabled: boolean) {
    await db.query(`UPDATE public.organizations
      SET feature_flags=feature_flags||jsonb_build_object('mgt176_payee_s1',$2::boolean) WHERE id=$1`, [org, enabled]);
    // m176_enabled uses wall-clock clock_timestamp(), which cannot be pinned
    // with a transaction timestamp. Keep its real production eligibility cutoff.
    await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object(
      'enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text),
      'expires_at','2027-02-01T07:59:59Z') WHERE key='mgt176_payee_s1'`, [org, enabled]);
  }

  async function m176(persona: "tenant" | "owner" | "staff", op: "tenant" | "portal" | "read" | "add" | "save", kind: string, target: string | null, input: object = {}) {
    const [user, session] = persona === "tenant" ? [USERS.tenant, tenantSession]
      : persona === "owner" ? [USERS.owner, ownerSession] : [USERS.admin, adminSession];
    return svcOn(db, user, async c => {
      await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [org]);
      return (await c.query<{ result: M176Result }>(
        "SELECT app.m176_gateway($1,$1,'live',$2,$3,$4,$5,$6,$7::jsonb) result",
        [org, session, persona, op, kind, target, JSON.stringify(input)])).rows[0].result;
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
    // Keep the cursor in numeric identity order across 9 -> 10 and 99 -> 100.
    const rows = (await db.query<AccessRow>(`SELECT id::text,attempt_id::text,operation,
      actor_id::text,actor_role,environment,target_id::text,bank_account_id::text,
      bank_code,bank_name,account_last5,outcome,reason FROM app.payee_access_log l
      WHERE org_id=$1 AND l.id>$2::bigint ORDER BY l.id`, [org, lastLogId])).rows;
    if (rows.length) lastLogId = rows[rows.length - 1].id;
    return rows;
  }

  function assertSuffix(suffix: string | null | undefined, expected: typeof company) {
    const digits = expected.number.replace(/[^0-9]/g, "");
    const count = Math.min(5, Math.floor(digits.length / 2));
    assert.equal(suffix, expected.last5, "F21_MASKED_SUFFIX_DISCLOSURE");
    assert.equal(suffix?.length ?? 0, count, "F21_MASKED_SUFFIX_DISCLOSURE");
    assert.equal(suffix, count ? digits.slice(-count) : null, "F21_MASKED_SUFFIX_DISCLOSURE");
    assert.notEqual(suffix, expected.number, "F21_MASKED_SUFFIX_DISCLOSURE");
  }

  function full(account: Account | null | undefined, expected: typeof company) {
    assert.ok(account, "authorized full account is present");
    assert.equal(account.id === expected.id, true, "chosen receiving account");
    assert.equal(account.account_number === expected.number, true, "full receiving number returned");
    assertSuffix(account.account_last5, expected);
  }

  async function logged(op: "tenant" | "settings", accounts: (typeof company)[], attempt?: string) {
    const rows = await newLogs();
    assert.deepEqual(rows.map(row => row.bank_account_id).sort(), accounts.map(a => a.id).sort(),
      "F21_FULL_READ_LOG_COUNT");
    for (const account of accounts) {
      const matches = rows.filter(row => row.bank_account_id === account.id);
      assert.deepEqual(matches.map(row => [row.bank_code, row.bank_name, row.account_last5]),
        [["013", "Synthetic bank", account.last5]], "one J2 snapshot with the F21 suffix per disclosed account");
      const row = matches[0];
      assert.equal(row.operation, op);
      assert.equal(row.actor_id === (op === "tenant" ? USERS.tenant : USERS.admin), true, "verified actor attribution");
      assert.equal(row.actor_role, op === "tenant" ? "tenant" : "admin");
      assert.equal(row.environment, "live");
      assert.equal(row.target_id === (op === "tenant" ? lease : null), true, "read target attribution");
      assertSuffix(row.account_last5, account);
      assert.equal(row.outcome, "allowed");
      assert.equal(row.reason, "ok");
      assert.ok(row.attempt_id, "access attempt is present");
      if (attempt) assert.equal(row.attempt_id === attempt, true, "caller attempt ID preserved");
    }
  }

  function masked(account: Account | null | undefined, expected: typeof company) {
    assert.ok(account, "masked account is present");
    assert.equal(account.id, expected.id);
    assert.equal(account.account_number, null, "F21_MASKED_SUFFIX_DISCLOSURE");
    assertSuffix(account.account_last5, expected);
  }

  async function deniedSettings() {
    const attempt = randomUUID();
    const result = await ordinary("settings", attempt, null);
    assert.deepEqual(result, { ok: false, reason: "forbidden", data: null }, "F21_SETTINGS_PERMISSION");
    const rows = await newLogs();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].attempt_id, attempt);
    assert.equal(rows[0].outcome, "denied");
    assert.equal(rows[0].reason, "forbidden");
    assert.equal(rows[0].account_last5, null);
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
    await db.query(`INSERT INTO public.bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,is_default_payee,owner_contact_id,created_at)
      VALUES($1,$3,'Synthetic company','Synthetic company','Synthetic bank','013','1234','TW','TWD',true,NULL,now()-interval '1 day'),
            ($2,$3,'Synthetic owner','Synthetic owner','Synthetic bank','013','1234','TW','TWD',false,$4,now())`,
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

    // Direct service calls must enforce the same effective live-org permission
    // and pause predicate as the application adapter, even for native admins.
    const kept = (await db.query<{ id: string }>(`INSERT INTO public.org_members(org_id,user_id,role,status)
      VALUES($1,$2,'admin','active') RETURNING id`, [org, USERS.manager])).rows[0].id;
    await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"pricing_trial":true}' WHERE id=$1`, [org]);
    await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='pricing_trial'`, [org]);
    await db.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at,kept_member_id)
      VALUES($1,'standard','settings',now()-interval '100 days',now()-interval '1 day',$2)`, [org, kept]);
    assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) paused", [org, USERS.admin])).rows[0].paused, true);
    await deniedSettings();
    await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"pricing_trial":false,"custom_roles":true}' WHERE id=$1`, [org]);
    // B017 does not seed its platform flag on a fresh database.
    await db.query(`INSERT INTO public.platform_settings(key,value)
      VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [org]);
    assert.equal((await db.query("SELECT app.b017_enabled($1) enabled", [org])).rows[0].enabled, true);
    const customRole = randomUUID();
    await db.query("BEGIN");
    try {
      await db.query("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)", [org, customRole]);
      await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,ARRAY['props.view'],$3)", [org, customRole, USERS.manager]);
      await db.query("INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)", [org, USERS.admin, customRole]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
    assert.deepEqual((await db.query("SELECT app.b017_effective($1,$2) keys", [org, USERS.admin])).rows[0].keys, ["props.view"]);
    await deniedSettings();
    await db.query("UPDATE app.b017_assignments SET role_id=NULL,revision=NULL WHERE org_id=$1 AND user_id=$2", [org, USERS.admin]);
    await db.query("UPDATE public.bank_accounts SET archived_at=now() WHERE org_id=$1 AND id=$2", [org, ownerAccount.id]);
    const normalAttempt = randomUUID();
    const normal = await ordinary("settings", normalAttempt, null);
    assert.equal(normal.ok, true, "F21_SETTINGS_PERMISSION");
    assert.equal(normal.data?.accounts?.length, 1);
    full(normal.data?.accounts?.[0], company);
    await logged("settings", [company], normalAttempt);
    await db.query("UPDATE public.bank_accounts SET archived_at=NULL WHERE org_id=$1 AND id=$2", [org, ownerAccount.id]);

    await setM176(true);
    for (const [persona, op, kind, target] of [
      ["owner", "portal", "", null], ["staff", "read", "owner", owner],
    ] as const) {
      const view = await m176(persona, op, kind, target);
      assert.equal(view.status, "ok");
      assert.equal(view.accounts?.length, 1);
      masked(view.accounts?.[0], ownerAccount);
      assert.equal((await newLogs()).length, 0, "masked view needs no full-read record");
    }

    // The old metadata helper must stay masked even when called by its owner
    // with the historical full-number argument.
    const metadata = (await db.query<{ result: Account }>(
      "SELECT app.m176_account($1,$2,true) result", [org, company.id])).rows[0].result;
    masked(metadata, company);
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
        "app.f21_safe_last5(text)",
        "app.f21_mask_bank_audit()",
        "app.payee_bank_guard()",
        "app.payee_number_sync()",
        "app.audit_payee_number()",
        "app.f21_read_account_number(uuid,uuid,text)",
        "app.m176_gateway_internal(uuid,uuid,text,uuid,text,text,text,uuid,jsonb,uuid)",
        "app.payee_log_bank_snapshot()",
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
        // A masked projection uses the same reader without disclosing or logging a full number.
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

    // Separators do not increase the visible digit count, and the helper
    // remains safe even for existing inputs with fewer than two digits.
    for (const [number, suffix] of [
      ["ABC", null], ["7", null], ["1-2", "2"],
      ["12-345", "45"], ["A12 3456", "456"], ["0012-3456-789012", "89012"],
    ] as const) {
      const projected = (await db.query<{ suffix: string | null }>(
        "SELECT app.f21_safe_last5($1) suffix", [number])).rows[0];
      assertSuffix(projected.suffix, { id: company.id, number, last5: suffix });
    }

    // CoS 2026-12-19: exercise both writers for 5, 6, 10 and 14 digits.
    // Check the add response, stored metadata, masked views, flag-off mask,
    // audited full reads and both number-change audit projections.
    const addedAccounts: (typeof company)[] = [];
    for (const [companyNumber, ownerNumber, companyLast5, ownerLast5] of [
      ["56983", "76543", "83", "43"],
      ["864209", "987654", "209", "654"],
      ["1234509876", "9876501234", "09876", "01234"],
      ["24680135792468", "13579246801357", "92468", "01357"],
    ] as const) {
      const saveInput = { holderName: "Synthetic company", bankName: "Synthetic bank", bankCode: "013", branchCode: "1234", isDefault: true, ownerContactId: null, details: {} };
      const previousCompany = { ...company };
      const writeAttempt = randomUUID();
      const savedShort = await ordinary("save", writeAttempt, company.id, { ...saveInput, accountNumber: companyNumber });
      assert.equal(savedShort.ok, true);
      const writeLogs = await newLogs();
      assert.equal(writeLogs.length, 1);
      company.number = companyNumber;
      company.last5 = companyLast5;
      assertSuffix(writeLogs[0].account_last5, company);
      const changeAudit = (await db.query<{ old_suffix: string | null; new_suffix: string | null }>(`SELECT
        old_row->>'account_last5' old_suffix,new_row->>'account_last5' new_suffix
        FROM public.audit_log WHERE org_id=$1 AND row_id=$2 AND table_name='payee_account_numbers'
        ORDER BY id DESC LIMIT 1`, [org, company.id])).rows[0];
      assertSuffix(changeAudit.old_suffix, previousCompany);
      assertSuffix(changeAudit.new_suffix, company);
      const added = await m176("owner", "add", "owner", owner, { ...saveInput, holderName: "Synthetic owner", accountNumber: ownerNumber });
      assert.equal(added.status, "ok");
      assert.ok(added.accountId);
      const addedAccount = { id: added.accountId, number: ownerNumber, last5: ownerLast5 };
      addedAccounts.push(addedAccount);
      masked(added.account, addedAccount);
      const portal = await m176("owner", "portal", "", null);
      const staff = await m176("staff", "read", "owner", owner);
      assert.equal(portal.status, "ok");
      assert.equal(staff.status, "ok");
      masked(portal.accounts?.find(account => account.id === addedAccount.id), addedAccount);
      masked(staff.accounts?.find(account => account.id === addedAccount.id), addedAccount);
      masked(staff.company, company);
      assert.equal((await newLogs()).length, 0, "masked views need no full-read record");
      // Even direct privileged writes must reject an unsafe cached suffix.
      // Then simulate pre-F21 corruption on this disposable clone, retaining
      // coverage of the independent masked-reader and audit defenses.
      if (ownerLast5.length < 5) {
        const unsafeSuffix = ownerNumber.slice(-5);
        const overwriteCache = () => db.query("UPDATE public.bank_accounts SET account_last5=$3 WHERE org_id=$1 AND id=$2", [org, addedAccount.id, unsafeSuffix]);
        await assert.rejects(overwriteCache(), { code: "42501" }, "F21_ACCOUNT_CACHE_GUARD");
        const limit = await db.query(`UPDATE public.bank_accounts SET f21_suffix_limit=5
          WHERE org_id=$1 AND id=$2 RETURNING f21_suffix_limit`, [org, addedAccount.id]);
        assert.equal(limit.rows[0].f21_suffix_limit, ownerLast5.length, "the stored number determines the cache limit");
        const unchanged = (await db.query<{ suffix: string | null }>("SELECT account_last5 suffix FROM public.bank_accounts WHERE org_id=$1 AND id=$2", [org, addedAccount.id])).rows[0];
        assertSuffix(unchanged.suffix, addedAccount);
        await db.query("BEGIN");
        try {
          await db.query("ALTER TABLE public.bank_accounts DISABLE TRIGGER payee_bank_guard");
          await overwriteCache();
          await db.query("ALTER TABLE public.bank_accounts ENABLE TRIGGER payee_bank_guard");
          await db.query("COMMIT");
        } catch (error) {
          await db.query("ROLLBACK");
          throw error;
        }
        const staleAudit = (await db.query<{ suffix: string | null }>(`SELECT new_row->>'account_last5' suffix
          FROM public.audit_log WHERE org_id=$1 AND row_id=$2 AND table_name='bank_accounts'
          ORDER BY id DESC LIMIT 1`, [org, addedAccount.id])).rows[0];
        assert.equal(staleAudit.suffix, null, "F21_MASKED_SUFFIX_DISCLOSURE");
        masked((await m176("owner", "portal", "", null)).accounts?.find(account => account.id === addedAccount.id), addedAccount);
        masked((await m176("staff", "read", "owner", owner)).accounts?.find(account => account.id === addedAccount.id), addedAccount);
        assert.equal((await newLogs()).length, 0);
        const staleAttempt = randomUUID();
        const staleSettings = await ordinary("settings", staleAttempt, null);
        full(staleSettings.data?.accounts?.find(account => account.id === addedAccount.id), addedAccount);
        await logged("settings", [company, ownerAccount, ...addedAccounts], staleAttempt);
        await db.query("UPDATE public.leases SET payee_bank_account_id=$2 WHERE org_id=$1 AND id=$3", [org, addedAccount.id, lease]);
        await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"payee_details":false}' WHERE id=$1`, [org]);
        const staleOff = await ordinary("tenant", randomUUID(), lease);
        assert.equal(staleOff.data?.account, null);
        assertSuffix(staleOff.data?.last5, addedAccount);
        const staleLogs = await newLogs();
        assert.equal(staleLogs.length, 1);
        assertSuffix(staleLogs[0].account_last5, addedAccount);
        await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"payee_details":true}' WHERE id=$1`, [org]);
        await db.query("UPDATE public.leases SET payee_bank_account_id=NULL WHERE org_id=$1 AND id=$2", [org, lease]);
        await db.query("UPDATE public.payee_account_numbers SET account_number=account_number WHERE org_id=$1 AND bank_account_id=$2", [org, addedAccount.id]);
      }
      for (const account of [company, addedAccount]) {
        const stored = (await db.query<{ account_last5: string | null }>("SELECT account_last5::text FROM public.bank_accounts WHERE org_id=$1 AND id=$2", [org, account.id])).rows[0];
        assertSuffix(stored.account_last5, account);
        const latestNumberAudit = (await db.query<{ suffix: string | null }>(`SELECT new_row->>'account_last5' suffix
          FROM public.audit_log WHERE org_id=$1 AND row_id=$2 AND table_name='payee_account_numbers'
          ORDER BY id DESC LIMIT 1`, [org, account.id])).rows[0];
        assertSuffix(latestNumberAudit.suffix, account);
        masked((await db.query<{ result: Account }>(
          "SELECT app.m176_account($1,$2,true) result", [org, account.id])).rows[0].result, account);
        const auditRows = (await db.query<{ old_suffix: string | null; new_suffix: string | null }>(`SELECT old_row->>'account_last5' old_suffix,new_row->>'account_last5' new_suffix
          FROM public.audit_log WHERE org_id=$1 AND row_id=$2 AND table_name IN ('bank_accounts','payee_account_numbers')`, [org, account.id])).rows;
        assert.ok(auditRows.length > 0);
        for (const row of auditRows) {
          assert.notEqual(row.old_suffix, account.number, "F21_MASKED_SUFFIX_DISCLOSURE");
          assert.notEqual(row.new_suffix, account.number, "F21_MASKED_SUFFIX_DISCLOSURE");
        }
      }
      await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"payee_details\":false}' WHERE id=$1", [org]);
      for (const enabled of [true, false]) {
        await setM176(enabled);
        const flagOff = await ordinary("tenant", randomUUID(), lease);
        assert.equal(flagOff.ok, true);
        assert.equal(flagOff.data?.account, null);
        assertSuffix(flagOff.data?.last5, company);
        const flagOffLogs = await newLogs();
        assert.equal(flagOffLogs.length, 1);
        assertSuffix(flagOffLogs[0].account_last5, company);
      }
      await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"payee_details\":true}' WHERE id=$1", [org]);
      const shortLegacyAttempt = randomUUID();
      full((await ordinary("tenant", shortLegacyAttempt, lease)).data?.account, company);
      await logged("tenant", [company], shortLegacyAttempt);
      await setM176(true);
      full((await m176("tenant", "tenant", "", lease)).account, company);
      await logged("tenant", [company]);
      const shortDelegatedAttempt = randomUUID();
      full((await ordinary("tenant", shortDelegatedAttempt, lease)).data?.account, company);
      await logged("tenant", [company], shortDelegatedAttempt);
      // Select the newly added owner account for a full tenant read as well.
      await db.query("UPDATE public.leases SET payee_bank_account_id=$2 WHERE org_id=$1 AND id=$3", [org, addedAccount.id, lease]);
      full((await m176("tenant", "tenant", "", lease)).account, addedAccount);
      await logged("tenant", [addedAccount]);
      await db.query("UPDATE public.leases SET payee_bank_account_id=NULL WHERE org_id=$1 AND id=$2", [org, lease]);
      const shortSettingsAttempt = randomUUID();
      const shortSettings = await ordinary("settings", shortSettingsAttempt, null);
      assert.equal(shortSettings.ok, true);
      for (const account of [company, ownerAccount, ...addedAccounts]) {
        full(shortSettings.data?.accounts?.find(row => row.id === account.id), account);
      }
      await logged("settings", [company, ownerAccount, ...addedAccounts], shortSettingsAttempt);
      await db.query(`CREATE TRIGGER f21_test_log_failure BEFORE INSERT ON app.payee_access_log
        FOR EACH ROW EXECUTE FUNCTION app.f21_test_log_failure('skip')`);
      try {
        await assert.rejects(m176("tenant", "tenant", "", lease), auditFailure);
        await assert.rejects(ordinary("tenant", randomUUID(), lease), auditFailure);
        await assert.rejects(ordinary("settings", randomUUID(), null), auditFailure);
        assert.equal((await newLogs()).length, 0, "short-number reads fail closed without access records");
      } finally {
        await db.query("DROP TRIGGER f21_test_log_failure ON app.payee_access_log");
      }
    }

    // Existing immutable selection history lacks the original number length.
    // Its masked projections suppress the unverified historical suffixes.
    const fiveDigitOwner = addedAccounts[0];
    const historicalLine = "管理員Synthetic admin於 2026-12-19 10:00 修改了匯款帳戶";
    const historicalVersion = (await db.query<{ id: string }>(`INSERT INTO app.m176_selections(org_id,kind,target_id,mode,account_id,actor_id,actor_role,actor_name,
      old_last5,new_last5,owner_contact_id,log_line) VALUES($1,'owner',$2,'owner',$3,$4,'admin','Synthetic admin',$5,$6,$2,$7) RETURNING id::text`,
    [org, owner, fiveDigitOwner.id, USERS.admin, "56983", fiveDigitOwner.number, `${historicalLine}（末五碼 56983 → ${fiveDigitOwner.number}）`])).rows[0].id;
    assert.equal((await m176("staff", "read", "owner", owner)).latest, historicalLine, "F21_MASKED_SUFFIX_DISCLOSURE");
    assert.ok((await m176("owner", "portal", "", null)).logs?.some(log => log.line === historicalLine), "F21_MASKED_SUFFIX_DISCLOSURE");
    const sixDigitOwner = addedAccounts[1];
    const selection = await m176("staff", "save", "owner", owner, {
      mode: "owner", version: historicalVersion, accountId: sixDigitOwner.id, confirmed: true,
    });
    assert.equal(selection.status, "ok");
    const newHistory = (await db.query<{ id: string; old_last5: string | null; new_last5: string | null; log_line: string; reason: string }>(`SELECT h.id::text,h.old_last5,h.new_last5,h.log_line,a.reason
      FROM app.m176_selections h JOIN public.audit_log a ON a.org_id=h.org_id AND a.row_id=h.id::text AND a.event_type='m176_payee_change'
      WHERE h.org_id=$1 AND h.target_id=$2 ORDER BY h.id DESC LIMIT 1`, [org, owner])).rows[0];
    assertSuffix(newHistory.old_last5, fiveDigitOwner);
    assertSuffix(newHistory.new_last5, sixDigitOwner);
    assert.match(newHistory.log_line, /（末碼 43 → 654）$/);
    assert.equal(newHistory.reason, newHistory.log_line);
    assert.equal((await m176("staff", "read", "owner", owner)).latest, newHistory.log_line);
    assert.equal((await newLogs()).length, 0);

    // Move back to the company default, then simulate a legacy company default
    // that caches five of a six-digit number without storing the number itself.
    // A new selection must not certify that unverified cached suffix.
    assert.equal((await m176("staff", "save", "owner", owner, {
      mode: "company", version: newHistory.id, confirmed: true,
    })).status, "ok");
    const legacyVersion = (await db.query<{ id: string }>(`SELECT id::text FROM app.m176_selections
      WHERE org_id=$1 AND kind='owner' AND target_id=$2 ORDER BY id DESC LIMIT 1`, [org, owner])).rows[0].id;
    const legacyAccountId = randomUUID();
    const legacyNumber = "817263";
    const legacySuffix = legacyNumber.slice(-5);
    await db.query("UPDATE public.bank_accounts SET is_default_payee=false WHERE org_id=$1 AND id=$2", [org, company.id]);
    await assert.rejects(db.query(`INSERT INTO public.bank_accounts(org_id,nickname,currency,account_last5,f21_suffix_limit)
      VALUES($1,'Synthetic invalid limit','TWD',$2,5)`, [org, legacySuffix]), { code: "42501" });
    await db.query(`INSERT INTO public.bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,is_default_payee,account_last5)
      VALUES($1,$2,'Synthetic legacy','Synthetic legacy','Synthetic bank','013','1234','TW','TWD',true,$3)`, [legacyAccountId, org, legacySuffix]);
    await assert.rejects(db.query("UPDATE public.bank_accounts SET account_last5='11111' WHERE org_id=$1 AND id=$2", [org, legacyAccountId]),
      { code: "42501" }, "F21_ACCOUNT_CACHE_GUARD");
    const legacyCache = (await db.query<{ suffix: string; has_number: boolean }>(`UPDATE public.bank_accounts b SET nickname='Synthetic legacy edit'
      WHERE b.org_id=$1 AND b.id=$2 RETURNING b.account_last5 suffix,
      EXISTS(SELECT 1 FROM public.payee_account_numbers n WHERE n.org_id=b.org_id AND n.bank_account_id=b.id) has_number`, [org, legacyAccountId])).rows[0];
    assert.deepEqual(legacyCache, { suffix: legacySuffix, has_number: false }, "legacy metadata remains editable with its cache unchanged");
    await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"payee_details":false}' WHERE id=$1`, [org]);
    const legacyOff = await ordinary("tenant", randomUUID(), lease);
    assert.equal(legacyOff.data?.last5, "63", "without the number, mask the five known digits conservatively");
    assert.deepEqual((await newLogs()).map(row => row.account_last5), ["63"]);
    await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"payee_details":true}' WHERE id=$1`, [org]);
    assert.equal((await m176("staff", "save", "owner", owner, {
      mode: "owner", version: legacyVersion, previousAccountId: legacyAccountId, accountId: sixDigitOwner.id, confirmed: true,
    })).status, "ok");
    const legacyChange = (await db.query<{ old_last5: string | null; new_last5: string | null; log_line: string; reason: string; f21_suffix_safe: boolean }>(`SELECT h.old_last5,h.new_last5,h.log_line,h.f21_suffix_safe,a.reason
      FROM app.m176_selections h JOIN public.audit_log a ON a.org_id=h.org_id AND a.row_id=h.id::text AND a.event_type='m176_payee_change'
      WHERE h.org_id=$1 AND h.target_id=$2 AND h.id>$3::bigint ORDER BY h.id DESC LIMIT 1`, [org, owner, legacyVersion])).rows[0];
    assert.ok(legacyChange, "F21_LEGACY_SELECTION_SUFFIX");
    assert.equal(legacyChange.f21_suffix_safe, true, "F21_LEGACY_SELECTION_SUFFIX");
    assert.equal(legacyChange.old_last5, null, "F21_LEGACY_SELECTION_SUFFIX");
    assertSuffix(legacyChange.new_last5, sixDigitOwner);
    assert.equal(legacyChange.reason, legacyChange.log_line, "F21_LEGACY_SELECTION_SUFFIX");
    for (const line of [legacyChange.log_line, legacyChange.reason]) {
      // Check every ordered five-digit subsequence of the synthetic number.
      for (let i = 0; i < legacyNumber.length; i++) {
        assert.ok(!line.includes(legacyNumber.slice(0, i) + legacyNumber.slice(i + 1)), "F21_LEGACY_SELECTION_SUFFIX");
      }
      assert.match(line, /修改了匯款帳戶$/, "F21_LEGACY_SELECTION_SUFFIX");
    }
    assert.equal((await m176("staff", "read", "owner", owner)).latest, legacyChange.log_line);
    assert.ok((await m176("owner", "portal", "", null)).logs?.some(log => log.line === legacyChange.log_line));
    assert.equal((await newLogs()).length, 0);
    for (const role of ["anon", "authenticated", "service_role"]) {
      const { allowed } = (await db.query("SELECT has_function_privilege($1,'app.f21_stamp_payee_number()','EXECUTE') allowed", [role])).rows[0];
      assert.equal(allowed, false, `${role}: app.f21_stamp_payee_number()`);
    }
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); }
  }
});
