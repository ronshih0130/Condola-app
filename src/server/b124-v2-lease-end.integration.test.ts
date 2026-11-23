// B-124 S1 (MGT-157-AC6; Ron 2026-11-22 Q4/Q5/Q6; PR-055 (a), PR-057 (a)): the v2 local reminder
// producer (b010_schedule_rent) and capture claim (b028_claim_scheduled) stop a lease once its
// move-out date has passed in the organization's calendar, deciding with a fresh date (the later
// of the caller's instant and clock_timestamp()). Disposable clone only; flags ON in the clone
// only; capture is the in-memory callback (no provider, nothing is sent).
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { runLocalRentReminders } from "./local-rent-reminders";
import { captureScheduledReminders } from "./local-reminder-capture";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const STOP = "B-124 dunned after lease end:";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let fx: { invoice: string; lease: string };

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
async function orgToday() {
  return (await db.query<{ d: string }>(`SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text d FROM organizations WHERE id=$1`, [ORG_ID])).rows[0].d;
}
/** The instant of a local wall-clock time on `date` in the organization's time zone. */
async function localInstant(date: string, time = "12:00:00") {
  return new Date((await db.query<{ t: string }>(`SELECT (($1::date + $2::time) AT TIME ZONE timezone)::text t FROM organizations WHERE id=$3`, [date, time, ORG_ID])).rows[0].t);
}
async function setDue(due: string) { await db.query(`UPDATE invoices SET due_date=$2 WHERE id=$1`, [fx.invoice, due]); }
async function setMovedOut(date: string | null) { await db.query(`UPDATE leases SET moved_out_on=$2 WHERE id=$1`, [fx.lease, date]); }
async function schedule(at: Date, client: Client = db) {
  return (await client.query<{ id: string | null }>(`SELECT app.b010_schedule_rent($1,$2,$3)::text AS id`, [ORG_ID, fx.invoice, at.toISOString()])).rows[0].id;
}
async function capturedCount(event: string) {
  return Number((await db.query<{ n: string }>(`SELECT count(*)::text n FROM app.b028_recipient_claims WHERE event_id=$1 AND state='captured'`, [event])).rows[0].n);
}
/** Bounded wait until some backend is blocked by `writerPid`, optionally running `queryLike`. */
async function waitBlockedBy(writerPid: number, queryLike = "%") {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const r = await db.query(`SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid)) AND query LIKE $2`, [writerPid, queryLike]);
    if (r.rowCount) return;
    await new Promise((res) => setTimeout(res, 25));
  }
  assert.fail(`sync timeout: nothing blocked by ${writerPid}`);
}
async function openWriter(moveOut: string) {
  const w = new Client({ connectionString: process.env.DATABASE_URL }); await w.connect();
  await w.query("BEGIN");
  await w.query(`UPDATE leases SET moved_out_on=$2 WHERE id=$1`, [fx.lease, moveOut]);
  const pid = (await w.query<{ pid: number }>(`SELECT pg_backend_pid() pid`)).rows[0].pid;
  return { w, pid };
}

