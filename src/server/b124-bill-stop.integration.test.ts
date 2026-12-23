import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { recordPayment } from "./domain";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { leaseDetail, rentRoll } from "./queries";
import { moneyMonthBills, moneyMonthReports, type MoneyMonthBill } from "./b3-money-month";
import { readMoneyPage } from "./money-page";
import { calculateStatement } from "./statement-calculation";
import { ownerUnits } from "./b092-owner-units";
import { ownerUnit } from "./b092-owner-unit";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-124 S2a (MGT-157-AC1/AC4/AC5/AC7/AC8, TEN-59-AC2 privacy) on a cloned disposable database: the real writer and
// reader gateways through service_role, the real money readers under RLS, and the real payment paths. Never a pg mock.
// Every failure message starts with "B-124 S2:" (red-on-base). Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const extra: Client[] = [];
const sid: Record<string, string> = {};
const WRITER = "app.b124_stop_bill(uuid,uuid,text,uuid,uuid,uuid,date,text,text,uuid[])";
const READER = "app.b124_stop_history(uuid,uuid,text,uuid,uuid,date)";
const MARK = "b124:stopped";
const savedBrandV2 = process.env.BRAND_V2;
type Result = Record<string, unknown> & { status: string };
const code = (c: string) => (e: unknown) => ((e as { code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code) === c;
const key = (k: string) => (e: unknown) => (e as { key?: string }).key === k;

const staff = (who: keyof typeof USERS, role: Session["role"], org = ORG_ID): Session => ({ kind: "staff", role, orgId: org, liveOrgId: org,
  userId: USERS[who], sessionId: sid[who], name: "Synthetic", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
const admin = () => staff("admin", "admin"), accountant = () => staff("accountant", "accountant");

async function writerExists() {
  return (await db.query<{ ok: boolean }>("SELECT to_regprocedure($1) IS NOT NULL ok", [WRITER])).rows[0].ok;
}
async function requireWriter() { assert.ok(await writerExists(), "B-124 S2: stop writer missing"); }
// The TS gate loads lazily so this file also runs (red) on a base without it.
const ts124 = async () => { try { return await import("./b124-lease-end"); } catch { return assert.fail("B-124 S2: stop writer missing"); } };
const stopLeaseEndBill: typeof import("./b124-lease-end").stopLeaseEndBill = async (...a) => (await ts124()).stopLeaseEndBill(...a);
const stopHistory: typeof import("./b124-lease-end").stopHistory = async (...a) => (await ts124()).stopHistory(...a);
const leaseEndOwing: typeof import("./b124-lease-end").leaseEndOwing = async (...a) => (await ts124()).leaseEndOwing(...a);

async function flag(on: boolean, orgs: string[] = [ORG_ID]) {
  await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',to_jsonb($2::text[])) WHERE key='lease_end_invoices'`, [on, orgs]);
  await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('lease_end_invoices',$2::boolean,'brand_v2',true,'brand_v3',true) WHERE id = ANY($1::uuid[])`, [[ORG_ID, ORG2_ID], on]);
}
const orgToday = async () => (await db.query<{ d: string }>("SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text d FROM organizations WHERE id=$1", [ORG_ID])).rows[0].d;
const currentMonth = async () => (await orgToday()).slice(0, 7);

/** A person with an auth user and a live session. */
async function person() {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${randomUUID()}@example.test`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  return { userId, sessionId, consent };
}

type Fixture = { property: string; unit: string; lease: string; tenant: Awaited<ReturnType<typeof person>>; owner: Awaited<ReturnType<typeof person>>; ownerContact: string };
/** A moved-out (still active) lease on its own property and unit, with a tenant user and a current owner user. */
async function fixture(movedOut: "past" | "today" | "future" | null = "past", status = "active"): Promise<Fixture> {
  const property = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `B124 ${randomUUID().slice(0, 8)}`])).rows[0].id;
  const unit = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'5F','whole_unit') RETURNING id::text", [ORG_ID, property])).rows[0].id;
  const offset = movedOut === "past" ? -1 : movedOut === "today" ? 0 : movedOut === "future" ? 5 : null;
  const lease = (await db.query<{ id: string }>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,moved_out_on)
    VALUES($1,$2,$3,$3,$4::lease_status,'imported','2001-01-01','2099-12-31','TWD',300000,
      CASE WHEN $5::int IS NULL THEN NULL ELSE (SELECT (clock_timestamp() AT TIME ZONE timezone)::date + $5::int FROM organizations WHERE id=$1) END) RETURNING id::text`,
  [ORG_ID, property, unit, status, offset])).rows[0].id;
  const tenant = await person();
  const contact = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_tenant,display_name,email) VALUES($1,$2,true,'陳怡君',$3) RETURNING id::text", [ORG_ID, tenant.userId, `${randomUUID()}@example.test`])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, contact]);
  const owner = await person();
  const ownerContact = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Synthetic owner') RETURNING id::text", [ORG_ID, owner.userId])).rows[0].id;
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2000-01-01')", [ORG_ID, property, ownerContact]);
  return { property, unit, lease, tenant, owner, ownerContact };
}
/** One invoice for a billing month (YYYY-MM) with one line; due on the given day offset from the org's today. */
async function invoice(f: Fixture, month: string, amount: number, opts: { charge?: string; dueOffset?: number } = {}) {
  const id = (await db.query<{ id: string }>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status)
    VALUES($1,$2,$3,$4,'TWD',(SELECT (clock_timestamp() AT TIME ZONE timezone)::date FROM organizations WHERE id=$1) + $6::int,
      $5::date,($5::date + interval '1 month - 1 day')::date,'open') RETURNING id::text`,
  [ORG_ID, f.property, f.lease, `B124-${randomUUID()}`, `${month}-01`, opts.dueOffset ?? -3])).rows[0].id;
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,$3::charge_type,'Synthetic',$4::bigint,$4::bigint)",
    [ORG_ID, id, opts.charge ?? "rent", amount]);
  return id;
}
async function confirmed(f: Fixture, inv: string, amount: number, paidOn?: string) {
  const pay = (await db.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at)
    VALUES($1,$2,$3,'TWD',$4,coalesce($6::date,(SELECT (clock_timestamp() AT TIME ZONE timezone)::date FROM organizations WHERE id=$1)),'bank_transfer','confirmed','manager_entry',$5,now()) RETURNING id::text`,
  [ORG_ID, f.property, f.lease, amount, USERS.admin, paidOn ?? null])).rows[0].id;
  await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [ORG_ID, pay, inv, amount]);
  return pay;
}
const inv = async (id: string) => (await db.query<{ status: string; paid: string; balance: string; void_reason: string | null; voided_at: string | null }>(
  "SELECT status::text,paid_minor::text paid,balance_minor::text balance,void_reason,voided_at::text FROM invoices WHERE id=$1", [id])).rows[0];

type Opts = { org?: string; live?: string; env?: string; pin?: string | null; sub?: string; client?: Client };
/** The gateway call exactly as svc() makes it: service_role, jwt sub = the caller, the org pin. */
async function viaClient(client: Client, fn: string, who: string, args: unknown[], opts: Opts = {}) {
  const org = opts.org ?? ORG_ID, env = opts.env ?? "live";
  await client.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true)", [opts.sub ?? USERS[who as keyof typeof USERS] ?? who]);
  await client.query("SET LOCAL ROLE service_role");
  if (opts.pin !== null) await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [opts.pin ?? org, env]);
  const params = args.map((_, i) => `$${i + 5}`).join(",");
  return (await client.query(`SELECT ${fn.split("(")[0]}($1,$2,$3,$4,${params}) r`, [org, opts.live ?? org, env, sid[who] ?? who, ...args])).rows[0].r;
}
async function call<T>(fn: string, who: string, args: unknown[], opts: Opts = {}): Promise<T> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    const r = await viaClient(client, fn, who, args, opts);
    await client.query("COMMIT");
    return r as T;
  } catch (e) { await client.query("ROLLBACK").catch(() => undefined); throw e; } finally { await client.end(); }
}
/** The page's checkboxes, all ticked (MGT-157-AC8 amended): the month's collectible bills; with none, every bill of the
 *  month (a stale page); with no bill at all, one unknown id. */
async function ticks(lease: string, month: string): Promise<string[]> {
  const q = async (where: string) => (await db.query<{ ids: string[] | null }>(`SELECT array_agg(id::text ORDER BY id) ids FROM invoices
    WHERE lease_id=$1 AND period_start IS NOT NULL AND date_trunc('month', period_start)::date=$2::date ${where}`, [lease, `${month}-01`])).rows[0].ids;
  return (await q("AND status IN ('open','partially_paid') AND balance_minor > 0")) ?? (await q("")) ?? [randomUUID()];
}
const stop = async (who: string, lease: string, month: string, kind: string, reason = "租客已搬走，聯絡不上。", request = randomUUID(), opts: Opts = {}, bills?: string[]) =>
  call<Result>(WRITER, who, [request, lease, `${month}-01`, kind, reason, bills ?? await ticks(lease, month)], opts);
const history = (who: string, lease: string, month: string, opts: Opts = {}) => call<unknown[] | null>(READER, who, [lease, `${month}-01`], opts);

async function counts(lease: string) {
  return (await db.query(`SELECT
    (SELECT count(*)::int FROM app.b124_stop_commands WHERE lease_id=$1) commands,
    (SELECT count(*)::int FROM app.b124_invoice_stops WHERE lease_id=$1) stops,
    (SELECT count(*)::int FROM public.audit_log a WHERE a.table_name='invoices' AND a.row_id IN (SELECT id::text FROM invoices WHERE lease_id=$1) AND a.action='update' AND a.new_row->>'status' IN ('void','written_off')) audits,
    (SELECT md5(string_agg(row_to_json(i)::text,'|' ORDER BY i.id)) FROM (SELECT id,status,paid_minor,void_reason FROM invoices WHERE lease_id=$1) i) invoices`, [lease])).rows[0] as Record<string, unknown>;
}
async function unchanged(lease: string, label: string, fn: () => Promise<unknown>) {
  const before = await counts(lease); await fn(); assert.deepEqual(await counts(lease), before, `B-124 S2: ${label} wrote something`);
}
/** An ineligible answer records its command (so the key replays), but changes no invoice, stop or audit row. */
async function noStop(lease: string, label: string, fn: () => Promise<unknown>) {
  const pick = (c: Record<string, unknown>) => ({ stops: c.stops, audits: c.audits, invoices: c.invoices });
  const before = pick(await counts(lease)); await fn();
  assert.deepEqual(pick(await counts(lease)), before, `B-124 S2: ${label} stopped something`);
}

/** Fixture only: put invoices in a stopped status with triggers off (works on a base without the writer, so the
 *  reader assertions below are red on base for the real reason). The writer's own path is tested above. */
async function forceStatus(ids: string[], status: "void" | "written_off") {
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL session_replication_role = replica");
    await db.query("UPDATE invoices SET status=$2::invoice_status, void_reason=CASE WHEN $2='void' THEN 'b124:stopped' END WHERE id=ANY($1::uuid[])", [ids, status]);
    await db.query("COMMIT");
  } catch (e) { await db.query("ROLLBACK"); throw e; }
}

/** A dedicated connection inside an open transaction, for interleavings. */
async function open() {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); extra.push(c);
  const pid = (await c.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0].pid;
  return { c, pid };
}
/** Bounded wait until some backend is blocked by `holder` (pg_blocking_pids), never a sleep-only sync. */
async function blockedBy(holder: number, label: string) {
  for (let n = 0; n < 200; n++) {
    const r = await db.query<{ n: string }>("SELECT count(*)::text n FROM pg_stat_activity WHERE datname=current_database() AND $1 = ANY(pg_blocking_pids(pid))", [holder]);
    if (Number(r.rows[0].n) > 0) return;
    await new Promise(res => setTimeout(res, 25));
  }
  assert.fail(`B-124 S2: ${label}: nothing waited on the holder`);
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  delete process.env.BRAND_V2;
  for (const who of Object.keys(USERS)) {
    sid[who] = randomUUID();
    await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sid[who], USERS[who as keyof typeof USERS], randomUUID()]);
  }
  sid.revoked = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at,revoked_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours',clock_timestamp())", [sid.revoked, USERS.admin, randomUUID()]);
});
test.after(async () => {
  if (savedBrandV2 === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = savedBrandV2;
  try { for (const c of extra) await c.end().catch(() => undefined); if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("shape: service-only definers, private tables, flag seeded OFF, owner readers patched once with ACLs kept", async () => {
  await requireWriter();
  for (const fn of [WRITER, READER]) {
    for (const [role, expected] of [["anon", false], ["authenticated", false], ["service_role", true]] as const)
      assert.equal((await db.query<{ ok: boolean }>("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, expected, `B-124 S2: ${role} EXECUTE on ${fn}`);
    const p = (await db.query<{ secdef: boolean; cfg: string[] }>("SELECT prosecdef secdef, proconfig cfg FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0];
    assert.equal(p.secdef, true); assert.ok(p.cfg.some(x => x.startsWith("search_path=pg_catalog")));
  }
  for (const table of ["app.b124_stop_commands", "app.b124_invoice_stops"]) {
    assert.equal((await db.query<{ rls: boolean }>("SELECT relrowsecurity rls FROM pg_class WHERE oid=$1::regclass", [table])).rows[0].rls, true);
    for (const role of ["anon", "authenticated", "service_role"]) for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE"])
      assert.equal((await db.query<{ ok: boolean }>("SELECT has_table_privilege($1,$2,$3) ok", [role, table, priv])).rows[0].ok, false, `B-124 S2: ${role} ${priv} on ${table}`);
  }
  assert.deepEqual((await db.query("SELECT value FROM platform_settings WHERE key='lease_end_invoices'")).rows[0].value, { enabled: false, allowed_org_ids: [] });
  for (const fn of ["app.b092_owner_units(uuid,uuid,text,uuid)", "app.b092_owner_unit(uuid,uuid,text,uuid,uuid,uuid)"]) {
    const p = (await db.query<{ src: string; secdef: boolean }>("SELECT prosrc src, prosecdef secdef FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0];
    assert.equal(p.src.split("written_off").length - 1, 1, `B-124 S2: ${fn} written_off occurrences`);
    assert.equal(p.secdef, true);
    for (const [role, expected] of [["anon", false], ["authenticated", false], ["service_role", true]] as const)
      assert.equal((await db.query<{ ok: boolean }>("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, expected, `${role} on ${fn}`);
  }
});

test("T-OFF: platform OFF, org OFF, brand_v3 OFF: disabled, nothing recorded; the TS action answers off before input", async () => {
  await requireWriter();
  const f = await fixture(); const month = "2030-03"; await invoice(f, month, 300000);
  for (const setup of [
    async () => { await flag(false); },
    async () => { await flag(true); await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"lease_end_invoices\":false}' WHERE id=$1", [ORG_ID]); },
    async () => { await flag(true); await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v3\":false}' WHERE id=$1", [ORG_ID]); },
    async () => { await flag(true); await db.query("UPDATE platform_settings SET value='{\"enabled\":true,\"allowed_org_ids\":\"all\"}' WHERE key='lease_end_invoices'"); },
  ]) {
    await setup();
    await unchanged(f.lease, "flag OFF", async () => {
      assert.equal((await stop("admin", f.lease, month, "void")).status, "disabled", "B-124 S2: writer ran with the flag OFF");
      assert.equal(await history("admin", f.lease, month), null);
      const read = new Proxy({}, { get() { throw new Error("B-124 S2: input read while OFF"); } });
      assert.deepEqual(await stopLeaseEndBill(admin(), read), { ok: false, reason: "off" });
    });
  }
  await flag(false);
});

test("T-AUTH: accountant, maintenance, tenant, owner, another org's admin, revoked session, wrong pin or subject: 42501, no write", async () => {
  await requireWriter(); await flag(true);
  const f = await fixture(); const month = "2030-03"; await invoice(f, month, 300000);
  sid.tenantUser = f.tenant.sessionId; sid.ownerUser = f.owner.sessionId;
  for (const [who, opts] of [
    ["accountant", {}], ["maintenance", {}], ["coastAdmin", {}],
    [f.tenant.userId, {}], [f.owner.userId, {}],
  ] as const) {
    const actor = who === f.tenant.userId ? "tenantUser" : who === f.owner.userId ? "ownerUser" : who;
    const sub = who === f.tenant.userId ? f.tenant.userId : who === f.owner.userId ? f.owner.userId : undefined;
    await unchanged(f.lease, `${actor} denial`, () => assert.rejects(stop(actor, f.lease, month, "void", "x", randomUUID(), { ...opts, sub }), code("42501")));
  }
  await unchanged(f.lease, "revoked", () => assert.rejects(stop("revoked", f.lease, month, "void", "x", randomUUID(), { sub: USERS.admin }), code("42501")));
  await unchanged(f.lease, "wrong pin", () => assert.rejects(stop("admin", f.lease, month, "void", "x", randomUUID(), { pin: ORG2_ID }), code("42501")));
  await unchanged(f.lease, "no pin", () => assert.rejects(stop("admin", f.lease, month, "void", "x", randomUUID(), { pin: null }), code("42501")));
  await unchanged(f.lease, "subject mismatch", () => assert.rejects(stop("admin", f.lease, month, "void", "x", randomUUID(), { sub: USERS.manager }), code("42501")));
  await flag(true, [ORG_ID, ORG2_ID]);
  await unchanged(f.lease, "other org lease", () => assert.rejects(stop("coastAdmin", f.lease, month, "void", "x", randomUUID(), { org: ORG2_ID }), code("42501")));
  await flag(true);
  // TS gate: a custom-free accountant is refused before the gateway; the reader refuses maintenance.
  const enabled = async () => true;
  assert.deepEqual(await stopLeaseEndBill(accountant(), { leaseId: f.lease, month, kind: "void", reason: "x", requestId: randomUUID(), invoiceIds: await ticks(f.lease, month) }, { enabled }), { ok: false, reason: "forbidden" });
  assert.deepEqual(await stopHistory(staff("maintenance", "maintenance"), f.lease, month, { enabled }), { state: "forbidden" });
  await assert.rejects(history("maintenance", f.lease, month), code("42501"));
  await flag(false);
});

test("T-ELIG: lease-end rule, paid month, partial void, pending payments (tenant and staff), e-invoice, invalid input", async () => {
  await requireWriter(); await flag(true);
  const month = "2030-03";
  for (const moved of [null, "today", "future"] as const) {
    const f = await fixture(moved); await invoice(f, month, 300000);
    await noStop(f.lease, `not ended ${moved}`, async () => {
      assert.deepEqual(await stop("admin", f.lease, month, "void"), { status: "ineligible", code: "not_ended", replayed: false }, `B-124 S2: stopped a lease that has not ended (${moved})`);
    });
  }
  const holdover = await fixture(null); await db.query("UPDATE leases SET end_date='2002-01-01' WHERE id=$1", [holdover.lease]);
  await invoice(holdover, month, 300000);
  assert.equal((await stop("admin", holdover.lease, month, "written_off")).code, "not_ended", "B-124 S2: a holdover is not lease-ended");
  for (const status of ["ended", "terminated", "cancelled"]) {
    const g = await fixture(null, status); const i = await invoice(g, month, 1000);
    assert.equal((await stop("manager", g.lease, month, "written_off")).status, "stopped", `B-124 S2: ${status} lease could not be stopped`);
    assert.equal((await inv(i)).status, "written_off");
  }
  const paid = await fixture(); const pi = await invoice(paid, month, 1000); await confirmed(paid, pi, 1000);
  assert.equal((await stop("admin", paid.lease, month, "void")).code, "changed", "a stale tick on a paid bill is refused");
  const partial = await fixture(); const part = await invoice(partial, month, 10000); await confirmed(partial, part, 4000);
  assert.equal((await stop("admin", partial.lease, month, "void")).code, "paid", "B-124 S2: voided a bill with money against it");
  const w = await stop("admin", partial.lease, month, "written_off");
  assert.deepEqual(w, { status: "stopped", kind: "written_off", invoices: 1, amountMinor: "6000", replayed: false });
  assert.deepEqual(await inv(part), { status: "written_off", paid: "4000", balance: "6000", void_reason: null, voided_at: null });
  assert.equal((await db.query<{ a: string }>("SELECT amount_minor::text a FROM app.b124_invoice_stops WHERE invoice_id=$1", [part])).rows[0].a, "6000");
  // An ordinary pending tenant report, through the real tenant path.
  const pend = await fixture(); await invoice(pend, month, 300000, { dueOffset: 10 });
  const tenantSession: Session = { userId: pend.tenant.userId, sessionId: pend.tenant.sessionId, email: "", name: "T", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "en", calendar: "gregorian", leaseId: pend.lease, consent: pend.tenant.consent };
  await recordPayment(tenantSession, { leaseId: pend.lease, amountMajor: 1000, paidOn: "2026-03-05", last5: "12345", reference: "" });
  await noStop(pend.lease, "pending tenant report", async () =>
    assert.equal((await stop("admin", pend.lease, month, "written_off")).code, "pending", "B-124 S2: stopped with a pending tenant report"));
  const staffPend = await fixture(); await invoice(staffPend, month, 1000);
  await db.query(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source) VALUES($1,$2,$3,'TWD',100,'2030-03-05','cash','submitted','manager_entry')`, [ORG_ID, staffPend.property, staffPend.lease]);
  assert.equal((await stop("admin", staffPend.lease, month, "written_off")).code, "pending");
  const einv = await fixture(); const ei = await invoice(einv, month, 1000);
  await db.query("UPDATE invoices SET einvoice_status='issued', einvoice_number='AB12345678', einvoice_issued_at=now() WHERE id=$1", [ei]);
  assert.equal((await stop("admin", einv.lease, month, "written_off")).code, "einvoice");
  const bad = await fixture(); await invoice(bad, month, 1000);
  await unchanged(bad.lease, "invalid", async () => {
    for (const [m, kind, reason] of [[month, "void", "   "], [month, "void", "x".repeat(501)], [month, "delete", "x"]] as const)
      assert.equal((await stop("admin", bad.lease, m, kind, reason)).status, "invalid");
    assert.equal((await call<Result>(WRITER, "admin", [randomUUID(), bad.lease, `${month}-02`, "void", "x", await ticks(bad.lease, month)])).status, "invalid");
    for (const bills of [[], [randomUUID(), null], Array.from({ length: 51 }, () => randomUUID())])
      assert.equal((await stop("admin", bad.lease, month, "void", "x", randomUUID(), {}, bills as string[])).status, "invalid");
    const one = (await ticks(bad.lease, month))[0];
    assert.equal((await stop("admin", bad.lease, month, "void", "x", randomUUID(), {}, [one, one])).status, "invalid");
  });
  await flag(false);
});

