// PR 4A — B-038 truthful terminal outcome and restricted SLA claim.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID } from "./ids";
import { svc, svcOn } from "./db";
import { resetAndSeed } from "./seed";
import { REPAIR_TARGET_TIMEOUT_MS } from "./line/repair-push";
import { loadRepairPushes, ticketStatusPolicy } from "./line/test-first-release-events";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
// Spec-Change: PLT-55 — `ticket_status` left the first-release list; the sender is tested with a list that still has it.
const { runLineRepairPushes } = loadRepairPushes(), { bindFirstReleaseLinePolicy } = ticketStatusPolicy;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
const originalFetch = globalThis.fetch;
let fetchCalls = 0;
const env = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true" };

test.before(async () => {
  globalThis.fetch = (async () => { fetchCalls++; throw new Error("network disabled in B-038 tests"); }) as typeof fetch;
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  for (const key of ["line_platform", "line_push", "notification_delivery_v2", "line_repair_push"]) {
    await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID,key]);
    await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key,ORG_ID]);
  }
  const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  await svc(null,c => c.query("SELECT app.b033_channel_verify($1)",[channel]));
});
test.after(async () => {
  globalThis.fetch = originalFetch;
  try { await db?.end(); } finally { await clone?.cleanup(); }
  assert.equal(fetchCalls, 0);
});

async function enqueueFixture(age: number, attempts: number): Promise<string> {
  const ticket = (await db.query("SELECT id,reported_by_contact_id,lease_id FROM maintenance_tickets WHERE org_id=$1 AND ticket_number=1001",[ORG_ID])).rows[0];
  const id = randomUUID();
  await db.query(`INSERT INTO notifications(id,org_id,event_type,template_key,recipient_contact_id,lease_id,locale,payload,related_table,related_id,dedupe_key)
    VALUES($1,$2,'b038_repair','line_repair.ticket_status',$3,$4,'en','{"kind":"ticket_status"}','maintenance_tickets',$5,$6)`,
  [id,ORG_ID,ticket.reported_by_contact_id,ticket.lease_id,ticket.id,id]);
  await db.query(`INSERT INTO app.b038_repair_pushes(notification_id,org_id,source_kind,source_id,ticket_id,persona,recipient_contact_id,created_at,attempts)
    VALUES($1,$2,'ticket_status',$3,$4,'tenant',$5,now()-make_interval(mins=>$6),$7)`,
  [id,ORG_ID,randomUUID(),ticket.id,ticket.reported_by_contact_id,age,attempts]);
  return id;
}
async function outcome(id: string) {
  return (await db.query(`SELECT state,outcome,reason,completed_at IS NOT NULL completed,
      claim_token_hash IS NULL AND claim_expires_at IS NULL released
    FROM app.b038_repair_pushes WHERE notification_id=$1`,[id])).rows[0];
}
async function assertNoFallback(id: string) {
  for (const [table,column] of [["app.b033_push_reservations","notification_id"],["app.b033_push_fallbacks","notification_id"],["app.b028_delivery_attempts","source_id"],["public.deliveries","notification_id"]]) {
    assert.equal(Number((await db.query(`SELECT count(*) n FROM ${table} WHERE ${column}=$1`,[id])).rows[0].n),0);
  }
}
const terminal = { state:"done", outcome:"skipped_no_recipient", reason:"skipped_no_recipient", completed:true, released:true };

test("B038_NO_RECIPIENT_TRUE_OUTCOME", async () => {
  const id = await enqueueFixture(0,0);
  const claim = await svc(null,async c => {
    await bindFirstReleaseLinePolicy(c);
    return (await c.query("SELECT * FROM app.b038_repair_claim($1,1,120)",[ORG_ID])).rows[0];
  });
  assert.equal(claim.notification_id,id);
  const complete = (org: string, token: string, reason: string | null) =>
    svcOn(db,null,c => c.query("SELECT app.b038_repair_complete($1,$2,$3,'skipped_no_recipient',$4)",[org,id,token,reason]));
  await assert.rejects(complete(ORG_ID,claim.token,null),{cause:{code:"22023"}});
  await assert.rejects(complete(ORG_ID,claim.token,"line_guard"),{cause:{code:"22023"}});
  await assert.rejects(complete(ORG2_ID,claim.token,"skipped_no_recipient"),{cause:{code:"42501"}});
  await assert.rejects(complete(ORG_ID,"0".repeat(64),"skipped_no_recipient"),{cause:{code:"42501"}});
  await complete(ORG_ID,claim.token,"skipped_no_recipient");
  assert.deepEqual(await outcome(id),terminal);
  await assert.rejects(complete(ORG_ID,claim.token,"skipped_no_recipient"),{cause:{code:"42501"}});
  await assertNoFallback(id);
});

