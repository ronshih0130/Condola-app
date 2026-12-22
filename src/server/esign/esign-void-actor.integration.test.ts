// B-001 slice B001-S1 (B-001 Class B triage item 11, CAP-P-10): the e-sign void actor is the acting
// session user. Design: condola-hub 20-build/receipts/b001-s1/design-note-r1.md. Intent and test shape
// reused from draft PR #111 (56f6d47d); the migration under test is 20261123130000_b001_s1_void_actor.sql.
// Red-on-base marker: B001S1-RED (accepted on base, refused on head).
import { disposableDbUrl } from "../test-disposable-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";
import { withClient } from "../db";
import { ORG_ID, USERS } from "../ids";
import { insertTestAuthSession } from "../test-auth-session";
import { EsignRepo, type TransactionRunner } from "./repo";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";

type Role = "authenticated" | "service_role" | "anon";
type Fixture = {
  client: Client;
  adminB: string;
  draft: () => Promise<string>;
  repoVoid: (versionId: string) => Promise<void>;
  as: <T>(role: Role, sub: string, fn: () => Promise<T>, setup?: () => Promise<unknown>) => Promise<T>;
  voidAs: (role: Role, sub: string, voidedBy: string, versionId: string, stateVoidedBy?: string, setup?: () => Promise<unknown>) => Promise<unknown>;
  statusOf: (versionId: string) => Promise<{ status: string; voided_by: string | null; state_voided_by: string | null }>;
};

/** One rolled-back transaction per test; every write below is synthetic and discarded. */
async function withFixture(fn: (f: Fixture) => Promise<void>) {
  await withClient(async (client) => {
    let sequence = 0;
    await client.query("BEGIN");
    try {
      const sessionA = await insertTestAuthSession(client, USERS.admin);
      // A second active admin of the same org, with a live session of their own.
      const adminB = randomUUID();
      await client.query(
        `INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, role, aud)
         VALUES ($1::uuid, $2::text, '{}'::jsonb, now(), 'authenticated', 'authenticated')`, [adminB, `b001s1.${adminB}@example.com`]);
      await client.query(`INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')`, [ORG_ID, adminB]);
      await insertTestAuthSession(client, adminB);
      await insertTestAuthSession(client, USERS.coastAdmin);
      await client.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true}'::jsonb WHERE id=$1`, [ORG_ID]);
      await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [USERS.admin, ORG_ID]);

      const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
      await client.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'Synthetic','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
      await client.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'Synthetic')`, [unit, ORG_ID, property]);
      await client.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES ($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0)`, [lease, ORG_ID, property, unit]);

      // Same shape as svcOn (src/server/db.ts): the claim is the session user, then SET LOCAL ROLE service_role.
      const run: TransactionRunner = async (actor, work) => {
        await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','service_role',true)`, [actor]);
        await client.query("SET LOCAL ROLE service_role");
        try { return await work(client); } finally { await client.query("RESET ROLE"); }
      };
      const repo = new EsignRepo({ check: async () => true }, run);
      const adminA = { userId: USERS.admin, sessionId: sessionA, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff", role: "admin" } as const;
      const draft = async () => {
        const caseId = randomUUID(), versionId = randomUUID();
        await repo.createCase(adminA, {
          caseId, leaseId: lease, versionId, body: "Synthetic contract",
          pdfBytes: new TextEncoder().encode("%PDF synthetic"),
          signers: [
            { id: USERS.owner, role: "owner", email: "owner@example.com" },
            { id: USERS.tenant, role: "tenant", email: "tenant@example.com" },
          ],
        });
        cases.set(versionId, caseId);
        return versionId;
      };
      const cases = new Map<string, string>();
      const repoVoid = async (versionId: string) => {
        await repo.voidUnsigned(adminA, cases.get(versionId)!, versionId, "Owner withdrew before signing", "2026-11-23T08:00:00.000Z");
      };

      const as = async <T>(role: Role, sub: string, work: () => Promise<T>, setup?: () => Promise<unknown>): Promise<T> => {
        const savepoint = `b001s1_${++sequence}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          if (setup) await setup();
          await client.query(
            `SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role',$2,true), set_config('app.active_org_id',$3,true), set_config('app.env','live',true)`,
            [sub, role, ORG_ID],
          );
          await client.query(`SET LOCAL ROLE ${role}`);
          return await work();
        } finally {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        }
      };
      const voidAs = (role: Role, sub: string, voidedBy: string, versionId: string, stateVoidedBy = voidedBy, setup?: () => Promise<unknown>) =>
        as(role, sub, () => client.query(
          `UPDATE public.esign_versions
              SET status='voided', voided_by=$1, voided_at=now(), void_reason='synthetic void',
                  state = jsonb_set(jsonb_set(jsonb_set(state,'{status}','"voided"'),'{effect}','"voided"'),'{voided_by}',to_jsonb($3::text))
            WHERE id=$2`, [voidedBy, versionId, stateVoidedBy]), setup);
      const statusOf = async (versionId: string) => (await client.query<{ status: string; voided_by: string | null; state_voided_by: string | null }>(
        `SELECT status::text AS status, voided_by::text AS voided_by, state->>'voided_by' AS state_voided_by FROM public.esign_versions WHERE id=$1`, [versionId])).rows[0];

      await fn({ client, adminB, draft, repoVoid, as, voidAs, statusOf });
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

