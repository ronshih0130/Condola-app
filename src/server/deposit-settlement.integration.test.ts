import { receiptAction, readReceipts } from './b011-receipts';
import { receiptBackedFixture, clearReceiptFixtures } from './fixtures/b011-receipts';
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svc } from "./db";
import { addOrUpdateLine, depositSettlementView, finalizeSettlement, openSettlement } from "./deposit-settlement";
import { depositTopupView } from "./mf3-deposit-topup";
import type { Session } from "./types";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// B-011 S1a (design note r3, hub 20-build/receipts/b011/): the real SECURITY DEFINER gateways app.b011_open /
// app.b011_edit_draft / app.b011_send / app.b011_view through service_role, on a cloned disposable database.
// Stories MGT-107-AC1/AC3/AC4/AC5/AC7, OWN-22-AC1/AC3/AC4/AC5, TEN-48-AC1/AC2/AC4/AC5; QA B-011 #1, #3, #4, #7.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… .
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let lease: string, lease2: string, charge: string;
const sid: Record<string, string> = {};
type Answer = Record<string, unknown> & { status: string };
const code = (c: string) => (e: unknown) => ((e as { code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code) === c;
const SIGS = {
  open: "app.b011_open(uuid,uuid,text,uuid,uuid,uuid,bigint)",
  edit: "app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)",
  send: "app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,int,bigint)",
  view: "app.b011_view(uuid,uuid,text,uuid,text,uuid)",
};
const HELPERS = ["app.b011_scope(uuid,uuid,text)", "app.b011_enabled(uuid,uuid,text)", "app.b011_recheck(uuid,uuid,uuid)",
  "app.b011_admit(uuid,uuid,text,uuid)", "app.b011_replay(uuid,uuid,text,uuid,uuid,jsonb)", "app.b011_lines_json(uuid,integer,boolean)",
  "app.b011_position(uuid)", "app.b011_snapshot(uuid,integer)", "app.b011_write_guard()"];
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
  (SELECT count(*) FROM app.b011_requests)::int AS requests, (SELECT count(*) FROM public.audit_log WHERE (event_type LIKE 'deposit_settlement_%' OR event_type LIKE 'deposit_receipt_%'))::int AS audit`)).rows[0];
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
      DELETE FROM app.b011_requests; DELETE FROM app.deposit_settlement_lines; DELETE FROM app.deposit_settlement_records;`);
    for (const t of [...TABLES, "app.deposit_settlement_topups"]) await db.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}
const session = (who: keyof typeof USERS, kind: Session["kind"], role: Session["role"] = null): Session => ({ kind, role, orgId: ORG_ID, liveOrgId: ORG_ID,
  userId: USERS[who], sessionId: sid[who], name: "Synthetic", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: kind === "tenant" ? lease : null });

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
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
  const leaseOf = async (tenant: string) => (await db.query(`SELECT l.id FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id WHERE l.org_id=$1 AND c.user_id=$2 AND l.status='active' ORDER BY l.id LIMIT 1`, [ORG_ID, tenant])).rows[0]?.id as string;
  lease = await leaseOf(USERS.tenant); lease2 = await leaseOf(USERS.tenant2);
  assert.ok(lease && lease2 && lease !== lease2);
  const rule = (await db.query("SELECT id FROM public.fee_rules WHERE org_id=$1 ORDER BY id LIMIT 1", [ORG_ID])).rows[0]?.id;
  assert.ok(rule, "the seed has a fee rule");
  charge = (await db.query(`INSERT INTO public.lease_charges(org_id,lease_id,charge_type,label_key,fee_rule_id,start_date)
    VALUES ($1,$2,'add_on','synthetic',$3,current_date) RETURNING id`, [ORG_ID, lease, rule])).rows[0].id;
  for (const who of Object.keys(USERS)) {
    sid[who] = randomUUID();
    await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sid[who], USERS[who as keyof typeof USERS], randomUUID()]);
  }
  sid.revoked = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at,revoked_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours',clock_timestamp())", [sid.revoked, USERS.admin, randomUUID()]);
  sid.expired = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()-interval '1 second')", [sid.expired, USERS.admin, randomUUID()]);
});

test.after(async () => {
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("ACL (#3, #7): gateways service_role only; helpers no application EXECUTE; no application privilege on any settlement table", async () => {
  for (const sig of Object.values(SIGS)) {
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, sig])).rows[0].ok, role === "service_role", `${role} ${sig}`);
    const meta = (await db.query("SELECT prosecdef,provolatile FROM pg_proc WHERE oid=$1::regprocedure", [sig])).rows[0];
    assert.deepEqual(meta, { prosecdef: true, provolatile: "v" });
  }
  for (const sig of HELPERS)
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, sig])).rows[0].ok, false, `${role} ${sig}`);
  for (const t of TABLES) {
    assert.equal((await db.query("SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass", [t])).rows[0].relrowsecurity, true, t);
    for (const role of ["anon", "authenticated", "service_role"])
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"])
        assert.equal((await db.query("SELECT has_table_privilege($1,$2,$3) ok", [role, t, privilege])).rows[0].ok, false, `${role} ${privilege} ${t}`);
  }
});