test("stop, audit, replay and already: void marker on the row, the reason only in staff storage", async () => {
  await requireWriter(); await flag(true);
  const f = await fixture(); const month = "2030-04";
  const rent = await invoice(f, month, 300000), elec = await invoice(f, month, 124000, { charge: "utility" });
  const request = randomUUID(), reason = "帳單金額打錯了";
  const first = await stop("manager", f.lease, month, "void", reason, request);
  assert.deepEqual(first, { status: "stopped", kind: "void", invoices: 2, amountMinor: "424000", replayed: false });
  for (const id of [rent, elec]) { const r = await inv(id); assert.equal(r.status, "void"); assert.equal(r.void_reason, MARK); assert.ok(r.voided_at); }
  const audit = (await db.query<{ reason: string; request_id: string; actor: string; marker: string }>(
    "SELECT reason, request_id, actor_user_id::text actor, new_row->>'void_reason' marker FROM audit_log WHERE table_name='invoices' AND row_id=$1 AND new_row->>'status'='void'", [rent])).rows;
  assert.deepEqual(audit, [{ reason, request_id: request, actor: USERS.manager, marker: MARK }]);
  const before = await counts(f.lease);
  assert.deepEqual(await stop("manager", f.lease, month, "void", ` ${reason} `, request), { ...first, replayed: true });
  assert.deepEqual(await counts(f.lease), before, "B-124 S2: a replay wrote");
  assert.deepEqual(await stop("admin", f.lease, month, "written_off", "another"), { status: "already", replayed: false });
  assert.equal((await counts(f.lease)).stops, 2);
  const lines = await history("accountant", f.lease, month) as Record<string, unknown>[];
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map(l => [l.kind, l.reason, l.charge, l.month]).sort(), [["void", reason, "rent", month], ["void", reason, "utility", month]]);
  const ts = await stopHistory(admin(), f.lease, month, { enabled: async () => true });
  assert.equal(ts.state, "ready"); if (ts.state === "ready") assert.equal(ts.lines.length, 2);
  await flag(false);
});