const refused = (pattern: RegExp) => (error: unknown) => {
  assert.equal((error as { code?: string }).code, "42501");
  assert.match(String((error as { message?: string }).message), pattern);
  return true;
};
const ACTOR = /Void actor must be the session user/;
const ADMIN = /Company admin required to void/;

test("B001S1-RED admin A's session cannot record admin B as the voider (accepted on base, refused on head)", async () => {
  await withFixture(async (f) => {
    const version = await f.draft();
    // admin B is an active, unpaused admin with a live session, so only the actor binding refuses this.
    await assert.rejects(
      () => f.voidAs("service_role", USERS.admin, f.adminB, version),
      refused(ACTOR),
      "B001S1-RED: spoofed void accepted",
    );
    assert.equal((await f.statusOf(version)).status, "draft");
  });
});

test("B001S1 a void with no session claim, a mismatched domain state or no live session is refused", async () => {
  await withFixture(async (f) => {
    const version = await f.draft();
    await assert.rejects(() => f.voidAs("service_role", "", USERS.admin, version), refused(ACTOR), "no claim");
    await assert.rejects(() => f.voidAs("service_role", USERS.admin, USERS.admin, version, f.adminB), refused(ACTOR), "state.voided_by differs");
    await assert.rejects(
      () => f.voidAs("service_role", USERS.admin, USERS.admin, version, USERS.admin,
        () => f.client.query(`UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE user_id=$1`, [USERS.admin])),
      refused(ACTOR), "revoked sessions",
    );
    await assert.rejects(
      () => f.voidAs("service_role", USERS.admin, USERS.admin, version, USERS.admin,
        () => f.client.query(`UPDATE auth_sessions SET expires_at=clock_timestamp() - interval '1 second' WHERE user_id=$1`, [USERS.admin])),
      refused(ACTOR), "expired sessions",
    );
    assert.equal((await f.statusOf(version)).status, "draft");
  });
});

test("B001S1 anon and authenticated cannot write esign_versions; a cross-org admin cannot void", async () => {
  await withFixture(async (f) => {
    const version = await f.draft();
    const { rows: [g] } = await f.client.query(
      `SELECT bool_or(has_table_privilege(r,'public.esign_versions',p)) AS any_write
         FROM unnest(ARRAY['anon','authenticated']) r, unnest(ARRAY['INSERT','UPDATE','DELETE']) p`);
    assert.equal(g.any_write, false);
    for (const role of ["anon", "authenticated"] as const) {
      await assert.rejects(() => f.voidAs(role, USERS.admin, USERS.admin, version), (error: unknown) => {
        assert.equal((error as { code?: string }).code, "42501");
        assert.match(String((error as { message?: string }).message), /permission denied/i);
        return true;
      }, role);
    }
    // USERS.coastAdmin is an active admin of ORG2 with a live session, acting as themselves.
    await assert.rejects(() => f.voidAs("service_role", USERS.coastAdmin, USERS.coastAdmin, version), refused(ADMIN), "cross-org");
    assert.equal((await f.statusOf(version)).status, "draft");
  });
});

