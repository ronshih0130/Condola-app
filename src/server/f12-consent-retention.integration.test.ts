import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { svc, tx } from "./db";
import { cloneTestDatabase } from "./test-database-clone";

const flag = "CONSENT_RETENTION_ENABLED";
const gateway = "public.purge_due_consent_records(boolean,timestamptz)";
const documentHash = "a".repeat(64);
type Counts = { reduced: number; deleted: number; consents: number };
const counts = (reduced: number, deleted: number): Counts => ({ reduced, deleted, consents: 0 });

async function withClone(run: (db: Client) => Promise<void>) {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  try {
    await db.connect();
    await run(db);
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); }
  }
}

async function createOrg(db: Client, org: string) {
  await db.query(`INSERT INTO public.organizations(id,name,country_code,default_currency)
    VALUES ($1,'Synthetic F12 company','TW','TWD')`, [org]);
}

async function fixture(db: Client, user: string, org = randomUUID(), copies = 1) {
  await createOrg(db, org);
  const rows = await db.query<{ id: string }>(`INSERT INTO public.partner_agreement_consents
    (company_id,user_id,doc_type,version,locale,document_sha256,consented_at,recorded_at,
     authority_attested,actor_role,consenter_name,ip_address,user_agent)
    SELECT $1::uuid,$2::uuid,doc_type,'v1','en',$3::text,now()-interval '7 years',now()-interval '7 years',
           true,'admin','Synthetic representative','192.0.2.1','Synthetic browser'
      FROM (VALUES ('privacy'),('partner_agreement')) AS docs(doc_type)
      CROSS JOIN generate_series(1,$4::integer)
    RETURNING id`, [org, user, documentHash, copies]);
  return { org, ids: rows.rows.map(row => row.id) };
}

async function deleteOrg(db: Client, org: string) {
  const result = await db.query("DELETE FROM public.organizations WHERE id=$1", [org]);
  assert.equal(result.rowCount, 1, "fixture organization deleted");
}

// Clone-only missing/malformed-event setup. Restore the organization audit writer
// in the same transaction. Never mutate an existing audit row or its guards.
async function deleteOrgWithoutEvidence(db: Client, org: string) {
  await db.query("BEGIN");
  try {
    await db.query("ALTER TABLE public.organizations DISABLE TRIGGER trg_organizations_audit");
    await deleteOrg(db, org);
    await db.query("ALTER TABLE public.organizations ENABLE TRIGGER trg_organizations_audit");
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

async function deletionTimes(db: Client, org: string) {
  const result = await db.query<{ ended: string; before: string; anniversary: string; after: string }>(`SELECT
    occurred_at::text AS ended,
    (((occurred_at AT TIME ZONE 'UTC') + interval '5 years' - interval '1 day') AT TIME ZONE 'UTC')::text AS before,
    (((occurred_at AT TIME ZONE 'UTC') + interval '5 years') AT TIME ZONE 'UTC')::text AS anniversary,
    (((occurred_at AT TIME ZONE 'UTC') + interval '5 years' + interval '1 day') AT TIME ZONE 'UTC')::text AS after
    FROM public.audit_log WHERE table_name='organizations' AND row_id=$1::text AND action='delete'`, [org]);
  assert.equal(result.rowCount, 1, "fixture has a genuine unique deletion event");
  return result.rows[0];
}

async function setFlag(db: Client, mode: unknown) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES ($1,$2::jsonb)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [flag, JSON.stringify(mode)]);
}

async function snapshot(db: Client) {
  // Compare digests to avoid printing identifying fixture values on failure.
  const result = await db.query(`SELECT
    (SELECT md5(coalesce(string_agg(to_jsonb(c)::text, '|' ORDER BY c.id),'')) FROM public.partner_agreement_consents c) partner,
    (SELECT md5(coalesce(string_agg(to_jsonb(c)::text, '|' ORDER BY c.id),'')) FROM public.consents c) ordinary,
    (SELECT md5(coalesce(string_agg(to_jsonb(a)::text, '|' ORDER BY a.id),'')) FROM public.audit_log a) audit,
    (SELECT md5(coalesce(string_agg(to_jsonb(o)::text, '|' ORDER BY o.id),'')) FROM public.organizations o) organizations,
    (SELECT md5(coalesce(string_agg(to_jsonb(s)::text, '|' ORDER BY s.key),'')) FROM public.platform_settings s) settings`);
  return result.rows[0];
}

