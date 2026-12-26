import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { recordingQuestion } from "./recording-question";
import { buildStoredConsent } from "./consent";
import { recordPayment } from "./domain";
import { PAID_DATE_MARK } from "./paid-date";
import { reportStartSql } from "./payment-report-month";
import { ORG_ID, USERS } from "./ids";
import { moneyMonthStatus } from "./b3-money-month";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { transactionSettings } from "./tx-settings";
import type { Session } from "./types";

// B-078 (MGT-143-AC4, MGT-143-AC4b, CAP-M-49) on a cloned disposable database: the real staff record-payment
// path with an optional method. No pg mock; a prototype spy only observes (or rewrites one flag read to fail).
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let admin: Session;
let maintenance: Session;
const savedBrandV2 = process.env.BRAND_V2;
const savedFetch = globalThis.fetch;
let fetchCalls = 0;

// Pre-extension digest fixture: sha256(stableStringify({leaseId,amount,paidOn,last5,reference})) computed on base
// ef8e7c0e for the fixed USD lease and payload below. A stored command with it must still replay after B-078.
const FIXTURE_LEASE = "b0780000-0000-4000-8000-000000000001";
const FIXTURE_INPUT = { leaseId: FIXTURE_LEASE, amountMajor: 10, paidOn: "2026-11-02", last5: "", reference: "B078 fixture" };
const FIXTURE_DIGEST = "c8a1963f2fcf5cbd00cbbe8e9b7ca3cc12a97f16cb4733432e9a91ca99d10834";

const key = (k: string) => (e: unknown) => (e as { key?: string }).key === k;

// pg query spy: records SQL text while active; may rewrite the B-087/B-078 brand_v3 read to return no row or fail.
const FLAG_READ = /feature_flags -> 'brand_v3' AS v3 FROM public\.organizations/;
type SpyMode = "observe" | "no_row" | "throw";
type TraceEntry = { text: unknown; values: unknown };
let spy: { mode: SpyMode; seen: string[]; trace: TraceEntry[] } | null = null;
const originalQuery = Client.prototype.query;
function installSpy() {
  (Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: Client, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    if (spy && this !== db) {
      spy.seen.push(text);
      const values = Array.isArray(args[1]) ? args[1] : (args[0] as { values?: unknown } | undefined)?.values ?? null;
      spy.trace.push({ text, values: values === null ? null : JSON.parse(JSON.stringify(values)) });
      if (FLAG_READ.test(text) && spy.mode === "no_row") args[0] = "SELECT NULL::jsonb AS v2, NULL::jsonb AS v3 WHERE $1::uuid IS NULL";
      if (FLAG_READ.test(text) && spy.mode === "throw") args[0] = "SELECT (1/($1::uuid IS NULL)::int)::text AS v2, NULL::jsonb AS v3";
    }
    return (originalQuery as unknown as (...a: unknown[]) => unknown).apply(this, args);
  };
}
async function spied<T>(mode: SpyMode, fn: () => Promise<T>): Promise<{ seen: string[]; trace: TraceEntry[]; result: PromiseSettledResult<T> }> {
  spy = { mode, seen: [], trace: [] };
  try {
    const [result] = await Promise.allSettled([fn()]);
    return { seen: spy.seen, trace: spy.trace, result };
  } finally {
    spy = null;
  }
}
const flagReads = (seen: string[]) => seen.filter((s) => FLAG_READ.test(s)).length;