test("B038_AGED_NO_RECIPIENT_NO_EMAIL", async () => {
  const ids = [await enqueueFixture(6,0),await enqueueFixture(0,8)];
  let pushes = 0;
  const run = () => runLineRepairPushes(ORG_ID,{env,skipWithoutRecipient:true,resolveTarget:async()=>null,
    transport:{push:async()=>{pushes++; throw new Error("unexpected push");}}});
  const results = await Promise.all([run(),run()]);
  for (const id of ids) {
    assert.deepEqual(results.flatMap(r => r.results).filter(r => r.notificationId === id),
      [{ notificationId: id, status: "skipped_no_recipient" }]);
  }
  const replay = await run();
  assert.equal(replay.results.filter(r => ids.includes(r.notificationId)).length, 0);
  assert.equal(pushes,0);
  for (const id of ids) {
    assert.deepEqual(await outcome(id),terminal);
    await assertNoFallback(id);
  }
});

for (const failure of ["throws", "times out"] as const) {
  test(`B038_RESOLVER_${failure}_RETRIES`, async () => {
    const id = await enqueueFixture(0,0);
    let resolutions = 0, pushes = 0;
    const run = () => runLineRepairPushes(ORG_ID,{env,skipWithoutRecipient:true,
      resolveTarget:async()=>{
        resolutions++;
        if (resolutions > 1) return null;
        if (failure === "throws") throw new Error("resolver unavailable");
        return new Promise<null>(resolve => setTimeout(() => resolve(null), REPAIR_TARGET_TIMEOUT_MS + 100));
      },
      transport:{push:async()=>{pushes++; throw new Error("unexpected push");}}});
    const first = await run();
    assert.equal(first.results.find(r=>r.notificationId===id)?.status,"error");
    assert.deepEqual(await outcome(id),{state:"queued",outcome:null,reason:null,completed:false,released:true});
    await assertNoFallback(id);
    await run();
    assert.equal(resolutions,2);
    assert.equal(pushes,0);
    assert.deepEqual(await outcome(id),terminal);
  });
}

test("B038_RESOLVED_AGED_AND_EXHAUSTED_EMAIL", async () => {
  const ids = [await enqueueFixture(600,0),await enqueueFixture(0,8)];
  let resolutions = 0, pushes = 0;
  const run = () => runLineRepairPushes(ORG_ID,{env,skipWithoutRecipient:true,
    resolveTarget:async()=>{resolutions++; return {to:"fixture",identityPepper:"fixture"};},
    transport:{push:async()=>{pushes++; throw new Error("unexpected push");}}});
  await run();
  await run();
  assert.equal(resolutions,2);
  assert.equal(pushes,0);
  for (const id of ids) {
    assert.deepEqual(await outcome(id),{state:"done",outcome:"fallback",reason:"repair_push_expired",completed:true,released:true});
    assert.equal(Number((await db.query("SELECT count(*) n FROM app.b028_delivery_attempts WHERE source_id=$1 AND channel='email'",[id])).rows[0].n),1);
  }
});

test("B038_AGED_AND_CAPPED_RESOLVER_FAILURE_EXPIRES_ONCE", async () => {
  const ids = [await enqueueFixture(600,0),await enqueueFixture(0,8)];
  let pushes = 0;
  const run = () => runLineRepairPushes(ORG_ID,{env,skipWithoutRecipient:true,
    resolveTarget:async()=>{throw new Error("resolver unavailable");},
    transport:{push:async()=>{pushes++; throw new Error("unexpected push");}}});
  await run();
  await db.query("UPDATE app.b038_repair_pushes SET retry_after=now()-interval '1 second' WHERE notification_id=ANY($1::uuid[])",[ids]);
  await run();
  assert.equal(pushes,0);
  for (const id of ids) {
    assert.deepEqual(await outcome(id),{state:"done",outcome:"fallback",reason:"repair_push_expired",completed:true,released:true});
    assert.equal(Number((await db.query("SELECT count(*) n FROM app.b028_delivery_attempts WHERE source_id=$1 AND channel='email'",[id])).rows[0].n),1);
  }
});