test("T-KEY: one request id is one command, serialized across leases (commit, rollback, same payload, conflict)", async () => {
  await requireWriter(); await flag(true);
  const month = "2030-05";
  const run = async (second: { lease: "L1" | "L2"; kind?: string; reason?: string }, end: "COMMIT" | "ROLLBACK") => {
    const l1 = await fixture(), l2 = await fixture(); await invoice(l1, month, 1000); await invoice(l2, month, 1000);
    const request = randomUUID();
    const a = await open();
    await a.c.query("BEGIN");
    const t1 = await ticks(l1.lease, month), t2 = await ticks(l2.lease, month);
    await viaClient(a.c, WRITER, "admin", [request, l1.lease, `${month}-01`, "void", "same reason", t1]);
    const b = call<Result>(WRITER, "admin", [request, second.lease === "L1" ? l1.lease : l2.lease, `${month}-01`, second.kind ?? "void", second.reason ?? "same reason", second.lease === "L1" ? t1 : t2]);
    const settled = b.then(v => ({ v }), e => ({ e }));
    await blockedBy(a.pid, "same request id on another lease");
    await a.c.query(end);
    return { l1, l2, request, out: await settled };
  };
  // 1. A commits L1; B (same key, L2) is refused, L2 untouched.
  const one = await run({ lease: "L2" }, "COMMIT");
  assert.ok("e" in one.out && code("42501")(one.out.e), "B-124 S2: one request id stopped two leases");
  assert.equal((await counts(one.l2.lease)).stops, 0, "B-124 S2: one request id stopped two leases");
  assert.equal((await counts(one.l2.lease)).commands, 0);
  assert.equal((await counts(one.l1.lease)).stops, 1);
  // 2. A rolls back; B proceeds as a fresh command on L2.
  const two = await run({ lease: "L2" }, "ROLLBACK");
  assert.ok("v" in two.out && two.out.v.status === "stopped", "B-124 S2: the waiting command did not proceed after a rollback");
  assert.equal((await counts(two.l1.lease)).stops, 0); assert.equal((await counts(two.l2.lease)).stops, 1);
  // 3. Same payload: B replays.
  const three = await run({ lease: "L1" }, "COMMIT");
  assert.ok("v" in three.out && three.out.v.replayed === true && three.out.v.status === "stopped");
  assert.equal((await counts(three.l1.lease)).stops, 1); assert.equal((await counts(three.l1.lease)).audits, 1);
  // 4. Same key, same lease, other kind or reason: refused.
  for (const second of [{ lease: "L1" as const, kind: "written_off" }, { lease: "L1" as const, reason: "another reason" }]) {
    const r = await run(second, "COMMIT");
    assert.ok("e" in r.out && code("42501")(r.out.e), `B-124 S2: conflicting payload accepted ${JSON.stringify(second)}`);
  }
  // 5. Different keys on one row, concurrently: one stops, the other answers already.
  const f = await fixture(); await invoice(f, month, 1000);
  const a = await open(); await a.c.query("BEGIN");
  await viaClient(a.c, WRITER, "admin", [randomUUID(), f.lease, `${month}-01`, "void", "first", await ticks(f.lease, month)]);
  const b = stop("manager", f.lease, month, "written_off", "second");
  await blockedBy(a.pid, "second key on the same row");
  await a.c.query("COMMIT");
  assert.deepEqual(await b, { status: "already", replayed: false });
  assert.equal((await counts(f.lease)).stops, 1);
  await flag(false);
});