// Codex code review SHOULD 1: full query-trace parity with base for calls with no method. SQL text and
// parameters are recorded in order; generated IDs become <idN> by first appearance (per scenario) and ISO
// timestamps become <ts>. The fixture was recorded by running this test, alone, on base ef8e7c0e with
// B078_TRACE_RECORD=<file> (see the fixture's `source`).
const TRACE_FIXTURE = "src/server/b078-legacy-trace.fixture.json";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TS = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g;
function normalizeTrace(entries: TraceEntry[]): TraceEntry[] {
  const ids = new Map<string, string>();
  const norm = (v: unknown): unknown => {
    if (typeof v === "string") {
      return v.replace(UUID, (m) => {
        const k = m.toLowerCase();
        if (!ids.has(k)) ids.set(k, `<id${ids.size + 1}>`);
        return ids.get(k)!;
      }).replace(ISO_TS, "<ts>");
    }
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)]));
    return v;
  };
  return entries.map((e) => ({ text: norm(e.text), values: norm(e.values) }));
}

/** The payment-date check came after the fixture: its one marked query, between the role read, the role change and the change back. */
function withoutPaidDateCheck(entries: TraceEntry[]): TraceEntry[] {
  const at = entries.findIndex((entry) => String(entry.text).startsWith(PAID_DATE_MARK));
  if (at < 0) return entries;
  assert.equal(entries.filter((entry) => String(entry.text).startsWith(PAID_DATE_MARK)).length, 1);
  assert.match(entries.slice(at - 2, at + 2).map((entry) => String(entry.text)).join("|"), /^SELECT current_user AS role\|[^|]*service_role\|[^|]*\|[^|]*authenticated$/);
  return [...entries.slice(0, at - 2), ...entries.slice(at + 2)];
}

/** MGT-200 came after the fixture: the owner-month lock, the month stored with the payment, the owner's first report, and their read on a repeated request. */
function withoutReportMonth(name: string, entries: TraceEntry[]): TraceEntry[] {
  const lock = "SELECT app.lock_owner_months($1::uuid)", start = reportStartSql("org_id", "property_id", "currency", "paid_on"),
    read = `SELECT to_char(report_month,'YYYY-MM') AS month, ${start} AS start FROM payments WHERE id=$1 AND org_id=$2`;
  const parts = [[", confirmed_at, report_month\n", ", confirmed_at\n"], [",now(),app.payment_report_month($1::uuid, $2::uuid, $5::bpchar::text, $7::date)\n", ",now()\n"],
    [`, to_char(report_month, 'YYYY-MM') AS report_month, ${start} AS report_start`, ""]];
  const count = (text: string) => entries.filter((entry) => entry.text === text).length;
  const inserts = entries.filter((entry) => String(entry.text).includes("INSERT INTO payments"));
  const recorded = name === "success" || name === "first";
  assert.deepEqual([inserts.length, count(read)], [recorded ? 1 : 0, name === "replay" ? 1 : 0], name);
  assert.ok(count(lock) <= 1 && (!recorded || count(lock) === 1), `${name}: one owner-month lock`);
  return entries.filter((entry) => entry.text !== lock && entry.text !== read).map((entry) => inserts.includes(entry)
    ? { ...entry, text: parts.reduce((text, [now, before]) => { assert.equal(text.split(now).length, 2, now); return text.replace(now, before); }, String(entry.text)) } : entry);
}

