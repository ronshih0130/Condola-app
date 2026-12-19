import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svc, tx } from "./db";
import { cloneTestDatabase } from "./test-database-clone";

const flag = "CONSENT_RETENTION_ENABLED";
const gateway = "public.purge_due_consent_records(boolean)";
const documentHash = "a".repeat(64);
type Counts = { partner_agreement_consents: number; consents: number };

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

async function fixture(db: Client, user: string) {
  const org = randomUUID();
  await db.query(`INSERT INTO public.organizations(id,name,country_code,default_currency)
    VALUES ($1,'Synthetic F12 company','TW','TWD')`, [org]);
  const rows = await db.query<{ id: string }>(`INSERT INTO public.partner_agreement_consents
    (company_id,user_id,doc_type,version,locale,document_sha256,consented_at,recorded_at,
     authority_attested,actor_role,consenter_name,ip_address,user_agent)
    SELECT $1::uuid,$2::uuid,doc_type,'v1','en',$3::text,now()-interval '7 years',now()-interval '7 years',
           true,'admin','Synthetic representative','192.0.2.1','Synthetic browser'
      FROM (VALUES ('privacy'),('partner_agreement')) AS docs(doc_type)
    RETURNING id`, [org, user, documentHash]);
  return { org, ids: rows.rows.map(row => row.id) };
}

async function deleteOrg(db: Client, org: string) {
  const result = await db.query("DELETE FROM public.organizations WHERE id=$1", [org]);
  assert.equal(result.rowCount, 1, "fixture organization deleted");
}

