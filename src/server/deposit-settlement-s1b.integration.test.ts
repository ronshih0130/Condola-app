import { receiptBackedFixture, clearReceiptFixtures } from './fixtures/b011-receipts';
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { refundInAll } from "../lib/r3mo-ui";
import { projectR3mo } from "./b011-r3mo-projection";
import { depositSettlementView, recordPayment } from "./deposit-settlement";
import { depositTopupView, recordDepositTopup } from "./mf3-deposit-topup";
import type { Session } from "./types";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// B-011 S1b (design note r3 §3/§5.6/§10 + r4-s1b, Ron PR-071/PR-076): app.b011_record_refund, app.b011_record_topup and
// app.b011_topup_view through service_role, on a cloned disposable database. MGT-107-AC6, MGT-151-AC1…AC5, OWN-22-AC1,
// TEN-48-AC1; QA B-011 #1 (refund ceiling), #4 (one request ledger), #7 (admission after every wait); B011-R12/R13/R14.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… .
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let lease: string, lease2: string, lease3: string;
const sid: Record<string, string> = {};
type Answer = Record<string, unknown> & { status: string };
const code = (c: string) => (e: unknown) => ((e as { code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code) === c;
const C = BigInt("1000000000000000");
const v3 = async () => true;
const SIGS = {
  open: "app.b011_open(uuid,uuid,text,uuid,uuid,uuid,bigint)",
  edit: "app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)",
  send: "app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,int,bigint)",
  view: "app.b011_view(uuid,uuid,text,uuid,text,uuid)",
  refund: "app.b011_record_refund(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text)",
  topup: "app.b011_record_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text)",
  topupView: "app.b011_topup_view(uuid,uuid,text,uuid,text,uuid)",
};
const TABLES = ["app.deposit_settlement_records", "app.deposit_settlement_lines", "app.deposit_settlement_evidence",
  "app.deposit_settlement_confirmations", "app.deposit_settlement_payments", "app.deposit_settlement_revisions",
  "app.deposit_settlement_versions", "app.b011_requests"];

async function flag(on: boolean) {
  await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('deposit_settlement',$2::boolean) WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID], on]);
  await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',
    CASE WHEN $1::boolean THEN jsonb_build_array($2::text,$3::text) ELSE '[]'::jsonb END) WHERE key='deposit_settlement'`, [on, ORG_ID, ORG2_ID]);
}

type Opts = { org?: string; live?: string; env?: string; pin?: string; envPin?: string; sub?: string | null; client?: Client };
/** One gateway call in its own service_role transaction (as svc), with the org/env pins and the session-user claim. */
async function gw(fn: keyof typeof SIGS, who: string, args: unknown[], o: Opts = {}): Promise<Answer> {
  const org = o.org ?? ORG_ID;
  const prepared = await receiptBackedFixture(db, SIGS[fn].split('(')[0].replace('app.',''), [org,o.live??org,o.env??'live',sid[who],...args],USERS.admin);
  const sub = o.sub === undefined ? (who in USERS ? USERS[who as keyof typeof USERS] : null) : o.sub;
  const run = async (client: Client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true)", [sub ?? ""]);
      await client.query("SET LOCAL ROLE service_role");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [o.pin ?? org, o.envPin ?? o.env ?? "live"]);
      const all = prepared;
      const r = (await client.query(`SELECT ${SIGS[fn].split("(")[0]}(${all.map((_, i) => `$${i + 1}`).join(",")}) r`, all)).rows[0].r;
      await client.query("COMMIT");
      return r as Answer;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  };
  if (o.client) return run(o.client);
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try { return await run(c); } finally { await c.end(); }
}
const open = (who: string, target: string, deposit: string, request = randomUUID(), o: Opts = {}) => gw("open", who, [request, target, deposit], o);
const edit = (who: string, target: string, s: string, rev: string | number, op: string,
  x: { line?: string | null; category?: string | null; amount?: string | null; note?: string | null; charge?: string | null; deposit?: string | null; request?: string } = {}, o: Opts = {}) =>
  gw("edit", who, [x.request ?? randomUUID(), target, s, String(rev), op, x.line ?? null, x.category ?? null, x.amount ?? null, x.note ?? null, x.charge ?? null, x.deposit ?? null], o);
const send = (who: string, target: string, s: string, rev: string | number, d: string, t: string, n: number, request = randomUUID(), o: Opts = {}) =>
  gw("send", who, [request, target, s, String(rev), d, t, n], o);
const view = (who: string, kind: string, target: string, o: Opts = {}) => gw("view", who, [kind, target], o) as Promise<Record<string, unknown> | null>;
const counts = async () => (await db.query(`SELECT
  (SELECT count(*) FROM app.deposit_settlement_records)::int AS records, (SELECT count(*) FROM app.deposit_settlement_lines)::int AS lines,
  (SELECT count(*) FROM app.deposit_settlement_versions)::int AS versions, (SELECT count(*) FROM app.deposit_settlement_revisions)::int AS revisions,
  (SELECT count(*) FROM app.b011_requests)::int AS requests, (SELECT count(*) FROM public.audit_log WHERE event_type LIKE 'deposit_settlement_%')::int AS audit`)).rows[0];
/** Every outbound or money table a settlement must never touch (zero outbound; Ron PR-071 OQ-11: no ledger / owner report). */
const untouched = async () => (await db.query(`SELECT
  (SELECT count(*) FROM public.notifications)::int AS notifications, (SELECT count(*) FROM public.ledger_transactions)::int AS ledger_tx,
  (SELECT count(*) FROM public.ledger_entries)::int AS ledger_entries, (SELECT count(*) FROM public.owner_statements)::int AS statements,
  (SELECT count(*) FROM public.payments)::int AS payments, (SELECT count(*) FROM public.invoices)::int AS invoices,
  (SELECT md5(coalesce(string_agg(row_to_json(t)::text,'|' ORDER BY t.id),'')) FROM public.ledger_entries t) AS ledger_hash`)).rows[0];
/** A sent settlement on `target`: deposit d, lines; returns its id and the revision after send. */
async function sentSettlement(target: string, d: string, lines: string[]) {
  const opened = await open("admin", target, d);
  assert.equal(opened.status, "saved", JSON.stringify(opened));
  const id = opened.settlementId as string;
  let rev = 1;
  for (const amount of lines) {
    const saved = await edit("manager", target, id, rev, "save_line", { category: "清潔費", amount, note: "退租清潔" });
    assert.equal(saved.status, "saved"); rev = Number(saved.revision);
  }
  const total = lines.reduce((a, b) => a + BigInt(b), BigInt(0)).toString();
  // Spec-Change: 1124b #320 「Split by duty」: send needs leases.edit too, so a manager sends (the accountant is refused).
  const out = await send("manager", target, id, rev, d, total, lines.length);
  assert.equal(out.status, "saved", JSON.stringify(out));
  return { id, rev: Number(out.revision), answer: out };
}
/** Superuser state reset for this suite: drop every settlement row (guard bypassed for the cleanup only). */
async function clean() {
  await clearReceiptFixtures(db);
  await db.query("BEGIN");
  try {
    for (const t of [...TABLES, "app.deposit_settlement_topups"]) await db.query(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
    await db.query(`DELETE FROM app.deposit_settlement_topups; DELETE FROM app.deposit_settlement_versions; DELETE FROM app.deposit_settlement_revisions;
      DELETE FROM app.b011_requests; DELETE FROM app.deposit_settlement_payments; DELETE FROM app.deposit_settlement_lines; DELETE FROM app.deposit_settlement_records;`);
    for (const t of [...TABLES, "app.deposit_settlement_topups"]) await db.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}
const session = (who: keyof typeof USERS, kind: Session["kind"], role: Session["role"] = null): Session => ({ kind, role, orgId: ORG_ID, liveOrgId: ORG_ID,
  userId: USERS[who], sessionId: sid[who], name: "Synthetic", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: kind === "tenant" ? lease : null });

async function holdAndCall(lockSql: string, lockParams: unknown[], callFn: (o: Opts) => Promise<Answer>, holdMs: number) {
  const holder = new Client({ connectionString: process.env.DATABASE_URL });
  const caller = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect(); await caller.connect();
  try {
    const pid = (await caller.query("SELECT pg_backend_pid() p")).rows[0].p;
    await holder.query("BEGIN");
    await holder.query(lockSql, lockParams);
    const started = Date.now();
    const pending = callFn({ client: caller }).then(r => ({ ok: true as const, r }), e => ({ ok: false as const, e }));
    // The caller must really be waiting on a lock before the hold is released (C03): poll pg_stat_activity.
    let waited = false;
    while (Date.now() - started < holdMs) {
      const w = (await db.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0]?.wait_event_type;
      if (w === "Lock") waited = true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(waited, "the caller reached the lock wait while the row was held");
    await holder.query("COMMIT");
    return await pending;
  } finally { await holder.end(); await caller.end(); }
}

const refund = (who: string, target: string, s: string, amount: string, o: Opts & { request?: string; on?: string; method?: string } = {}) =>
  gw("refund", who, [o.request ?? randomUUID(), target, s, amount, o.on ?? "2026-11-20", o.method ?? "bank_transfer"], o);
const topup = (who: string, target: string, s: string, amount: string, o: Opts & { request?: string; on?: string; note?: string | null } = {}) =>
  gw("topup", who, [o.request ?? randomUUID(), target, s, amount, o.on ?? "2026-11-20", o.note ?? null], o);
const topupView = (who: string, kind: string, target: string, o: Opts = {}) => gw("topupView", who, [kind, target], o) as Promise<Record<string, unknown> | null>;
const position = async (s: string) => (await db.query("SELECT app.b011_position($1) p", [s])).rows[0].p as Record<string, string>;
/** Correct a sent settlement: begin, set every live line to one amount (or remove all when "0"), send. */
async function correct(target: string, s: string, total: string) {
  const v = (await db.query("SELECT document_revision r, deposit_held_minor d FROM app.deposit_settlement_records WHERE id=$1", [s])).rows[0];
  const begin = await edit("admin", target, s, v.r, "begin_correction");
  assert.equal(begin.status, "saved");
  let rev = Number(begin.revision);
  const lines = (await db.query("SELECT id FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=$2 ORDER BY seq", [s, begin.draftVersion])).rows;
  for (const [i, l] of lines.entries()) {
    const r = i === 0 && total !== "0"
      ? await edit("admin", target, s, rev, "save_line", { line: l.id, category: "清潔費", amount: total, note: "退租清潔" })
      : await edit("admin", target, s, rev, "remove_line", { line: l.id });
    assert.equal(r.status, "saved"); rev = Number(r.revision);
  }
  if (lines.length === 0 && total !== "0") {
    const r = await edit("admin", target, s, rev, "save_line", { category: "清潔費", amount: total, note: "退租清潔" });
    assert.equal(r.status, "saved"); rev = Number(r.revision);
  }
  const out = await send("admin", target, s, rev, v.d, total, total === "0" ? 0 : 1);
  assert.equal(out.status, "saved", JSON.stringify(out));
  return out;
}
const staffSession = (who: keyof typeof USERS, role: Session["role"], extra: Partial<Session> = {}): Session => ({ kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID,
  userId: USERS[who], sessionId: sid[who], name: "Synthetic", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, ...extra });
const portal = (who: keyof typeof USERS, kind: "tenant" | "owner", target: string): Session => ({ ...staffSession(who, null), kind, leaseId: kind === "tenant" ? target : null });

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
  const leaseOf = async (tenant: string) => (await db.query(`SELECT l.id FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id WHERE l.org_id=$1 AND c.user_id=$2 AND l.status='active' ORDER BY l.id LIMIT 1`, [ORG_ID, tenant])).rows[0]?.id as string;
  lease = await leaseOf(USERS.tenant); lease2 = await leaseOf(USERS.tenant2);
  lease3 = (await db.query("SELECT id FROM public.leases WHERE org_id=$1 AND status='active' AND id<>ALL($2::uuid[]) ORDER BY id LIMIT 1", [ORG_ID, [lease, lease2]])).rows[0]?.id;
  assert.ok(lease && lease2 && lease3);
  for (const who of Object.keys(USERS)) {
    sid[who] = randomUUID();
    await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sid[who], USERS[who as keyof typeof USERS], randomUUID()]);
  }
  sid.revoked = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at,revoked_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours',clock_timestamp())", [sid.revoked, USERS.admin, randomUUID()]);
});
test.after(async () => { try { if (db) await db.end(); } finally { await clone?.cleanup(); } });

test("ACL: the S1b gateways are service_role only; the MF-3 entry points are closed; no application privilege on refund/top-up rows", async () => {
  for (const sig of [SIGS.refund, SIGS.topup, SIGS.topupView]) {
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, sig])).rows[0].ok, role === "service_role", `${role} ${sig}`);
    assert.equal((await db.query("SELECT prosecdef FROM pg_proc WHERE oid=$1::regprocedure", [sig])).rows[0].prosecdef, true);
  }
  for (const sig of ["app.b011_money(uuid)", "app.mf3_topup_record(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text)", "app.mf3_topup_view(uuid,uuid,text,uuid,text,uuid)"])
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, sig])).rows[0].ok, false, `${role} ${sig}`);
  for (const t of ["app.deposit_settlement_payments", "app.deposit_settlement_topups"])
    for (const role of ["anon", "authenticated", "service_role"])
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"])
        assert.equal((await db.query("SELECT has_table_privilege($1,$2,$3) ok", [role, t, privilege])).rows[0].ok, false, `${role} ${privilege} ${t}`);
  // The top-up rows are append-only now, for the owner too.
  await db.query("BEGIN");
  try {
    await db.query(`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,document_revision,sent_version,
      draft_version,draft_deposit_minor,minor_unit) VALUES ($1,$2,'move_out','draft',1,'TWD',$3,1,0,1,1,2)`, [ORG_ID, lease3, USERS.admin]);
    // Spec-Change: MGT-236-AC14: the voided entries point at this table, so PostgreSQL refuses a plain TRUNCATE (0A000) before any trigger
    // runs. With the tables that point at it, the guard of this table itself refuses, as before (23514).
    await db.query("SAVEPOINT plain");
    await assert.rejects(db.query("TRUNCATE app.deposit_settlement_topups"), code("0A000"));
    await db.query("ROLLBACK TO SAVEPOINT plain");
    await assert.rejects(db.query("TRUNCATE app.deposit_settlement_topups CASCADE"), code("23514"));
  } finally { await db.query("ROLLBACK"); }
});

test("flag OFF: refund and top-up answer disabled; the top-up view is NULL; nothing written", async () => {
  await clean(); await flag(true);
  const { id } = await sentSettlement(lease, "1000000", ["800000"]);
  await flag(false);
  const before = await counts();
  assert.deepEqual(await refund("admin", lease, id, "1"), { status: "disabled" });
  assert.deepEqual(await topup("admin", lease, id, "1"), { status: "disabled" });
  assert.equal(await topupView("tenant", "tenant", lease), null);
  assert.deepEqual(await recordPayment(staffSession("admin", "admin"), { leaseId: lease, settlementId: id, requestId: randomUUID(), amountMinor: "1", paidOn: "2026-11-20", method: "cash" }),
    { ok: false, reason: "disabled" });
  assert.deepEqual(await counts(), before);
});

// Spec-Change: 1124b #320 「Split by duty」 (Ron 2026-12-02): MGT-107-AC7 as amended — admin and manager open/edit/send;
// admin, manager and accountant record refunds and top-ups. The gateways themselves enforce it, not only the TS layer.
test("1124b #320: an accountant calling app.b011_open, b011_edit_draft and b011_send directly is refused and writes nothing; the same accountant records a refund and a top-up on a manager's settlement", async () => {
  await clean(); await flag(true);
  const outside = await untouched();
  const denied = (e: unknown) => code("42501")(e) && /B017 native authority denied/.test(String((e as Error).message));
  const settlementRows = async () => (await db.query("SELECT count(*)::int n FROM app.deposit_settlement_records WHERE lease_id=$1", [lease])).rows[0].n;
  let before = await counts();
  await assert.rejects(open("accountant", lease, "1000000"), denied, "split by duty: accountant open was not refused");
  assert.deepEqual(await counts(), before, "a refused open writes nothing");
  assert.equal(await settlementRows(), 0);
  const opened = await open("manager", lease, "1000000");
  assert.equal(opened.status, "saved", JSON.stringify(opened));
  const id = opened.settlementId as string;
  before = await counts();
  await assert.rejects(edit("accountant", lease, id, 1, "save_line", { category: "清潔費", amount: "800000", note: "退租清潔" }), denied,
    "split by duty: accountant edit was not refused");
  assert.deepEqual(await counts(), before, "a refused edit writes nothing");
  const saved = await edit("manager", lease, id, 1, "save_line", { category: "清潔費", amount: "800000", note: "退租清潔" });
  assert.equal(saved.status, "saved", JSON.stringify(saved));
  before = await counts();
  await assert.rejects(send("accountant", lease, id, Number(saved.revision), "1000000", "800000", 1), denied, "split by duty: accountant send was not refused");
  assert.deepEqual(await counts(), before, "a refused send writes nothing");
  assert.deepEqual((await db.query("SELECT status,sent_version FROM app.deposit_settlement_records WHERE id=$1", [id])).rows[0], { status: "draft", sent_version: 0 });
  const sent = await send("manager", lease, id, Number(saved.revision), "1000000", "800000", 1);
  assert.equal(sent.status, "saved", JSON.stringify(sent));
  // A correction is an edit too: refused for the accountant.
  before = await counts();
  await assert.rejects(edit("accountant", lease, id, Number(sent.revision), "begin_correction"), denied, "split by duty: accountant correction was not refused");
  assert.deepEqual(await counts(), before, "a refused correction writes nothing");
  // Money stays pay.record: the accountant records the refund on the manager's sent settlement.
  const refunded = await refund("accountant", lease, id, "150000");
  assert.equal(refunded.status, "recorded", JSON.stringify(refunded));
  // The manager corrects to T>D (1,200,000 against 1,000,000 plus the 150,000 refunded): 350,000 is owed.
  const v = (await db.query("SELECT document_revision r FROM app.deposit_settlement_records WHERE id=$1", [id])).rows[0];
  const begin = await edit("manager", lease, id, v.r, "begin_correction");
  assert.equal(begin.status, "saved", JSON.stringify(begin));
  const copied = (await db.query("SELECT id FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=2", [id])).rows[0].id;
  const raised = await edit("manager", lease, id, Number(begin.revision), "save_line", { line: copied, category: "清潔費", amount: "1200000", note: "退租清潔" });
  assert.equal(raised.status, "saved", JSON.stringify(raised));
  const v2 = await send("manager", lease, id, Number(raised.revision), "1000000", "1200000", 1);
  assert.equal(v2.status, "saved", JSON.stringify(v2));
  assert.equal((await position(id)).remainingTopupMinor, "350000");
  // The same accountant records the top-up.
  const topped = await topup("accountant", lease, id, "350000");
  assert.equal(topped.status, "recorded", JSON.stringify(topped));
  assert.deepEqual([(await position(id)).remainingRefundMinor, (await position(id)).remainingTopupMinor], ["0", "0"]);
  assert.deepEqual((await db.query("SELECT reported_by FROM app.deposit_settlement_payments WHERE settlement_id=$1", [id])).rows.map(r => r.reported_by), [USERS.accountant]);
  assert.deepEqual((await db.query("SELECT recorded_by FROM app.deposit_settlement_topups WHERE settlement_id=$1", [id])).rows.map(r => r.recorded_by), [USERS.accountant]);
  const writers = (await db.query(`SELECT DISTINCT actor_user_id FROM public.audit_log WHERE row_id=$1 AND event_type IN
    ('deposit_settlement_opened','deposit_settlement_line_saved','deposit_settlement_sent')`, [id])).rows.map(r => r.actor_user_id);
  assert.ok(writers.length > 0 && !writers.includes(USERS.accountant), "no settlement-terms write is the accountant's");
  assert.deepEqual(await untouched(), outside, "zero outbound (PR-071 OQ-11)");
});

test("W5 (#1, MGT-107-AC6): refunds up to the remaining 應退 are recorded; one minor unit more is over_refund; nothing left is unavailable", async () => {
  await clean(); await flag(true);
  const outside = await untouched();
  const { id } = await sentSettlement(lease, "1000000", ["800000"]);
  const before = await counts();
  const a = await recordPayment(staffSession("accountant", "accountant"), { leaseId: lease, settlementId: id, requestId: randomUUID(), amountMinor: "150000", paidOn: "2026-11-20", method: "bank_transfer" });
  assert.equal(a.ok, true);
  if (a.ok) assert.deepEqual([a.position.remainingRefundMinor, a.position.refundedMinor], ["50000", "150000"]);
  assert.deepEqual(await refund("admin", lease, id, "50001"), { status: "over_refund", remainingRefundMinor: "50000", refundedMinor: "150000", toppedUpMinor: "0" });
  assert.equal((await refund("manager", lease, id, "50000", { method: "cash" })).status, "recorded");
  assert.deepEqual(await refund("admin", lease, id, "1"), { status: "unavailable" });
  assert.deepEqual(await position(id), { versionNo: 1, depositMinor: "1000000", totalMinor: "800000", refundDueMinor: "200000", topupDueMinor: "0",
    refundedMinor: "200000", toppedUpMinor: "0", remainingRefundMinor: "0", remainingTopupMinor: "0" });
  const after = await counts();
  assert.deepEqual([after.revisions - before.revisions, after.audit - before.audit, after.requests - before.requests], [2, 2, 2]);
  const rows = (await db.query("SELECT amount_minor,method,paid_on::text p,version_no,minor_unit,account_last5,payee_account_id,external_ref FROM app.deposit_settlement_payments ORDER BY reported_at")).rows;
  assert.deepEqual(rows.map(r => [r.amount_minor, r.method, r.p, r.version_no, r.minor_unit, r.account_last5, r.payee_account_id, r.external_ref]),
    [["150000", "bank_transfer", "2026-11-20", 1, 2, null, null, null], ["50000", "cash", "2026-11-20", 1, 2, null, null, null]]);
  // Tenant and owner see the refunds (amount and date only) on the shared version.
  const t = await view("tenant", "tenant", lease);
  assert.deepEqual(t!.refunds, [{ amountMinor: "150000", paidOn: "2026-11-20" }, { amountMinor: "50000", paidOn: "2026-11-20" }]);
  assert.deepEqual(((await view("admin", "staff", lease))!.refunds as Record<string, unknown>[]).map(r => r.method), ["bank_transfer", "cash"]);
  // A refund on a settlement that owes the deposit holder (T>D) is unavailable: there is nothing to refund.
  await clean();
  const owing = await sentSettlement(lease, "1000000", ["1200000"]);
  assert.deepEqual(await refund("admin", lease, owing.id, "1"), { status: "unavailable" });
  assert.deepEqual(await untouched(), outside, "no notification, ledger, owner report, payment or invoice row (PR-071 OQ-11, zero outbound)");
});

test("OQ-3 (Ron PR-071): record the difference across corrections; remaining 應退/應補 net of recorded money, never negative; MO-TOPUP follows", async () => {
  await clean(); await flag(true);
  const { id } = await sentSettlement(lease, "1000000", ["1200000"]);
  // v1: 應補 2,000 (minor 200000). MO-TOPUP shows it; the tenant records it through the shipped writer.
  const mo1 = await depositTopupView(portal("tenant", "tenant", lease), lease, { v3 });
  assert.equal(mo1.state, "ready");
  if (mo1.state === "ready") assert.deepEqual([mo1.view.owedMinor, mo1.view.paidMinor, mo1.view.canRecord], ["200000", "0", false]);
  const t1 = await recordDepositTopup(staffSession("admin", "admin"), { leaseId: lease, settlementId: id, requestId: randomUUID(), amountMinor: "200000", receivedOn: "2026-11-20" }, { v3 });
  assert.deepEqual(t1, { ok: true, paidMinor: "200000", overMinor: "0", replayed: false });
  // v2 lowers the deductions below the deposit: the remaining 應退 includes returning the top-up.
  await correct(lease, id, "800000");
  assert.deepEqual([(await position(id)).remainingRefundMinor, (await position(id)).remainingTopupMinor], ["400000", "0"]);
  const mo2 = await depositTopupView(staffSession("manager", "manager"), lease, { v3 });
  assert.equal(mo2.state, "ready", "recorded top-ups stay visible after the correction");
  if (mo2.state === "ready") assert.deepEqual([mo2.view.owedMinor, mo2.view.paidMinor, mo2.view.canRecord], ["0", "200000", false]);
  assert.deepEqual(await topup("admin", lease, id, "1"), { status: "unavailable" }, "no 記錄已收 when nothing is owed (R13)");
  assert.equal((await refund("admin", lease, id, "400000")).status, "recorded");
  assert.deepEqual([(await position(id)).remainingRefundMinor, (await position(id)).remainingTopupMinor], ["0", "0"]);
  // v3 raises the deductions again: the difference is a top-up of 300000 + the 400000 refunded − the 200000 paid.
  await correct(lease, id, "1300000");
  assert.deepEqual([(await position(id)).remainingRefundMinor, (await position(id)).remainingTopupMinor], ["0", "500000"]);
  const mo3 = await topupView("admin", "staff", lease);
  assert.deepEqual([mo3!.owedMinor, mo3!.paidMinor, mo3!.canRecord], ["700000", "200000", true]);
  assert.equal((await topup("accountant", lease, id, "500000")).status, "recorded");
  assert.deepEqual([(await position(id)).remainingRefundMinor, (await position(id)).remainingTopupMinor], ["0", "0"]);
  // Every revision snapshot's position is non-negative and one-sided.
  for (const r of (await db.query("SELECT snapshot->'position' p FROM app.deposit_settlement_revisions WHERE settlement_id=$1 AND snapshot ? 'position'", [id])).rows) {
    assert.ok(BigInt(r.p.remainingRefundMinor) >= BigInt(0) && BigInt(r.p.remainingTopupMinor) >= BigInt(0));
    assert.ok(r.p.remainingRefundMinor === "0" || r.p.remainingTopupMinor === "0");
  }
});

test("MGT-168: the tenant paid 3,000 on top and a correction lowers the deductions to 20,000: 7,000 goes back in all; after 4,000 at most 3,000 more", async () => {
  await clean(); await flag(true);
  const { id } = await sentSettlement(lease, "2400000", ["2700000"]);
  assert.equal((await topup("admin", lease, id, "300000")).status, "recorded");
  await correct(lease, id, "2000000");
  const staff = async () => {
    const read = await depositSettlementView(staffSession("manager", "manager"), lease);
    assert.ok(read.state === "ready"); const { totals } = projectR3mo(read.view);
    return [totals.toppedUpMinor, refundInAll(totals).toString(), totals.refundedMinor, totals.remainingRefundMinor];
  };
  assert.deepEqual(await staff(), ["300000", "700000", "0", "700000"]);
  assert.equal((await refund("admin", lease, id, "400000")).status, "recorded");
  assert.deepEqual(await staff(), ["300000", "700000", "400000", "300000"]);
  assert.deepEqual(await refund("admin", lease, id, "300001"), { status: "over_refund", remainingRefundMinor: "300000", refundedMinor: "400000", toppedUpMinor: "300000" });
  assert.equal((await refund("admin", lease, id, "300000")).status, "recorded");
  assert.deepEqual(await staff(), ["300000", "700000", "700000", "0"]);
});

test("B011-R12 / R14: the r3 repro (D=1, C=10^15) records the last 應補 C; the total 2C−1 is recorded and readable through the TS writer and reader, on replay too", async () => {
  await clean(); await flag(true);
  const { id } = await sentSettlement(lease, "1", [C.toString()]);
  const admin = staffSession("admin", "admin");
  assert.equal((await recordDepositTopup(admin, { leaseId: lease, settlementId: id, requestId: randomUUID(), amountMinor: (C - BigInt(1)).toString(), receivedOn: "2026-11-20" }, { v3 })).ok, true);
  await correct(lease, id, "0");
  const r = await recordPayment(admin, { leaseId: lease, settlementId: id, requestId: randomUUID(), amountMinor: C.toString(), paidOn: "2026-11-20", method: "bank_transfer" });
  assert.equal(r.ok, true, JSON.stringify(r));
  await correct(lease, id, C.toString());
  assert.equal((await position(id)).remainingTopupMinor, C.toString());
  const input = { leaseId: lease, settlementId: id, requestId: randomUUID(), amountMinor: C.toString(), receivedOn: "2026-11-21" };
  const last = await recordDepositTopup(admin, input, { v3 });
  assert.deepEqual(last, { ok: true, paidMinor: (BigInt(2) * C - BigInt(1)).toString(), overMinor: "0", replayed: false });
  assert.deepEqual(await recordDepositTopup(admin, input, { v3 }), { ...last, replayed: true });
  const read = await depositTopupView(portal("tenant", "tenant", lease), lease, { v3 });
  assert.equal(read.state, "ready");
  if (read.state === "ready") assert.equal(read.view.paidMinor, (BigInt(2) * C - BigInt(1)).toString());
  assert.deepEqual(await position(id), { versionNo: 3, depositMinor: "1", totalMinor: C.toString(), refundDueMinor: "0", topupDueMinor: (C - BigInt(1)).toString(),
    refundedMinor: C.toString(), toppedUpMinor: (BigInt(2) * C - BigInt(1)).toString(), remainingRefundMinor: "0", remainingTopupMinor: "0" });
});

test("R12 limits: at most 100 refunds and 100 top-ups per settlement; the 101st is limit and writes nothing", async () => {
  await clean(); await flag(true);
  const refundable = await sentSettlement(lease, "1000000", []);
  for (let i = 0; i < 100; i++) assert.equal((await refund("admin", lease, refundable.id, "1")).status, "recorded");
  const before = await counts();
  assert.deepEqual(await refund("admin", lease, refundable.id, "1"), { status: "limit" });
  const owing = await sentSettlement(lease2, "0", ["1000000"]);
  for (let i = 0; i < 100; i++) assert.equal((await topup("admin", lease2, owing.id, "1")).status, "recorded");
  const mid = await counts();
  assert.deepEqual(await topup("admin", lease2, owing.id, "1"), { status: "limit" });
  assert.deepEqual(await counts(), mid);
  assert.ok(mid.requests > before.requests);
  assert.deepEqual(await recordDepositTopup(staffSession("admin", "admin"), { leaseId: lease2, settlementId: owing.id, requestId: randomUUID(), amountMinor: "1", receivedOn: "2026-11-20" }, { v3 }),
    { ok: false, reason: "failed" }, "the save-failure state (MGT-151-AC5), no new copy");
});

test("denials and invalid input (#7): maintenance, tenant, owner, cross-org, revoked, pins; drafts; bad amounts, dates and methods", async () => {
  await clean(); await flag(true);
  const { id } = await sentSettlement(lease, "1000000", ["800000"]);
  const owing = await sentSettlement(lease2, "0", ["100"]);
  const before = await counts();
  for (const who of ["maintenance", "tenant", "owner", "coastAdmin"]) {
    await assert.rejects(refund(who, lease, id, "1"), code("42501"), who);
    await assert.rejects(topup(who, lease2, owing.id, "1"), code("42501"), who);
  }
  await assert.rejects(topupView("maintenance", "staff", lease2), code("42501"));
  await assert.rejects(topupView("tenant", "tenant", lease2), code("42501"), "another tenant's lease");
  sid.adminSaved = sid.admin; sid.admin = sid.revoked;
  try { await assert.rejects(refund("admin", lease, id, "1"), code("42501")); await assert.rejects(topup("admin", lease2, owing.id, "1"), code("42501")); }
  finally { sid.admin = sid.adminSaved; }
  await assert.rejects(refund("admin", lease, id, "1", { pin: ORG2_ID }), code("42501"));
  await assert.rejects(topup("admin", lease2, owing.id, "1", { sub: USERS.manager }), code("42501"));
  for (const [amount, on, method] of [["0", "2026-11-20", "cash"], ["1000000000000001", "2026-11-20", "cash"], ["1", "1999-12-31", "cash"],
    ["1", "2099-01-01", "cash"], ["1", "2026-11-20", "offset"]] as const)
    assert.deepEqual(await refund("admin", lease, id, amount, { on, method }), { status: "invalid" }, `${amount} ${on} ${method}`);
  for (const [amount, note] of [["0", null], ["1000000000000001", null], ["1", "x".repeat(501)]] as const)
    assert.deepEqual(await topup("admin", lease2, owing.id, amount, { note }), { status: "invalid" });
  assert.deepEqual(await refund("admin", lease2, id, "1"), { status: "invalid" }, "settlement paired with another lease");
  const draft = await open("admin", lease3, "100");
  assert.deepEqual(await refund("admin", lease3, draft.settlementId as string, "1"), { status: "state" });
  assert.deepEqual(await topup("admin", lease3, draft.settlementId as string, "1"), { status: "unavailable" });
  const mid = await counts();
  assert.deepEqual([mid.records, mid.lines, mid.versions, mid.audit, mid.requests], [before.records + 1, before.lines, before.versions, before.audit + 1, before.requests + 1], "only the draft open was written");
  assert.deepEqual(await recordPayment(staffSession("maintenance", "maintenance"), { leaseId: lease, settlementId: id, requestId: randomUUID(), amountMinor: "1", paidOn: "2026-11-20", method: "cash" }),
    { ok: false, reason: "forbidden" });
});

test("idempotency (#4): refund and top-up share one ledger; replays return the first answer; key reuse across directions conflicts", async () => {
  await clean(); await flag(true);
  const refundable = await sentSettlement(lease, "1000000", ["800000"]);
  const owing = await sentSettlement(lease2, "0", ["100000"]);
  const k1 = randomUUID(), k2 = randomUUID();
  const a = await refund("admin", lease, refundable.id, "1000", { request: k1 });
  assert.deepEqual(await refund("admin", lease, refundable.id, "1000", { request: k1 }), { ...a, replayed: true });
  assert.deepEqual(await refund("admin", lease, refundable.id, "1001", { request: k1 }), { status: "conflict" });
  assert.deepEqual(await topup("admin", lease2, owing.id, "1000", { request: k1 }), { status: "conflict" }, "a refund key reused for a top-up");
  const b = await topup("admin", lease2, owing.id, "1000", { request: k2 });
  assert.deepEqual(await topup("admin", lease2, owing.id, "1000", { request: k2 }), { ...b, replayed: true });
  assert.deepEqual(await refund("admin", lease, refundable.id, "1000", { request: k2 }), { status: "conflict" }, "a top-up key reused for a refund");
  // Concurrent reuse across leases serializes on the key: exactly one is recorded.
  const k3 = randomUUID();
  const [x, y] = await Promise.all([refund("admin", lease, refundable.id, "7", { request: k3 }), topup("admin", lease2, owing.id, "7", { request: k3 })]);
  assert.deepEqual([x.status, y.status].sort(), ["conflict", "recorded"]);
});

test("#1 race: two refunds with distinct keys racing for the same remaining 應退 — one is recorded, the other is over_refund", async () => {
  await clean(); await flag(true);
  const { id } = await sentSettlement(lease, "1000000", ["800000"]);
  const [a, b] = await Promise.all([refund("admin", lease, id, "150000"), refund("manager", lease, id, "150000")]);
  assert.deepEqual([a.status, b.status].sort(), ["over_refund", "recorded"]);
  assert.equal((await position(id)).remainingRefundMinor, "50000");
  assert.equal((await db.query("SELECT count(*)::int n FROM app.deposit_settlement_payments WHERE settlement_id=$1", [id])).rows[0].n, 1);
});

test("closing recheck (#7, S1b): a delay after the refund / top-up write that outlives the session rolls back payment, revision, audit and request rows", async () => {
  await clean(); await flag(true);
  const refundable = await sentSettlement(lease, "1000000", ["800000"]);
  const owing = await sentSettlement(lease2, "0", ["100000"]);
  await db.query(`CREATE FUNCTION public.b011_test_slow_s1b() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $f$`);
  await db.query("CREATE TRIGGER b011_test_slow_s1b AFTER INSERT ON app.deposit_settlement_revisions FOR EACH ROW EXECUTE FUNCTION public.b011_test_slow_s1b()");
  try {
    for (const [fn, target, s] of [["refund", lease, refundable.id], ["topup", lease2, owing.id]] as const) {
      const late = randomUUID();
      await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '600 milliseconds')", [late, USERS.admin, randomUUID()]);
      sid[`late_${fn}`] = late;
      const rows = async () => (await db.query(`SELECT (SELECT count(*) FROM app.deposit_settlement_payments)::int p, (SELECT count(*) FROM app.deposit_settlement_topups)::int t`)).rows[0];
      const before = { ...(await counts()), ...(await rows()) };
      await assert.rejects((fn === "refund" ? refund : topup)(`late_${fn}`, target, s, "1", { sub: USERS.admin }), code("42501"), fn);
      assert.deepEqual({ ...(await counts()), ...(await rows()) }, before, fn);
    }
  } finally {
    await db.query("DROP TRIGGER b011_test_slow_s1b ON app.deposit_settlement_revisions");
    await db.query("DROP FUNCTION public.b011_test_slow_s1b()");
  }
});

test("W3 (#7): a session that expires while the refund or top-up waits on the settlement header is refused after the wait", async () => {
  await clean(); await flag(true);
  const refundable = await sentSettlement(lease, "1000000", ["800000"]);
  const owing = await sentSettlement(lease2, "0", ["100000"]);
  for (const [fn, target, s] of [["refund", lease, refundable.id], ["topup", lease2, owing.id]] as const) {
    const short = randomUUID();
    await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '800 milliseconds')", [short, USERS.admin, randomUUID()]);
    sid[`short_${fn}`] = short;
    const before = await counts();
    const out = await holdAndCall("SELECT 1 FROM app.deposit_settlement_records WHERE id=$1 FOR UPDATE", [s],
      o => (fn === "refund" ? refund : topup)(`short_${fn}`, target, s, "1", { ...o, sub: USERS.admin }), 1600);
    assert.equal(out.ok, false, fn);
    if (!out.ok) assert.ok(code("42501")(out.e), String(out.e));
    assert.deepEqual(await counts(), before, fn);
  }
});

test("MO-TOPUP real data (MGT-151-AC1/AC2): the shipped reader shows the gateway-created settlement to staff, tenant and owner", async () => {
  await clean(); await flag(true);
  const { id } = await sentSettlement(lease, "2400000", ["2700000"]);
  for (const s of [staffSession("accountant", "accountant"), portal("tenant", "tenant", lease), portal("owner", "owner", lease)]) {
    const read = await depositTopupView(s, lease, { v3 });
    assert.equal(read.state, "ready", s.kind);
    if (read.state === "ready") assert.deepEqual([read.view.settlementId, read.view.owedMinor, read.view.depositMinor, read.view.deductionMinor, read.view.canRecord],
      [id, "300000", "2400000", "2700000", s.kind === "staff"]);
  }
  // A settlement that refunds (T<D) with nothing recorded has no top-up section.
  assert.deepEqual(await depositTopupView(portal("tenant2", "tenant", lease2), lease2, { v3 }), { state: "none" });
  await sentSettlement(lease2, "2400000", ["100"]);
  assert.deepEqual(await depositTopupView(portal("tenant2", "tenant", lease2), lease2, { v3 }), { state: "none" });
});
