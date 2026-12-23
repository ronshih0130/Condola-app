// B-124 S1: migration 20261121200000 rewrites three v2/LINE functions only from hash-pinned,
// reviewed preimages (PR-057 (a); Codex r4/r5). M1: head is exactly preimage + predicate, with
// the reviewed metadata. M2: drift in the body (alias renames), STRICT, PARALLEL, a new grant or a new owner makes the
// patch abort and change nothing. M3: the patch never double-applies. One transaction, rolled back.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { disposableDbUrl } from "./test-disposable-db";

const MIGRATION = readFileSync(new URL("../../supabase/migrations/20261121200000_b124_lease_end_dunning_stop.sql", import.meta.url), "utf8");
const PATCH = MIGRATION.slice(MIGRATION.indexOf("-- B-124 patch begin"), MIGRATION.indexOf("-- B-124 patch end"));
const T = [
  { sig: "app.b010_schedule_rent(uuid,uuid,timestamp with time zone)",
    pre: "646a70dafa00a728a3cfe4a76e6549b708a079c65a759afdc55cfcb7fd19fa3b", post: "f4eab09e5ed263105e5c3feb7c070bd258a857427010d11f364aa19962fe77f5",
    cond: "(l.moved_out_on IS NULL OR l.moved_out_on >= greatest((p_instant AT TIME ZONE o.timezone)::date, (clock_timestamp() AT TIME ZONE o.timezone)::date))",
    cfg: ["search_path=pg_catalog, public, app"], grants: ["service_role:EXECUTE"] },
  { sig: "app.b028_claim_scheduled(uuid,uuid,uuid[],timestamp with time zone)",
    pre: "2f298e0357fffb509e1462d13dfa507d57a341796ac4e239281c07235c9a61ee", post: "ee7d68bb495ddb4e246d9a1a6f54a15e2aede17bf22c9c9f18e39497d2630450",
    cond: "(l.moved_out_on IS NULL OR l.moved_out_on >= greatest(e.local_date, (clock_timestamp() AT TIME ZONE organization.timezone)::date))",
    cfg: ["search_path=pg_catalog, public, app"], grants: ["service_role:EXECUTE"] },
  { sig: "app.b037_event_reason(uuid,uuid,timestamp with time zone)",
    pre: "5d1b35c5fc8744b9df815359033541cd3268af47a9f383496265b1603af9f827", post: "60252fa36cb114d36a4782b8c5039a87b56d7eff4fdd6670fae44cf3d332ca69",
    cond: "(l.moved_out_on IS NULL OR l.moved_out_on >= greatest(e.local_date, (SELECT (clock_timestamp() AT TIME ZONE z.name)::date FROM pg_catalog.pg_timezone_names z WHERE z.name=v_tz)))",
    cfg: ["search_path=pg_catalog, public, app, pg_temp", "lock_timeout=2s"], grants: [] as string[] },
];

async function hash(c: Client, sig: string) {
  return (await c.query<{ h: string }>(`SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') h FROM pg_proc WHERE oid=$1::regprocedure`, [sig])).rows[0].h;
}
async function hashes(c: Client) { return Promise.all(T.map((t) => hash(c, t.sig))); }
/** Put a target back to its reviewed preimage: the live definition minus the B-124 predicate. */
async function restore(c: Client, t: (typeof T)[number]) {
  const def = (await c.query<{ d: string }>(`SELECT pg_get_functiondef($1::regprocedure) d`, [t.sig])).rows[0].d;
  await c.query(def.replace(` AND ${t.cond}`, ""));
}
async function redefine(c: Client, sig: string, edit: (def: string) => string) {
  const def = (await c.query<{ d: string }>(`SELECT pg_get_functiondef($1::regprocedure) d`, [sig])).rows[0].d;
  const next = edit(def);
  assert.notEqual(next, def, "the drift edit changed the definition");
  await c.query(next);
}
async function patchFails(c: Client, pattern: RegExp) {
  await c.query("SAVEPOINT b124");
  const before = await hashes(c);
  const outcome = await c.query(PATCH).then(() => "applied", (e: Error) => e.message);
  await c.query("ROLLBACK TO SAVEPOINT b124");
  assert.match(outcome, pattern);
  assert.deepEqual(await hashes(c), before, "an aborted patch changes nothing");
}