test("flag OFF: every writer answers disabled and writes nothing; the reader returns NULL", async () => {
  await clean(); await flag(false);
  const before = await counts();
  assert.deepEqual(await open("admin", lease, "1000000"), { status: "disabled" });
  assert.deepEqual(await edit("admin", lease, randomUUID(), 1, "begin_correction"), { status: "disabled" });
  assert.deepEqual(await send("admin", lease, randomUUID(), 1, "0", "0", 0), { status: "disabled" });
  assert.equal(await view("admin", "staff", lease), null);
  assert.deepEqual(await openSettlement(session("admin", "staff", "admin"), { requestId: randomUUID(), leaseId: lease, depositHeldMinor: "1" }), { ok: false, reason: "disabled" });
  assert.deepEqual(await counts(), before);
});

test("M1 (#1, G7, MGT-107-AC3/AC4): open → lines → send; T>D is 應補, refund 0; same version for staff, tenant, owner; MO-TOPUP reads it", async () => {
  await clean(); await flag(true);
  const outside = await untouched();
  const { id, answer } = await sentSettlement(lease, "1000000", ["700000", "500000"]);
  assert.deepEqual(answer.position, { versionNo: 1, depositMinor: "1000000", totalMinor: "1200000", refundDueMinor: "0", topupDueMinor: "200000",
    refundedMinor: "0", toppedUpMinor: "0", remainingRefundMinor: "0", remainingTopupMinor: "200000" });
  const version = (await db.query("SELECT * FROM app.deposit_settlement_versions WHERE settlement_id=$1", [id])).rows[0];
  assert.deepEqual([version.deposit_held_minor, version.total_deduction_minor, version.refund_due_minor, version.topup_due_minor, version.line_count],
    ["1000000", "1200000", "0", "200000", 2]);
  const header = (await db.query("SELECT * FROM app.deposit_settlement_records WHERE id=$1", [id])).rows[0];
  assert.deepEqual([header.status, header.sent_version, header.draft_version, header.deposit_held_minor, header.confirmed_total_deduction_minor],
    ["confirmed", 1, null, "1000000", "1200000"]);
  const staff = await view("manager", "staff", lease), tenant = await view("tenant", "tenant", lease), owner = await view("owner", "owner", lease);
  assert.ok(staff && tenant && owner);
  // Spec-Change: MGT-170 / Round 37 (Ron 2026-12-06): registration links are staff-only metadata.
  assert.ok(Array.isArray(staff.versions) && Array.isArray(tenant.versions) && Array.isArray(owner.versions));
  const publicVersions = staff.versions.map(version => ({
    ...version,
    lines: version.lines.map((line: Record<string, unknown>) => {
      assert.equal(line.sourceElectricityRegistrationId, null);
      // Spec-Change: MGT-157-AC9 — which bill a deduction is for is staff-only too.
      assert.equal(line.sourceInvoiceId, null);
      const publicLine = { ...line };
      delete publicLine.sourceElectricityRegistrationId; delete publicLine.sourceInvoiceId;
      return publicLine;
    }),
  }));
  for (const portal of [tenant.versions, owner.versions]) {
    for (const version of portal) for (const line of version.lines) for (const key of ["sourceElectricityRegistrationId", "sourceInvoiceId"]) assert.equal(Object.hasOwn(line, key), false);
    assert.deepEqual(portal, publicVersions);
  }
  assert.deepEqual(tenant.position, staff.position);
  assert.equal(tenant.draft, null); assert.equal(tenant.agreedDepositMinor, null); assert.equal(owner.canEdit, false); assert.equal(staff.canEdit, true);
  // P1: the shipped MO-TOPUP reader shows the same 應補 with no change to it.
  const mo = await depositTopupView(session("tenant", "tenant"), lease, { v3: async () => true });
  assert.equal(mo.state, "ready");
  if (mo.state === "ready") assert.deepEqual([mo.view.owedMinor, mo.view.depositMinor, mo.view.deductionMinor], ["200000", "1000000", "1200000"]);
  // OQ-11 / zero outbound: no notification, ledger, owner-report, payment or invoice row.
  assert.deepEqual(await untouched(), outside);
  // MGT-107-AC7: an empty send is 「全額退還」; deposit 0 and no lines is all zero.
  const empty = await sentSettlement(lease2, "500000", []);
  assert.equal((empty.answer.position as Record<string, string>).remainingRefundMinor, "500000");
  await clean();
  const zero = await sentSettlement(lease2, "0", []);
  assert.deepEqual([(zero.answer.position as Record<string, string>).refundDueMinor, (zero.answer.position as Record<string, string>).topupDueMinor], ["0", "0"]);
});

