// B-124 S1 (MGT-157-AC6; Ron 2026-11-22 Q4; PR-055 (a)): LINE rent pushes stop once the lease's
// move-out date has passed. b037_event_reason (called by b037_claim and b037_prepare after their
// existing lease lock) decides with a fresh date, and dispatchRentPush samples its own instant
// at prepare. Disposable clone; flags ON in the clone only; captured transport; external HTTP is
// forbidden in this file.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, USERS } from "./ids";
import { svc } from "./db";
import { providerUserHash } from "./line/webhook";
import type { PushOutcome, PushRequest } from "./line/transport";
import { claimRentPushes, dispatchRentPush, runLineRentPushes, type LineRecipientResolver } from "./line/rent-pushes";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const STOP = "B-124 dunned after lease end:";
const pepper = "local-b124-pepper", env = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true" };
const FLAGS = ["line_platform", "line_push", "notification_delivery_v2", "line_rent_push", "rent_reminders_v2"];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, channel: string;
let rent: { contact: string; user: string; lease: string; invoice: string };
const subs = new Map<string, string>();
const originalFetch = globalThis.fetch;
let fetchCalls = 0;

const resolver: LineRecipientResolver = async ({ linkId }) => { const to = subs.get(linkId); return to ? { to, identityPepper: pepper } : null; };
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
async function orgToday() {
  return (await db.query<{ d: string }>(`SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text d FROM organizations WHERE id=$1`, [ORG_ID])).rows[0].d;
}
async function localInstant(date: string, time = "12:00:00") {
  return new Date((await db.query<{ t: string }>(`SELECT (($1::date + $2::time) AT TIME ZONE timezone)::text t FROM organizations WHERE id=$3`, [date, time, ORG_ID])).rows[0].t);
}
async function setFlag(key: string, value: unknown) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
}
async function link() {
  const to = `U${randomBytes(16).toString("hex")}`;
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [rent.contact]);
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state)
   VALUES($1,$2,$3,'tenant',true) RETURNING id`, [channel, providerUserHash("provider-demo", to, pepper), rent.user])).rows[0].id;
  const id = (await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,
   identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona) VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1','tenant') RETURNING id`,
  [ORG_ID, rent.contact, channel, identity])).rows[0].id;
  subs.set(id, to);
}
function capture() {
  const calls: PushRequest[] = [];
  return { calls, async push(request: PushRequest): Promise<PushOutcome> { calls.push(structuredClone(request)); return { status: "accepted" }; } };
}
async function schedule(at: Date) {
  const id = await svc(null, async (c) => (await c.query<{ id: string | null }>("SELECT app.b010_schedule_rent($1,$2,$3)::text AS id", [ORG_ID, rent.invoice, at.toISOString()])).rows[0].id);
  assert.ok(id, "B-010 event");
  return id!;
}
async function claimsOf(event: string) {
  return (await db.query<{ claim_id: string; state: string; reason: string | null }>(`SELECT claim_id::text,state,reason FROM app.b037_rent_push_claims WHERE event_id=$1 ORDER BY created_at`, [event])).rows;
}
async function setDue(due: string) { await db.query(`UPDATE invoices SET due_date=$2 WHERE id=$1`, [rent.invoice, due]); }
async function setMovedOut(date: string | null) { await db.query(`UPDATE leases SET moved_out_on=$2 WHERE id=$1`, [rent.lease, date]); }
async function waitBlockedBy(writerPid: number, queryLike: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await db.query(`SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid)) AND query LIKE $2`, [writerPid, queryLike])).rowCount) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`sync timeout: nothing blocked by ${writerPid}`);
}

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  globalThis.fetch = async () => { fetchCalls++; throw new Error("External HTTP forbidden in B-124 tests"); };
});
test.after(async () => { globalThis.fetch = originalFetch; assert.equal(fetchCalls, 0, "no external network call"); await db?.end(); await clone?.cleanup(); });
test.beforeEach(async () => {
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  subs.clear();
  channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel, ORG_ID]);
  rent = (await db.query(`SELECT c.id::text contact,c.user_id::text "user",l.id::text lease,i.id::text invoice FROM invoices i
   JOIN leases l ON l.id=i.lease_id JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN contacts c ON c.id=lp.contact_id
   WHERE i.org_id=$1 AND c.user_id=$2 AND l.status='active' AND i.status IN ('open','partially_paid') AND i.balance_minor>0 ORDER BY i.due_date LIMIT 1`,
  [ORG_ID, USERS.tenant2])).rows[0];
  assert.ok(rent);
  // Only the fixture can be a reminder candidate in this org.
  await db.query(`UPDATE invoices SET due_date='2000-01-03' WHERE org_id=$1 AND id<>$2`, [ORG_ID, rent.invoice]);
  for (const k of FLAGS) await setFlag(k, { enabled: true, allowed_org_ids: [ORG_ID] });
  await link();
});

