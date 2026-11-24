// B-001 slice B001-S3-flags (Codex r4 finding S3-R12; Ron PR-073 (a), PR-075): an organization with feature_flags
// brand_v3 = true must also have brand_v2 = true, NULL-safely, and app.org_brand_v3_effective(org) is true only when
// both org flags are JSON boolean true. Design: condola-hub 20-build/receipts/b001-s3-flags/design-note-r1.md.
// Migration under test: 20261123170000_b001_s3_brand_flags.sql.
// Red-on-base marker: B001S3F-RED (brand_v3 without brand_v2 accepted on base, refused on head).
import { disposableDbUrl } from "./test-disposable-db";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";
import { withClient } from "./db";
import { ORG_ID } from "./ids";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

const MIGRATION = "supabase/migrations/20261123170000_b001_s3_brand_flags.sql";
const CONSTRAINT = "organizations_brand_v3_needs_v2";

/** One rolled-back transaction per test; every write below is synthetic and discarded. */
async function inTx(fn: (client: Client) => Promise<void>) {
  await withClient(async (client) => {
    await client.query("BEGIN");
    try { await fn(client); } finally { await client.query("ROLLBACK"); }
  });
}

/** Runs one statement under a savepoint, so a refused write leaves the outer transaction usable. */
async function attempt(client: Client, sql: string, params: unknown[]) {
  await client.query("SAVEPOINT b001s3f");
  try {
    const result = await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT b001s3f");
    return result;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT b001s3f");
    throw error;
  }
}

const refusedByCheck = (error: unknown) =>
  (error as { code?: string }).code === "23514" && (error as { constraint?: string }).constraint === CONSTRAINT;

/** Org flags with brand keys removed, then the given ones merged in (a value of undefined leaves the key absent). */
function flags(brand: { v2?: unknown; v3?: unknown }) {
  const out: Record<string, unknown> = { line_alerts: true, branded_line_oa: false };
  if (brand.v2 !== undefined) out.brand_v2 = brand.v2;
  if (brand.v3 !== undefined) out.brand_v3 = brand.v3;
  return JSON.stringify(out);
}

const setFlags = (client: Client, org: string, value: string) =>
  attempt(client, "UPDATE public.organizations SET feature_flags=$2::jsonb WHERE id=$1 RETURNING id", [org, value]);

const insertOrg = (client: Client, value: string) =>
  attempt(client, `INSERT INTO public.organizations(name,country_code,default_currency,timezone,feature_flags)
    VALUES('B001-S3-flags synthetic','US','USD','UTC',$1::jsonb) RETURNING id::text`, [value]);

// JSON values for brand_v2 that are NOT boolean true: absent, JSON null, false, a string, a number, an object, an array.
const NOT_TRUE: Array<[string, unknown]> = [
  ["absent", undefined], ["JSON null", null], ["false", false], ['"true" (string)', "true"],
  ["1 (number)", 1], ["{} (object)", {}], ["[true] (array)", [true]],
];

test("B001S3F-RED: an org UPDATE to brand_v3 true with no brand_v2 key is refused by the CHECK (accepted on base)", async () => {
  await inTx(async (client) => {
    await assert.rejects(
      setFlags(client, ORG_ID, flags({ v3: true })),
      refusedByCheck,
      "B001S3F-RED: brand_v3 without brand_v2 accepted",
    );
  });
});

test("CHECK: brand_v3 true with every not-true brand_v2 (absent, JSON null, false, string, number, object, array) is refused on UPDATE and INSERT", async () => {
  await inTx(async (client) => {
    const stored = async () => (await client.query("SELECT feature_flags FROM public.organizations WHERE id=$1", [ORG_ID])).rows[0].feature_flags;
    const orgs = async () => (await client.query("SELECT count(*)::int AS n FROM public.organizations")).rows[0].n as number;
    const before = await stored(), count = await orgs();
    for (const [label, v2] of NOT_TRUE) {
      await assert.rejects(setFlags(client, ORG_ID, flags({ v2, v3: true })), refusedByCheck, `UPDATE, brand_v2 ${label}`);
      await assert.rejects(insertOrg(client, flags({ v2, v3: true })), refusedByCheck, `INSERT, brand_v2 ${label}`);
    }
    // The refused writes change nothing.
    assert.deepEqual(await stored(), before);
    assert.equal(await orgs(), count);
  });
});

test("CHECK: brand_v3 true with brand_v2 true is accepted; brand_v3 not true is accepted whatever brand_v2 is", async () => {
  await inTx(async (client) => {
    assert.equal((await setFlags(client, ORG_ID, flags({ v2: true, v3: true }))).rowCount, 1);
    assert.equal((await insertOrg(client, flags({ v2: true, v3: true }))).rowCount, 1);
    for (const [v3Label, v3] of NOT_TRUE) {
      for (const [v2Label, v2] of [...NOT_TRUE, ["true", true] as [string, unknown]]) {
        assert.equal((await setFlags(client, ORG_ID, flags({ v2, v3 }))).rowCount, 1, `UPDATE v3 ${v3Label}, v2 ${v2Label}`);
      }
      assert.equal((await insertOrg(client, flags({ v3 }))).rowCount, 1, `INSERT v3 ${v3Label}, no v2`);
    }
    // A non-object feature_flags value has no brand keys and passes (the column is jsonb NOT NULL, nothing else).
    assert.equal((await setFlags(client, ORG_ID, "[]")).rowCount, 1);
  });
});