test.before(async () => { clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
test.after(async () => { await db?.end(); await clone?.cleanup(); });
test.beforeEach(async () => {
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"rent_reminders_v2":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='rent_reminders_v2'`, [ORG_ID]);
  fx = (await db.query<{ invoice: string; lease: string }>(`SELECT i.id::text invoice, l.id::text lease FROM invoices i JOIN leases l ON l.id=i.lease_id
     JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN contacts c ON c.id=lp.contact_id
    WHERE i.org_id=$1 AND l.status='active' AND l.terminated_on IS NULL AND l.moved_out_on IS NULL AND c.email IS NOT NULL AND c.archived_at IS NULL
      AND i.status IN ('open','partially_paid') AND i.balance_minor>0
      AND EXISTS (SELECT 1 FROM invoice_lines il WHERE il.invoice_id=i.id AND il.charge_type='rent' AND il.amount_minor>0)
      AND NOT EXISTS (SELECT 1 FROM email_log e WHERE e.target_id=i.id)
    ORDER BY i.due_date, i.id LIMIT 1`, [ORG_ID])).rows[0];
  assert.ok(fx, "seed has an active lease with an open rent invoice and an emailed tenant");
});

test("B-124 V1a: schedule refuses a lease whose move-out date has passed; keeps the move-out day (control)", async () => {
  const d = await orgToday();
  await setDue(addDays(d, -1)); // overdue day 1 on D
  await setMovedOut(d);
  assert.ok(await schedule(await localInstant(d)), "move-out day: still scheduled");
  await setDue(addDays(d, -7)); // day 7 on D, a fresh occurrence
  await setMovedOut(addDays(d, -1));
  assert.equal(await schedule(await localInstant(d)), null, `${STOP} schedule after move-out date`);
});

test("B-124 V1b: schedule waits behind an uncommitted move-out, then refuses", async () => {
  const d = await orgToday();
  await setDue(addDays(d, -1));
  const { w, pid } = await openWriter(addDays(d, -1));
  const s = new Client({ connectionString: process.env.DATABASE_URL }); await s.connect();
  try {
    const pending = schedule(await localInstant(d), s);
    await waitBlockedBy(pid, "%b010_schedule_rent%");
    await w.query("COMMIT");
    assert.equal(await pending, null, `${STOP} schedule after in-flight move-out`);
  } finally { await w.end().catch(() => undefined); await s.end(); }
});

test("B-124 V2/V3: a queued or failed claim is not captured after a committed move-out", async () => {
  const d = await orgToday(), at = await localInstant(d);
  await setDue(addDays(d, -1));
  const event = await schedule(at); assert.ok(event);
  await db.query(`UPDATE app.b028_recipient_claims SET state='failed', failure_code='capture_failed' WHERE id=(SELECT id FROM app.b028_recipient_claims WHERE event_id=$1 ORDER BY id LIMIT 1)`, [event]);
  await setMovedOut(addDays(d, -1));
  const seen: string[] = [];
  const outcome = await captureScheduledReminders(ORG_ID, event!, at, (m) => seen.push(m.to)).then((n) => `captured:${n}`, () => "refused");
  assert.deepEqual([outcome, seen.length, await capturedCount(event!)], ["refused", 0, 0], `${STOP} capture after committed move-out`);
});

test("B-124 V8: capture waits behind an uncommitted move-out, then refuses", async () => {
  const d = await orgToday(), at = await localInstant(d);
  await setDue(addDays(d, -1));
  const event = await schedule(at); assert.ok(event);
  const { w, pid } = await openWriter(addDays(d, -1));
  try {
    const seen: string[] = [];
    const pending = captureScheduledReminders(ORG_ID, event!, at, (m) => seen.push(m.to)).then((n) => `captured:${n}`, () => "refused");
    await waitBlockedBy(pid, "%b028_claim_scheduled%");
    await w.query("COMMIT");
    assert.deepEqual([await pending, seen.length, await capturedCount(event!)], ["refused", 0, 0], `${STOP} capture after in-flight move-out`);
  } finally { await w.end().catch(() => undefined); }
});

test("B-124 V10: a stale instant from before midnight cannot keep a lease eligible (the real clock decides)", async () => {
  const d = await orgToday(), y = addDays(d, -1), atY = await localInstant(y);
  await setDue(addDays(y, -1)); // day 1 on Y
  const event = await schedule(atY); assert.ok(event, "scheduled on Y with no move-out");
  await setMovedOut(y); // Y was the move-out day; the real date is D = Y+1
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try {
    await c.query("BEGIN");
    const claim = await c.query(`SELECT * FROM app.b028_claim_scheduled($1,$2,'{}'::uuid[],$3)`, [ORG_ID, event, atY.toISOString()])
      .then(() => "claimed", (e: { code?: string }) => e.code ?? "error");
    assert.equal(claim, "42501", `${STOP} capture claim with a stale instant`);
  } finally { await c.query("ROLLBACK").catch(() => undefined); await c.end(); }
  await setDue(addDays(y, -7)); // a fresh day-7 occurrence on Y
  assert.equal(await schedule(atY), null, `${STOP} schedule with a stale instant`);
});

test("B-124 T1: one run whose clock crosses org-local midnight schedules on the move-out day and does not capture after it", async () => {
  const future = addDays(await orgToday(), 10); // injected instants govern (later than the real clock)
  // Only the fixture is a discovery candidate, so the clock ticks map to known calls.
  await db.query(`UPDATE invoices SET due_date='2000-01-03' WHERE org_id=$1 AND id<>$2`, [ORG_ID, fx.invoice]);
  await setDue(addDays(future, -1));
  await setMovedOut(future);
  const before = [await localInstant(future, "23:59:59"), await localInstant(future, "23:59:59.2"), await localInstant(future, "23:59:59.4"), await localInstant(future, "23:59:59.6")];
  const after = await localInstant(addDays(future, 1), "00:00:00.1");
  const calls: Date[] = [];
  // validate, discovery, schedule(s), pending ... then every later call is after midnight.
  const clock = () => { const t = calls.length < before.length ? before[calls.length] : after; calls.push(t); return t; };
  const seen: string[] = [];
  const result = await runLocalRentReminders(clock, (m) => seen.push(m.to));
  const event = (await db.query<{ id: string }>(`SELECT id::text FROM app.b010_source_events WHERE invoice_id=$1 AND kind='rent_overdue' AND local_date=$2`, [fx.invoice, future])).rows[0]?.id;
  assert.ok(event, "scheduled on the move-out day");
  assert.equal(await capturedCount(event), 0, `${STOP} captured after midnight`);
  assert.ok(calls.length >= 5, `clock read per decision (${calls.length})`);
  assert.ok(new Set(calls.map((t) => t.getTime())).size >= 2);
  assert.equal(typeof result.captured, "number");
});

test("B-124 B8: rent_due stops by the same rule (Ron Q5)", async () => {
  const d = await orgToday(), at = await localInstant(d);
  await setDue(addDays(d, 3)); // rule offset -3
  await setMovedOut(d);
  assert.ok(await schedule(at), "move-out day: rent_due still scheduled");
  await db.query(`UPDATE reminder_rules SET offsets_days=ARRAY[-3,-2,0]::smallint[] WHERE org_id=$1 AND event_type='rent_due'`, [ORG_ID]);
  await setDue(addDays(d, 2)); // offset -2, a fresh occurrence
  await setMovedOut(addDays(d, -1));
  assert.equal(await schedule(at), null, `${STOP} rent_due after move-out date`);
});

test("B-124 B9: a holdover lease (end date passed, no move-out) keeps its reminder and capture (Ron Q6)", async () => {
  const d = await orgToday(), at = await localInstant(d);
  await setDue(addDays(d, -1));
  await db.query(`UPDATE leases SET end_date=$2 WHERE id=$1`, [fx.lease, addDays(d, -30)]);
  const event = await schedule(at); assert.ok(event);
  const seen: string[] = [];
  assert.ok(await captureScheduledReminders(ORG_ID, event!, at, (m) => seen.push(m.to)) > 0);
  assert.ok(seen.length > 0);
});

test("B-124 V7: the manual reminder path is unchanged for a moved-out lease that is still active", async () => {
  const d = await orgToday();
  await setDue(addDays(d, -1));
  await setMovedOut(addDays(d, -1));
  const sid = randomUUID();
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sid, USERS.manager, randomUUID()]);
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,false)`, [USERS.manager]);
    const id = (await c.query<{ id: string }>(`SELECT app.b010_manual_reminder($1,$1,'live',$2,$3,$4,$5)::text AS id`, [ORG_ID, sid, fx.lease, fx.invoice, randomUUID()])).rows[0].id;
    assert.ok(id, "manager can still remind by hand");
  } finally { await c.end(); }
});

