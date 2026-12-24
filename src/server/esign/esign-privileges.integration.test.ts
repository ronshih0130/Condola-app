import { disposableDbUrl } from "../test-disposable-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withClient } from "../db";
import { ORG_ID, ORG2_ID, USERS } from "../ids";
import { insertSandboxOrg } from "../sandbox";
import { insertTestAuthSession } from "../test-auth-session";
import { EsignRepo, type TransactionRunner } from "./repo";
import { joinSigners } from "./signing-party-fixture";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";

test("e-sign RLS helpers preserve intended access and honor environment pins", async () => {
  await withClient(async (client) => {
    const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
    const caseId = randomUUID(), version = randomUUID();
    let sequence = 0;
    await client.query("BEGIN");
    const sessionId=await insertTestAuthSession(client,USERS.admin);
    await client.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`,[USERS.admin,ORG_ID]);
    async function scoped<T>(role: "authenticated" | "service_role" | "anon", actor: string, pin: string, env: string, fn: () => Promise<T>): Promise<T> {
      const savepoint = `priv_${++sequence}`;
      await client.query(`SAVEPOINT ${savepoint}`);
      try {
        await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role',$2,true), set_config('app.active_org_id',$3,true), set_config('app.env',$4,true)`, [actor, role, pin, env]);
        await client.query(`SET LOCAL ROLE ${role}`);
        const result = await fn();
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        throw error;
      }
    }
    try {
      await client.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'Synthetic','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
      await client.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'Synthetic')`, [unit, ORG_ID, property]);
      await client.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES ($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0)`, [lease, ORG_ID, property, unit]);
      await joinSigners(client, lease, { owner: [USERS.owner, USERS.owner2], tenant: [USERS.tenant] });
      const run: TransactionRunner = async (actor, fn) => {
        await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','service_role',true)`, [actor]);
        await client.query("SET LOCAL ROLE service_role");
        try { return await fn(client); } finally { await client.query("RESET ROLE"); }
      };
      const repo = new EsignRepo({ check: async () => true }, run);
      await repo.createCase({ userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff", role: "admin" } as const, {
        caseId, leaseId: lease, versionId: version, body: "Synthetic contract",
        pdfBytes: new TextEncoder().encode("%PDF synthetic"),
        signers: [
          { id: USERS.owner, role: "owner", email: "owner@example.com" },
          { id: USERS.tenant, role: "tenant", email: "tenant@example.com" },
        ],
      });
      const otherVersion = randomUUID();
      const otherBytes = Buffer.from("%PDF different version");
      const admin = { userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff", role: "admin" } as const;
      await repo.voidUnsigned(admin, caseId, version, "Synthetic replacement", "2026-10-26T12:00:00Z");
      await repo.supersede(admin, caseId, { previousVersionId: version, newVersionId: otherVersion,
        body: "Other version", pdfBytes: otherBytes, at: "2026-10-26T12:00:00Z" });
      await repo.addSigner(admin, caseId, otherVersion, { id: USERS.owner2, role: "owner", email: "other@example.com" });
      const assignedCase = randomUUID(), assignedVersion = randomUUID();
      // B001-S3a: one open signing per lease is now a DB rule, so the second open case gets its own lease
      // (same property and unit; fixture setup only, every assertion below is unchanged).
      const assignedLease = randomUUID();
      await client.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES ($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0)`, [assignedLease, ORG_ID, property, unit]);
      await joinSigners(client, assignedLease, { owner: [USERS.accountant], tenant: [USERS.maintenance] });
      await repo.createCase({ userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff", role: "admin" } as const, {
        caseId: assignedCase, leaseId: assignedLease, versionId: assignedVersion, body: "Synthetic assigned signer contract",
        pdfBytes: new TextEncoder().encode("%PDF synthetic assigned signer"),
        signers: [
          { id: USERS.accountant, role: "owner", email: "accountant@example.com" },
          { id: USERS.maintenance, role: "tenant", email: "maintenance@example.com" },
        ],
      });
      const sandbox = await insertSandboxOrg(client, ORG_ID, USERS.admin);
      const sandboxProperty = randomUUID(), sandboxUnit = randomUUID(), sandboxLease = randomUUID();
      await client.query(`SELECT set_config('app.active_org_id',$1,true), set_config('app.env','sandbox',true)`, [sandbox]);
      const sandboxCase = randomUUID(), sandboxVersion = randomUUID();
      await client.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'Synthetic sandbox','TW','TWD','Asia/Taipei')`, [sandboxProperty, sandbox]);
      await client.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'Synthetic')`, [sandboxUnit, sandbox, sandboxProperty]);
      await client.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES ($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0)`, [sandboxLease, sandbox, sandboxProperty, sandboxUnit]);
      await joinSigners(client, sandboxLease, { owner: [USERS.owner], tenant: [USERS.tenant] });
      await repo.createCase({ userId: USERS.admin, sessionId, orgId: sandbox, liveOrgId: ORG_ID, environment: "sandbox", kind: "staff", role: "admin" } as const, {
        caseId: sandboxCase, leaseId: sandboxLease, versionId: sandboxVersion, body: "Synthetic sandbox contract",
        pdfBytes: new TextEncoder().encode("%PDF synthetic sandbox"),
        signers: [
          { id: USERS.owner, role: "owner", email: "owner@example.com" },
          { id: USERS.tenant, role: "tenant", email: "tenant@example.com" },
        ],
      });
      const matrix = [
        { actor: USERS.admin, pin: ORG_ID, env: "live", cases: 1, signers: 2, summary: 5, management: true },
        { actor: USERS.manager, pin: ORG_ID, env: "live", cases: 1, signers: 2, summary: 5, management: true },
        { actor: USERS.owner, pin: ORG_ID, env: "live", cases: 1, signers: 1, summary: 2, management: false },
        { actor: USERS.tenant, pin: "", env: "", cases: 1, signers: 1, summary: 2, management: false },
        { actor: USERS.accountant, pin: ORG_ID, env: "live", cases: 0, signers: 0, summary: 0, management: false },
        { actor: USERS.maintenance, pin: ORG_ID, env: "live", cases: 0, signers: 0, summary: 0, management: false },
        { actor: USERS.coastAdmin, pin: ORG2_ID, env: "live", cases: 0, signers: 0, summary: 0, management: false },
        { actor: USERS.owner, pin: sandbox, env: "sandbox", cases: 0, signers: 0, summary: 0, management: false },
        { actor: USERS.owner, pin: ORG_ID, env: "sandbox", cases: 0, signers: 0, summary: 0, management: false },
      ];
      for (const item of matrix) {
        await scoped("authenticated", item.actor, item.pin, item.env, async () => {
          assert.equal((await client.query(`SELECT id FROM public.esign_cases WHERE id=$1`, [caseId])).rowCount, item.cases);
          assert.equal((await client.query(`SELECT id FROM public.esign_signers WHERE version_id=$1`, [version])).rowCount, item.signers);
          const summary = await client.query(`SELECT * FROM app.esign_audit_summary($1)`, [caseId]);
          assert.equal(summary.rowCount, item.summary);
          assert.deepEqual(summary.fields.map((f) => f.name), ["version_id", "signer_id", "signed_at", "email_step_state"]);
          if (item.summary === 1) assert.equal(summary.rows[0].signer_id, item.actor);
          assert.equal((await client.query(`SELECT app.esign_is_management($1) AS allowed`, [caseId])).rows[0].allowed, item.management);
          assert.equal((await client.query(`SELECT app.esign_can_read($1) AS allowed`, [randomUUID()])).rows[0].allowed, false);
        });
      }
      for (const [actor, ownVersions, deniedVersions] of [[USERS.owner, [version, otherVersion], []], [USERS.owner2, [otherVersion], [version]]] as const) {
        await scoped("authenticated", actor, ORG_ID, "live", async () => {
          for (const id of ownVersions) assert.equal((await client.query(`SELECT body,pdf_bytes FROM public.esign_versions WHERE id=$1`, [id])).rowCount, 1);
          for (const id of deniedVersions) assert.equal((await client.query(`SELECT body,pdf_bytes FROM public.esign_versions WHERE id=$1`, [id])).rowCount, 0);
          const summary = await client.query(`SELECT * FROM app.esign_audit_summary($1)`, [caseId]);
          assert.ok(summary.rows.every((row) => row.signer_id === actor && ownVersions.includes(row.version_id)));
          assert.equal(summary.rowCount, ownVersions.length);
        });
      }
      for (const actor of [USERS.accountant, USERS.maintenance]) {
        await scoped("authenticated", actor, ORG_ID, "live", async () => {
          assert.equal((await client.query(`SELECT id FROM public.esign_cases WHERE id=$1`, [assignedCase])).rowCount, 1);
          assert.equal((await client.query(`SELECT id FROM public.esign_signers WHERE version_id=$1`, [assignedVersion])).rowCount, 1);
          const summary = await client.query(`SELECT * FROM app.esign_audit_summary($1)`, [assignedCase]);
          assert.equal(summary.rowCount, 1);
          assert.equal(summary.rows[0].signer_id, actor);
        });
        await scoped("authenticated", actor, sandbox, "sandbox", async () => {
          assert.equal((await client.query(`SELECT * FROM app.esign_audit_summary($1)`, [assignedCase])).rowCount, 0);
        });
      }
      for (const [pin, env, visible] of [[sandbox, "sandbox", 1], [ORG_ID, "live", 0]] as const) {
        await scoped("authenticated", USERS.owner, pin, env, async () => {
          assert.equal((await client.query(`SELECT id FROM public.esign_cases WHERE id=$1`, [sandboxCase])).rowCount, visible);
          assert.equal((await client.query(`SELECT id FROM public.esign_signers WHERE version_id=$1`, [sandboxVersion])).rowCount, visible);
          assert.equal((await client.query(`SELECT * FROM app.esign_audit_summary($1)`, [sandboxCase])).rowCount, visible);
        });
      }
      for (const [pin, env] of [["", ""], ["not-a-uuid", "sandbox"], [sandbox, "invalid"]] as const) {
        await scoped("authenticated", USERS.owner, pin, env, async () => {
          assert.equal((await client.query(`SELECT id FROM public.esign_cases WHERE id=$1`, [sandboxCase])).rowCount, 0);
          assert.equal((await client.query(`SELECT app.esign_is_management($1) AS allowed`, [sandboxCase])).rows[0].allowed, false);
        });
      }
      await scoped("authenticated", USERS.admin, "bad-pin", "live", async () => {
        assert.equal((await client.query(`SELECT app.esign_is_management($1) AS allowed`, [caseId])).rows[0].allowed, false);
      });
      for (const signature of ["public.esign_can_read(uuid)", "public.esign_is_management(uuid)", "public.esign_audit_summary(uuid)"]) {
        const grants = await client.query(`SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS authenticated, has_function_privilege('anon',$1,'EXECUTE') AS anon, has_function_privilege('service_role',$1,'EXECUTE') AS service`, [signature]);
        assert.deepEqual(grants.rows[0], { authenticated: false, anon: false, service: true });
      }
      await scoped("anon", "", "", "", async () => {
        await assert.rejects(client.query(`SELECT app.esign_can_read($1)`, [caseId]), /permission denied/i);
      });
      await scoped("authenticated", USERS.owner, ORG_ID, "live", async () => {
        await assert.rejects(client.query(`SELECT public.esign_audit_summary($1)`, [caseId]), /permission denied/i);
      });
      await scoped("service_role", USERS.admin, "", "", async () => {
        assert.equal((await client.query(`SELECT public.esign_can_read($1) AS allowed`, [caseId])).rows[0].allowed, true);
        assert.equal((await client.query(`SELECT * FROM public.esign_audit_summary($1)`, [caseId])).rowCount, 5);
      });
    } finally {
      await client.query("ROLLBACK");
    }
  });
});