test("T-GUARD: no application role writes into or out of void / written_off; recalc keeps the status", async () => {
  const f = await fixture(); const month = "2030-06"; const i = await invoice(f, month, 1000);
  /** One statement as an application role (tx: authenticated with the caller's claims; svc: service_role). */
  const asRole = async (role: "authenticated" | "service_role", user: string, sql: string, args: unknown[]) => {
    const c = await open();
    await c.c.query("BEGIN");
    await c.c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role',$2,true),set_config('app.active_org_id',$3,true),set_config('app.env','live',true)", [user, role, ORG_ID]);
    await c.c.query(`SET LOCAL ROLE ${role}`);
    const outcome = await c.c.query(sql, args).then(r => r.rowCount, e => e);
    await c.c.query("ROLLBACK");
    return outcome;
  };
  for (const [role, user, who] of [["authenticated", USERS.admin, "admin"], ["authenticated", USERS.accountant, "accountant"], ["service_role", USERS.admin, "service_role"]] as const)
    for (const status of ["void", "written_off"]) {
      const outcome = await asRole(role, user, "UPDATE invoices SET status=$2::invoice_status, void_reason='direct' WHERE id=$1", [i, status]);
      assert.ok(outcome instanceof Error && code("42501")(outcome), `B-124 S2: direct stop write accepted (${status} by ${who}; rows ${String(outcome)})`);
    }
  // Owner / migration role: a direct void without a same-transaction stop row is rejected (Fix B).
  // Red on base (S2 granted this write to any role other than authenticated/anon/service_role).
  await db.query("BEGIN");
  const ownerVoid = await db.query("UPDATE invoices SET status='void', void_reason='owner fixture' WHERE id=$1", [i])
    .then((r) => r.rowCount, (e: unknown) => e);
  await db.query("ROLLBACK");
  assert.ok(ownerVoid instanceof Error && code("42501")(ownerVoid), `B-124 S2: owner-role void without a stop row was accepted (${String(ownerVoid)})`);
  await requireWriter(); await flag(true);
  const pay = await confirmed(f, i, 400);
  assert.equal((await stop("admin", f.lease, month, "written_off")).status, "stopped");
  for (const [role, user] of [["authenticated", USERS.admin], ["service_role", USERS.admin]] as const) {
    const reopen = await asRole(role, user, "UPDATE invoices SET status='open' WHERE id=$1", [i]);
    assert.ok(reopen instanceof Error && code("23514")(reopen), `B-124 S2: a stopped bill was reopened by ${role}`);
  }
  await db.query("UPDATE payments SET status='reversed' WHERE id=$1", [pay]);
  assert.deepEqual(await inv(i), { status: "written_off", paid: "0", balance: "1000", void_reason: null, voided_at: null });
  await flag(false);
});