test("CHECK: on a 3.0 org, removing brand_v2 or setting it to null / false is refused; turning brand_v3 off first is accepted", async () => {
  await inTx(async (client) => {
    await setFlags(client, ORG_ID, flags({ v2: true, v3: true }));
    for (const sql of [
      "UPDATE public.organizations SET feature_flags=feature_flags-'brand_v2' WHERE id=$1",
      `UPDATE public.organizations SET feature_flags=feature_flags||'{"brand_v2":null}'::jsonb WHERE id=$1`,
      `UPDATE public.organizations SET feature_flags=feature_flags||'{"brand_v2":false}'::jsonb WHERE id=$1`,
      `UPDATE public.organizations SET feature_flags=jsonb_set(feature_flags,'{brand_v2}','"true"') WHERE id=$1`,
    ]) await assert.rejects(attempt(client, sql, [ORG_ID]), refusedByCheck, sql);
    await attempt(client, `UPDATE public.organizations SET feature_flags=feature_flags||'{"brand_v3":false}'::jsonb WHERE id=$1`, [ORG_ID]);
    await attempt(client, "UPDATE public.organizations SET feature_flags=feature_flags-'brand_v2' WHERE id=$1", [ORG_ID]);
    // An unrelated key change on a 3.0 org is unaffected.
    await setFlags(client, ORG_ID, flags({ v2: true, v3: true }));
    await attempt(client, `UPDATE public.organizations SET feature_flags=feature_flags||'{"record_history":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  });
});

test("CHECK catalog: the constraint is VALID and its definition is the NULL-safe form", async () => {
  await inTx(async (client) => {
    const { rows } = await client.query(
      `SELECT convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid='public.organizations'::regclass AND conname=$1`, [CONSTRAINT]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].convalidated, true);
    assert.equal(rows[0].def,
      "CHECK ((((feature_flags -> 'brand_v3'::text) IS DISTINCT FROM 'true'::jsonb) OR (NOT ((feature_flags -> 'brand_v2'::text) IS DISTINCT FROM 'true'::jsonb))))");
  });
});

test("helper truth table: app.org_brand_v3_effective is true only when both org flags are JSON boolean true", async () => {
  await inTx(async (client) => {
    const effective = async (org: string | null) =>
      (await client.query("SELECT app.org_brand_v3_effective($1::uuid) AS on", [org])).rows[0].on as boolean;
    const values: Array<[string, unknown]> = [...NOT_TRUE, ["true", true]];
    let checked = 0;
    for (const [v2Label, v2] of values) {
      for (const [v3Label, v3] of values) {
        if (v3 === true && v2 !== true) continue; // not storable (the CHECK refuses it; covered above)
        await setFlags(client, ORG_ID, flags({ v2, v3 }));
        assert.equal(await effective(ORG_ID), v2 === true && v3 === true, `v2 ${v2Label}, v3 ${v3Label}`);
        checked += 1;
      }
    }
    assert.equal(checked, values.length * values.length - NOT_TRUE.length);
    await setFlags(client, ORG_ID, "[]");
    assert.equal(await effective(ORG_ID), false, "non-object feature_flags");
    assert.equal(await effective("00000000-0000-4000-8000-00000000b3f0"), false, "missing organization");
    assert.equal(await effective(null), false, "NULL organization id");
  });
});

test("helper catalog: SQL STABLE SECURITY DEFINER, pinned search_path, EXECUTE for service_role only", async () => {
  await inTx(async (client) => {
    const { rows } = await client.query(`
      SELECT l.lanname, p.provolatile, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner,
             has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
             has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role,
             EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid = 'app.org_brand_v3_effective(uuid)'::regprocedure`);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.lanname, "sql");
    assert.equal(row.provolatile, "s");
    assert.equal(row.prosecdef, true);
    assert.deepEqual(row.proconfig, ["search_path=pg_catalog, public"]);
    assert.deepEqual([row.anon, row.authenticated, row.service_role, row.public_execute], [false, false, true, false]);
    // service_role can call it under its own role; authenticated cannot.
    await setFlags(client, ORG_ID, flags({ v2: true, v3: true }));
    await client.query("SET LOCAL ROLE service_role");
    assert.equal((await client.query("SELECT app.org_brand_v3_effective($1::uuid) AS on", [ORG_ID])).rows[0].on, true);
    await client.query("RESET ROLE");
    await client.query("SET LOCAL ROLE authenticated");
    await assert.rejects(attempt(client, "SELECT app.org_brand_v3_effective($1::uuid)", [ORG_ID]), (e: { code?: string }) => e.code === "42501");
    await client.query("RESET ROLE");
  });
});

test("backfill: the migration's backfill-and-check block sets brand_v2 true on every brand_v3 org that lacks it, audits each with the reason, and touches nothing else", async () => {
  const sql = readFileSync(MIGRATION, "utf8");
  const begin = sql.indexOf("-- b001s3f:backfill-and-check:begin"), end = sql.indexOf("-- b001s3f:backfill-and-check:end");
  assert.ok(begin > 0 && end > begin, "markers present");
  const block = sql.slice(sql.indexOf("\n", begin) + 1, end);
  assert.doesNotMatch(block, /\b(BEGIN|COMMIT|ROLLBACK)\s*;/, "the replayed block has no transaction control");

  await inTx(async (client) => {
    // Recreate the pre-migration state: no constraint, rows in every shape, including violators.
    await client.query(`ALTER TABLE public.organizations DROP CONSTRAINT ${CONSTRAINT}`);
    const make = async (value: string) => (await insertOrg(client, value)).rows[0].id as string;
    const violators = new Map<string, string>();
    for (const [label, v2] of NOT_TRUE) violators.set(label, await make(JSON.stringify({ keep: label, brand_v3: true, ...(v2 === undefined ? {} : { brand_v2: v2 }) })));
    const both = await make(JSON.stringify({ keep: "both", brand_v2: true, brand_v3: true }));
    const v2Only = await make(JSON.stringify({ keep: "v2", brand_v2: true }));
    const v3False = await make(JSON.stringify({ keep: "v3false", brand_v3: false }));
    const v3String = await make(JSON.stringify({ keep: "v3string", brand_v3: "true" }));
    const neither = await make(JSON.stringify({ keep: "neither" }));
    const controls = [both, v2Only, v3False, v3String, neither];
    const before = new Map<string, unknown>();
    // Whole rows (every column, updated_at included), not only feature_flags (Codex code r1 SHOULD).
    const wholeRow = async (id: string) => (await client.query("SELECT to_jsonb(o) AS r FROM public.organizations o WHERE o.id=$1", [id])).rows[0].r;
    for (const id of controls) before.set(id, await wholeRow(id));
    const othersBefore = (await client.query(
      "SELECT count(*)::int AS n, md5(string_agg(to_jsonb(o)::text, ',' ORDER BY o.id)) AS h FROM public.organizations o WHERE o.id <> ALL($1::uuid[])",
      [[...violators.values(), ...controls]])).rows[0];

    const auditFrom = Number((await client.query("SELECT coalesce(max(id),0)::text AS id FROM audit_log")).rows[0].id);
    const notices: string[] = [];
    const onNotice = (msg: { message?: string }) => { if (msg.message) notices.push(msg.message); };
    client.on("notice", onNotice);
    try { await client.query(block); } finally { client.off("notice", onNotice); }
    assert.ok(notices.some(m => m.includes(`brand_v2 backfilled on ${NOT_TRUE.length} organization(s)`)), notices.join(" | "));

    for (const [label, id] of violators) {
      const ff = (await client.query("SELECT feature_flags FROM public.organizations WHERE id=$1", [id])).rows[0].feature_flags;
      assert.deepEqual(ff, { keep: label, brand_v3: true, brand_v2: true }, `violator brand_v2 ${label}`);
      assert.equal((await client.query("SELECT app.org_brand_v3_effective($1::uuid) AS on", [id])).rows[0].on, true, label);
    }
    for (const id of controls) assert.deepEqual(await wholeRow(id), before.get(id), "a non-violating row is unchanged, every column");
    const othersAfter = (await client.query(
      "SELECT count(*)::int AS n, md5(string_agg(to_jsonb(o)::text, ',' ORDER BY o.id)) AS h FROM public.organizations o WHERE o.id <> ALL($1::uuid[])",
      [[...violators.values(), ...controls]])).rows[0];
    assert.deepEqual(othersAfter, othersBefore, "pre-existing organizations are unchanged, every column");

    // The generic organizations audit trigger records each backfilled row once, with the migration's reason; nothing else.
    const audits = (await client.query(
      `SELECT row_id, action::text, changed_cols, reason, old_row->'feature_flags' AS old_ff, new_row->'feature_flags' AS new_ff
         FROM audit_log WHERE id > $1 ORDER BY id`, [auditFrom])).rows;
    assert.deepEqual(audits.map(a => a.row_id).sort(), [...violators.values()].sort(), "one audit row per backfilled org, none for the controls");
    for (const a of audits) {
      assert.equal(a.action, "update");
      assert.deepEqual(a.changed_cols, ["feature_flags"]);
      assert.equal(a.reason, "B001-S3-flags: brand_v2 backfill on brand_v3 orgs (Ron PR-073 a)");
      assert.equal(a.new_ff.brand_v2, true);
      assert.notEqual(a.old_ff.brand_v2, true);
    }

    const { rows } = await client.query(
      "SELECT convalidated FROM pg_constraint WHERE conrelid='public.organizations'::regclass AND conname=$1", [CONSTRAINT]);
    assert.deepEqual(rows, [{ convalidated: true }], "the constraint is re-added VALID after the backfill");
    await assert.rejects(setFlags(client, both, JSON.stringify({ brand_v3: true })), refusedByCheck, "and enforced afterwards");
  });
});