/** MGT-226 came after the fixture: the lease's report lock, the reads of the reports that still wait and of money that already counts, and who collects the rent. */
function withoutReportCheck(name: string, entries: TraceEntry[]): TraceEntry[] {
  const lock = "SELECT pg_advisory_xact_lock(hashtextextended('b087:' || $1::uuid::text || ':' || $2::uuid::text, 0))";
  const isRead = (entry: TraceEntry) => /^SELECT p\.id::text, p\.lease_id::text AS "leaseId",[\s\S]* AND p\.source='tenant_portal' AND p\.status='submitted' ORDER BY p\.submitted_at,p\.id$/.test(String(entry.text));
  const recorded = name === "success" || name === "first";
  assert.deepEqual([entries.filter((entry) => entry.text === lock).length, entries.filter(isRead).length], [1, recorded ? 1 : 0], `${name}: one report lock, one read before a new payment`);
  const counts = (entry: TraceEntry) => /^WITH entry AS \([\s\S]* status='confirmed'\s[\s\S]* ORDER BY x\.days, x\.confirmed_at DESC, x\.id$/.test(String(entry.text));
  assert.equal(entries.filter(counts).length, recorded ? 1 : 0, `${name}: one read of the money that already counts before a new payment`);
  const collects = "SELECT app.b074_can_record_money($1,$2) AS ok";
  assert.equal(entries.filter((entry) => entry.text === collects).length, recorded ? 1 : 0, `${name}: one read of who collects the rent before a new payment`);
  return entries.filter((entry) => entry.text !== lock && entry.text !== collects && !isRead(entry) && !counts(entry));
}

async function tenant() {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${randomUUID()}@example.test`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id::text", [ORG_ID, userId])).rows[0].id;
  const s: Session = { userId, sessionId, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "en", calendar: "gregorian", leaseId: null, consent };
  return { s, contact };
}

/** One active lease in the given currency with one open invoice of 100000 minor (TWD 1,000 / USD 1,000.00). */
async function lease(currency: "TWD" | "USD", id: string = randomUUID()) {
  const t = await tenant();
  const [country, tz] = currency === "USD" ? ["US", "America/Los_Angeles"] : ["TW", "Asia/Taipei"];
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,$4,$5) RETURNING id::text", [ORG_ID, `B078 ${randomUUID()}`, country, currency, tz])).rows[0].id;
  const u = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'B078') RETURNING id::text", [ORG_ID, p])).rows[0].id;
  await db.query("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'active','imported','2026-01-01',$5,0)", [id, ORG_ID, p, u, currency]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, t.contact]);
  const inv = (await db.query<{ id: string }>("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status) VALUES($1,$2,$3,$4,$5,'2090-03-01','open') RETURNING id::text", [ORG_ID, p, id, randomUUID(), currency])).rows[0].id;
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [ORG_ID, inv]);
  return { id, invoice: inv, tenant: t };
}

async function writes(leaseId: string) {
  return (await db.query(
    `SELECT (SELECT count(*) FROM payments WHERE lease_id=$1)::int AS payments,
            (SELECT count(*) FROM payment_allocations a JOIN payments p ON p.id=a.payment_id WHERE p.lease_id=$1)::int AS allocations,
            (SELECT count(*) FROM ledger_transactions WHERE lease_id=$1)::int AS ledger,
            (SELECT count(*) FROM app.b010_payment_commands c JOIN payments p ON p.id=c.payment_id WHERE p.lease_id=$1)::int AS commands`,
    [leaseId],
  )).rows[0];
}
async function refusedWithoutWrites(leaseId: string, fn: () => Promise<unknown>, match: (e: unknown) => boolean) {
  const before = await writes(leaseId);
  await assert.rejects(fn, match);
  assert.deepEqual(await writes(leaseId), before);
}
/**
 * The B-010 digest conflict: app.b010_payment_command_lookup raises 42501 'Payment result unavailable', which the
 * db layer turns into FlowError errors.generic and logs as code 42501. Asserts that exact path, before any insert,
 * and that nothing was written.
 */
async function digestConflictWithoutWrites(leaseId: string, fn: () => Promise<unknown>) {
  const before = await writes(leaseId);
  const logged: unknown[] = [];
  const savedError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args[1]); };
  let outcome: Awaited<ReturnType<typeof spied>>;
  try { outcome = await spied("observe", fn); } finally { console.error = savedError; }
  assert.equal(outcome.result.status, "rejected");
  assert.ok(key("errors.generic")((outcome.result as PromiseRejectedResult).reason));
  assert.ok(outcome.seen.some((x) => /b010_payment_command_lookup/.test(x)), "the digest lookup ran");
  assert.ok(!outcome.seen.some((x) => /INSERT INTO payments/.test(x)), "refused before the insert");
  assert.ok(logged.some((m) => (m as { code?: string } | undefined)?.code === "42501"), `logged ${JSON.stringify(logged)}`);
  assert.deepEqual(await writes(leaseId), before);
}
async function row(paymentId: string) {
  return (await db.query<{ method: string; last5: string | null; status: string; source: string; amount: string }>(
    "SELECT method::text, payer_account_last5::text AS last5, status::text, source::text, amount_minor::text AS amount FROM payments WHERE id=$1", [paymentId],
  )).rows[0];
}
async function brand(v3: boolean) {
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v2',true,'brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, v3]);
}
async function results(on: boolean) {
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('payment_results_v2',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='payment_results_v2'", [ORG_ID, on]);
}
const staffSession = async (userId: string, role: "admin" | "maintenance"): Promise<Session> => {
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  return { userId, sessionId, email: "", name: "staff", kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "en", calendar: "gregorian", leaseId: null };
};

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  delete process.env.BRAND_V2;
  globalThis.fetch = (async () => { fetchCalls += 1; throw new Error("B078: outbound fetch is forbidden"); }) as typeof fetch;
  installSpy();
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"notification_events_v2\":false,\"notification_center_v2\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  await brand(true);
  await results(false);
  admin = await staffSession(USERS.admin, "admin");
  maintenance = await staffSession(USERS.maintenance, "maintenance");
});
test.after(async () => {
  Client.prototype.query = originalQuery;
  globalThis.fetch = savedFetch;
  if (savedBrandV2 === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = savedBrandV2;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("MGT-143-AC4 (Codex code-review SHOULD 1): with no method, the full query trace (SQL + parameters) equals base ef8e7c0e for success, refusal, first record and replay", async () => {
  const traces: Record<string, TraceEntry[]> = {};
  const run = async (name: string, expect: "fulfilled" | "rejected", fn: () => Promise<unknown>) => {
    const r = await spied("observe", fn);
    assert.equal(r.result.status, expect, `${name}: ${r.result.status === "rejected" ? String(r.result.reason) : "fulfilled"}`);
    assert.ok(r.trace.length > 5, `${name}: the spy recorded the call`);
    traces[name] = normalizeTrace(withoutReportCheck(name, withoutReportMonth(name, withoutPaidDateCheck(r.trace))));
  };
  await results(false);
  const a = await lease("TWD", "b0780000-0000-4000-8000-0000000000a1");
  await run("success", "fulfilled", () => recordPayment(admin, { leaseId: a.id, amountMajor: 1, paidOn: "2026-11-02", last5: "12345", reference: "trace" }));
  await run("refusal", "rejected", () => recordPayment(admin, { leaseId: a.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "trace" }));
  await results(true);
  try {
    const b = await lease("TWD", "b0780000-0000-4000-8000-0000000000a2");
    const input = { leaseId: b.id, amountMajor: 1, paidOn: "2026-11-02", last5: "12345", reference: "trace", requestId: "b0780000-0000-4000-8000-0000000000b1" };
    await run("first", "fulfilled", () => recordPayment(admin, input));
    await run("replay", "fulfilled", () => recordPayment(admin, input));
  } finally {
    await results(false);
  }
  const record = process.env.B078_TRACE_RECORD;
  if (record) {
    writeFileSync(record, JSON.stringify({ source: "recorded on base ef8e7c0e: B078_TRACE_RECORD=<file> rls-one.sh <base worktree> ... --test-name-pattern 'full query trace'", traces }, null, 1) + "\n");
    return;
  }
  const fixture = JSON.parse(readFileSync(TRACE_FIXTURE, "utf8")) as { traces: Record<string, TraceEntry[]> };
  assert.deepEqual(Object.keys(traces), ["success", "refusal", "first", "replay"]);
  const ledgerInsert = (day: string) => `INSERT INTO ledger_transactions (org_id, property_id, lease_id, kind, currency, effective_date, description, source_table, source_id, created_by)
     VALUES ($1,$2,$3,'payment',$4,${day},'payment','payments',$5,$6) RETURNING id`;
  // Preserve the recorded base fixture; upgrade only its exact setup pins for current-session parity.
  const setupPins = new Map([
    // Spec-Change: B-120 (PLT-55) adds app.b120_env_v2 to the session setup query
    // Spec-Change: PLT-55 / G4: every own transaction says our LINE switch too (src/server/tx-settings.ts).
    ["SELECT set_config('request.jwt.claim.role', 'authenticated', true)", `SELECT set_config('request.jwt.claim.role', 'authenticated', true), ${transactionSettings()}`],
    // Spec-Change: B-120 (PLT-55) adds app.b120_env_v2 to the session setup query
    ["SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'service_role', true)", `SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'service_role', true), ${transactionSettings()}`],
    // Spec-Change: a confirmed payment is booked on the day it is where the company is, not the database's (UTC).
    [ledgerInsert("current_date"), ledgerInsert("(SELECT (now() AT TIME ZONE timezone)::date FROM organizations WHERE id = $1)")],
  ]);
  for (const name of Object.keys(traces)) {
    const upgraded = fixture.traces[name].map(entry => ({ ...entry, text: typeof entry.text === "string" ? setupPins.get(entry.text) ?? entry.text : entry.text }));
    // Spec-Change: tx() now sends claims, organization and environment in one statement with the same values.
    const at = upgraded.findIndex(entry => entry.text === setupPins.get("SELECT set_config('request.jwt.claim.role', 'authenticated', true)"));
    const [claims, orgPin, envPin] = upgraded.slice(at, at + 3);
    assert.deepEqual([orgPin.text, envPin.text], ["SELECT set_config('app.active_org_id', $1, true)", "SELECT set_config('app.env', $1, true)"]);
    const expected = [...upgraded.slice(0, at), { text: `${claims.text}, set_config('app.active_org_id', $1, true), set_config('app.env', $2, true)`,
      values: [orgPin, envPin].flatMap(pin => pin.values as unknown[]) }, ...upgraded.slice(at + 3)];
    assert.deepEqual(traces[name], expected, `${name}: head trace differs from base with B-120 session setup`);
  }
});

test("MGT-143-AC4 CAP-M-49: staff cash in TWD needs no last five; stored as cash with NULL last five, allocated and posted like a transfer", async () => {
  const l = await lease("TWD");
  const r = await recordPayment(admin, { leaseId: l.id, amountMajor: 1000, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" });
  assert.equal(r.status, "confirmed");
  assert.deepEqual(await row(r.paymentId), { method: "cash", last5: null, status: "confirmed", source: "manager_entry", amount: "100000" });
  assert.equal((await db.query("SELECT 1 FROM payment_allocations WHERE payment_id=$1 AND invoice_id=$2 AND amount_minor=100000", [r.paymentId, l.invoice])).rowCount, 1);
  const accounts = (await db.query<{ account: string }>(
    "SELECT e.account::text FROM payments p JOIN ledger_entries e ON e.transaction_id=p.ledger_transaction_id WHERE p.id=$1 ORDER BY e.account::text", [r.paymentId],
  )).rows.map((x) => x.account);
  assert.ok(accounts.includes("cash_clearing"), `ledger accounts ${accounts.join(",")}`);
  // The same accounts as a transfer recorded today.
  const t = await lease("TWD");
  const transfer = await recordPayment(admin, { leaseId: t.id, amountMajor: 1000, paidOn: "2026-11-02", last5: "12345", reference: "" });
  const transferAccounts = (await db.query<{ account: string }>(
    "SELECT e.account::text FROM payments p JOIN ledger_entries e ON e.transaction_id=p.ledger_transaction_id WHERE p.id=$1 ORDER BY e.account::text", [transfer.paymentId],
  )).rows.map((x) => x.account);
  assert.deepEqual(accounts, transferAccounts);
});

test("MGT-143-AC4: a partial cash payment leaves the remainder open, which the month reads as 部分已繳 (partial)", async () => {
  const l = await lease("TWD");
  await recordPayment(admin, { leaseId: l.id, amountMajor: 400, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" });
  const inv = (await db.query<{ total: string; balance: string; status: string; due: string }>("SELECT total_minor::text AS total, balance_minor::text AS balance, status::text, due_date::text AS due FROM invoices WHERE id=$1", [l.invoice])).rows[0];
  assert.equal(inv.balance, "60000");
  assert.equal(inv.status, "partially_paid");
  const confirmed = (await db.query<{ n: string }>("SELECT coalesce(sum(a.amount_minor),0)::text AS n FROM payment_allocations a JOIN payments p ON p.id=a.payment_id WHERE a.invoice_id=$1 AND p.status='confirmed'", [l.invoice])).rows[0].n;
  assert.equal(moneyMonthStatus(inv.total, confirmed, false, inv.due, "2026-11-02"), "partial");
});

test("MGT-143-AC4: last five stays required for TWD transfers, with or without an explicit method; absent method is today's row", async () => {
  const l = await lease("TWD");
  await refusedWithoutWrites(l.id, () => recordPayment(admin, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "", method: "bank_transfer" }), key("errors.last5"));
  await refusedWithoutWrites(l.id, () => recordPayment(admin, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "" }), key("errors.last5"));
  const legacy = await recordPayment(admin, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "13579", reference: "" });
  assert.deepEqual(await row(legacy.paymentId), { method: "bank_transfer", last5: "13579", status: "confirmed", source: "manager_entry", amount: "100" });
  const explicit = await recordPayment(admin, { leaseId: l.id, amountMajor: 2, paidOn: "2026-11-02", last5: "24680", reference: "", method: "bank_transfer" }); // MGT-226-AC12: the same amount on the same day is asked about.
  assert.equal((await row(explicit.paymentId)).method, "bank_transfer");
});

test("MGT-143-AC4: cash with a last five, and any method other than cash/bank_transfer, are refused with no write", async () => {
  const l = await lease("TWD");
  const base = { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", reference: "" };
  await refusedWithoutWrites(l.id, () => recordPayment(admin, { ...base, last5: "12345", method: "cash" }), key("errors.generic"));
  for (const method of ["check", "zelle", null, 1, {}] as unknown[]) {
    await refusedWithoutWrites(l.id, () => recordPayment(admin, { ...base, last5: "12345", method } as never), key("errors.generic"));
  }
});

test("MGT-143-AC4: a tenant may not set a method; a tenant report without one is unchanged", async () => {
  const l = await lease("TWD");
  await refusedWithoutWrites(l.id, () => recordPayment(l.tenant.s, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" }), key("errors.forbidden"));
  await refusedWithoutWrites(l.id, () => recordPayment(l.tenant.s, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "12345", reference: "", method: "bank_transfer" }), key("errors.forbidden"));
  const report = await recordPayment(l.tenant.s, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "12345", reference: "" });
  assert.equal(report.status, "submitted");
  assert.deepEqual(await row(report.paymentId), { method: "bank_transfer", last5: "12345", status: "submitted", source: "tenant_portal", amount: "100" });
});

test("MGT-143-AC4: with brand_v3 off a method is refused with no write; without a method the call records as today", async () => {
  const l = await lease("TWD");
  await brand(false);
  try {
    await refusedWithoutWrites(l.id, () => recordPayment(admin, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" }), key("errors.generic"));
    const legacy = await recordPayment(admin, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "12345", reference: "" });
    assert.equal((await row(legacy.paymentId)).method, "bank_transfer");
  } finally {
    await brand(true);
  }
});

test("MGT-143-AC4 (Codex SHOULD 3): a missing org row or a failing brand_v3 read with a method gives errors.generic and no write; without a method the read never runs", async () => {
  const l = await lease("TWD");
  const cash = () => recordPayment(admin, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" });
  for (const mode of ["no_row", "throw"] as const) {
    const before = await writes(l.id);
    const { seen, result } = await spied(mode, cash);
    assert.equal(result.status, "rejected");
    assert.ok(key("errors.generic")((result as PromiseRejectedResult).reason), `${mode}: ${String((result as PromiseRejectedResult).reason)}`);
    assert.equal(flagReads(seen), 1, `${mode}: the flag read ran once`);
    assert.deepEqual(await writes(l.id), before, `${mode}: nothing written`);
    const legacy = await spied(mode, () => recordPayment(admin, { leaseId: l.id, amountMajor: mode === "no_row" ? 1 : 2, paidOn: "2026-11-02", last5: "12345", reference: "" }));
    assert.equal(legacy.result.status, "fulfilled", `${mode}: legacy call is not affected`);
    assert.equal(flagReads(legacy.seen), 0);
  }
});

test("MGT-143-AC4: amount and permission rules are unchanged for cash", async () => {
  const l = await lease("TWD");
  await refusedWithoutWrites(l.id, () => recordPayment(admin, { leaseId: l.id, amountMajor: 1001, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" }), key("errors.amountTooHigh"));
  await refusedWithoutWrites(l.id, () => recordPayment(maintenance, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" }), key("errors.forbidden"));
});

test("MGT-143-AC4 (Codex SHOULD 2): USD with no method writes zelle as today, and the omitted-method staff call makes no flag lookup", async () => {
  const l = await lease("USD");
  const { seen, result } = await spied("observe", () => recordPayment(admin, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "" }));
  assert.equal(result.status, "fulfilled");
  assert.equal(flagReads(seen), 0);
  assert.ok(seen.some((s) => /INSERT INTO payments/.test(s)), "the spy saw the staff insert");
  assert.deepEqual(await row((result as PromiseFulfilledResult<{ paymentId: string }>).value.paymentId), { method: "zelle", last5: null, status: "confirmed", source: "manager_entry", amount: "100" });
  const cash = await spied("observe", () => recordPayment(admin, { leaseId: l.id, amountMajor: 2, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" }));
  assert.equal(cash.result.status, "fulfilled");
  assert.equal(flagReads(cash.seen), 1, "positive control: a present method reads the flag once");
  assert.equal((await row((cash.result as PromiseFulfilledResult<{ paymentId: string }>).value.paymentId)).method, "cash");
  const explicit = await recordPayment(admin, { leaseId: l.id, amountMajor: 3, paidOn: "2026-11-02", last5: "", reference: "", method: "bank_transfer" });
  assert.equal((await row(explicit.paymentId)).method, "zelle");
});

test("MGT-143-AC4 B-010: retries with payment results ON", async (t) => {
  await results(true);
  try {
    await t.test("cash replays to one payment, also in parallel; a missing request id is still refused", async () => {
      const l = await lease("TWD");
      const input = { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" as const, requestId: randomUUID() };
      const [a, b, c] = await Promise.all([recordPayment(admin, input), recordPayment(admin, input), recordPayment(admin, input)]);
      assert.equal(a.paymentId, b.paymentId);
      assert.equal(a.paymentId, c.paymentId);
      assert.equal((await recordPayment(admin, input)).paymentId, a.paymentId);
      assert.equal((await writes(l.id)).payments, 1);
      await refusedWithoutWrites(l.id, () => recordPayment(admin, { ...input, requestId: undefined }), key("errors.generic"));
    });

    await t.test("Codex SHOULD 1: USD, identical payload and request id, only method changes: refused both ways with no extra write", async () => {
      const l = await lease("USD");
      const same = { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "same" };
      const r1 = randomUUID();
      await recordPayment(admin, { ...same, requestId: r1, method: "cash" });
      await digestConflictWithoutWrites(l.id, () => recordPayment(admin, { ...same, requestId: r1 }));
      const r2 = randomUUID(), second = { ...same, amountMajor: 2 };
      await recordPayment(admin, { ...second, requestId: r2 });
      await digestConflictWithoutWrites(l.id, () => recordPayment(admin, { ...second, requestId: r2, method: "cash" }));
      assert.deepEqual(await writes(l.id), { payments: 2, allocations: 2, ledger: 2, commands: 2 });
    });

    await t.test("Codex SHOULD 2: a stored pre-extension digest replays with method omitted and with explicit bank_transfer", async () => {
      await lease("USD", FIXTURE_LEASE);
      const first = await recordPayment(admin, { ...FIXTURE_INPUT, requestId: randomUUID() });
      const request = randomUUID();
      await db.query("INSERT INTO app.b010_payment_commands(org_id,actor_id,request_id,payload_digest,payment_id) VALUES($1,$2,$3,$4,$5)", [ORG_ID, USERS.admin, request, FIXTURE_DIGEST, first.paymentId]);
      const before = await writes(FIXTURE_LEASE);
      assert.equal((await recordPayment(admin, { ...FIXTURE_INPUT, requestId: request })).paymentId, first.paymentId);
      assert.equal((await recordPayment(admin, { ...FIXTURE_INPUT, requestId: request, method: "bank_transfer" })).paymentId, first.paymentId);
      assert.deepEqual(await writes(FIXTURE_LEASE), before);
      // The digest head stores for the same omitted-method payload is the pre-extension fixture itself.
      const fresh = randomUUID();
      // MGT-226-AC10: the answer "another payment" isn't part of the digest.
      const other = await recordPayment(admin, { ...FIXTURE_INPUT, requestId: fresh, recordedShown: (await recordingQuestion(admin, FIXTURE_INPUT, "en"))!.shown });
      assert.equal((await db.query<{ d: string }>("SELECT payload_digest AS d FROM app.b010_payment_commands WHERE request_id=$1", [fresh])).rows[0].d, FIXTURE_DIGEST);
      assert.notEqual(other.paymentId, first.paymentId);
    });

    await t.test("B-010 owner-collected lease: cash is refused like any staff entry", async () => {
      const l = await lease("TWD");
      const owner = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'Synthetic owner') RETURNING id::text", [ORG_ID])).rows[0].id;
      await db.query("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)", [ORG_ID, l.id, owner]);
      await refusedWithoutWrites(l.id, () => recordPayment(admin, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "", method: "cash", requestId: randomUUID() }), key("errors.proxyOwnerConfirmRequired"));
    });
  } finally {
    await results(false);
  }
});

test("MGT-143-AC4b: recording cash sends nothing (no fetch; every delivery row is skipped, never sent)", async () => {
  const l = await lease("TWD");
  const calls = fetchCalls;
  await recordPayment(admin, { leaseId: l.id, amountMajor: 1, paidOn: "2026-11-02", last5: "", reference: "", method: "cash" });
  await results(true);
  try {
    await recordPayment(admin, { leaseId: l.id, amountMajor: 2, paidOn: "2026-11-02", last5: "", reference: "", method: "cash", requestId: randomUUID() });
  } finally {
    await results(false);
  }
  assert.equal(fetchCalls, calls);
  const rows = (await db.query<{ status: string; provider: string | null }>(
    "SELECT d.status::text, d.provider FROM deliveries d JOIN notifications n ON n.id=d.notification_id WHERE n.lease_id=$1", [l.id],
  )).rows;
  assert.ok(rows.length >= 1, "the demo notice path ran (results OFF)");
  for (const d of rows) {
    assert.equal(d.status, "skipped");
    assert.ok(["demo_line", "sandbox_log"].includes(String(d.provider)), `provider ${d.provider}`);
  }
});