test("T-PRIV: the reason is never readable by the lease's tenant or the property's owner (database level)", async () => {
  await requireWriter(); await flag(true);
  const f = await fixture(); const month = "2030-07"; const i = await invoice(f, month, 1000);
  const sentinel = randomUUID().replaceAll("-", "");
  assert.equal((await stop("admin", f.lease, month, "void", `原因 ${sentinel}`)).status, "stopped");
  for (const [label, user] of [["tenant", f.tenant.userId], ["owner", f.owner.userId]] as const) {
    const c = await open();
    const as = async <T>(fn: () => Promise<T>) => {
      await c.c.query("BEGIN");
      await c.c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [user, ORG_ID]);
      await c.c.query("SET LOCAL ROLE authenticated");
      try { return await fn(); } finally { await c.c.query("ROLLBACK"); }
    };
    const row = await as(async () => (await c.c.query<{ void_reason: string; status: string }>("SELECT void_reason, status::text FROM invoices WHERE id=$1", [i])).rows);
    assert.deepEqual(row, [{ void_reason: MARK, status: "void" }], `B-124 S2: ${label} cannot see the stopped row or sees more than the marker`);
    for (const table of ["app.b124_invoice_stops", "app.b124_stop_commands"])
      await as(() => assert.rejects(c.c.query(`SELECT * FROM ${table}`), code("42501"), `B-124 S2: stop reason readable by ${label} (${table})`));
    assert.equal(await as(async () => (await c.c.query("SELECT reason FROM audit_log WHERE row_id=$1", [i])).rowCount), 0, `B-124 S2: stop reason readable by ${label} (audit_log)`);
    await as(() => assert.rejects(c.c.query(`SELECT app.b124_stop_history($1,$1,'live',$2,$3,$4::date)`, [ORG_ID, randomUUID(), f.lease, `${month}-01`]), code("42501")));
    const readable = await as(async () => (await c.c.query<{ t: string }>(`SELECT coalesce(string_agg(t,'|'),'') t FROM (
      SELECT row_to_json(x)::text t FROM invoices x UNION ALL SELECT row_to_json(x)::text FROM invoice_lines x
      UNION ALL SELECT row_to_json(x)::text FROM leases x UNION ALL SELECT row_to_json(x)::text FROM notifications x
      UNION ALL SELECT row_to_json(x)::text FROM owner_lease_tenants x) s`)).rows[0].t);
    assert.ok(readable.length > 0, `${label} reads its own rows`);
    assert.ok(!readable.includes(sentinel), `B-124 S2: stop reason readable by ${label}`);
  }
  const ownerSession: Session = { userId: f.owner.userId, sessionId: f.owner.sessionId, email: "", name: "O", kind: "owner", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  assert.ok(!JSON.stringify(await ownerUnits(ownerSession, { v3: async () => true })).includes(sentinel), "B-124 S2: stop reason readable by owner (B-092)");
  const lines = await history("admin", f.lease, month) as { reason: string }[];
  assert.ok(lines[0].reason.includes(sentinel), "staff read the reason");
  await flag(false);
});

test("T-RACE: payment paths vs the writer — rollback only when nothing can absorb the payment; B-087's own error", async () => {
  await requireWriter(); await flag(true);
  const month = "2030-08", other = "2030-09";
  const record = (leaseId: string, amountMajor: number) => recordPayment(admin(), { leaseId, amountMajor, paidOn: "2026-08-05", last5: "12345", reference: "" });
  const pays = async (lease: string) => (await db.query("SELECT p.id, p.status::text, p.amount_minor::text a, coalesce((SELECT sum(amount_minor) FROM payment_allocations x WHERE x.payment_id=p.id),0)::text alloc FROM payments p WHERE lease_id=$1", [lease])).rows;
  // Payment first: a staff record holds the invoice rows; the writer waits, then void is refused / write-off takes the rest.
  for (const kind of ["void", "written_off"] as const) {
    const f = await fixture(); const i = await invoice(f, month, 100000);
    const a = await open();
    await a.c.query("BEGIN");
    await a.c.query("SELECT id FROM invoices WHERE id=$1 FOR UPDATE", [i]);
    const w = stop("admin", f.lease, month, kind);
    await blockedBy(a.pid, `writer behind a payment (${kind})`);
    const pay = (await a.c.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at)
      VALUES($1,$2,$3,'TWD',40000,'2030-08-05','cash','confirmed','manager_entry',$4,now()) RETURNING id::text`, [ORG_ID, f.property, f.lease, USERS.admin])).rows[0].id;
    await a.c.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,40000)", [ORG_ID, pay, i]);
    await a.c.query("COMMIT");
    const r = await w;
    if (kind === "void") assert.deepEqual(r, { status: "ineligible", code: "paid", replayed: false }, "B-124 S2: voided a bill paid while waiting");
    else assert.equal(r.amountMinor, "60000", "B-124 S2: write-off did not take the post-payment balance");
  }
  // Writer first vs a staff record with no other open bill: errors.amountTooHigh, rolled back (no payment at all).
  {
    const f = await fixture(); await invoice(f, month, 100000);
    const a = await open(); await a.c.query("BEGIN");
    await viaClient(a.c, WRITER, "admin", [randomUUID(), f.lease, `${month}-01`, "written_off", "gone", await ticks(f.lease, month)]);
    const p = record(f.lease, 500).then(v => ({ v }), e => ({ e }));
    await blockedBy(a.pid, "staff record behind the writer");
    await a.c.query("COMMIT");
    const out = await p;
    assert.ok("e" in out && (key("errors.amountTooHigh")(out.e) || key("errors.noInvoice")(out.e)), `B-124 S2: staff record after the stop was not refused: ${JSON.stringify(out)}`);
    assert.deepEqual(await pays(f.lease), [], "B-124 S2: a refused payment left a row");
  }
  // Writer first vs a staff record that another month can absorb: it confirms and allocates there.
  {
    const f = await fixture(); await invoice(f, month, 100000); const keep = await invoice(f, other, 100000);
    const a = await open(); await a.c.query("BEGIN");
    await viaClient(a.c, WRITER, "admin", [randomUUID(), f.lease, `${month}-01`, "written_off", "gone", await ticks(f.lease, month)]);
    const p = record(f.lease, 1000);
    await a.c.query("COMMIT");
    await p;
    const rows = await pays(f.lease);
    assert.equal(rows.length, 1); assert.equal(rows[0].status, "confirmed"); assert.equal(rows[0].alloc, "100000", "B-124 S2: capacity left in another month was not used");
    assert.equal((await db.query<{ n: string }>("SELECT count(*)::text n FROM payment_allocations a JOIN payments p ON p.id=a.payment_id WHERE p.lease_id=$1 AND a.invoice_id<>$2", [f.lease, keep])).rows[0].n, "0");
  }
  // A tenant report that passed the first balance check, then waited on the B-087 key: errors.amountOverUnreported.
  {
    const f = await fixture(); await invoice(f, month, 100000, { dueOffset: 5 });
    const t: Session = { userId: f.tenant.userId, sessionId: f.tenant.sessionId, email: "", name: "T", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "en", calendar: "gregorian", leaseId: f.lease, consent: f.tenant.consent };
    const a = await open(); await a.c.query("BEGIN");
    await viaClient(a.c, WRITER, "admin", [randomUUID(), f.lease, `${month}-01`, "written_off", "gone", await ticks(f.lease, month)]);
    const p = recordPayment(t, { leaseId: f.lease, amountMajor: 1000, paidOn: "2026-08-05", last5: "12345", reference: "" }).then(v => ({ v }), e => ({ e }));
    await blockedBy(a.pid, "tenant report behind the writer's B-087 key");
    await a.c.query("COMMIT");
    const out = await p;
    assert.ok("e" in out && key("errors.amountOverUnreported")(out.e), `B-124 S2: waiting tenant report did not get B-087's error: ${JSON.stringify(out)}`);
    assert.deepEqual(await pays(f.lease), []);
  }
  // Tenant report commits first: the writer refuses.
  {
    const f = await fixture(); await invoice(f, month, 100000, { dueOffset: 5 });
    const t: Session = { userId: f.tenant.userId, sessionId: f.tenant.sessionId, email: "", name: "T", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "en", calendar: "gregorian", leaseId: f.lease, consent: f.tenant.consent };
    await recordPayment(t, { leaseId: f.lease, amountMajor: 300, paidOn: "2026-08-05", last5: "12345", reference: "" });
    assert.equal((await stop("admin", f.lease, month, "written_off")).code, "pending");
  }
  // No confirmed payment of these leases is left partly unallocated.
  const leftover = await db.query("SELECT p.id FROM payments p WHERE p.status='confirmed' AND p.amount_minor <> coalesce((SELECT sum(amount_minor) FROM payment_allocations x WHERE x.payment_id=p.id),0) AND p.property_id IN (SELECT id FROM properties WHERE name LIKE 'B124 %') AND p.source<>'manager_entry'");
  assert.equal(leftover.rowCount, 0, "B-124 S2: an unallocated confirmed payment was left");
  await flag(false);
});