test("M5 (#1): send recomputes under lock; any figure the user did not see is stale and writes nothing", async () => {
  await clean(); await flag(true);
  const opened = await open("admin", lease, "1000000");
  const id = opened.settlementId as string;
  const a = await edit("admin", lease, id, 1, "save_line", { category: "油漆", amount: "300000" });
  // Another staff member adds a line after the first user read revision 2.
  const b = await edit("manager", lease, id, a.revision as number, "save_line", { category: "鑰匙", amount: "50000" });
  const before = await counts();
  const stale = await send("admin", lease, id, a.revision as number, "1000000", "300000", 1);
  assert.deepEqual(stale, { status: "stale", revision: b.revision, depositMinor: "1000000", totalMinor: "350000", lineCount: 2 });
  for (const [d, t, n] of [["999999", "350000", 2], ["1000000", "349999", 2], ["1000000", "350000", 1]] as const)
    assert.equal((await send("admin", lease, id, b.revision as number, d, t, n)).status, "stale");
  assert.deepEqual(await counts(), before);
  assert.equal((await send("admin", lease, id, b.revision as number, "1000000", "350000", 2)).status, "saved");
  // Total cap: 1e15 per version, checked at send.
  await clean();
  const big = await open("admin", lease, "0");
  let rev = 1;
  for (const amount of ["1000000000000000", "1"]) rev = Number((await edit("admin", lease, big.settlementId as string, rev, "save_line", { category: "x", amount })).revision);
  assert.deepEqual(await send("admin", lease, big.settlementId as string, rev, "0", "1000000000000001", 2), { status: "invalid", reason: "total_cap" });
});

test("MGT-107-AC1 / AC7: line fields; invalid input; lease state; maintenance, tenant and owner refused (403)", async () => {
  await clean(); await flag(true);
  // Spec-Change: 1124b #320 「Split by duty」: MGT-107-AC7 as amended — the accountant cannot open; a manager opens.
  await assert.rejects(open("accountant", lease, "1000000"), code("42501"), "accountant open");
  const opened = await open("manager", lease, "1000000");
  const id = opened.settlementId as string;
  for (const x of [{ category: "", amount: "1" }, { category: "x".repeat(181), amount: "1" }, { category: "a", amount: "0" },
    { category: "a", amount: "1000000000000001" }, { category: "a", amount: "1", note: "n".repeat(4001) }, { category: "a", amount: "1", charge: randomUUID() }])
    assert.equal((await edit("admin", lease, id, 1, "save_line", x)).status, "invalid", JSON.stringify(x).slice(0, 60));
  const withCharge = await edit("admin", lease, id, 1, "save_line", { category: "  逾期未繳的租金  ", amount: "1", charge });
  assert.equal(withCharge.status, "saved");
  const line = (await db.query("SELECT item_key,reason,source_lease_charge_id FROM app.deposit_settlement_lines WHERE id=$1", [withCharge.lineId])).rows[0];
  assert.deepEqual(line, { item_key: "逾期未繳的租金", reason: "", source_lease_charge_id: charge });
  for (const who of ["maintenance", "tenant", "owner"]) {
    await assert.rejects(open(who, lease2, "1"), code("42501"), who);
    await assert.rejects(edit(who, lease, id, 2, "set_deposit", { deposit: "1" }), code("42501"), who);
    await assert.rejects(send(who, lease, id, 2, "1000000", "1", 1), code("42501"), who);
  }
  assert.deepEqual(await openSettlement(session("maintenance", "staff", "maintenance"), { requestId: randomUUID(), leaseId: lease2, depositHeldMinor: "1" }), { ok: false, reason: "forbidden" });
  // A draft lease cannot open a settlement (OQ-5).
  const draftLease = (await db.query("SELECT id FROM public.leases WHERE org_id=$1 AND status='draft' LIMIT 1", [ORG_ID])).rows[0]?.id;
  if (draftLease) assert.deepEqual(await open("admin", draftLease, "1"), { status: "state" });
  assert.deepEqual(await open("admin", lease, "5"), { status: "exists", settlementId: id }, "one live settlement per lease");
  await clean();
  assert.equal((await open("admin", lease, "-1")).status, "invalid");
  assert.equal((await open("admin", lease, "1000000000000001")).status, "invalid");
});