async function digest(db: Client, ids: string[]) {
  return (await db.query<{ digest: string }>(`SELECT md5(string_agg(to_jsonb(c)::text,'|' ORDER BY id)) AS digest
    FROM public.partner_agreement_consents c WHERE id=ANY($1::uuid[])`, [ids])).rows[0].digest;
}

async function invoke(countOnly?: boolean, asOf?: string): Promise<Counts> {
  return svc(null, async db => {
    if (countOnly === false) {
      await db.query("SET LOCAL statement_timeout = '30s'");
      await db.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
    }
    const args = asOf !== undefined ? [countOnly, asOf] : countOnly === undefined ? [] : [countOnly];
    const placeholders = asOf !== undefined ? "$1::boolean,$2::timestamptz" : countOnly === undefined ? "" : "$1::boolean";
    const result = await db.query<{ counts: Counts }>(`SELECT public.purge_due_consent_records(${placeholders}) AS counts`, args);
    return result.rows[0].counts;
  }, { readOnly: countOnly !== false, errorLog: "caller" });
}

const denied = (error: unknown) => (error as { code?: string }).code === "42501";
const svcCode = (code: string) => (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === code;
const svcDenied = svcCode("42501");

// Spec-Change: docs/privacy/f12-consent-retention.md / decisions-1219.md §7A.
test("F12 reduces evidence at the end and deletes it strictly after the five-year anniversary", async () => {
  await withClone(async db => {
    const user = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES ($1)", [user]);
    const ended = await fixture(db, user);
    const active = await fixture(db, user);
    const unknown = await fixture(db, user);
    const malformed = await fixture(db, user);
    const ambiguous = await fixture(db, user);
    const reused = await fixture(db, user);
    // An old canceled mock subscription cannot authorize retention of a live company.
    await db.query(`INSERT INTO app.b030_subscriptions
      (org_id,state,plan_key,plan_version,provider_sequence,provider_occurred_at)
      VALUES ($1,'canceled','unconfigured',1,1,now()-interval '6 years')`, [active.org]);
    await db.query(`INSERT INTO public.consents(user_id,accepted_at,terms_version,privacy_version,source)
      VALUES ($1,now()-interval '7 years','v1','v1','signup')`, [user]);
    await deleteOrg(db, ended.org);
    // Red-on-base: uses only pre-existing schema columns and genuine deletion.
    assert.equal((await db.query("SELECT 1 FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[])",
      [ended.ids])).rowCount, 2, "F12_CONSENT_EVIDENCE_LOST_ON_ORG_DELETE");
    const times = await deletionTimes(db, ended.org);
    await deleteOrgWithoutEvidence(db, unknown.org);
    await deleteOrgWithoutEvidence(db, malformed.org);
    await db.query(`INSERT INTO public.audit_log(table_name,row_id,action,old_row)
      VALUES ('organizations',$1::text,'delete',jsonb_build_object('id',$2::text))`, [malformed.org, randomUUID()]);
    await deleteOrg(db, ambiguous.org);
    // A genuine deletion plus a malformed duplicate is still ambiguous.
    await db.query(`INSERT INTO public.audit_log(table_name,row_id,action,old_row)
      VALUES ('organizations',$1::text,'delete',jsonb_build_object('id',$2::text))`, [ambiguous.org, randomUUID()]);
    await deleteOrg(db, reused.org);
    const secondLife = await fixture(db, user, reused.org);
    await deleteOrg(db, secondLife.org);
    assert.equal((await db.query(`SELECT 1 FROM public.audit_log WHERE table_name='organizations'
      AND row_id=$1::text AND action='delete'`, [unknown.org])).rowCount, 0, "fixture has no deletion evidence");
    assert.equal((await db.query(`SELECT 1 FROM public.audit_log WHERE table_name='organizations'
      AND row_id=$1::text AND action='delete'`, [reused.org])).rowCount, 2, "fixture has ambiguous lifecycle evidence");

    const retained = await db.query<{ preserved: boolean }>(`SELECT company_id IS NULL AND retained_company_id=$2
      AND user_id=$3 AND consenter_name IS NOT NULL AND ip_address IS NOT NULL AND user_agent IS NOT NULL AS preserved
      FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[])`, [ended.ids, ended.org, user]);
    assert.equal(retained.rowCount, 2);
    assert.ok(retained.rows.every(row => row.preserved), "detachment preserves evidence while flag is OFF");
    assert.equal((await db.query("SELECT value FROM public.platform_settings WHERE key=$1", [flag])).rows[0]?.value,
      "off", "retention setting is seeded OFF");

    const initial = await snapshot(db);
    assert.deepEqual(await invoke(), counts(2, 0), "F12_TWO_STAGE_RETENTION_COUNTS");
    assert.deepEqual(await invoke(true, times.after), counts(2, 2), "overdue raw rows count in both stages");
    assert.deepEqual(await snapshot(db), initial, "default and explicit as-of counts do not write");
    await assert.rejects(invoke(false), svcDenied);
    assert.deepEqual(await snapshot(db), initial, "default flag prevents mutation");

    for (const mode of ["dry_run", "off", true, null, { enabled: true }, "ON"]) {
      await setFlag(db, mode);
      const before = await snapshot(db);
      assert.deepEqual(await invoke(true, times.after), counts(2, 2));
      await assert.rejects(invoke(false, times.after), svcDenied);
      assert.deepEqual(await snapshot(db), before, "non-ON values cannot reduce or delete evidence");
    }
    await db.query("DELETE FROM public.platform_settings WHERE key=$1", [flag]);
    const missing = await snapshot(db);
    assert.deepEqual(await invoke(true), counts(2, 0));
    await assert.rejects(invoke(false, times.after), svcDenied);
    assert.deepEqual(await snapshot(db), missing, "missing flag fails closed");

    await setFlag(db, "on");
    const before = await snapshot(db);
    await assert.rejects(svc(null, c => c.query("SELECT public.purge_due_consent_records(NULL)"), { errorLog: "caller" }), svcCode("22023"));
    for (const invalid of ["NULL", "'infinity'::timestamptz", "'-infinity'::timestamptz"]) {
      await assert.rejects(svc(null, c => c.query(`SELECT public.purge_due_consent_records(true,${invalid})`), { errorLog: "caller" }), svcCode("22023"));
    }
    await assert.rejects(svc(null, c => c.query("SELECT public.purge_due_consent_records(false)"), { isolation: "repeatable read", errorLog: "caller" }), svcCode("25001"));
    await assert.rejects(svc(null, async c => {
      await c.query("SET LOCAL statement_timeout = '0'");
      return c.query("SELECT public.purge_due_consent_records(false)");
    }, { errorLog: "caller" }), svcCode("22023"));
    await assert.rejects(svc(null, async c => {
      await c.query("SET LOCAL statement_timeout = '30s'");
      await c.query("SET LOCAL idle_in_transaction_session_timeout = '0'");
      return c.query("SELECT public.purge_due_consent_records(false)");
    }, { errorLog: "caller" }), svcCode("22023"));
    assert.deepEqual(await invoke(true), counts(2, 0));
    assert.deepEqual(await snapshot(db), before, "count-only does not write with flag ON");
    const protectedIds = [...active.ids, ...unknown.ids, ...malformed.ids, ...ambiguous.ids, ...reused.ids, ...secondLife.ids];
    const protectedBefore = await digest(db, protectedIds);
    const expected = (await db.query(`SELECT jsonb_strip_nulls(jsonb_build_object(
      'id',id,'retained_company_id',retained_company_id,'version',version,'document_sha256',document_sha256,
      'consented_at',consented_at,'consenter_name',consenter_name,'authority_attested',authority_attested)) AS evidence
      FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[]) ORDER BY id`, [ended.ids])).rows;
    assert.deepEqual(await invoke(false, times.ended), counts(2, 0), "reduce as soon as recorded end is reached");
    const reducedRows = await db.query(`SELECT jsonb_strip_nulls(to_jsonb(c)) AS evidence
      FROM public.partner_agreement_consents c WHERE id=ANY($1::uuid[]) ORDER BY id`, [ended.ids]);
    assert.deepEqual(reducedRows.rows, expected, "F12_REDUCED_FIELDS_MISMATCH");
    const reduced = await snapshot(db);
    assert.deepEqual(await invoke(false, times.before), counts(0, 0), "5 years minus 1 day: kept");
    assert.deepEqual(await invoke(false, times.anniversary), counts(0, 0), "exact anniversary: kept");
    assert.deepEqual(await snapshot(db), reduced, "reduction retry and pre-expiry checks are idempotent");
    assert.deepEqual(await invoke(true, times.after), counts(0, 2));
    assert.deepEqual(await snapshot(db), reduced, "deletion count is read-only");
    assert.deepEqual(await invoke(false, times.after), counts(0, 2), "5 years plus 1 day: deleted");
    assert.equal((await db.query("SELECT 1 FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[])", [ended.ids])).rowCount, 0);
    assert.equal(await digest(db, protectedIds), protectedBefore, "active and uncertain lifecycle records stay intact");
    const after = await snapshot(db);
    assert.equal(after.ordinary, before.ordinary, "account-level consents are untouched");
    assert.equal(after.audit, before.audit, "neither stage writes to audit history");
    assert.equal(after.organizations, before.organizations, "neither stage changes organizations");
    assert.equal(after.settings, before.settings, "gateway does not change the flag");
    assert.deepEqual(await invoke(false, times.after), counts(0, 0));
    assert.deepEqual(await invoke(true, times.after), counts(0, 0));
    assert.deepEqual(await snapshot(db), after, "deletion retries are idempotent");
  });
});

test("F12 service-only ACLs, append-only evidence, same-org tenant isolation and concurrent overdue retries", async () => {
  await withClone(async db => {
    const user = randomUUID();
    const tenant = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES ($1),($2)", [user, tenant]);
    const active = await fixture(db, user);
    await db.query("INSERT INTO public.org_members(org_id,user_id,role,status) VALUES ($1,$2,'admin','active')", [active.org, user]);
    await db.query("INSERT INTO public.contacts(org_id,user_id,is_tenant,display_name) VALUES ($1,$2,true,'Synthetic tenant')", [active.org, tenant]);
    const visible = (actor: string) => tx(actor, c => c.query("SELECT 1 FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[])", [active.ids]), { pin: false }, { readOnly: true });
    assert.equal((await visible(user)).rowCount, 2, "existing company visibility is preserved");
    assert.equal((await visible(tenant)).rowCount, 0, "same-org tenant cannot read partner evidence");
    const privileges = await db.query<{ role: string; execute: boolean; mutate: boolean; internal: boolean }>(`SELECT role,
      has_function_privilege(role,$1,'EXECUTE') AS execute,
      has_table_privilege(role,'public.partner_agreement_consents','UPDATE,DELETE,TRUNCATE') AS mutate,
      (has_function_privilege(role,'public.partner_agreement_consents_append_only()','EXECUTE')
        OR has_function_privilege(role,'app.f12_partner_consent_status(uuid,timestamptz,timestamptz,timestamptz)','EXECUTE')
        OR has_function_privilege(role,'app.f12_retained_representative_name(text,uuid)','EXECUTE')) AS internal
      FROM unnest(ARRAY['public','anon','authenticated','service_role']) role`, [gateway]);
    assert.equal(privileges.rowCount, 4);
    assert.ok(privileges.rows.every(row => row.execute === (row.role === "service_role") && !row.mutate && !row.internal));
    for (const sql of ["SELECT public.purge_due_consent_records()", "SELECT public.purge_due_consent_records(true)",
      "SELECT public.purge_due_consent_records(false,now()+interval '6 years')"]) {
      for (const actor of [user, tenant]) {
        await assert.rejects(tx(actor, c => c.query(sql), { pin: false }, { readOnly: true }), svcDenied);
      }
      // anon: covered by the has_function_privilege check above (execute only for service_role).
    }
    await assert.rejects(svc(null, c => c.query("UPDATE public.partner_agreement_consents SET user_agent=NULL WHERE id=$1", [active.ids[0]]), { errorLog: "caller" }), svcDenied);
    await assert.rejects(db.query("UPDATE public.partner_agreement_consents SET company_id=NULL WHERE id=$1", [active.ids[0]]), denied);
    await assert.rejects(db.query("DELETE FROM public.partner_agreement_consents WHERE id=$1", [active.ids[0]]), denied);
    await assert.rejects(db.query("TRUNCATE public.partner_agreement_consents"), denied);
    await assert.rejects(db.query(`INSERT INTO public.partner_agreement_consents
      (retained_company_id,user_id,doc_type,version,locale,document_sha256,authority_attested,actor_role,consenter_name)
      VALUES ($1,$2,'privacy','forged','en',$3,true,'admin','Synthetic')`, [active.org,user,documentHash]), denied);
    await assert.rejects(db.query(`INSERT INTO public.partner_agreement_consents
      (company_id,user_id,doc_type,version,locale,document_sha256,authority_attested,actor_role,consenter_name)
      VALUES ($1,$2,'privacy','forged','en',$3,true,'admin','Synthetic')`, [randomUUID(),user,documentHash]), { code: "23503" });
    await assert.rejects(db.query(`INSERT INTO public.partner_agreement_consents
      (company_id,user_id,doc_type,version,locale,document_sha256,authority_attested,actor_role,consenter_name)
      VALUES ($1,$2,'privacy','forged','en',$3,true,'admin',NULL)`, [active.org,user,documentHash]), { code: "23514" });
    await deleteOrg(db, active.org);
    const times = await deletionTimes(db, active.org);
    assert.equal((await visible(user)).rowCount, 0, "detached evidence is hidden from former company membership");
    await setFlag(db, "on");
    await assert.rejects(db.query(`UPDATE public.partner_agreement_consents SET version='forged' WHERE id=$1`, [active.ids[0]]), denied);
    await assert.rejects(db.query(`UPDATE public.partner_agreement_consents SET user_id=NULL,doc_type=NULL,locale=NULL,
      recorded_at=NULL,actor_role=NULL,ip_address=NULL,user_agent=NULL WHERE id=$1`, [active.ids[0]]), denied);
    await assert.rejects(db.query("DELETE FROM public.partner_agreement_consents WHERE id=$1", [active.ids[0]]), denied);
    await assert.rejects(svc(null, async c => {
      await c.query("SELECT set_config('app.f12_retention_as_of',$1,true)", [times.after]);
      return c.query("DELETE FROM public.partner_agreement_consents WHERE id=$1", [active.ids[0]]);
    }, { errorLog: "caller" }), svcDenied);
    const simultaneous = await Promise.all([invoke(false, times.after), invoke(false, times.after)]);
    assert.deepEqual(simultaneous.sort((a, b) => a.reduced - b.reduced), [counts(0, 0), counts(2, 2)]);
    assert.equal((await db.query("SELECT 1 FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[])", [active.ids])).rowCount, 0);
  });
});

test("F12 bounded retention batches and organization recreation during the lock wait", async () => {
  await withClone(async db => {
    const user = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES ($1)", [user]);
    const batch = await fixture(db, user, randomUUID(), 51);
    await deleteOrg(db, batch.org);
    const times = await deletionTimes(db, batch.org);
    await setFlag(db, "on");
    assert.deepEqual(await invoke(true, times.after), counts(102, 102));
    assert.deepEqual(await invoke(false, times.after), counts(100, 100));
    assert.deepEqual(await invoke(true, times.after), counts(2, 2));
    assert.deepEqual(await invoke(false, times.after), counts(2, 2));
    assert.deepEqual(await invoke(true, times.after), counts(0, 0));

    const reused = await fixture(db, user);
    await deleteOrg(db, reused.org);
    const before = await digest(db, reused.ids);
    await db.query("BEGIN");
    let pending: Promise<Counts> | undefined;
    try {
      await createOrg(db, reused.org);
      pending = invoke(false);
      // Handle rejection while the competing transaction is still open.
      void pending.catch(() => {});
      let waiting = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        waiting = (await db.query(`SELECT 1 FROM pg_catalog.pg_locks
          WHERE relation='public.organizations'::regclass AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND mode='ShareLock' AND NOT granted`)).rowCount !== 0;
        if (waiting) break;
        await delay(50);
      }
      assert.ok(waiting, "retention waits for the concurrent organization creation");
      await db.query("COMMIT");
      assert.deepEqual(await pending, counts(0, 0), "recheck under lock excludes the recreated organization");
    } finally {
      await db.query("ROLLBACK");
      if (pending) await pending.catch(() => {});
    }
    assert.equal(await digest(db, reused.ids), before);
    assert.deepEqual(await invoke(true), counts(0, 0));
  });
});