test("money sums: a stopped bill is never receivable (lease page, rent roll, B-087, dashboard), flag ON and OFF", async () => {
  const month = await currentMonth();
  const f = await fixture();
  const open1 = await invoice(f, month, 100000), w = await invoice(f, month, 50000, { charge: "utility" });
  await confirmed(f, w, 10000);
  await forceStatus([open1, w], "written_off");
  const fresh = await invoice(f, month, 30000, { charge: "utility" });
  for (const on of [true, false]) {
    await flag(on);
    const detail = await leaseDetail(admin(), f.lease);
    assert.ok(detail);
    if (!detail) return;
    assert.deepEqual(detail.invoices.map(x => x.id).sort(), [fresh], `B-124 S2: written-off bill counted as receivable (lease page, flag ${on})`);
    assert.equal(detail.invoices.reduce((s, x) => s + Number(x.balance), 0), 30000);
    const row = (await rentRoll(admin())).find(r => r.lease_id === f.lease);
    assert.ok(row);
    assert.equal(Number(row!.due), Number(row!.received) + Number(row!.balance), `B-124 S2: written-off bill counted as receivable (rent roll due ${row!.due}, flag ${on})`);
    const balance = (await db.query<{ b: string }>("SELECT coalesce(sum(balance_minor),0)::text b FROM invoices WHERE lease_id=$1 AND status IN ('open','partially_paid')", [f.lease])).rows[0].b;
    assert.equal(balance, "30000");
  }
  // The lease page chip reads ON only, and only while the lease owes.
  await requireWriter(); await flag(true);
  assert.equal(await leaseEndOwing(admin(), f.lease, { enabled: async () => true }), true);
  assert.equal(await leaseEndOwing(admin(), f.lease, { enabled: async () => false }), false);
  await flag(false);
});