test("B-124 L-V5: a move-out committed before the LINE claim leaves nothing to push", async () => {
  const d = await orgToday(), at = await localInstant(d);
  await setDue(addDays(d, -1));
  const event = await schedule(at);
  await setMovedOut(addDays(d, -1));
  await claimRentPushes(at, env);
  const transport = capture();
  await runLineRentPushes(at, transport, resolver, env);
  assert.deepEqual([transport.calls.length, (await claimsOf(event)).filter((c) => c.state === "sent").length], [0, 0], `${STOP} LINE claim after move-out`);
});

test("B-124 L-V9a: a committed eligible LINE claim, then a move-out, is suppressed at prepare", async () => {
  const d = await orgToday(), at = await localInstant(d);
  await setDue(addDays(d, -1));
  const event = await schedule(at);
  assert.equal(await claimRentPushes(at, env), 1);
  const [claim] = await claimsOf(event);
  assert.equal(claim.state, "claimed");
  await setMovedOut(addDays(d, -1));
  const transport = capture();
  const result = await dispatchRentPush(ORG_ID, claim.claim_id, at, transport, resolver, env);
  assert.deepEqual([result.outcome, transport.calls.length], ["suppressed", 0], `${STOP} LINE prepare after move-out`);
  assert.deepEqual((await claimsOf(event)).map((c) => [c.state, c.reason]), [["suppressed", "terminated"]]);
});

test("B-124 L-V9b: prepare waits behind an uncommitted move-out, then suppresses", async () => {
  const d = await orgToday(), at = await localInstant(d);
  await setDue(addDays(d, -1));
  const event = await schedule(at);
  assert.equal(await claimRentPushes(at, env), 1);
  const [claim] = await claimsOf(event);
  const w = new Client({ connectionString: process.env.DATABASE_URL }); await w.connect();
  try {
    await w.query("BEGIN");
    await w.query(`UPDATE leases SET moved_out_on=$2 WHERE id=$1`, [rent.lease, addDays(d, -1)]);
    const pid = (await w.query<{ pid: number }>(`SELECT pg_backend_pid() pid`)).rows[0].pid;
    const transport = capture();
    const pending = dispatchRentPush(ORG_ID, claim.claim_id, at, transport, resolver, env);
    await waitBlockedBy(pid, "%b037_prepare%");
    await w.query("COMMIT");
    const result = await pending;
    assert.deepEqual([result.outcome, transport.calls.length], ["suppressed", 0], `${STOP} LINE prepare after in-flight move-out`);
  } finally { await w.end().catch(() => undefined); }
});

test("B-124 L-V10: a stale instant from before midnight cannot keep a LINE push eligible", async () => {
  const y = addDays(await orgToday(), -1), atY = await localInstant(y);
  await setDue(addDays(y, -1));
  const event = await schedule(atY);
  assert.equal(await claimRentPushes(atY, env), 1);
  const [claim] = await claimsOf(event);
  await setMovedOut(y); // Y was the move-out day; the real date is the day after
  const transport = capture();
  const result = await dispatchRentPush(ORG_ID, claim.claim_id, atY, transport, resolver, env);
  assert.deepEqual([result.outcome, transport.calls.length], ["suppressed", 0], `${STOP} LINE prepare with a stale instant`);
});

test("B-124 L-T1: one LINE run whose clock crosses org-local midnight does not push on the day after the move-out", async () => {
  const future = addDays(await orgToday(), 10);
  await setDue(addDays(future, -1));
  await setMovedOut(future);
  const event = await schedule(await localInstant(future, "23:59:58"));
  const before = await localInstant(future, "23:59:59"), after = await localInstant(addDays(future, 1), "00:00:00.1");
  const calls: Date[] = [];
  // runLineRentPushes validate, claimRentPushes validate, b037_pending, b037_claim, b037_open: before midnight; b037_prepare: after.
  const clock = () => { const t = calls.length < 5 ? before : after; calls.push(t); return t; };
  const transport = capture();
  const run = await runLineRentPushes(clock, transport, resolver, env);
  assert.equal(run.claimed, 1, "claimed on the move-out day");
  assert.deepEqual([transport.calls.length, run.results.map((r) => r.outcome)], [0, ["suppressed"]], `${STOP} LINE push after midnight`);
  assert.ok(calls.length >= 6, `clock read per decision (${calls.length})`);
  assert.equal((await claimsOf(event)).length, 1);
});