test("B038_CONTEXT_FAILURE_EXPIRES_AGED_AND_BACKS_OFF_FRESH", async () => {
  const aged = await enqueueFixture(600,0), fresh = await enqueueFixture(0,0);
  // The function swap is confined to this file's unique disposable clone.
  assert.equal(process.env.DATABASE_URL, clone.url);
  const original = (await db.query("SELECT pg_get_functiondef('app.b038_repair_context(uuid,uuid,text)'::regprocedure) def")).rows[0].def;
  let pushes = 0;
  const run = (skipWithoutRecipient = true, resolved = false) => runLineRepairPushes(ORG_ID,{env,skipWithoutRecipient,
    resolveTarget:async()=>resolved ? {to:"fixture",identityPepper:"fixture"} : null,
    transport:{push:async()=>{pushes++; throw new Error("unexpected push");}}});
  let legacy: string;
  try {
    await db.query(`CREATE OR REPLACE FUNCTION app.b038_repair_context(p_org uuid,p_notification uuid,p_token text)
      RETURNS TABLE(authority text,channel_id uuid,liff_id text,locale text,kind text,ticket_number int,status_to text,version_no bigint)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
      BEGIN RAISE EXCEPTION 'synthetic context failure' USING ERRCODE='57014'; END $$`);
    await run();
    assert.deepEqual(await outcome(aged),terminal);
    await assertNoFallback(aged);
    assert.deepEqual(await outcome(fresh),{state:"queued",outcome:null,reason:null,completed:false,released:true});
    assert.equal((await db.query("SELECT retry_after>now() backed_off FROM app.b038_repair_pushes WHERE notification_id=$1",[fresh])).rows[0].backed_off,true);
    await assertNoFallback(fresh);
    const resolved = await enqueueFixture(600,0);
    await run(true,true);
    assert.deepEqual(await outcome(resolved),{state:"done",outcome:"fallback",reason:"repair_push_expired",completed:true,released:true});
    assert.equal(Number((await db.query("SELECT count(*) n FROM app.b028_delivery_attempts WHERE source_id=$1 AND channel='email'",[resolved])).rows[0].n),1);
    legacy = await enqueueFixture(0,0);
    await run(false);
    assert.deepEqual(await outcome(legacy),{state:"queued",outcome:null,reason:null,completed:false,released:true});
    assert.equal((await db.query("SELECT retry_after FROM app.b038_repair_pushes WHERE notification_id=$1",[legacy])).rows[0].retry_after,null);
    await assertNoFallback(legacy);
  } finally { await db.query(original); }
  await db.query("UPDATE app.b038_repair_pushes SET retry_after=now()-interval '1 second' WHERE notification_id=$1",[fresh]);
  await run();
  assert.deepEqual(await outcome(fresh),terminal);
  assert.deepEqual(await outcome(legacy),terminal);
  assert.equal(pushes,0);
});

test("B038_UNDEFINED_TARGET_NO_RECIPIENT", async () => {
  const ids = [await enqueueFixture(0,0),await enqueueFixture(600,0)];
  let pushes = 0;
  await runLineRepairPushes(ORG_ID,{env,skipWithoutRecipient:true,resolveTarget:async()=>undefined,
    transport:{push:async()=>{pushes++; throw new Error("unexpected push");}}});
  assert.equal(pushes,0);
  for (const id of ids) {
    assert.deepEqual(await outcome(id),terminal);
    await assertNoFallback(id);
  }
});

