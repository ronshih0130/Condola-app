import { receiptBackedFixture } from './fixtures/b011-receipts.test';
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// B-011 S1a red-on-base witnesses for QA B-011 blockers #1, #3, #4 and #7 (design note r3 §14 adapter matrix).
// The same file runs on base (df15edad: no gateway, service_role holds INSERT/UPDATE on the settlement tables) and on
// head (20261123160000). Each test shows the defect on base and its refusal on head; it imports nothing new, so it loads
// on both. Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… .
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let lease: string, lease2: string, head = false, sessionId: string;

const refused = (e: unknown) => ["42501", "23514", "23505"].includes((e as { code?: string }).code ?? "");
async function asServiceRole<T>(fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  // Always rolled back: a base-side success must not leave rows for the next witness.
  try { await db.query("SET LOCAL ROLE service_role"); return await fn(); }
  finally { await db.query("ROLLBACK"); }
}
/** Head only: a sent settlement through the real gateways. */
async function gw(fn: string, args: unknown[]) {
  args=await receiptBackedFixture(db,fn,args,USERS.admin);
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [USERS.admin, ORG_ID]);
    await db.query("SET LOCAL ROLE service_role");
    const r = (await db.query(`SELECT app.${fn}(${args.map((_, i) => `$${i + 1}`).join(",")}) r`, args)).rows[0].r;
    await db.query("COMMIT");
    return r as Record<string, unknown>;
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}
async function sentOnHead(target: string) {
  const o = await gw("b011_open", [ORG_ID, ORG_ID, "live", sessionId, randomUUID(), target, "1000"]);
  const l = await gw("b011_edit_draft", [ORG_ID, ORG_ID, "live", sessionId, randomUUID(), target, o.settlementId, "1", "save_line", null, "x", "100", null, null, null]);
  const s = await gw("b011_send", [ORG_ID, ORG_ID, "live", sessionId, randomUUID(), target, o.settlementId, String(l.revision), "1000", "100", 1]);
  assert.equal(s.status, "saved");
  return o.settlementId as string;
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  const leases = (await db.query("SELECT id FROM public.leases WHERE org_id=$1 AND status='active' ORDER BY id LIMIT 2", [ORG_ID])).rows;
  [lease, lease2] = [leases[0].id, leases[1].id];
  head = (await db.query("SELECT to_regproc('app.b011_open') IS NOT NULL h")).rows[0].h;
  sessionId = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sessionId, USERS.admin, randomUUID()]);
  await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"deposit_settlement":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='deposit_settlement'`, [ORG_ID]);
});
test.after(async () => { try { if (db) await db.end(); } finally { await clone?.cleanup(); } });

test("#1: a confirmed settlement whose total is not its lines' sum cannot be written", async () => {
  // Base: service_role may INSERT a confirmed header with any total (no gateway, no recomputation).
  const write = asServiceRole(() => db.query(`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,
    confirmed_total_deduction_minor,confirmed_at,created_by) VALUES ($1,$2,'move_out','confirmed',1000,'TWD',999,now(),$3)`, [ORG_ID, lease, USERS.admin]));
  await assert.rejects(write, refused, "B011S1A-RED-1: an unrecomputed confirmed total was accepted");
});

test("#3: a sent settlement line cannot be edited in place", async () => {
  let line: string;
  if (head) {
    const id = await sentOnHead(lease);
    line = (await db.query("SELECT id FROM app.deposit_settlement_lines WHERE settlement_id=$1", [id])).rows[0].id;
  } else {
    const id = (await db.query(`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,
      confirmed_total_deduction_minor,confirmed_at,created_by) VALUES ($1,$2,'move_out','confirmed',1000,'TWD',100,now(),$3) RETURNING id`, [ORG_ID, lease, USERS.admin])).rows[0].id;
    line = (await db.query(`INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,created_by)
      VALUES ($1,$2,$3,1,'x',100,'TWD','',$4) RETURNING id`, [ORG_ID, lease, id, USERS.admin])).rows[0].id;
  }
  await assert.rejects(asServiceRole(() => db.query("UPDATE app.deposit_settlement_lines SET amount_minor=1 WHERE id=$1", [line])), refused,
    "B011S1A-RED-3: a sent settlement line was edited by service_role");
  await assert.rejects(db.query("UPDATE app.deposit_settlement_lines SET amount_minor=1 WHERE id=$1", [line]), refused,
    "B011S1A-RED-3: a sent settlement line was edited by the table owner");
});

test("#4: one lease cannot hold two live settlements on different bases", async () => {
  if (head) await sentOnHead(lease2);
  else await db.query(`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by)
    VALUES ($1,$2,'move_out','draft',1000,'TWD',$3)`, [ORG_ID, lease2, USERS.admin]);
  await assert.rejects(db.query(`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by)
    VALUES ($1,$2,'mid_term','draft',1000,'TWD',$3)`, [ORG_ID, lease2, USERS.admin]), refused,
    "B011S1A-RED-4: a second live settlement on another basis was accepted");
  // Head: a well-formed second header (one the write guard admits) is refused by the one-live-settlement index itself.
  if (head) await assert.rejects(db.query(`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,
    document_revision,sent_version,draft_version,draft_deposit_minor,minor_unit) VALUES ($1,$2,'move_out','draft',1,'TWD',$3,1,0,1,1,2)`, [ORG_ID, lease2, USERS.admin]),
    (e: unknown) => (e as { code?: string }).code === "23505");
});

test("#7: no settlement write without a live, authorized staff session", async () => {
  // Base: service_role writes a header with no session, no role and no org pin at all.
  const third = (await db.query("SELECT id FROM public.leases WHERE org_id=$1 AND id<>ALL($2::uuid[]) ORDER BY id LIMIT 1", [ORG_ID, [lease, lease2]])).rows[0].id;
  await assert.rejects(asServiceRole(() => db.query(`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by)
    VALUES ($1,$2,'move_out','draft',1000,'TWD',$3)`, [ORG_ID, third, USERS.maintenance])), refused,
    "B011S1A-RED-7: a settlement write without a staff session was accepted");
  if (head) {
    await db.query("UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1", [sessionId]);
    await assert.rejects(gw("b011_open", [ORG_ID, ORG_ID, "live", sessionId, randomUUID(), third, "1"]), refused);
  }
});