test("MGT-107-AC5 / C1 (R09) / A8: correction opens v2 from v1; v1 untouched; removed lines carry prior values; all parties see history", async () => {
  await clean(); await flag(true);
  const { id, rev } = await sentSettlement(lease, "1000000", ["300000", "200000"]);
  const v1 = (await db.query("SELECT row_to_json(v)::text j FROM app.deposit_settlement_versions v WHERE settlement_id=$1", [id])).rows[0].j;
  const v1Lines = (await db.query("SELECT md5(string_agg(row_to_json(l)::text,'|' ORDER BY l.id)) h FROM app.deposit_settlement_lines l WHERE settlement_id=$1 AND version_no=1", [id])).rows[0].h;
  // Editing a sent settlement without a correction is refused.
  assert.deepEqual(await edit("admin", lease, id, rev, "save_line", { category: "x", amount: "1" }), { status: "state" });
  const begin = await edit("admin", lease, id, rev, "begin_correction");
  assert.equal(begin.status, "saved"); assert.equal(begin.draftVersion, 2);
  assert.deepEqual(await edit("admin", lease, id, begin.revision as number, "begin_correction"), { status: "state" }, "one correction at a time");
  const copied = (await db.query("SELECT id,amount_minor,prior_amount_minor,copied_from_line_id FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=2 ORDER BY seq", [id])).rows;
  assert.equal(copied.length, 2);
  assert.ok(copied.every(l => l.amount_minor === l.prior_amount_minor && l.copied_from_line_id));
  // Readers keep showing v1 during the draft (P2).
  assert.equal(((await view("tenant", "tenant", lease))!.versions as unknown[]).length, 1);
  const header = (await db.query("SELECT deposit_held_minor,confirmed_total_deduction_minor FROM app.deposit_settlement_records WHERE id=$1", [id])).rows[0];
  assert.deepEqual(header, { deposit_held_minor: "1000000", confirmed_total_deduction_minor: "500000" });
  // A8: remove both lines → v2 is a full refund; removed lists both with their prior values.
  let r = Number(begin.revision);
  for (const l of copied) r = Number((await edit("admin", lease, id, r, "remove_line", { line: l.id })).revision);
  const v2 = await send("admin", lease, id, r, "1000000", "0", 0);
  assert.equal(v2.status, "saved");
  assert.equal((v2.position as Record<string, string>).remainingRefundMinor, "1000000");
  const stored = (await db.query("SELECT lines,removed FROM app.deposit_settlement_versions WHERE settlement_id=$1 AND version_no=2", [id])).rows[0];
  assert.deepEqual(stored.lines, []);
  assert.deepEqual(stored.removed.map((x: Record<string, unknown>) => x.priorAmountMinor).sort(), ["200000", "300000"]);
  assert.equal((await db.query("SELECT row_to_json(v)::text j FROM app.deposit_settlement_versions v WHERE settlement_id=$1 AND version_no=1", [id])).rows[0].j, v1);
  assert.equal((await db.query("SELECT md5(string_agg(row_to_json(l)::text,'|' ORDER BY l.id)) h FROM app.deposit_settlement_lines l WHERE settlement_id=$1 AND version_no=1", [id])).rows[0].h, v1Lines);
  for (const [who, kind] of [["tenant", "tenant"], ["owner", "owner"], ["admin", "staff"]] as const)
    assert.deepEqual(((await view(who, kind, lease))!.versions as { versionNo: number }[]).map(v => v.versionNo), [1, 2]);
  // P3: MO-TOPUP follows the new sent version (no 應補 left → none).
  assert.deepEqual(await depositTopupView(session("tenant", "tenant"), lease, { v3: async () => true }), { state: "none" });
});

test("Q1 (Ron PR-071): recorded top-ups stay; a correction shows the remaining 應退/應補 net of them, never negative", async () => {
  await clean(); await flag(true);
  const { id, rev } = await sentSettlement(lease, "1000000", ["1200000"]);
  await db.query(`INSERT INTO app.deposit_settlement_topups(org_id,lease_id,settlement_id,amount_minor,currency,minor_unit,received_on,request_id,recorded_by)
    VALUES ($1,$2,$3,200000,'TWD',2,current_date,$4,$5)`, [ORG_ID, lease, id, randomUUID(), USERS.admin]);
  const begin = await edit("admin", lease, id, rev, "begin_correction");
  const line = (await db.query("SELECT id FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=2", [id])).rows[0].id;
  const lowered = await edit("admin", lease, id, begin.revision as number, "save_line", { line, category: "清潔費", amount: "800000", note: "退租清潔" });
  const v2 = await send("admin", lease, id, lowered.revision as number, "1000000", "800000", 1);
  assert.deepEqual(v2.position, { versionNo: 2, depositMinor: "1000000", totalMinor: "800000", refundDueMinor: "200000", topupDueMinor: "0",
    refundedMinor: "0", toppedUpMinor: "200000", remainingRefundMinor: "400000", remainingTopupMinor: "0" });
  assert.equal(((await view("tenant", "tenant", lease))!.topups as unknown[]).length, 1, "the recorded top-up is still listed");
  const corrected = (await db.query("SELECT corrected_at IS NOT NULL c, prior_amount_minor FROM app.deposit_settlement_lines WHERE id=$1", [line])).rows[0];
  assert.deepEqual(corrected, { c: true, prior_amount_minor: "1200000" });
});