test("F12 preserves genuine names and legacy attestation without retaining contact or subject fallbacks", async () => {
  await withClone(async db => {
    const user = randomUUID();
    const org = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES ($1)", [user]);
    await createOrg(db, org);
    // Simulate pre-attestation evidence in the clone. Reinstall the original
    // NOT VALID checks before detachment, as an existing deployment would.
    const checks = await db.query<{ conname: string; definition: string }>(`SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid='public.partner_agreement_consents'::regclass
        AND conname IN ('partner_consents_authority_attested_check','partner_consents_actor_role_check','partner_consents_consenter_name_check')`);
    assert.equal(checks.rowCount, 3);
    await db.query("BEGIN");
    try {
      for (const check of checks.rows) {
        await db.query(`ALTER TABLE public.partner_agreement_consents DROP CONSTRAINT ${check.conname}`);
      }
      await db.query(`INSERT INTO public.partner_agreement_consents
        (company_id,user_id,doc_type,version,locale,document_sha256,authority_attested,actor_role,consenter_name)
        SELECT $1::uuid,$2::uuid,'privacy','v'||ordinality,'en',$3::text,
          CASE WHEN name IS NULL THEN NULL ELSE true END,
          CASE WHEN name IS NULL THEN NULL ELSE 'admin' END,name
        FROM unnest($4::text[]) WITH ORDINALITY AS names(name,ordinality)`,
      [org, user, documentHash, [null, "representative@example.invalid", "+1 (202) 555-0100", user, "Synthetic representative"]]);
      for (const check of checks.rows) {
        const definition = check.definition.endsWith("NOT VALID") ? check.definition : `${check.definition} NOT VALID`;
        await db.query(`ALTER TABLE public.partner_agreement_consents ADD CONSTRAINT ${check.conname} ${definition}`);
      }
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
    await deleteOrg(db, org);
    await setFlag(db, "on");
    assert.deepEqual(await invoke(false), counts(5, 0));
    const result = await db.query(`SELECT version,consenter_name,authority_attested FROM public.partner_agreement_consents
      WHERE retained_company_id=$1 ORDER BY version`, [org]);
    assert.deepEqual(result.rows, [
      { version: "v1", consenter_name: null, authority_attested: null },
      { version: "v2", consenter_name: null, authority_attested: true },
      { version: "v3", consenter_name: null, authority_attested: true },
      { version: "v4", consenter_name: null, authority_attested: true },
      { version: "v5", consenter_name: "Synthetic representative", authority_attested: true },
    ]);
  });
});

test("F12 gateway leaves no batch as-of in the caller's transaction (no function-level SET)", async () => {
  await withClone(async db => {
    const user = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES ($1)", [user]);
    const batch = await fixture(db, user, randomUUID(), 51);
    await deleteOrg(db, batch.org);
    const times = await deletionTimes(db, batch.org);
    await setFlag(db, "on");
    const sentinel = "2001-01-01 00:00:00+00";
    const asOf = async () => (await db.query<{ v: string }>("SELECT current_setting('app.f12_retention_as_of', true) AS v")).rows[0].v;
    // The clone connection is the gateway owner, the one identity the evidence trigger trusts.
    await db.query("BEGIN");
    try {
      await db.query("SET LOCAL statement_timeout = '30s'");
      await db.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
      await db.query("SELECT set_config('app.f12_retention_as_of', $1, true)", [sentinel]);
      const first = (await db.query<{ c: Counts }>("SELECT public.purge_due_consent_records(false, $1::timestamptz) AS c", [times.after])).rows[0].c;
      assert.deepEqual(first, counts(100, 100));
      assert.equal(await asOf(), "", "F12_AS_OF_LEAK: a write batch must clear its as-of");
      // Two eligible rows remain. With the batch as-of gone, owner DML in the same
      // transaction is not lifecycle evidence and must be refused by the trigger.
      const left = (await db.query<{ id: string }>(`SELECT id FROM public.partner_agreement_consents
        WHERE retained_company_id=$1 AND user_id IS NOT NULL ORDER BY id LIMIT 1`, [batch.org])).rows[0].id;
      await db.query("SAVEPOINT direct");
      await assert.rejects(db.query(`UPDATE public.partner_agreement_consents c
        SET consenter_name = app.f12_retained_representative_name(c.consenter_name, c.user_id),
            user_id = NULL, doc_type = NULL, locale = NULL, recorded_at = NULL,
            actor_role = NULL, ip_address = NULL, user_agent = NULL WHERE c.id=$1`, [left]), denied,
        "F12_AS_OF_LEAK: owner reduction after a purge must not reuse the batch as-of");
      await db.query("ROLLBACK TO SAVEPOINT direct");
      for (const [label, args] of [["count-only", [true, times.after]], ["empty batch", [false, "2000-01-01 00:00:00+00"]]] as const) {
        await db.query("SELECT set_config('app.f12_retention_as_of', $1, true)", [sentinel]);
        await db.query("SELECT public.purge_due_consent_records($1::boolean, $2::timestamptz)", [...args]);
        assert.equal(await asOf(), "", `F12_AS_OF_LEAK: ${label} must clear a caller value`);
      }
      // An error inside the gateway rolls back with the caller's savepoint: the caller's own value returns.
      await db.query("SELECT set_config('app.f12_retention_as_of', $1, true)", [sentinel]);
      await db.query("SAVEPOINT failing");
      await assert.rejects(db.query("SELECT public.purge_due_consent_records(false, 'infinity'::timestamptz)"));
      await db.query("ROLLBACK TO SAVEPOINT failing");
      assert.equal(await asOf(), sentinel);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});