test("B001S1 a paused admin acting as themselves is still refused (B-056 pause predicate kept)", async () => {
  await withFixture(async (f) => {
    const version = await f.draft();
    const pause = async () => {
      await f.client.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='pricing_trial'`, [ORG_ID]);
      await f.client.query(`UPDATE organizations SET feature_flags=feature_flags || '{"pricing_trial":true}'::jsonb WHERE id=$1`, [ORG_ID]);
      await f.client.query(
        `INSERT INTO app.b056_org_trials (org_id, trial_plan, trial_source, trial_started_at, trial_ends_at, kept_member_id)
         SELECT $1, 'standard', 'settings', now() - interval '15 days', clock_timestamp() - interval '1 hour', m.id
           FROM org_members m WHERE m.org_id=$1 AND m.user_id=$2
         ON CONFLICT (org_id) DO UPDATE SET trial_ends_at=EXCLUDED.trial_ends_at, paid_plan=NULL, kept_member_id=EXCLUDED.kept_member_id`,
        [ORG_ID, USERS.admin]);
    };
    await assert.rejects(() => f.voidAs("service_role", f.adminB, f.adminB, version, f.adminB, pause), refused(ADMIN), "paused admin B");
    // Positive control under the same pause: the kept admin A can void as themselves.
    const kept = await f.voidAs("service_role", USERS.admin, USERS.admin, version, USERS.admin, pause) as { rowCount: number };
    assert.equal(kept.rowCount, 1);
  });
});

test("B001S1 the session admin's void through EsignRepo still works and records the session user", async () => {
  await withFixture(async (f) => {
    const version = await f.draft();
    await f.repoVoid(version);
    assert.deepEqual(await f.statusOf(version), { status: "voided", voided_by: USERS.admin, state_voided_by: USERS.admin });
  });
});

test("B001S1 pg_proc parity: esign_version_guard is the B-056 body plus only the B001-S1 block", async () => {
  await withClient(async (client) => {
    const b056 = readFileSync(new URL("../../../supabase/migrations/20261114000000_b056_pr3a_pause_predicate.sql", import.meta.url), "utf8");
    const start = b056.indexOf("CREATE OR REPLACE FUNCTION public.esign_version_guard()");
    assert.ok(start > 0);
    const bodyStart = b056.indexOf("AS $function$", start) + "AS $function$".length;
    const expected = b056.slice(bodyStart, b056.indexOf("$function$;", bodyStart));
    const { rows: [p] } = await client.query<{ prosrc: string; secdef: boolean; config: string[] | null; lang: string; anon: boolean; auth: boolean; svc: boolean; bound: boolean }>(
      `SELECT p.prosrc, p.prosecdef AS secdef, p.proconfig AS config, l.lanname AS lang,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc,
              EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid='public.esign_versions'::regclass AND t.tgfoid=p.oid AND t.tgenabled='O' AND NOT t.tgisinternal) AS bound
         FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.oid='public.esign_version_guard()'::regprocedure`);
    const blocks = p.prosrc.match(/    -- B001-S1 begin[\s\S]*?    -- B001-S1 end\n\n/g) ?? [];
    assert.equal(blocks.length, 1, "exactly one B001-S1 block");
    // B001-S3a (design note r1 §3.2 item 9) marks one edit: the owner-AND-tenant clause applies to legacy versions only.
    // Undo exactly that edit before comparing, so every other line must still be the B-056 body.
    const s3a = (src: string) => src.replace(
      `) OR ((NEW.state->>'v3') IS DISTINCT FROM 'true' AND (NOT EXISTS ( -- B001-S3a: 3.0 composition is esign_version_v3_guard's\n`,
      ") OR NOT EXISTS (\n").replace("        SELECT 1 FROM public.esign_signers WHERE version_id = NEW.id AND party_role = 'tenant'\n      ))) THEN",
      "        SELECT 1 FROM public.esign_signers WHERE version_id = NEW.id AND party_role = 'tenant'\n      ) THEN");
    assert.equal(s3a(p.prosrc.replace(blocks[0], "")), expected, "the rest of the body is the B-056 body verbatim (plus the marked B001-S3a edit)");
    assert.match(p.prosrc, /m\.role = 'admin' AND m\.status = 'active' AND NOT app\.b056_member_paused\(m\.org_id, m\.user_id\)/);
    assert.doesNotMatch(blocks[0], /'active'/, "the block adds no 'active' literal (B-056 inventory counts unchanged)");
    assert.equal(p.lang, "plpgsql");
    assert.equal(p.secdef, true);
    assert.deepEqual(p.config, ["search_path=pg_catalog, public"]);
    assert.deepEqual([p.anon, p.auth, p.svc], [false, false, true]);
    assert.equal(p.bound, true);
    // Exact owner and ACL: owner = owner of esign_versions; EXECUTE for the owner and service_role only,
    // no grant option, no PUBLIC entry (grantee 0).
    const { rows: acl } = await client.query<{ grantee: string; privilege: string; grantable: boolean; owner_matches: boolean }>(
      `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' WHEN a.grantee = p.proowner THEN 'OWNER' ELSE pg_get_userbyid(a.grantee) END AS grantee,
              a.privilege_type AS privilege, a.is_grantable AS grantable,
              p.proowner = (SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.esign_versions'::regclass) AS owner_matches
         FROM pg_proc p, aclexplode(p.proacl) a
        WHERE p.oid = 'public.esign_version_guard()'::regprocedure ORDER BY 1`);
    assert.deepEqual(acl.map(({ grantee, privilege, grantable }) => ({ grantee, privilege, grantable })), [
      { grantee: "OWNER", privilege: "EXECUTE", grantable: false },
      { grantee: "service_role", privilege: "EXECUTE", grantable: false },
    ]);
    assert.ok(acl.every((a) => a.owner_matches), "owner unchanged");
  });
});