test("idempotency (#4): same key + payload replays; another payload, op or actor under the key conflicts; no extra rows", async () => {
  await clean(); await flag(true);
  const key = randomUUID();
  const first = await open("admin", lease, "1000000", key);
  const again = await open("admin", lease, "1000000", key);
  assert.deepEqual(again, { ...first, replayed: true });
  // Spec-Change: PR-097(a): new open replay compares command identity, never a derived amount.
  assert.deepEqual(await open("admin", lease, "999999", key), { ...first, replayed: true });
  assert.deepEqual(await open("manager", lease, "1000000", key), { status: "conflict" });
  const id = first.settlementId as string;
  assert.deepEqual(await edit("admin", lease, id, 1, "set_deposit", { deposit: "1", request: key }), { status: "conflict" });
  const lineKey = randomUUID();
  const saved = await edit("admin", lease, id, 1, "save_line", { category: "a", amount: "5", request: lineKey });
  assert.deepEqual(await edit("admin", lease, id, 1, "save_line", { category: "a", amount: "5", request: lineKey }), { ...saved, replayed: true },
    "a retried edit whose first attempt succeeded replays instead of going stale");
  const before = await counts();
  assert.deepEqual(await edit("admin", lease, id, 1, "save_line", { category: "a", amount: "6", request: lineKey }), { status: "conflict" });
  // A key already used by an MF-3 top-up conflicts too.
  const topupKey = randomUUID();
  const other = await sentSettlement(lease2, "100", ["200"]);
  await db.query(`INSERT INTO app.deposit_settlement_topups(org_id,lease_id,settlement_id,amount_minor,currency,minor_unit,received_on,request_id,recorded_by)
    VALUES ($1,$2,$3,100,'TWD',2,current_date,$4,$5)`, [ORG_ID, lease2, other.id, topupKey, USERS.admin]);
  const mid = await counts();
  assert.deepEqual(await edit("admin", lease, id, saved.revision as number, "set_deposit", { deposit: "1", request: topupKey }), { status: "conflict" });
  assert.deepEqual(await counts(), mid);
  assert.ok(before.requests > 0);
});