const FIX_A_FILE = readFileSync(new URL("../../supabase/migrations/20261123100000_b124_s1_fail_closed_defaults.sql", import.meta.url), "utf8");
const FIX_A = FIX_A_FILE.slice(FIX_A_FILE.indexOf("-- B-124 S1 fix-forward begin"), FIX_A_FILE.indexOf("-- B-124 S1 fix-forward end"));
const FIX_A_T = [
  { sig: "app.b010_schedule_rent(uuid,uuid,timestamp with time zone)",
    pre: "f4eab09e5ed263105e5c3feb7c070bd258a857427010d11f364aa19962fe77f5",
    post: "f4eab09e5ed263105e5c3feb7c070bd258a857427010d11f364aa19962fe77f5" },
  { sig: "app.b028_claim_scheduled(uuid,uuid,uuid[],timestamp with time zone)",
    pre: "ee7d68bb495ddb4e246d9a1a6f54a15e2aede17bf22c9c9f18e39497d2630450",
    post: "e41f7da24868ff306667dc680c608718210f9df8f0f7b7d09fca0d8c215622ea",
    oldCond: "greatest(e.local_date, (clock_timestamp() AT TIME ZONE organization.timezone)::date)",
    newCond: "greatest((p_instant AT TIME ZONE organization.timezone)::date, (clock_timestamp() AT TIME ZONE organization.timezone)::date)" },
  { sig: "app.b037_event_reason(uuid,uuid,timestamp with time zone)",
    pre: "60252fa36cb114d36a4782b8c5039a87b56d7eff4fdd6670fae44cf3d332ca69",
    post: "37762cc66269f8381c0ee4a17621afc8f675a3af250d6f8ece408906557f7620",
    oldCond: "greatest(e.local_date, (SELECT (clock_timestamp() AT TIME ZONE z.name)::date FROM pg_catalog.pg_timezone_names z WHERE z.name=v_tz))",
    newCond: "greatest((p_instant AT TIME ZONE v_tz)::date, (SELECT (clock_timestamp() AT TIME ZONE z.name)::date FROM pg_catalog.pg_timezone_names z WHERE z.name=v_tz))" },
];

// G4/B136 changes only the final zero-recipient producer decision. Preserve the
// full historical B124 assertions against the exact reconstructed prior body.
const B136_OLD = "IF v_count=0 THEN DELETE FROM app.b010_source_events WHERE id=v_event; RETURN NULL; END IF;";
const B136_NEW = "IF app.b136_admit_rent(p_org,v_event,p_instant) IS NOT TRUE AND v_count=0 AND app.b136_keep_rent_event(p_org,v_event) IS NOT TRUE THEN DELETE FROM app.b010_source_events WHERE id=v_event; RETURN NULL; END IF;";
function beforeB136(src: string) {
  assert.equal(src.split(B136_NEW).length - 1, 1, "exact B136 source admission guard");
  assert.equal(src.includes(B136_OLD), false, "no obsolete zero-recipient discard");
  const prior = src.replace(B136_NEW, B136_OLD);
  assert.equal(createHash("sha256").update(prior).digest("hex"), T[0].post, "B136 retains the complete B124 producer post-image");
  return prior;
}
// Spec-Change: rent reminder mail (Ron 2026-12-22, migration 20261231235430) adds its own setting to the first check of
// b037_event_reason. As with B136, the historical assertions run against the exact body before it.
const RENT_MAIL_OLD = "IF v_env IS DISTINCT FROM 'live' OR NOT EXISTS(";
const RENT_MAIL_NEW = "IF v_env IS DISTINCT FROM 'live' OR NOT (e.kind IN ('rent_due','rent_overdue') AND app.rent_reminder_mail_on(p_org)) AND NOT EXISTS(";
function beforeRentMail(src: string) {
  assert.equal(src.split(RENT_MAIL_NEW).length - 1, 1, "exact rent reminder mail check");
  return src.replace(RENT_MAIL_NEW, RENT_MAIL_OLD);
}
async function restoreRentMailReason(c: Client) {
  await redefine(c, T[2].sig, beforeRentMail);
}
async function restoreB136Producer(c: Client) {
  const src = (await c.query<{ s:string }>("SELECT prosrc s FROM pg_proc WHERE oid=$1::regprocedure",[T[0].sig])).rows[0].s;
  beforeB136(src);
  await redefine(c,T[0].sig,def=>def.replace(B136_NEW,B136_OLD));
  assert.equal(await hash(c,T[0].sig), T[0].post);
}