test("1124b #326 catalog: signing metadata and identity-fact privileges stay narrow", async () => {
  await withClient(async client => {
    const columns = await client.query<{ role_name: string; relation: string; column_name: string; allowed: boolean }>(`
      SELECT r.role_name, c.relation, c.column_name,
             has_column_privilege(r.role_name, c.relation, c.column_name, 'SELECT') AS allowed
      FROM (VALUES ('anon'), ('authenticated')) AS r(role_name)
      CROSS JOIN (VALUES ('public.esign_versions','signing_pair'),
                         ('public.esign_versions','sign_by'),
                         ('public.esign_signers','identity_method')) AS c(relation,column_name)`);
    assert.equal(columns.rowCount, 6);
    for (const r of columns.rows) assert.equal(r.allowed, false, `${r.role_name} ${r.relation}.${r.column_name}`);
    const tables = await client.query<{ allowed: boolean }>(`
      SELECT has_table_privilege(r.role_name, t.relation, 'SELECT') AS allowed
      FROM (VALUES ('anon'), ('authenticated')) AS r(role_name)
      CROSS JOIN (VALUES ('public.esign_versions'), ('public.esign_signers')) AS t(relation)`);
    assert.equal(tables.rowCount, 4);
    assert.ok(tables.rows.every(r => r.allowed === false));
    const legacy = await client.query<{ relation: string; column_name: string }>(`
      SELECT t.relname AS relation, a.attname AS column_name
        FROM pg_attribute a JOIN pg_class t ON t.oid=a.attrelid JOIN pg_namespace n ON n.oid=t.relnamespace
       WHERE n.nspname='public' AND t.relname IN ('esign_versions','esign_signers')
         AND a.attnum>0 AND NOT a.attisdropped
         AND has_column_privilege('authenticated', t.oid, a.attnum, 'SELECT')`);
    const allowed = (table: string) => legacy.rows.filter(r=>r.relation===table).map(r=>r.column_name).sort();
    assert.deepEqual(allowed("esign_versions"), [
      "id","case_id","status","body","pdf_bytes","content_digest","final_pdf_bytes","final_digest","completed_at",
      "previous_version_id","supersedes_version_id","replacement_text","retention_until","created_at",
    ].sort());
    assert.deepEqual(allowed("esign_signers"), [
      "version_id","id","party_role","email","email_step_state","email_step_at","signed_at",
    ].sort());
    // PUBLIC is a pseudo-role; effective privileges above include PUBLIC, and catalog ACLs check it directly.
    // NULL/empty column ACL means no explicit column grant; aclexplode requires a nonempty one-dimensional array.
    const publicMetadata = await client.query<{ allowed: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
        CROSS JOIN LATERAL aclexplode(CASE WHEN cardinality(coalesce(t.relacl,acldefault('r',t.relowner)))>0
          THEN coalesce(t.relacl,acldefault('r',t.relowner)) ELSE NULL::aclitem[] END) acl
        WHERE n.nspname='public' AND t.relname IN ('esign_versions','esign_signers')
          AND acl.grantee=0 AND acl.privilege_type='SELECT'
        UNION ALL
        SELECT 1 FROM pg_attribute a JOIN pg_class t ON t.oid=a.attrelid JOIN pg_namespace n ON n.oid=t.relnamespace
        CROSS JOIN LATERAL aclexplode(CASE WHEN cardinality(a.attacl)>0 THEN a.attacl ELSE NULL::aclitem[] END) acl
        WHERE n.nspname='public' AND t.relname IN ('esign_versions','esign_signers')
          AND a.attname IN ('signing_pair','sign_by','identity_method') AND acl.grantee=0 AND acl.privilege_type='SELECT'
      ) AS allowed`);
    assert.equal(publicMetadata.rows[0].allowed, false);
    const functions = await client.query<{ role_name: string; fact_reader: boolean; line_helper: boolean }>(`
      SELECT r.role_name,
        has_function_privilege(r.role_name, 'app.b001s3a_signer_facts(uuid,uuid)', 'EXECUTE') AS fact_reader,
        has_function_privilege(r.role_name, 'app.b001s3a_line_linked(uuid,uuid)', 'EXECUTE') AS line_helper
      FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role_name)`);
    assert.deepEqual(Object.fromEntries(functions.rows.map(r => [r.role_name, r.fact_reader])),
      { anon: false, authenticated: false, service_role: true });
    assert.deepEqual(Object.fromEntries(functions.rows.map(r => [r.role_name, r.line_helper])),
      { anon: false, authenticated: false, service_role: false });
    // Inspect the definition rather than requesting any account's identity facts.
    const definition = await client.query<{ definition: string }>(
      "SELECT pg_get_functiondef('app.b001s3a_signer_facts(uuid,uuid)'::regprocedure) AS definition");
    assert.match(definition.rows[0].definition, /m\.org_id\s*=\s*p_org[\s\S]*m\.user_id\s*=\s*p_user[\s\S]*m\.status\s*=\s*'active'/);
    assert.match(definition.rows[0].definition, /c\.org_id\s*=\s*p_org[\s\S]*c\.user_id\s*=\s*p_user[\s\S]*c\.archived_at IS NULL/);
    assert.match(definition.rows[0].definition, /SECURITY DEFINER/i);
    assert.match(definition.rows[0].definition, /SET search_path[^\n]*pg_catalog[^\n]*pg_temp/i);
  });
});