test("R4 / R5 (#4): one live settlement per lease whatever the basis; concurrent opens give one saved and one exists", async () => {
  await clean(); await flag(true);
  const [a, b] = await Promise.all([open("admin", lease, "1"), open("manager", lease, "2")]);
  assert.deepEqual([a.status, b.status].sort(), ["exists", "saved"]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.deposit_settlement_records WHERE lease_id=$1", [lease])).rows[0].n, 1);
  await assert.rejects(db.query(`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,document_revision,
    sent_version,draft_version,draft_deposit_minor,minor_unit) VALUES ($1,$2,'move_out','draft',1,'TWD',$3,1,0,1,1,2)`, [ORG_ID, lease, USERS.admin]), code("23505"));
  await assert.rejects(db.query(`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,document_revision,
    sent_version,draft_version,draft_deposit_minor,minor_unit) VALUES ($1,$2,'mid_term','draft',1,'TWD',$3,1,0,1,1,2)`, [ORG_ID, lease, USERS.admin]), code("23514"));
});

test("I1 / I2 / W6 (#3): no direct write as service_role; owner-context writes obey the immutability invariants", async () => {
  await clean(); await flag(true);
  const { id, rev } = await sentSettlement(lease, "1000000", ["100"]);
  const lineId = (await db.query("SELECT id FROM app.deposit_settlement_lines WHERE settlement_id=$1", [id])).rows[0].id;
  for (const sql of ["UPDATE app.deposit_settlement_lines SET amount_minor=1", "UPDATE app.deposit_settlement_records SET confirmed_total_deduction_minor=1",
    "DELETE FROM app.deposit_settlement_versions", "INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,payload,answer) VALUES (gen_random_uuid(),gen_random_uuid(),'open',gen_random_uuid(),'{}','{}')"]) {
    await db.query("BEGIN");
    try { await db.query("SET LOCAL ROLE service_role"); await assert.rejects(db.query(sql), code("42501"), sql); } finally { await db.query("ROLLBACK"); }
  }
  // Owner (the test superuser) passes the owner check but not the invariants.
  for (const [sql, params] of [
    ["UPDATE app.deposit_settlement_lines SET amount_minor=1 WHERE id=$1", [lineId]],
    ["DELETE FROM app.deposit_settlement_lines WHERE id=$1", [lineId]],
    ["UPDATE app.deposit_settlement_versions SET total_deduction_minor=1 WHERE settlement_id=$1", [id]],
    ["UPDATE app.deposit_settlement_records SET confirmed_total_deduction_minor=1, document_revision=document_revision+1 WHERE id=$1", [id]],
    ["UPDATE app.deposit_settlement_records SET status='draft', sent_version=0, document_revision=document_revision+1 WHERE id=$1", [id]],
    [`INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,seq,item_key,amount_minor,currency,reason,created_by,version_no)
      VALUES ($1,$2,$3,9,'x',1,'TWD','',$4,1)`, [ORG_ID, lease, id, USERS.admin]],
    [`INSERT INTO app.deposit_settlement_versions(org_id,lease_id,settlement_id,version_no,deposit_held_minor,total_deduction_minor,refund_due_minor,
      topup_due_minor,currency,minor_unit,line_count,lines,request_id,sent_by) VALUES ($1,$2,$3,3,0,0,0,0,'TWD',2,0,'[]',gen_random_uuid(),$4)`, [ORG_ID, lease, id, USERS.admin]],
    [`INSERT INTO app.deposit_settlement_records(org_id,lease_id,basis,status,deposit_held_minor,currency,created_by,document_revision,sent_version,
      draft_version,draft_deposit_minor,minor_unit,confirmed_total_deduction_minor,confirmed_at) VALUES ($1,$2,'move_out','confirmed',1,'TWD',$3,1,1,NULL,NULL,2,1,now())`, [ORG_ID, lease2, USERS.admin]],
    ["DELETE FROM app.deposit_settlement_revisions WHERE settlement_id=$1", [id]],
  ] as const) await assert.rejects(db.query(sql, params as unknown as unknown[]), (e: unknown) => ["23514", "42501"].includes((e as { code?: string }).code ?? ""), sql.slice(0, 70));
  // During a correction draft, the v1 line is still immutable (only the open draft's lines may change).
  const begin = await edit("admin", lease, id, rev, "begin_correction");
  assert.equal(begin.status, "saved");
  await assert.rejects(db.query("UPDATE app.deposit_settlement_lines SET amount_minor=2 WHERE id=$1", [lineId]), code("23514"));
  const draftLine = (await db.query("SELECT id FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=2", [id])).rows[0].id;
  for (const sql of ["UPDATE app.deposit_settlement_lines SET version_no=1 WHERE id=$1", "UPDATE app.deposit_settlement_lines SET prior_amount_minor=7 WHERE id=$1",
    "UPDATE app.deposit_settlement_lines SET seq=99 WHERE id=$1"])
    await assert.rejects(db.query(sql, [draftLine]), code("23514"), sql);
});

test("D1 / D2 / D3 / D5 (#7): cross-org, mismatched tuple or pins, revoked or expired sessions, a caller-set org pin: all 42501, nothing written", async () => {
  await clean(); await flag(true);
  const before = await counts();
  await assert.rejects(open("coastAdmin", lease, "1"), code("42501"), "cross-org staff");
  await assert.rejects(open("admin", lease, "1", randomUUID(), { org: ORG2_ID, pin: ORG2_ID }), code("42501"), "org-A staff on org B");
  await assert.rejects(open("admin", lease, "1", randomUUID(), { env: "sandbox" }), code("42501"), "live org called as sandbox");
  await assert.rejects(open("admin", lease, "1", randomUUID(), { live: ORG2_ID }), code("42501"), "wrong live org");
  await assert.rejects(open("admin", lease, "1", randomUUID(), { pin: ORG2_ID }), code("42501"), "pin mismatch");
  await assert.rejects(open("admin", lease, "1", randomUUID(), { envPin: "sandbox" }), code("42501"), "env pin mismatch");
  await assert.rejects(open("admin", lease, "1", randomUUID(), { sub: USERS.manager }), code("42501"), "claim is another user");
  await assert.rejects(open("admin", lease, "1", randomUUID(), { sub: null }), code("42501"), "no claim");
  sid.adminSaved = sid.admin;
  for (const s of ["revoked", "expired"]) {
    sid.admin = sid[s];
    try { await assert.rejects(open("admin", lease, "1"), code("42501"), s); } finally { sid.admin = sid.adminSaved; }
  }
  // A lease of another org, through this org's admin.
  const foreign = (await db.query("SELECT id FROM public.leases WHERE org_id=$1 LIMIT 1", [ORG2_ID])).rows[0]?.id;
  if (foreign) assert.equal((await open("admin", foreign, "1")).status, "invalid");
  assert.deepEqual(await counts(), before);
  // Readers: a tenant of another lease and an owner of another property are refused.
  await sentSettlement(lease, "1", []);
  await assert.rejects(view("tenant2", "tenant", lease), code("42501"));
  await assert.rejects(view("owner2", "owner", lease), code("42501"));
  await assert.rejects(view("maintenance", "staff", lease), code("42501"));
  assert.equal((await depositSettlementView(session("tenant2", "tenant"), lease)).state, "forbidden");
});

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

test("W7 (R01, #7): a session that expires while waiting on its membership lock is refused after the wait; nothing written", async () => {
  await clean(); await flag(true);
  const short = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '800 milliseconds')", [short, USERS.admin, randomUUID()]);
  sid.short = short;
  const before = await counts();
  const out = await holdAndCall("SELECT 1 FROM public.org_members WHERE org_id=$1 AND user_id=$2 FOR NO KEY UPDATE", [ORG_ID, USERS.admin],
    o => gw("open", "short", [randomUUID(), lease, "1"], { ...o, sub: USERS.admin }), 1600);
  assert.equal(out.ok, false);
  if (!out.ok) assert.ok(code("42501")(out.e), String(out.e));
  assert.deepEqual(await counts(), before);
});