test("B038_RESTRICTED_CLAIM_SERVICE_ONLY", async () => {
  const privileges = await db.query(`SELECT
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'app' AND p.oid = 'app.b038_repair_claim_line(uuid,integer,integer,uuid[])'::regprocedure`);
  assert.deepEqual(privileges.rows,[{anon:false,authenticated:false,service:true}]);
  const completePrivileges = await db.query(`SELECT
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'app' AND p.oid = 'app.b038_repair_complete(uuid,uuid,text,text,text)'::regprocedure`);
  assert.deepEqual(completePrivileges.rows,[{service:true}]);
  const id = await enqueueFixture(0,0);
  const rows = await svc(null,async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true)",[ORG2_ID]);
    await bindFirstReleaseLinePolicy(c);
    return (await c.query("SELECT * FROM app.b038_repair_claim_line($1,1,120)",[ORG_ID])).rows;
  });
  assert.equal(rows.length,0);
  assert.deepEqual(await outcome(id),{state:"queued",outcome:null,reason:null,completed:false,released:true});
  const claim = await svc(null,async c => {
    await bindFirstReleaseLinePolicy(c);
    return (await c.query("SELECT * FROM app.b038_repair_claim_line($1,1,120)",[ORG_ID])).rows[0];
  });
  assert.equal(claim.notification_id,id);
  await assert.rejects(svcOn(db,null,c => c.query("SELECT app.b038_repair_complete($1,$2,$3,'skipped_no_recipient','skipped_no_recipient')",[ORG2_ID,id,claim.token])),{cause:{code:"42501"}});
  assert.deepEqual(await outcome(id),{state:"claimed",outcome:null,reason:null,completed:false,released:false});
  await svc(null,c => c.query("SELECT app.b038_repair_complete($1,$2,$3,'skipped_no_recipient','skipped_no_recipient')",[ORG_ID,id,claim.token]));
  assert.deepEqual(await outcome(id),terminal);
});

test("F14 B038 restricted claim rejects missing policy and mismatched persisted scope before SLA fallback", async () => {
  const aged = await enqueueFixture(10,0), capped = await enqueueFixture(0,8), valid = await enqueueFixture(6,0);
  const expiredLease = await enqueueFixture(7,1);
  const denied = [aged,capped,expiredLease];
  // Both kinds are tenant-allowlisted individually. The stored repair and notification must agree.
  await db.query(`UPDATE public.notifications SET payload='{"kind":"payment_confirmed"}'
    WHERE org_id=$1 AND id=ANY($2::uuid[])`, [ORG_ID,[aged,capped]]);
  // A stale worker's lease may be reclaimed, but only for the same recipient.
  const other = (await db.query("INSERT INTO public.contacts(org_id,is_tenant,display_name) VALUES($1,true,'Other fixture') RETURNING id",[ORG_ID])).rows[0].id;
  await db.query(`UPDATE app.b038_repair_pushes SET state='claimed',claim_expires_at=now()-interval '1 minute',
    claim_token_hash=repeat('0',64),recipient_contact_id=$3 WHERE org_id=$1 AND notification_id=$2`, [ORG_ID,expiredLease,other]);
  const sql = "SELECT * FROM app.b038_repair_claim_line($1,10,120)";
  assert.deepEqual((await svc(null,c => c.query(sql,[ORG_ID]))).rows, []);
  // Direct call bypasses the bounded suppression sweep, as for an overflow row.
  const claims = await svc(null,async c => {
    await bindFirstReleaseLinePolicy(c);
    return (await c.query(sql,[ORG_ID])).rows;
  });
  assert.deepEqual(claims.map(c => [c.notification_id,c.expired]), [[valid,true]]);
  for (const id of denied) {
    assert.deepEqual(await outcome(id),{state:id === expiredLease ? "claimed" : "queued",outcome:null,reason:null,completed:false,released:id !== expiredLease});
    await assertNoFallback(id);
  }
  await svc(null,c => c.query("SELECT app.b038_repair_complete($1,$2,$3,'skipped_no_recipient','skipped_no_recipient')",[ORG_ID,valid,claims[0].token]));
  const result = await runLineRepairPushes(ORG_ID,{env,skipWithoutRecipient:true,
    resolveTarget:async()=>assert.fail("mismatched repair reached resolution"),
    transport:{push:async()=>assert.fail("mismatched repair reached transport")}});
  for (const id of denied) {
    assert.equal(result.results.find(r => r.notificationId === id)?.status,"suppressed");
    assert.equal((await outcome(id)).reason,"first_release_event_denied");
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_id=$1",[id])).rows[0].n,0);
  }
});
