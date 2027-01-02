// PLT-42-AC1 (staging test 2026-12-22): the US$1 cap in the database. All ids are made up; nothing is sent anywhere.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svc } from "./db";
import { ORG_ID } from "./ids";
import { aiSpend } from "./line/helper/ai-spend";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, identity: string, channel: string, lease: string;
/** Of the US$1, US$0.10 is for groups of owners only. */
const OTHERS = 900_000_000;
const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
const setup = async (linked: boolean) => {
  await db.query("DELETE FROM app.helper_group_setups");
  await db.query(`INSERT INTO app.helper_group_setups(org_id,lease_id,line_channel_id,line_identity_id,phrase_hash,expires_at,used_at,group_hash)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day',$6,$7)`, [ORG_ID, lease, channel, identity, randomUUID().replaceAll("-", "").repeat(2), linked ? new Date() : null, linked ? "b".repeat(64) : null]);
};
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = "ab".repeat(32); await resetAndSeed(); } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('line_platform',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  // Only while groups of owners are switched on is their US$0.10 kept.
  await db.query("INSERT INTO platform_settings(key,value) VALUES('owner_group','{\"enabled\":true}') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"helper_group_test":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  channel = (await one("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).id;
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  const row = await one("SELECT l.id,c.user_id FROM leases l JOIN lease_parties p ON p.lease_id=l.id JOIN contacts c ON c.id=p.contact_id WHERE l.org_id=$1 AND l.status='active' AND c.user_id IS NOT NULL LIMIT 1", [ORG_ID]);
  lease = row.id; await db.query("UPDATE leases SET esign_status='fully_signed' WHERE id=$1", [lease]);
  identity = (await one("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id", [channel, "c".repeat(64), row.user_id])).id;
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });
test.beforeEach(async () => { await db.query("DELETE FROM app.helper_ai_calls"); await setup(true); });

test("the table is closed to everyone, and only the server may book and settle", async () => {
  assert.equal((await one("SELECT relrowsecurity r FROM pg_class WHERE oid='app.helper_ai_calls'::regclass")).r, true);
  for (const role of ["anon", "authenticated", "service_role"]) {
    for (const right of ["SELECT", "INSERT", "UPDATE", "DELETE"]) assert.equal((await one("SELECT has_table_privilege($1,'app.helper_ai_calls',$2) p", [role, right])).p, false);
    for (const fn of ["app.helper_ai_reserve(text,bigint)", "app.helper_ai_settle(uuid,integer,integer,integer,text)"])
      assert.equal((await one("SELECT has_function_privilege($1,$2,'EXECUTE') p", [role, fn])).p, role === "service_role", `${role} ${fn}`);
  }
  assert.deepEqual((await db.query("SELECT column_name c FROM information_schema.columns WHERE table_schema='app' AND table_name='helper_ai_calls' ORDER BY 1")).rows.map(row => row.c),
    ["cost_nano", "created_at", "id", "input_tokens", "ms", "output_tokens", "purpose", "reserved_nano", "result", "settled_at"], "no words, person or group");
});
test("the booking counts until the real cost is known, once; an unknown cost keeps the full booking", async () => {
  const known = await aiSpend.reserve("group", 1_500_000), unknown = await aiSpend.reserve("group", 1_500_000);
  assert.ok(known && unknown);
  await aiSpend.settle(known, { input: 3000, output: 300 }, 900, "ok"); await aiSpend.settle(known, { input: 0, output: 0 }, 1, "ok");
  await aiSpend.settle(unknown, null, 5000, "timeout");
  const rows = (await db.query("SELECT cost_nano::int cost,reserved_nano::int booked,input_tokens,output_tokens,ms,result FROM app.helper_ai_calls ORDER BY created_at")).rows;
  assert.deepEqual(rows, [{ cost: 450_000, booked: 1_500_000, input_tokens: 3000, output_tokens: 300, ms: 900, result: "ok" },
    { cost: null, booked: 1_500_000, input_tokens: null, output_tokens: null, ms: 5000, result: "timeout" }]);
  assert.ok(await aiSpend.reserve("group", OTHERS - 450_000 - 1_500_000)); assert.equal(await aiSpend.reserve("group", 1), null, "both count: the known cost, and the full booking of the unknown one");
});
test("US$0.90 is the end for everything but the owners' groups, also for calls at the same moment and after a new phrase", async () => {
  await db.query("INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES('group',$1)", [OTHERS - 3_000_000]);
  const booked = await Promise.all(Array.from({ length: 6 }, () => aiSpend.reserve("group", 1_000_000)));
  assert.equal(booked.filter(Boolean).length, 3);
  assert.equal((await one("SELECT sum(reserved_nano)::bigint=900000000 full FROM app.helper_ai_calls")).full, true);
  await setup(true); await svc(null, c => c.query("SELECT app.helper_purge()"));
  assert.equal(await aiSpend.reserve("group", 1), null); assert.equal(await aiSpend.reserve("check", 1), null, "the made-up list has no money of its own");
  for (const [purpose, nano] of [["other", 1], ["group", 0], ["group", -1]] as const) await assert.rejects(aiSpend.reserve(purpose as "group", nano), /errors\.generic/, "refused, and the caller sees no database text");
  assert.equal((await one("SELECT count(*)::int n FROM app.helper_ai_calls")).n, 4, "a refused booking leaves no row");
});
test("the made-up list may use at most US$0.30 of it", async () => {
  await db.query("INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES('check',$1)", [300_000_000 - 1]);
  assert.ok(await aiSpend.reserve("check", 1)); assert.equal(await aiSpend.reserve("check", 1), null); assert.ok(await aiSpend.reserve("group", 1_000_000));
});
test("no running group test, no money: the group needs its link, the made-up list at least a waiting phrase", async () => {
  const both = async () => [Boolean(await aiSpend.reserve("group", 1)), Boolean(await aiSpend.reserve("check", 1))];
  assert.deepEqual(await both(), [true, true]);
  await setup(false); assert.deepEqual(await both(), [false, true]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags-'helper_group_test' WHERE id=$1", [ORG_ID]); assert.deepEqual(await both(), [false, false]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"helper_group_test":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await setup(true); await db.query("UPDATE app.helper_group_setups SET ended_at=now()"); assert.deepEqual(await both(), [false, false]);
  await aiSpend.settle(randomUUID(), { input: 1, output: 1 }, 1, "ok");
});