test("B-124 M1–M3: hash-pinned preimage rewrite, drift rejection and no double-apply", async () => {
  const c = new Client({ connectionString: disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href });
  await c.connect();
  try {
    await c.query("BEGIN");
    await restoreB136Producer(c);
    await restoreRentMailReason(c);
    // Fix-forward 20261123100000 rewrites b028/b037 off the S1 post-image. Roll those two
    // back (same replace as the Fix A drift test) so this test still pins the original S1 patch.
    for (const t of FIX_A_T) {
      if (!t.newCond || !t.oldCond) continue;
      if (await hash(c, t.sig) !== t.post) continue;
      const def = (await c.query<{ d: string }>(`SELECT pg_get_functiondef($1::regprocedure) d`, [t.sig])).rows[0].d;
      await c.query(def.replace(t.newCond, t.oldCond));
      assert.equal(await hash(c, t.sig), t.pre, `${t.sig} rolled back to the S1 post-image`);
    }
    assert.ok(PATCH.includes("DO $b124$") && PATCH.includes("$b124$;"), "the patch block is delimited in the migration");
    // M1: head = reviewed preimage + predicate, reviewed metadata, no new lock statement.
    for (const t of T) {
      const p = (await c.query(`SELECT prosrc, prosecdef, proisstrict, proleakproof, proparallel, provolatile, proconfig,
          (SELECT coalesce(array_agg(CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END||':'||a.privilege_type ORDER BY 1),'{}')
             FROM aclexplode(coalesce(proacl, acldefault('f', proowner))) a WHERE a.grantee<>proowner) grants
        FROM pg_proc WHERE oid=$1::regprocedure`, [t.sig])).rows[0];
      assert.equal(await hash(c, t.sig), t.post, `${t.sig} post-image`);
      const without = String(p.prosrc).replace(` AND ${t.cond}`, "");
      assert.equal((await c.query<{ h: string }>(`SELECT encode(sha256(convert_to($1,'UTF8')),'hex') h`, [without])).rows[0].h, t.pre, `${t.sig} = preimage + predicate`);
      assert.equal(String(p.prosrc).split(t.cond).length - 1, 1);
      assert.doesNotMatch(without, /moved_out_on/);
      assert.deepEqual([p.prosecdef, p.proisstrict, p.proleakproof, p.proparallel, p.provolatile, p.proconfig, p.grants],
        [true, false, false, "u", "v", t.cfg, t.grants], `${t.sig} metadata`);
      assert.doesNotMatch(t.cond, /\b(LOCK|FOR\s+(SHARE|UPDATE|KEY|NO\s+KEY)|NOWAIT|set_config|pg_advisory)/i);
    }
    // M3: on the patched head the patch refuses (the body no longer hashes to the preimage).
    await patchFails(c, /B-124: reviewed preimage mismatch for app\.b010_schedule_rent/);
    // M2: back to the reviewed preimages, the patch applies and yields the post-images.
    for (const t of T) { await restore(c, t); assert.equal(await hash(c, t.sig), t.pre); }
    await c.query("SAVEPOINT apply");
    await c.query(PATCH);
    assert.deepEqual(await hashes(c), T.map((t) => t.post));
    await c.query("ROLLBACK TO SAVEPOINT apply");
    assert.deepEqual(await hashes(c), T.map((t) => t.pre));
    // M2 drift cases (each on the restored preimages; every attempt aborts and changes nothing).
    const drifts: Array<[string, string, (d: string) => string, RegExp]> = [
      ["schedule alias o -> org_row (Codex r4 repro)", T[0].sig,
        (d) => d.replace(/\bo\./g, "org_row.").replace("organizations o ", "organizations org_row "), /mismatch for app\.b010_schedule_rent.*\(body\)/],
      ["claim alias organization -> org", T[1].sig, (d) => d.replace(/\borganization\b/g, "org"), /mismatch for app\.b028_claim_scheduled.*\(body\)/],
      ["event_reason variable v_tz -> v_zone", T[2].sig, (d) => d.replace(/\bv_tz\b/g, "v_zone"), /mismatch for app\.b037_event_reason.*\(body\)/],
    ];
    for (const [name, sig, edit, pattern] of drifts) {
      await c.query("SAVEPOINT drift");
      await redefine(c, sig, edit);
      await patchFails(c, pattern);
      await c.query("ROLLBACK TO SAVEPOINT drift");
      assert.deepEqual(await hashes(c), T.map((t) => t.pre), `restored after ${name}`);
    }
    // Metadata drift (Codex r5 SHOULD): STRICT, and a new grant, keep the body hash but abort.
    await c.query("SAVEPOINT sp_strict");
    await c.query(`ALTER FUNCTION ${T[0].sig} STRICT`);
    assert.equal(await hash(c, T[0].sig), T[0].pre, "STRICT leaves the body hash unchanged");
    await patchFails(c, /mismatch for app\.b010_schedule_rent.*\(metadata/);
    await c.query("ROLLBACK TO SAVEPOINT sp_strict");
    await c.query("SAVEPOINT sp_grant");
    await c.query(`GRANT EXECUTE ON FUNCTION ${T[2].sig} TO authenticated`);
    await patchFails(c, /mismatch for app\.b037_event_reason.*\(metadata/);
    await c.query("ROLLBACK TO SAVEPOINT sp_grant");
    // Owner drift (Codex code r1 SHOULD): a different owner changes SECURITY DEFINER privileges.
    await c.query("SAVEPOINT sp_owner");
    await c.query(`ALTER FUNCTION ${T[1].sig} OWNER TO service_role`);
    assert.equal(await hash(c, T[1].sig), T[1].pre, "an owner change leaves the body hash unchanged");
    await patchFails(c, /mismatch for app\.b028_claim_scheduled.*\(owner service_role\)/);
    await c.query("ROLLBACK TO SAVEPOINT sp_owner");
    await c.query("SAVEPOINT sp_parallel");
    await c.query(`ALTER FUNCTION ${T[1].sig} PARALLEL SAFE`);
    await patchFails(c, /mismatch for app\.b028_claim_scheduled.*\(metadata/);
    await c.query("ROLLBACK TO SAVEPOINT sp_parallel");
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end();
  }
});

test("B-124 S1 fix-forward: live bodies hash to the caller-date post-image and pin defaults", async () => {
  const c = new Client({ connectionString: disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href });
  await c.connect();
  try {
    for (const t of FIX_A_T) {
      const row = (await c.query<{ h: string; full: string; defs: string }>(
        `SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') h,
                pg_get_function_arguments(oid) full,
                coalesce(pg_get_expr(proargdefaults, 0), '') defs
           FROM pg_proc WHERE oid=$1::regprocedure`, [t.sig])).rows[0];
      const src = (await c.query<{ s: string }>(`SELECT prosrc s FROM pg_proc WHERE oid=$1::regprocedure`, [t.sig])).rows[0].s;
      if (t.sig === T[0].sig) beforeB136(src);
      else if (t.sig === T[2].sig) assert.equal(createHash("sha256").update(beforeRentMail(src)).digest("hex"), t.post, `${t.sig} post-image before rent reminder mail`);
      else assert.equal(row.h, t.post, `${t.sig} post-image`);
      assert.equal(row.defs, "", `${t.sig} must have no argument defaults`);
      assert.doesNotMatch(row.full, /DEFAULT/i, `${t.sig} full args must not carry a default`);
      if (t.newCond) assert.equal(src.includes(t.newCond), true, `${t.sig} missing caller-date cond`);
      if (t.oldCond) assert.equal(src.includes(t.oldCond), false, `${t.sig} still has e.local_date cond`);
    }
  } finally { await c.end(); }
});

test("B-124 S1 fix-forward: a drifted default aborts and changes nothing (red on base)", async () => {
  const c = new Client({ connectionString: disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href });
  await c.connect();
  const sig = "app.b028_claim_scheduled(uuid,uuid,uuid[],timestamp with time zone)";
  try {
    await c.query("BEGIN");
    await restoreB136Producer(c);
    await restoreRentMailReason(c);
    const t = FIX_A_T[1];
    // Put the function back to the S1 post-image (the fix-forward preimage), then add a default only.
    const def = (await c.query<{ d: string }>(`SELECT pg_get_functiondef($1::regprocedure) d`, [sig])).rows[0].d;
    await c.query(def.replace(t.newCond!, t.oldCond!));
    const restored = (await c.query<{ h: string }>(`SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') h FROM pg_proc WHERE oid=$1::regprocedure`, [sig])).rows[0].h;
    assert.equal(restored, t.pre);
    const withDefault = (await c.query<{ d: string }>(`SELECT pg_get_functiondef($1::regprocedure) d`, [sig])).rows[0].d
      .replace("p_instant timestamp with time zone)", "p_instant timestamp with time zone DEFAULT NULL)");
    await c.query(withDefault);
    const before = await Promise.all(FIX_A_T.map(async (x) => (await c.query<{ h: string; full: string }>(
      `SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') h, pg_get_function_arguments(oid) full FROM pg_proc WHERE oid=$1::regprocedure`, [x.sig])).rows[0]));
    assert.match(before[1].full, /DEFAULT/);
    await c.query("SAVEPOINT drift");
    const outcome = await c.query(FIX_A).then(() => "applied", (e: Error) => e.message);
    await c.query("ROLLBACK TO SAVEPOINT drift");
    assert.ok(outcome.includes("reviewed preimage mismatch") && outcome.includes("metadata"), `expected metadata abort, got: ${outcome}`);
    const after = await Promise.all(FIX_A_T.map(async (x) => (await c.query<{ h: string; full: string }>(
      `SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') h, pg_get_function_arguments(oid) full FROM pg_proc WHERE oid=$1::regprocedure`, [x.sig])).rows[0]));
    assert.deepEqual(after, before, "an aborted fix-forward changes nothing");
    await c.query("ROLLBACK");
  } finally { await c.end(); }
});