test("T-OWNER: written-off debt never reaches the owner's 物件 list or unit page (B-092)", async () => {
  const month = await currentMonth();
  const f = await fixture();
  const i = await invoice(f, month, 10000, { dueOffset: -2 }); await confirmed(f, i, 4000);
  const s: Session = { userId: f.owner.userId, sessionId: f.owner.sessionId, email: "", name: "O", kind: "owner", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  const mine = async () => { const r = await ownerUnits(s, { v3: async () => true }); assert.equal(r.state, "ready"); return r.state === "ready" ? r.rows.find(x => x.unitId === f.unit) : undefined; };
  assert.equal((await mine())?.status, "overdue", "fixture: overdue before the stop");
  await forceStatus([i], "written_off");
  const after = await mine();
  assert.ok(after && after.status !== "overdue" && after.status !== "partial" && after.remainingMinor === null, `B-124 S2: owner sees written-off debt: ${JSON.stringify(after)}`);
  const unit = await ownerUnit(s, f.unit, null, { v3: async () => true });
  assert.equal(unit.state, "ready");
  if (unit.state === "ready") for (const m of unit.unit.months) assert.ok(m.status !== "overdue" && m.remainingMinor === null, `B-124 S2: owner sees written-off debt (unit page ${JSON.stringify(m)})`);
  // A paid invoice sharing the month keeps it paid.
  const g = await fixture(); const paid = await invoice(g, month, 5000); await confirmed(g, paid, 5000);
  await forceStatus([await invoice(g, month, 2000, { charge: "utility", dueOffset: -2 })], "written_off");
  const r = await ownerUnits({ ...s, userId: g.owner.userId, sessionId: g.owner.sessionId }, { v3: async () => true });
  assert.equal(r.state === "ready" ? r.rows.find(x => x.unitId === g.unit)?.status : null, "paid", "B-124 S2: owner sees written-off debt (paid month)");
});

test("T-STMT: a partly paid write-off keeps statement amounts and attribution; only the invoice status/version fields move", async () => {
  await requireWriter(); await flag(true);
  const month = "2030-10";
  const f = await fixture();
  const i = await invoice(f, month, 10000); await confirmed(f, i, 4000, "2030-10-05");
  const before = await calculateStatement(db, ORG_ID, f.ownerContact, month);
  assert.equal((await stop("admin", f.lease, month, "written_off")).status, "stopped");
  const after = await calculateStatement(db, ORG_ID, f.ownerContact, month);
  for (const k of ["rent", "other", "fee", "expenseTotal", "payouts", "opening", "closing"] as const) assert.equal(after[k], before[k], `B-124 S2: statement ${k} changed`);
  assert.deepEqual(after.propertyAmounts, before.propertyAmounts);
  const strip = (c: typeof before) => c.payments.map(p => p.allocations.map(a => ({ amount: a.amount_minor, attributed: a.attributed, residual: a.residual, status: a.invoice_status })));
  const money = (c: typeof before) => strip(c).flat().map(x => ({ amount: x.amount, attributed: x.attributed, residual: x.residual }));
  assert.deepEqual(money(after), money(before));
  assert.deepEqual(strip(after).flat().map(x => x.status), ["written_off"]);
  assert.notEqual(after.fingerprint, before.fingerprint, "the fingerprint moves with the invoice status/version (errors.statementPreviewChanged on generate)");
  await flag(false);
});

test("T-ROW: the money page keeps the stop visible whatever else the month holds (paid, draft, later bills)", async () => {
  await requireWriter(); await flag(true);
  const month = "2030-11";
  const ON = { v3: async () => true, leaseEnd: async () => true, now: () => new Date("2030-11-20T04:00:00Z") };
  const OFF = { ...ON, leaseEnd: async () => false };
  const row = async (lease: string, deps = ON) => { const r = await moneyMonthBills(admin(), { month }, deps); assert.equal(r.state, "ready"); return r.state === "ready" ? { row: r.rows.find(x => x.leaseId === lease), r } : { row: undefined, r }; };
  // Stopped only.
  const s = await fixture(); await invoice(s, month, 3000);
  const pre = await row(s.lease);
  assert.equal(pre.row?.leaseEnd?.ended, true); assert.equal(pre.row?.leaseEnd?.canStop, true);
  assert.equal((await stop("admin", s.lease, month, "written_off")).status, "stopped");
  const so = await row(s.lease);
  assert.equal(so.row?.status, "stopped"); assert.equal(so.row?.leaseEnd?.counted, false); assert.equal(so.row?.leaseEnd?.stop?.kind, "written_off");
  assert.equal(so.row?.leaseEnd?.stop?.amountMinor, "3000");
  assert.equal(so.r.state === "ready" && pre.r.state === "ready" ? so.r.counts.all : -1, pre.r.state === "ready" ? pre.r.counts.all - 1 : -2, "B-124 S2: a stopped-only row was counted");
  // Paid rent + voided 電費 in one month (Codex r1 repro).
  const p = await fixture(); const rent = await invoice(p, month, 26000); await confirmed(p, rent, 26000); await invoice(p, month, 1240, { charge: "utility" });
  assert.equal((await stop("admin", p.lease, month, "void")).status, "stopped");
  const pv = (await row(p.lease)).row as MoneyMonthBill;
  assert.equal(pv.status, "paid"); assert.equal(pv.totalMinor, "26000");
  assert.equal(pv.leaseEnd?.stop?.kind, "void", "B-124 S2: stop hidden behind paid");
  const log = await stopHistory(admin(), p.lease, month, { enabled: async () => true });
  assert.ok(log.state === "ready" && log.lines.length === 1 && log.lines[0].kind === "void", "B-124 S2: stop hidden behind paid (看紀錄)");
  // Collectible + stopped: a later bill for that month, and a reversal reopening the paid rent.
  await invoice(p, month, 500, { charge: "utility" });
  const pc = (await row(p.lease)).row as MoneyMonthBill;
  assert.notEqual(pc.status, "stopped"); assert.equal(pc.leaseEnd?.stop?.kind, "void"); assert.equal(pc.leaseEnd?.canStop, true);
  // Draft + stopped reads as stopped only.
  const d = await fixture(); const di = await invoice(d, month, 900); await db.query("UPDATE invoices SET status='draft' WHERE id=$1", [di]).catch(() => undefined);
  await invoice(d, month, 700);
  assert.equal((await stop("admin", d.lease, month, "written_off")).status, "stopped");
  assert.equal((await row(d.lease)).row?.status, "stopped");
  // An ended-status lease joins only for its lease-end months.
  const e = await fixture(null, "ended"); await invoice(e, month, 800);
  assert.equal((await row(e.lease)).row?.leaseEnd?.ended, true);
  // Flag OFF: no stop facts, no stopped-only row, stopped invoices absent everywhere.
  const off = await moneyMonthBills(admin(), { month }, OFF);
  assert.equal(off.state, "ready");
  if (off.state === "ready") {
    assert.ok(off.rows.every(x => x.leaseEnd === undefined && x.status !== "stopped"));
    assert.equal(off.rows.find(x => x.leaseId === s.lease), undefined);
    assert.equal(off.rows.find(x => x.leaseId === e.lease), undefined, "ended leases stay out while OFF");
  }
  await flag(false);
});

test("flag-OFF parity: with no stop and no ended lease, ON adds only the lease-end facts", async () => {
  const month = "2030-12";
  const f = await fixture(); await invoice(f, month, 4000); const g = await fixture(null); await invoice(g, month, 4000);
  const deps = { v3: async () => true, now: () => new Date("2030-12-20T04:00:00Z") };
  const off = await moneyMonthBills(admin(), { month }, { ...deps, leaseEnd: async () => false });
  const on = await moneyMonthBills(admin(), { month }, { ...deps, leaseEnd: async () => true });
  assert.equal(off.state, "ready"); assert.equal(on.state, "ready");
  if (off.state !== "ready" || on.state !== "ready") return;
  assert.deepEqual({ ...on, rows: on.rows.map(r => { const copy = { ...r }; delete copy.leaseEnd; return copy; }) }, off);
  assert.equal(on.rows.find(r => r.leaseId === f.lease)?.leaseEnd?.ended, true);
  assert.equal(on.rows.find(r => r.leaseId === g.lease)?.leaseEnd?.ended, false);
});

test("combined page (Codex code r1 BLOCKING 2): a pending report on an ended lease attaches to its lease-end bill; confirm stays", async () => {
  const month = "2031-01";
  const now = () => new Date("2031-01-20T04:00:00Z");
  const f = await fixture(null, "ended"); await invoice(f, month, 5000);
  const report = (await db.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,'TWD',5000,'2031-01-10','bank_transfer','submitted','tenant_portal',$4) RETURNING id::text`, [ORG_ID, f.property, f.lease, f.tenant.userId])).rows[0].id;
  const deps = (on: boolean) => ({
    bills: (s: Session, i: Parameters<typeof moneyMonthBills>[1]) => moneyMonthBills(s, i, { v3: async () => true, leaseEnd: async () => on, now }),
    reports: (s: Session, i: Parameters<typeof moneyMonthReports>[1]) => moneyMonthReports(s, i, { v3: async () => true, leaseEnd: async () => on, now }),
    now,
  });
  const on = await readMoneyPage(admin(), { month }, deps(true));
  assert.equal(on.reports.state, "ready", "B-124 S2: pending reports became unavailable on an ended lease (confirm controls lost)");
  assert.equal(on.bills.state, "ready");
  if (on.bills.state !== "ready" || on.reports.state !== "ready") return;
  const row = on.bills.rows.find(r => r.leaseId === f.lease);
  assert.equal(row?.status, "reported"); assert.equal(row?.leaseEnd?.ended, true);
  assert.ok(on.reports.attached.some(r => r.id === report && r.billRows.some(b => b.leaseId === f.lease && b.month === month)),
    "B-124 S2: the ended lease's pending report did not attach to its bill");
  // OFF: the ended lease stays out of both lists, and its report is an ordinary 其他回報 (today's behaviour).
  const off = await readMoneyPage(admin(), { month }, deps(false));
  assert.equal(off.reports.state, "ready");
  if (off.bills.state === "ready") assert.equal(off.bills.rows.find(r => r.leaseId === f.lease), undefined);
  if (off.reports.state === "ready") assert.ok(off.reports.other.some(r => r.id === report));
});

// PR-059 (a): the receipt lookup and the three reproduced client sequences, through the REAL sender, the real TS
// helpers and the real gateways (only the transport is simulated: a reply lost after the commit, or before delivery).
const RECEIPT = "app.b124_stop_receipt(uuid,uuid,text,uuid,uuid)";
const senderModule = async () => { try { return await import("../components/v3/m/money/stop-sender"); } catch { return assert.fail("B-124 S2: stop-sender missing"); } };
const stopReceipt: typeof import("./b124-lease-end").stopReceipt = async (...a) => {
  const m = await ts124(); assert.ok(m.stopReceipt, "B-124 S2: receipt lookup missing"); return m.stopReceipt(...a);
};

test("receipt gateway: service-only; admin/manager of the org; the caller's own commands only; never the reason; OFF disabled", async () => {
  await requireWriter(); await flag(true);
  assert.ok((await db.query<{ ok: boolean }>("SELECT to_regprocedure($1) IS NOT NULL ok", [RECEIPT])).rows[0].ok, "B-124 S2: receipt lookup missing");
  for (const [role, expected] of [["anon", false], ["authenticated", false], ["service_role", true]] as const)
    assert.equal((await db.query<{ ok: boolean }>("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, RECEIPT])).rows[0].ok, expected, role);
  const f = await fixture(); const month = "2031-02"; await invoice(f, month, 1000);
  const request = randomUUID(), sentinel = randomUUID().replaceAll("-", "");
  assert.equal((await stop("admin", f.lease, month, "written_off", sentinel, request)).status, "stopped");
  const receipt = (who: string, id = request, opts: Opts = {}) => call<Record<string, unknown>>(RECEIPT, who, [id], opts);
  const mine = await receipt("admin");
  assert.equal(mine.status, "found"); assert.equal(mine.outcome, "stopped"); assert.ok(!JSON.stringify(mine).includes(sentinel), "B-124 S2: the receipt carries the reason");
  assert.deepEqual(await receipt("manager"), { status: "none" }, "B-124 S2: a receipt is readable by another actor");
  assert.deepEqual(await receipt("admin", randomUUID()), { status: "none" });
  for (const who of ["accountant", "maintenance", "coastAdmin"]) await assert.rejects(receipt(who), code("42501"), `B-124 S2: ${who} read a receipt`);
  await assert.rejects(receipt("admin", request, { pin: ORG2_ID }), code("42501"));
  await flag(false);
  assert.deepEqual(await receipt("admin"), { status: "disabled" });
});

test("sequence 1 (PR-059 a): reply to A lost; B becomes collectible; inner flag lookups fail after the outer passed; the key stays and A replays; B stays open", async () => {
  await requireWriter(); await flag(true);
  const { createStopSender } = await senderModule();
  const { leaseEndEnabledForOrg } = await ts124();
  const f = await fixture(); const month = "2031-03"; const a = await invoice(f, month, 3000);
  let mode: "lose-reply" | "inner-throws" | "normal" = "lose-reply";
  const inner = (org: string) => mode === "inner-throws" ? leaseEndEnabledForOrg(org, { v3: async () => true, item: async () => { throw new Error("inner lookup failed"); } }) : Promise.resolve(true);
  const ids: string[] = [];
  const sender = createStopSender(async input => {
    ids.push((input as { requestId: string }).requestId);
    const result = await stopLeaseEndBill(admin(), input, { enabled: inner });
    if (mode === "lose-reply") throw new TypeError("Failed to fetch");
    return result;
  }, async id => { ids.push(id); return stopReceipt(admin(), id, { enabled: inner }); });
  const send = { leaseId: f.lease, month, kind: "written_off" as const, reason: "租客已搬走", invoiceIds: [a] };
  assert.equal(await sender.send(send), "retry");
  assert.equal((await inv(a)).status, "written_off", "fixture: the first command committed");
  const b = await invoice(f, month, 2000, { charge: "utility" });
  mode = "inner-throws";
  assert.equal(await sender.send(send), "retry");
  assert.notEqual(sender.key, null, "B-124 S2: an off answer after an unresolved send dropped the key");
  mode = "normal";
  assert.equal(await sender.send(send), "saved");
  assert.equal(new Set(ids).size, 1, "B-124 S2: a retry used a new request id");
  assert.equal((await inv(b)).status, "open", "B-124 S2: the retry stopped a bill that became collectible after the lost reply");
  assert.equal((await counts(f.lease)).commands, 1); assert.equal((await counts(f.lease)).stops, 1);
  await flag(false);
});

test("sequence 2 (PR-059 a): an ineligible receipt whose reply was lost; an edited resend shows ineligible, nothing stopped", async () => {
  await requireWriter(); await flag(true);
  const { createStopSender } = await senderModule();
  const f = await fixture(); const month = "2031-04"; const i = await invoice(f, month, 3000);
  await db.query(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,'TWD',1000,'2031-04-05','bank_transfer','submitted','tenant_portal',$4)`, [ORG_ID, f.property, f.lease, f.tenant.userId]);
  let lose = true; const enabled = async () => true;
  const sender = createStopSender(async input => {
    const r = await stopLeaseEndBill(admin(), input, { enabled }); if (lose) throw new TypeError("Failed to fetch"); return r;
  }, id => stopReceipt(admin(), id, { enabled }));
  const send = { leaseId: f.lease, month, kind: "written_off" as const, reason: "原本的原因", invoiceIds: [i] };
  assert.equal(await sender.send(send), "retry");
  lose = false;
  assert.equal(await sender.send({ ...send, reason: "改了原因" }), "ineligible", "B-124 S2: an ineligible receipt closed as success");
  assert.equal((await inv(i)).status, "open");
  assert.equal((await counts(f.lease)).commands, 1); assert.equal((await counts(f.lease)).stops, 0);
  await flag(false);
});

