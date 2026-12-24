// B001-S2 item 12 (B-001 triage row 12, PRINCIPLES 10): e-sign rows are
// readable only by the org's admin and manager and by the signer. Accountant,
// maintenance, a cross-org admin and anon read nothing, on every e-sign table.
// The existing matrix in esign-privileges.integration.test.ts covers cases and
// signers; this suite adds versions, signature images, audit events and
// retention extensions, plus a direct anon SELECT on each table.
import { disposableDbUrl } from "../test-disposable-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withClient } from "../db";
import { ORG_ID, ORG2_ID, USERS } from "../ids";
import { insertTestAuthSession } from "../test-auth-session";
import { EsignRepo, type TransactionRunner } from "./repo";
import { joinSigners } from "./signing-party-fixture";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";

const TABLES = [
  "esign_cases",
  "esign_versions",
  "esign_signers",
  "esign_signature_images",
  "esign_audit_events",
  "esign_retention_extensions",
] as const;
type Table = (typeof TABLES)[number];
type Counts = Record<Table, number>;

test("B001-S2 item 12: e-sign rows readable only by admin, manager and signer", async () => {
  await withClient(async (client) => {
    const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
    const caseId = randomUUID(), version = randomUUID();
    let sequence = 0;
    await client.query("BEGIN");
    try {
      const sessionId = await insertTestAuthSession(client, USERS.admin);
      await client.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true}'::jsonb WHERE id=$1`, [ORG_ID]);
      await client.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'Item 12','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
      await client.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'Item 12')`, [unit, ORG_ID, property]);
      await client.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES ($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0)`, [lease, ORG_ID, property, unit]);
      await joinSigners(client, lease, { owner: [USERS.owner], tenant: [USERS.tenant] });

      const run: TransactionRunner = async (actor, fn) => {
        await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','service_role',true)`, [actor]);
        await client.query("SET LOCAL ROLE service_role");
        try { return await fn(client); } finally { await client.query("RESET ROLE"); }
      };
      const repo = new EsignRepo({ check: async () => true }, run);
      await repo.createCase({ userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff", role: "admin" } as const, {
        caseId, leaseId: lease, versionId: version, body: "Item 12 contract",
        pdfBytes: new TextEncoder().encode("%PDF item 12"),
        signers: [
          { id: USERS.owner, role: "owner", email: "owner@example.com" },
          { id: USERS.tenant, role: "tenant", email: "tenant@example.com" },
        ],
      });
      // Superuser fixtures: one signature image and one retention extension, so
      // every table holds a row that a denied role could otherwise see.
      // Move the owner signer to the image prerequisites (completed Email
      // step, consent, review) the same way the signing flow leaves it.
      await client.query(
        `UPDATE public.esign_signers
            SET email_step_state='completed',
                state=state || jsonb_build_object('status','pending_signature',
                  'consent',jsonb_build_object('kind','explicit'),'reviewedAt','2026-01-01T00:00:00Z')
          WHERE version_id=$1::uuid AND id=$2::uuid`,
        [version, USERS.owner],
      );
      const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 12]);
      await client.query(
        `INSERT INTO public.esign_signature_images(
           version_id,signer_id,image_bytes,image_digest,document_digest,
           signed_at,ip_address,device_id,user_agent
         ) SELECT $1::uuid,$2::uuid,$3::bytea,encode(sha256($3::bytea),'hex'),v.content_digest,
                  '2026-01-02T00:00:00Z'::timestamptz,'127.0.0.1'::inet,'item12','item12'
             FROM public.esign_versions v WHERE v.id=$1::uuid`,
        [version, USERS.owner, image],
      );
      await client.query(
        `INSERT INTO public.esign_retention_extensions(org_id,case_id,retention_until,lease_end_date)
         VALUES ($1::uuid,$2::uuid,'2045-01-31T00:00:00Z'::timestamptz,'2030-01-31'::date)`,
        [ORG_ID, caseId],
      );

      async function counts(): Promise<Counts> {
        const row = (await client.query<Counts>(
          `SELECT
             (SELECT count(*)::int FROM public.esign_cases WHERE id=$1) AS esign_cases,
             (SELECT count(*)::int FROM public.esign_versions WHERE case_id=$1) AS esign_versions,
             (SELECT count(*)::int FROM public.esign_signers WHERE version_id=$2) AS esign_signers,
             (SELECT count(*)::int FROM public.esign_signature_images WHERE version_id=$2) AS esign_signature_images,
             (SELECT count(*)::int FROM public.esign_audit_events WHERE case_id=$1) AS esign_audit_events,
             (SELECT count(*)::int FROM public.esign_retention_extensions WHERE case_id=$1) AS esign_retention_extensions`,
          [caseId, version],
        )).rows[0];
        return row;
      }
      const all = await counts();
      for (const table of TABLES) assert.ok(all[table] >= 1, `fixture row missing in ${table}`);
      assert.equal(all.esign_signers, 2);

      async function as<T>(role: "authenticated" | "anon", actor: string, pin: string, env: string, fn: () => Promise<T>): Promise<T> {
        const savepoint = `item12_${++sequence}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role',$2,true), set_config('app.active_org_id',$3,true), set_config('app.env',$4,true)`, [actor, role, pin, env]);
          await client.query(`SET LOCAL ROLE ${role}`);
          return await fn();
        } finally {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        }
      }

      const none: Counts = { esign_cases: 0, esign_versions: 0, esign_signers: 0, esign_signature_images: 0, esign_audit_events: 0, esign_retention_extensions: 0 };
      // A signer reads the case, its version, their own signer row and the
      // retention horizon; images and audit events stay management-only.
      const signer: Counts = { ...none, esign_cases: 1, esign_versions: all.esign_versions, esign_signers: 1, esign_retention_extensions: all.esign_retention_extensions };
      const matrix: { label: string; actor: string; pin: string; env: string; expect: Counts }[] = [
        { label: "admin", actor: USERS.admin, pin: ORG_ID, env: "live", expect: all },
        { label: "manager", actor: USERS.manager, pin: ORG_ID, env: "live", expect: all },
        { label: "signer owner", actor: USERS.owner, pin: ORG_ID, env: "live", expect: signer },
        { label: "signer tenant", actor: USERS.tenant, pin: "", env: "", expect: signer },
        { label: "accountant", actor: USERS.accountant, pin: ORG_ID, env: "live", expect: none },
        { label: "maintenance", actor: USERS.maintenance, pin: ORG_ID, env: "live", expect: none },
        { label: "cross-org admin", actor: USERS.coastAdmin, pin: ORG2_ID, env: "live", expect: none },
        { label: "cross-org admin pinned to this org", actor: USERS.coastAdmin, pin: ORG_ID, env: "live", expect: none },
        { label: "non-signer owner", actor: USERS.owner2, pin: ORG_ID, env: "live", expect: none },
      ];
      for (const item of matrix) {
        const seen = await as("authenticated", item.actor, item.pin, item.env, counts);
        assert.deepEqual(seen, item.expect, `item 12: ${item.label}`);
      }
      // The signer row a signer sees is their own.
      for (const actor of [USERS.owner, USERS.tenant]) {
        const ids = await as("authenticated", actor, actor === USERS.tenant ? "" : ORG_ID, actor === USERS.tenant ? "" : "live", async () =>
          (await client.query<{ id: string }>(`SELECT id::text FROM public.esign_signers WHERE version_id=$1`, [version])).rows.map((r) => r.id));
        assert.deepEqual(ids, [actor]);
      }

      // anon holds no table privilege, and a direct read is refused outright.
      const grants = await client.query<{ table: string; granted: boolean }>(
        `SELECT t AS table, bool_or(has_table_privilege('anon', 'public.' || t, p)) AS granted
           FROM unnest($1::text[]) t CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p
          GROUP BY t ORDER BY t`,
        [[...TABLES]],
      );
      assert.deepEqual(grants.rows.filter((r) => r.granted).map((r) => r.table), []);
      for (const table of TABLES) {
        await assert.rejects(as("anon", "", ORG_ID, "live", () => client.query(`SELECT 1 FROM public.${table} LIMIT 1`)), /permission denied/i, `anon read of ${table}`);
      }
    } finally {
      await client.query("ROLLBACK");
    }
  });
});