test("W1 / W2 (#7): revocation or deactivation committed while the writer waits is seen after the wait", async () => {
  await clean(); await flag(true);
  const before = await counts();
  sid.doomed = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sid.doomed, USERS.manager, randomUUID()]);
  const revoke = await holdAndCall("UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1", [sid.doomed],
    o => gw("open", "doomed", [randomUUID(), lease, "1"], { ...o, sub: USERS.manager }), 400);
  assert.equal(revoke.ok, false);
  // Spec-Change: 1124b #320 「Split by duty」: deactivate a manager (an accountant is refused open anyway, which would make this vacuous).
  const deactivate = await holdAndCall("UPDATE public.org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.manager],
    o => gw("open", "manager", [randomUUID(), lease, "1"], o), 400);
  assert.equal(deactivate.ok, false);
  await db.query("UPDATE public.org_members SET status='active' WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.manager]);
  assert.deepEqual(await counts(), before);
});

test("W8 (R08, #7): a writer that waits on a referenced charge row is evaluated after the wait; an expired session writes nothing", async () => {
  await clean(); await flag(true);
  const opened = await open("admin", lease, "1");
  const short = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '800 milliseconds')", [short, USERS.admin, randomUUID()]);
  sid.short2 = short;
  const before = await counts();
  const out = await holdAndCall("SELECT 1 FROM public.lease_charges WHERE id=$1 FOR UPDATE", [charge],
    o => gw("edit", "short2", [randomUUID(), lease, opened.settlementId, "1", "save_line", null, "租金", "1", null, charge, null], { ...o, sub: USERS.admin }), 1600);
  assert.equal(out.ok, false);
  if (!out.ok) assert.ok(code("42501")(out.e), String(out.e));
  assert.deepEqual(await counts(), before);
});

test("closing recheck (R08, #7): an implicit wait after the writes that outlives the session rolls back every row of the call", async () => {
  await clean(); await flag(true);
  const short = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '600 milliseconds')", [short, USERS.admin, randomUUID()]);
  sid.late = short;
  // Test-only: an AFTER INSERT trigger on revisions sleeps 1 s, i.e. a wait between admission and the closing recheck.
  await db.query(`CREATE FUNCTION public.b011_test_slow() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $f$`);
  await db.query("CREATE TRIGGER b011_test_slow AFTER INSERT ON app.deposit_settlement_revisions FOR EACH ROW EXECUTE FUNCTION public.b011_test_slow()");
  try {
    const before = await counts();
    const auditFloor = (await db.query("SELECT coalesce(max(id),0)::bigint m FROM public.audit_log")).rows[0].m;
    await assert.rejects(gw("open", "late", [randomUUID(), lease, "1"], { sub: USERS.admin }), code("42501"));
    assert.deepEqual(await counts(), before, "header, revision, audit and request rows all rolled back");
    assert.equal((await db.query("SELECT count(*)::int n FROM public.audit_log WHERE id>$1", [auditFloor])).rows[0].n, 0);
  } finally {
    await db.query("DROP TRIGGER b011_test_slow ON app.deposit_settlement_revisions");
    await db.query("DROP FUNCTION public.b011_test_slow()");
  }
});