// The clone's genuine organization-deletion audit event is aged to exercise the
// retention boundary without a fake system clock or a real organization.
async function ageDeletion(db: Client, org: string, age: string) {
  const aged = await db.query(`UPDATE public.audit_log SET occurred_at=now()-$2::interval
    WHERE table_name='organizations' AND row_id=$1::text AND action='delete'`, [org, age]);
  assert.equal(aged.rowCount, 1, "fixture deletion event exists");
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
    (SELECT md5(coalesce(string_agg(to_jsonb(s)::text, '|' ORDER BY s.key),'')) FROM public.platform_settings s) settings`);
  return result.rows[0];
}

async function invoke(countOnly?: boolean): Promise<Counts> {
  return svc(null, async db => {
    const sql = countOnly === undefined
      ? "SELECT public.purge_due_consent_records() AS counts"
      : "SELECT public.purge_due_consent_records($1::boolean) AS counts";
    const result = await db.query<{ counts: Counts }>(sql, countOnly === undefined ? [] : [countOnly]);
    return result.rows[0].counts;
  }, { readOnly: countOnly !== false, errorLog: "caller" });
}

const denied = (error: unknown) => (error as { code?: string }).code === "42501";
const svcDenied = (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === "42501";

test("F12 consent retention minimizes records 5 years after the partnership ends, preserving the original evidence", async () => {
  await withClone(async db => {
    const user = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES ($1)", [user]);
    const due = await fixture(db, user);
    const active = await fixture(db, user);
    const recent = await fixture(db, user);
    const unknown = await fixture(db, user);
    // The B-030 lifecycle is mock-only. An old canceled subscription must
    // never authorize the minimization of a still-existing organization's evidence.
    await db.query(`INSERT INTO app.b030_subscriptions
      (org_id,state,plan_key,plan_version,provider_sequence,provider_occurred_at)
      VALUES ($1,'canceled','unconfigured',1,1,now()-interval '6 years')`, [active.org]);
    await db.query(`INSERT INTO public.consents(user_id,accepted_at,terms_version,privacy_version,source)
      VALUES ($1,now()-interval '7 years','v1','v1','signup')`, [user]);
    await deleteOrg(db, due.org);
    // First red-on-base assertion uses only pre-existing schema columns. The
    // former cascade destroys both original records before minimization.
    assert.equal((await db.query("SELECT 1 FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[])",
      [due.ids])).rowCount, 2, "F12_CONSENT_EVIDENCE_LOST_ON_ORG_DELETE");
    await deleteOrg(db, recent.org);
    await deleteOrg(db, unknown.org);
    await ageDeletion(db, due.org, "5 years 1 day");
    await ageDeletion(db, recent.org, "4 years 364 days");
    await db.query("DELETE FROM public.audit_log WHERE table_name='organizations' AND row_id=$1::text AND action='delete'", [unknown.org]);

    const retained = await db.query<{ preserved: boolean }>(`SELECT company_id IS NULL AND retained_company_id=$2
      AND user_id=$3 AND subject_hash IS NULL AND consenter_name IS NOT NULL
      AND ip_address IS NOT NULL AND user_agent IS NOT NULL AS preserved
      FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[])`, [due.ids, due.org, user]);
    assert.equal(retained.rowCount, 2);
    assert.ok(retained.rows.every(row => row.preserved), "detachment preserves all original identifying evidence");
    assert.equal((await db.query("SELECT value FROM public.platform_settings WHERE key=$1", [flag])).rows[0]?.value,
      "off", "retention setting is seeded OFF");

    const initial = await snapshot(db);
    assert.deepEqual(await invoke(), { partner_agreement_consents: 2, consents: 0 });
    assert.deepEqual(await snapshot(db), initial, "default count-only does not write");
    await assert.rejects(invoke(false), svcDenied);
    assert.deepEqual(await snapshot(db), initial, "default flag prevents mutation");

    for (const mode of ["dry_run", "off", true, null, { enabled: true }, "ON"]) {
      await setFlag(db, mode);
      const before = await snapshot(db);
      assert.deepEqual(await invoke(true), { partner_agreement_consents: 2, consents: 0 });
      await assert.rejects(invoke(false), svcDenied);
      assert.deepEqual(await snapshot(db), before, "non-ON values cannot minimize evidence");
    }
    await db.query("DELETE FROM public.platform_settings WHERE key=$1", [flag]);
    const missing = await snapshot(db);
    assert.deepEqual(await invoke(true), { partner_agreement_consents: 2, consents: 0 });
    await assert.rejects(invoke(false), svcDenied);
    assert.deepEqual(await snapshot(db), missing, "missing flag fails closed");

    await setFlag(db, "on");
    const before = await snapshot(db);
    await assert.rejects(svc(null, c => c.query("SELECT public.purge_due_consent_records(NULL)"), { errorLog: "caller" }),
      (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === "22023");
    await assert.rejects(svc(null, c => c.query("SELECT public.purge_due_consent_records(false)"), { isolation: "repeatable read", errorLog: "caller" }),
      (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === "25001");
    assert.deepEqual(await invoke(true), { partner_agreement_consents: 2, consents: 0 });
    assert.deepEqual(await snapshot(db), before, "count-only does not write with flag ON");
    const protectedIds = [...active.ids, ...recent.ids, ...unknown.ids];
    const protectedDigest = async () => (await db.query<{ digest: string }>(`SELECT md5(string_agg(to_jsonb(c)::text,'|' ORDER BY id)) AS digest
      FROM public.partner_agreement_consents c WHERE id=ANY($1::uuid[])`, [protectedIds])).rows[0].digest;
    const protectedBefore = await protectedDigest();
    const subjectHash = createHash("sha256").update(`f12-partner-consent:${due.org}:${user}`).digest("hex");
    const evidenceDigest = async () => (await db.query<{ digest: string }>(`SELECT md5(string_agg(
      (to_jsonb(c)-ARRAY['user_id','subject_hash','consenter_name','ip_address','user_agent'])::text,'|' ORDER BY id)) AS digest
      FROM public.partner_agreement_consents c WHERE id=ANY($1::uuid[])`, [due.ids])).rows[0].digest;
    const evidenceBefore = await evidenceDigest();
    assert.deepEqual(await invoke(false), { partner_agreement_consents: 2, consents: 0 });
    const minimized = await db.query<{ minimized: boolean }>(`SELECT company_id IS NULL AND retained_company_id=$2
      AND user_id IS NULL AND subject_hash=$3 AND consenter_name IS NULL AND ip_address IS NULL AND user_agent IS NULL
      AS minimized FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[])`, [due.ids, due.org, subjectHash]);
    assert.equal(minimized.rowCount, 2);
    assert.ok(minimized.rows.every(row => row.minimized), "only a scoped subject hash remains");
    assert.equal(await evidenceDigest(), evidenceBefore, "proof fields and original row identity survive");
    assert.equal(await protectedDigest(), protectedBefore, "active, recent and unknown end records stay intact");
    const after = await snapshot(db);
    assert.equal(after.ordinary, before.ordinary, "unattributed general records are untouched");
    assert.equal(after.audit, before.audit, "minimization does not copy personal data to audit history");
    assert.equal(after.settings, before.settings, "gateway does not change the flag");
    assert.deepEqual(await invoke(false), { partner_agreement_consents: 0, consents: 0 });
    assert.deepEqual(await invoke(true), { partner_agreement_consents: 0, consents: 0 });
    assert.deepEqual(await snapshot(db), after, "retries are idempotent");
  });
});

test("F12 retention gateway ACLs, append-only evidence and live acceptance constraints", async () => {
  await withClone(async db => {
    const user = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES ($1)", [user]);
    const active = await fixture(db, user);
    await db.query("INSERT INTO public.org_members(org_id,user_id,role,status) VALUES ($1,$2,'admin','active')", [active.org, user]);
    const visible = () => tx(user, c => c.query("SELECT 1 FROM public.partner_agreement_consents WHERE id=ANY($1::uuid[])", [active.ids]), { pin: false }, { readOnly: true });
    assert.equal((await visible()).rowCount, 2, "existing company visibility is preserved");
    const privileges = await db.query<{ role: string; execute: boolean; mutate: boolean; internal: boolean }>(`SELECT role,
      has_function_privilege(role,$1,'EXECUTE') AS execute,
      has_table_privilege(role,'public.partner_agreement_consents','UPDATE,DELETE,TRUNCATE') AS mutate,
      (has_function_privilege(role,'public.partner_agreement_consents_append_only()','EXECUTE')
        OR has_function_privilege(role,'app.f12_partner_consent_due(uuid,timestamptz,timestamptz)','EXECUTE')
        OR has_function_privilege(role,'app.f12_partner_subject_hash(uuid,uuid)','EXECUTE')) AS internal
      FROM unnest(ARRAY['public','anon','authenticated','service_role']) role`, [gateway]);
    assert.equal(privileges.rowCount, 4);
    assert.ok(privileges.rows.every(row => row.execute === (row.role === "service_role") && !row.mutate && !row.internal));
    await assert.rejects(tx(user, c => c.query("SELECT public.purge_due_consent_records(true)"), { pin: false }, { readOnly: true }), svcDenied);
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
    assert.equal((await visible()).rowCount, 0, "detached evidence is no longer available through company membership");
    await ageDeletion(db, active.org, "6 years");
    await setFlag(db, "on");
    await assert.rejects(db.query(`UPDATE public.partner_agreement_consents SET version='forged' WHERE id=$1`, [active.ids[0]]), denied);
    await assert.rejects(db.query(`UPDATE public.partner_agreement_consents SET user_id=NULL,subject_hash=$2,
      consenter_name=NULL,ip_address=NULL,user_agent=NULL WHERE id=$1`, [active.ids[0], documentHash]), denied);
    const simultaneous = await Promise.all([invoke(false), invoke(false)]);
    assert.deepEqual(simultaneous.map(result => result.partner_agreement_consents).sort((a, b) => a - b), [0, 2]);
    assert.ok(simultaneous.every(result => result.consents === 0), "concurrent retries count each row once");
    await assert.rejects(db.query("UPDATE public.partner_agreement_consents SET subject_hash=$2 WHERE id=$1", [active.ids[0], documentHash]), denied);
    await assert.rejects(db.query("DELETE FROM public.partner_agreement_consents WHERE id=$1", [active.ids[0]]), denied);
  });
});