test("MGT-157-AC6 / CAP-M-09: after a lease ends, automatic reminders stop, a manager can still send a manual reminder, and the unpaid invoice stays payable and is never auto-voided", async () => {
  const d = await orgToday(), at = await localInstant(d);
  await setDue(addDays(d, -1));
  await setMovedOut(addDays(d, -1));
  // (1) Automatic reminders stop after the lease ends.
  assert.equal(await schedule(at), null, "MGT-157-AC6 (1): automatic reminder still scheduled after move-out");
  // (3) The unpaid invoice stays payable and is never auto-voided.
  const bill = (await db.query<{ status: string; void_reason: string | null; voided_at: string | null; balance: string }>(
    `SELECT status::text, void_reason, voided_at::text, balance_minor::text AS balance FROM invoices WHERE id=$1`, [fx.invoice])).rows[0];
  assert.ok(["open", "partially_paid"].includes(bill.status), `MGT-157-AC6 (3): invoice status ${bill.status} is not payable`);
  assert.equal(bill.void_reason, null, "MGT-157-AC6 (3): invoice was auto-voided (void_reason)");
  assert.equal(bill.voided_at, null, "MGT-157-AC6 (3): invoice was auto-voided (voided_at)");
  assert.ok(Number(bill.balance) > 0, "MGT-157-AC6 (3): invoice has no remaining balance");
  // A later ordinary status write (the fd83ea8a payment path) still lands.
  await db.query(`UPDATE invoices SET paid_minor = GREATEST(paid_minor, 1), status = CASE WHEN paid_minor + 1 >= total_minor THEN 'paid'::invoice_status ELSE 'partially_paid'::invoice_status END WHERE id=$1 AND status IN ('open','partially_paid')`, [fx.invoice]);
  const afterPay = (await db.query<{ status: string }>(`SELECT status::text FROM invoices WHERE id=$1`, [fx.invoice])).rows[0];
  assert.ok(["partially_paid", "paid"].includes(afterPay.status), `MGT-157-AC6 (3): payment write rejected (${afterPay.status})`);
  // Restore collectible so the manual path still has an unpaid bill to remind about.
  await db.query(`UPDATE invoices SET paid_minor=0, status='open' WHERE id=$1`, [fx.invoice]);
  // (2) A manager can still send a manual reminder for the unpaid invoice.
  const sid = randomUUID();
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sid, USERS.manager, randomUUID()]);
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,false)`, [USERS.manager]);
    const id = (await c.query<{ id: string }>(`SELECT app.b010_manual_reminder($1,$1,'live',$2,$3,$4,$5)::text AS id`, [ORG_ID, sid, fx.lease, fx.invoice, randomUUID()])).rows[0].id;
    assert.ok(id, "MGT-157-AC6 (2): manager manual reminder was refused");
  } finally { await c.end(); }
});