test("sequence 3 (PR-059 a): a transport failure before delivery, then a real forbidden: never success", async () => {
  await requireWriter(); await flag(true);
  const { createStopSender } = await senderModule();
  const enabled = async () => true;
  const f = await fixture(); const month = "2031-05"; const i = await invoice(f, month, 3000);
  // (a) A real denial at the receipt: the accountant's lookup is forbidden; nothing is sent, nothing succeeds.
  const accountantSender = createStopSender(async () => { throw new TypeError("Failed to fetch"); }, id => stopReceipt(accountant(), id, { enabled }));
  const send = { leaseId: f.lease, month, kind: "written_off" as const, reason: "x", invoiceIds: [i] };
  assert.equal(await accountantSender.send(send), "retry");
  for (let n = 0; n < 2; n++) assert.equal(await accountantSender.send(send), "retry", "B-124 S2: a real forbidden after a transport failure showed success");
  // (b) Nothing was delivered (receipt none), the fresh send with the original key is really forbidden (another org's lease).
  const foreign = (await db.query<{ id: string }>("SELECT id::text FROM leases WHERE org_id=$1 LIMIT 1", [ORG2_ID])).rows[0].id;
  let deliver = false; const ids: string[] = [];
  const adminSender = createStopSender(async input => {
    ids.push((input as { requestId: string }).requestId);
    if (!deliver) throw new TypeError("Failed to fetch");
    return stopLeaseEndBill(admin(), input, { enabled });
  }, id => stopReceipt(admin(), id, { enabled }));
  const bad = { ...send, leaseId: foreign, invoiceIds: [randomUUID()] };
  assert.equal(await adminSender.send(bad), "retry");
  deliver = true;
  assert.equal(await adminSender.send(bad), "retry", "B-124 S2: a real forbidden after a transport failure showed success");
  assert.equal(ids.length, 2); assert.equal(new Set(ids).size, 1);
  assert.equal((await inv(i)).status, "open");
  await flag(false);
});

test("single bills (MGT-157-AC8 amended, Q13 = A): only the ticked bills stop; partly paid ones only write off (AC11, Q12 = A); stale ticks refused", async () => {
  await requireWriter(); await flag(true);
  const month = "2031-06";
  const f = await fixture();
  const rent = await invoice(f, month, 10000), elec = await invoice(f, month, 1240, { charge: "utility" });
  await confirmed(f, rent, 4000);
  // The page lists both bills; 作廢 of the ticked partly paid rent is refused, of the unpaid 電費 alone allowed.
  const ON = { v3: async () => true, leaseEnd: async () => true, now: () => new Date() };
  const before = await moneyMonthBills(admin(), { month }, ON);
  const facts = before.state === "ready" ? before.rows.find(r => r.leaseId === f.lease)?.leaseEnd : undefined;
  assert.deepEqual(facts?.bills.map(b => [b.id, b.charge, b.amountMinor, b.paid]).sort(), [[rent, "rent", "6000", true], [elec, "utility", "1240", false]].sort(),
    "B-124 S2: the row does not list its bills for the dialog");
  await noStop(f.lease, "void of a ticked partly paid bill", async () =>
    assert.deepEqual(await stop("admin", f.lease, month, "void", "x", randomUUID(), {}, [rent, elec]), { status: "ineligible", code: "paid", replayed: false }));
  const request = randomUUID();
  assert.deepEqual(await stop("admin", f.lease, month, "void", "電費開錯了", request, {}, [elec]), { status: "stopped", kind: "void", invoices: 1, amountMinor: "1240", replayed: false });
  assert.equal((await inv(elec)).status, "void");
  assert.equal((await inv(rent)).status, "partially_paid", "B-124 S2: an unticked bill was stopped");
  // Same key, another ticked set: refused.
  await assert.rejects(stop("admin", f.lease, month, "void", "電費開錯了", request, {}, [elec, rent]), code("42501"), "B-124 S2: one request id named two bill sets");
  // The mixed row: the remaining rent stays collectible, and the chip names the stopped bill (R11-ROW-MIXED).
  const mixed = await moneyMonthBills(admin(), { month }, ON);
  const row = mixed.state === "ready" ? mixed.rows.find(r => r.leaseId === f.lease) : undefined;
  assert.deepEqual(row?.leaseEnd?.stop?.items, [{ charge: "utility", kind: "void" }]);
  assert.deepEqual(row?.leaseEnd?.bills.map(b => b.id), [rent]);
  // Stale ticks: a bill of another lease, or one already stopped beside a collectible one → changed; all stopped → already.
  const other = await fixture(); const foreign = await invoice(other, month, 500);
  for (const bills of [[rent, foreign], [rent, elec]])
    await noStop(f.lease, "stale tick", async () => assert.equal((await stop("admin", f.lease, month, "written_off", "x", randomUUID(), {}, bills)).code, "changed"));
  assert.equal((await stop("admin", f.lease, month, "written_off", "收不回來", randomUUID(), {}, [rent])).status, "stopped");
  assert.deepEqual(await stop("admin", f.lease, month, "written_off", "again", randomUUID(), {}, [rent, elec]), { status: "already", replayed: false });
  const lines = await history("admin", f.lease, month) as { kind: string; charge: string }[];
  assert.deepEqual(lines.map(l => [l.kind, l.charge]).sort(), [["void", "utility"], ["written_off", "rent"]]);
  await flag(false);
});