test("audit (#3): one audit row and one revision per accepted write, none per refusal; snapshots replay the draft", async () => {
  await clean(); await flag(true);
  const c0 = await counts();
  const auditFloor = (await db.query("SELECT coalesce(max(id),0)::bigint m FROM public.audit_log")).rows[0].m;
  const opened = await open("admin", lease, "1000");
  const id = opened.settlementId as string;
  const a = await edit("admin", lease, id, 1, "save_line", { category: "a", amount: "10" });
  await edit("admin", lease, id, 1, "save_line", { category: "b", amount: "10" }); // stale
  // Spec-Change: PR-097(a), MGT-110-AC6: only a receipt can refresh the deposit.
  assert.equal((await edit("admin", lease, id, a.revision as number, "set_deposit", { deposit: "2000" })).status,"invalid");
  const staff=session("admin","staff","admin"), source=await readReceipts(staff,async()=>lease);
  const receipt=await receiptAction(staff,async()=>({action:'record',form:{requestId:randomUUID(),leaseId:lease,amountMinor:'1000',receivedOn:'2026-11-26',confirm:{allowOver:true,sourceRevision:source.sourceRevision as string,agreedMinor:source.agreedMinor as string}}}));
  assert.equal(receipt.status,'saved');
  const revision=(await db.query('SELECT document_revision FROM app.deposit_settlement_records WHERE id=$1',[id])).rows[0].document_revision;
  const s = await send("admin", lease, id, revision, "2000", "10", 1);
  assert.equal(s.status, "saved");
  const c1 = await counts();
  assert.deepEqual([c1.audit - c0.audit, c1.revisions - c0.revisions, c1.requests - c0.requests], [4, 4, 4]);
  const audits = (await db.query(`SELECT event_type,actor_user_id,actor_role,request_id IS NOT NULL k FROM public.audit_log WHERE (event_type LIKE 'deposit_settlement_%' OR event_type LIKE 'deposit_receipt_%') AND id>$1 ORDER BY id`, [auditFloor])).rows;
  assert.deepEqual(audits.map(x => x.event_type), ["deposit_settlement_opened", "deposit_settlement_line_saved", "deposit_receipt_recorded", "deposit_settlement_sent"]);
  assert.ok(audits.every(x => x.actor_user_id === USERS.admin && x.actor_role === "admin" && x.k));
  const snaps = (await db.query("SELECT revision,snapshot FROM app.deposit_settlement_revisions WHERE settlement_id=$1 ORDER BY revision", [id])).rows;
  assert.deepEqual(snaps.map(x => x.snapshot.totals.totalMinor), ["0", "10", "10", "10"]);
  assert.deepEqual(snaps.map(x => x.snapshot.totals.depositMinor), ["1000", "1000", "2000", "2000"]);
});

test("TS wrappers: staff writers and the reader map gateway answers; maintenance is forbidden before SQL", async () => {
  await clean(); await flag(true);
  const admin = session("admin", "staff", "admin");
  // Spec-Change: PR-097(a): seed source separately; adapter sends no deposit.
  await receiptBackedFixture(db,"b011_open",[ORG_ID,ORG_ID,"live",sid.admin,randomUUID(),lease,"1000000"],USERS.admin);
  const o = await openSettlement(admin, { requestId: randomUUID(), leaseId: lease });
  assert.equal(o.ok, true);
  if (!o.ok) return;
  // Spec-Change: 1124b #320 「Split by duty」: the accountant's edit is forbidden; a manager edits.
  assert.deepEqual(await addOrUpdateLine(session("accountant", "staff", "accountant"), { requestId: randomUUID(), leaseId: lease, settlementId: o.settlementId,
    expectedRevision: o.revision, op: "save_line", category: "清潔費", amountMinor: "1200000" }), { ok: false, reason: "forbidden" });
  const l = await addOrUpdateLine(session("manager", "staff", "manager"), { requestId: randomUUID(), leaseId: lease, settlementId: o.settlementId,
    expectedRevision: o.revision, op: "save_line", category: "清潔費", amountMinor: "1200000", ownerPart: "company" });
  assert.equal(l.ok, true);
  if (!l.ok) return;
  // Spec-Change: MGT-236-AC3, AC11: before sending, staff say who holds the deposit and what a typed deduction is for.
  const k = await addOrUpdateLine(session("manager", "staff", "manager"), { requestId: randomUUID(), leaseId: lease, settlementId: o.settlementId, expectedRevision: l.revision, op: "set_keeper", keeper: "company" });
  assert.equal(k.ok, true);
  if (!k.ok) return;
  const f = await finalizeSettlement(session("manager", "staff", "manager"), { requestId: randomUUID(), leaseId: lease, settlementId: o.settlementId,
    expectedReceiptSourceRevision: "1", expectedRevision: k.revision, expectedDepositMinor: "1000000", expectedTotalDeductionMinor: "1200000", expectedLineCount: 1 });
  assert.equal(f.ok, true);
  if (f.ok) assert.equal(f.position?.remainingTopupMinor, "200000");
  const read = await depositSettlementView(session("owner", "owner"), lease);
  assert.equal(read.state, "ready");
  if (read.state === "ready") assert.equal(read.view.position?.topupDueMinor, "200000");
  assert.deepEqual(await depositSettlementView(session("tenant2", "tenant"), lease2), { state: "none" });
});
