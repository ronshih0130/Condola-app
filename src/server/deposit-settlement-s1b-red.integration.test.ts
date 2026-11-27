import { receiptBackedFixture } from './fixtures/b011-receipts.test';
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { recordDepositTopup } from "./mf3-deposit-topup";
import type { Session } from "./types";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// B-011 S1b red-on-base witnesses: B011-R12 (cumulative top-up cap), B011-R14 (the TS write-result check) and the S1b part of
// QA B-011 #7 (the top-up admission checked session expiry before waiting on the settlement). The same file runs on base
// (S1a merged: the B-011 open/edit/send gateways exist; top-ups go through app.mf3_topup_record) and on head (20261123180000:
// app.b011_record_topup / app.b011_record_refund). It only uses modules present on both. Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… .
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let leaseA: string, leaseB: string, head = false;
const sid: Record<string, string> = {};
const C = BigInt("1000000000000000");
const v3 = async () => true;
const session = (sessionId: string): Session => ({ kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, userId: USERS.admin, sessionId,
  name: "Synthetic", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });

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
const base = (target: string) => [ORG_ID, ORG_ID, "live", sid.admin, randomUUID(), target];
async function sent(target: string, d: string, t: string) {
  const o = await gw("b011_open", [...base(target), d]);
  const l = await gw("b011_edit_draft", [...base(target), o.settlementId, "1", "save_line", null, "x", t, null, null, null]);
  const s = await gw("b011_send", [...base(target), o.settlementId, String(l.revision), d, t, 1]);
  assert.equal(s.status, "saved", JSON.stringify(s));
  return o.settlementId as string;
}
/** A correction of the one-line settlement to total t ("0" removes the line). */
async function correct(target: string, id: string, t: string) {
  const rev = (await db.query("SELECT document_revision r, deposit_held_minor d FROM app.deposit_settlement_records WHERE id=$1", [id])).rows[0];
  const b = await gw("b011_edit_draft", [...base(target), id, String(rev.r), "begin_correction", null, null, null, null, null, null]);
  const line = (await db.query("SELECT id FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=$2 AND removed_at IS NULL", [id, b.draftVersion])).rows[0]?.id;
  let r = b;
  if (line) r = t === "0"
    ? await gw("b011_edit_draft", [...base(target), id, String(b.revision), "remove_line", line, null, null, null, null, null])
    : await gw("b011_edit_draft", [...base(target), id, String(b.revision), "save_line", line, "x", t, null, null, null]);
  else if (t !== "0") r = await gw("b011_edit_draft", [...base(target), id, String(b.revision), "save_line", null, "x", t, null, null, null]);
  const s = await gw("b011_send", [...base(target), id, String(r.revision), String(rev.d), t, t === "0" ? 0 : 1]);
  assert.equal(s.status, "saved", JSON.stringify(s));
}
/** A refund of `amount`: head through the gateway; base has no refund writer, so the table owner records the row directly. */
async function refund(target: string, id: string, amount: string) {
  if (head) { assert.equal((await gw("b011_record_refund", [...base(target), id, amount, "2026-11-20", "bank_transfer"])).status, "recorded"); return; }
  await db.query(`INSERT INTO app.deposit_settlement_payments(org_id,lease_id,settlement_id,direction,amount_minor,currency,method,reported_by,request_id)
    VALUES ($1,$2,$3,'refund',$4,'TWD','bank_transfer',$5,$6)`, [ORG_ID, target, id, amount, USERS.admin, randomUUID()]);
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
  [leaseA, leaseB] = [leases[0].id, leases[1].id];
  head = (await db.query("SELECT to_regproc('app.b011_record_topup') IS NOT NULL h")).rows[0].h;
  sid.admin = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sid.admin, USERS.admin, randomUUID()]);
  await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"deposit_settlement":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='deposit_settlement'`, [ORG_ID]);
});
test.after(async () => { try { if (db) await db.end(); } finally { await clone?.cleanup(); } });

test("R12: after valid corrections the last 應補 can be recorded even though the running total passes the per-entry cap", async () => {
  // design-codex-r3 B011-R12 repro: D=1; v1 T=C, top-up C−1; v2 T=0, refund C; v3 T=C → the tenant still owes C.
  const id = await sent(leaseA, "1", C.toString());
  const topup = (amount: string, day: string) => recordDepositTopup(session(sid.admin), { leaseId: leaseA, settlementId: id, requestId: randomUUID(),
    amountMinor: amount, receivedOn: day }, { v3 });
  assert.equal((await topup((C - BigInt(1)).toString(), "2026-11-20")).ok, true);
  await correct(leaseA, id, "0");
  await refund(leaseA, id, C.toString());
  await correct(leaseA, id, C.toString());
  const last = await topup(C.toString(), "2026-11-21");
  assert.deepEqual(last, { ok: true, paidMinor: (BigInt(2) * C - BigInt(1)).toString(), overMinor: "0", replayed: false },
    "B011S1B-RED-R12: the remaining 應補 could not be recorded after corrections");
});

test("R14: a recorded top-up whose running total is above the per-entry cap is reported as saved, not as a failure", async () => {
  const answer = { status: "recorded", topupId: randomUUID(), replayed: false, paidMinor: (BigInt(2) * C - BigInt(1)).toString(), overMinor: "0",
    owedMinor: (BigInt(2) * C - BigInt(1)).toString(), currency: "TWD", minorUnit: 2 };
  const transaction = (async (_u: string, fn: (c: unknown) => Promise<unknown>) => fn({ query: async (sql: string) =>
    ({ rows: /app\.(mf3_|b011_)/.test(sql) ? [{ result: answer }] : [] }) })) as never;
  const out = await recordDepositTopup(session(sid.admin), { leaseId: leaseB, settlementId: randomUUID(), requestId: randomUUID(),
    amountMinor: C.toString(), receivedOn: "2026-11-20" }, { v3, transaction });
  assert.deepEqual(out, { ok: true, paidMinor: answer.paidMinor, overMinor: "0", replayed: false }, "B011S1B-RED-R14: a recorded top-up was shown as a failure");
});

test("#7 (S1b): a top-up whose session expires while it waits on the settlement is refused after the wait", async () => {
  const id = await sent(leaseB, "0", "100000");
  const short = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '800 milliseconds')", [short, USERS.admin, randomUUID()]);
  const holder = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.deposit_settlement_records WHERE id=$1 FOR UPDATE", [id]);
    const pending = recordDepositTopup(session(short), { leaseId: leaseB, settlementId: id, requestId: randomUUID(), amountMinor: "100", receivedOn: "2026-11-20" }, { v3 });
    // Wait until a backend is blocked on the held row, then past the session's expiry, then release.
    let waited = false;
    for (let i = 0; i < 64; i++) {
      if ((await db.query("SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()")).rows[0].n > 0) waited = true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(waited, "the top-up reached the lock wait");
    await holder.query("COMMIT");
    const out = await pending;
    assert.equal(out.ok, false, "B011S1B-RED-7: a top-up was recorded after its session expired during the wait");
    assert.equal((await db.query("SELECT count(*)::int n FROM app.deposit_settlement_topups WHERE settlement_id=$1", [id])).rows[0].n, 0);
  } finally { await holder.query("ROLLBACK").catch(() => {}); await holder.end(); }
});
