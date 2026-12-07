import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  billHistoryMarks, invoiceRecordHistory, leaseRecordHistory, parseRecordHistory, parseRecordHistoryAfter, paymentRecordHistory, RECORD_HISTORY_FIELDS, RECORD_HISTORY_PAGE,
} from "./b076-record-history";
import type { Session } from "./types";

// B-076 S3 (MGT-136-AC1, AC3, AC4; design note r2 §2): flag first, native-role defence before any transaction, strict
// projection parsing and the staff reason mask. Synthetic data only.
const read = (p: string) => readFileSync(p, "utf8");
const ORG = "00000000-0000-4000-8000-000000000001", P = "00000000-0000-4000-8000-0000000000a1";
const base: Session = { kind: "staff", role: "manager", orgId: ORG, liveOrgId: ORG, userId: "00000000-0000-4000-8000-000000000002",
  sessionId: "00000000-0000-4000-8000-000000000003", name: "Synthetic", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const as = (role: Session["role"], extra: Partial<Session> = {}): Session => ({ ...base, role, ...extra });
const on = async () => true, off = async () => false;
const never = (async () => { throw new Error("no transaction expected"); }) as never;
const row = (extra: Record<string, unknown> = {}) => ({
  id: "41", occurredAt: "2026-11-22T10:05:00+00:00", at: "2026/11/22 18:05", table: "payments", action: "update", event: null,
  actorKind: "staff", actorRole: "manager", actorName: "王怡君", changes: [{ field: "payments.status", from: "submitted", to: "rejected" }], other: true, ...extra,
});
const staffPage = (rows: unknown[]) => ({ kind: "payment", projection: "staff", currency: "TWD", rows, next: null });
const accPage = (rows: unknown[]) => ({ kind: "payment", projection: "accountant", currency: "TWD", rows, next: null });
const accRow = row();
function client(result: unknown, seen: { sql: string; args?: unknown[] }[] = []) {
  return (async (_user: string, callback: (c: unknown) => Promise<unknown>) =>
    callback({ query: async (sql: string, args?: unknown[]) => { seen.push({ sql, args }); return { rows: (sql.includes("app.b076_record_history") || sql.includes("app.j32_bill_history_marks")) ? [{ result }] : [] }; } })) as never;
}

test("flag first: OFF answers off before the guard or any transaction, for both kinds", async () => {
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    assert.deepEqual(await paymentRecordHistory(as(role), P, {}, { enabled: off, transaction: never }), { state: "off" });
    assert.deepEqual(await leaseRecordHistory(as(role), P, {}, { enabled: off, transaction: never }), { state: "off" });
  }
  // A throwing flag lookup is OFF through recordHistoryEnabledForOrg; a throwing injected predicate is unavailable, never data.
  assert.deepEqual(await paymentRecordHistory(as("admin"), P, {}, { enabled: async () => { throw new Error("x"); }, transaction: never }), { state: "unavailable" });
});

test("decision 2 in TS before any transaction: payment = admin/manager/accountant; lease = admin/manager", async () => {
  for (const role of ["maintenance", null] as const)
    assert.deepEqual(await paymentRecordHistory(as(role), P, {}, { enabled: on, transaction: never }), { state: "forbidden" }, String(role));
  for (const role of ["accountant", "maintenance", null] as const)
    assert.deepEqual(await leaseRecordHistory(as(role), P, {}, { enabled: on, transaction: never }), { state: "forbidden" }, String(role));
  for (const kind of ["tenant", "owner"] as const)
    assert.deepEqual(await paymentRecordHistory(as(null, { kind }), P, {}, { enabled: on, transaction: never }), { state: "forbidden" }, kind);
  for (const extra of [{ needsSandbox: true }, { environment: "x" as never }, { sessionId: "nope" }, { liveOrgId: "nope" }])
    assert.deepEqual(await paymentRecordHistory(as("admin", extra), P, {}, { enabled: on, transaction: never }), { state: "forbidden" }, JSON.stringify(extra));
  assert.deepEqual(await paymentRecordHistory(as("admin"), "not-a-uuid", {}, { enabled: on, transaction: never }), { state: "forbidden" });
});

test("the gateway call: pinned org/env, the kind, the cursor and the page size; one statement", async () => {
  const seen: { sql: string; args?: unknown[] }[] = [];
  const data = await paymentRecordHistory(as("manager"), P, { after: "77" }, { enabled: on, transaction: client(staffPage([{ ...row(), reason: null }]), seen) });
  assert.equal(data.state, "ready");
  const call = seen.find(s => s.sql.includes("app.b076_record_history"))!;
  assert.deepEqual(call.args, [ORG, ORG, "live", base.sessionId, "payment", P, "77", RECORD_HISTORY_PAGE]);
  assert.ok(seen.some(s => s.sql.includes("set_config('app.active_org_id'")));
  const lease: { sql: string; args?: unknown[] }[] = [];
  await leaseRecordHistory(as("admin"), P, { after: "0" }, { enabled: on, transaction: client({ ...staffPage([]), kind: "lease" }, lease) });
  assert.deepEqual(lease.find(s => s.sql.includes("app.b076_record_history"))!.args!.slice(4, 7), ["lease", P, null]);
  assert.equal(RECORD_HISTORY_PAGE, 25);
  assert.equal(parseRecordHistoryAfter("12"), "12");
  for (const bad of ["0", "-1", "1e3", "9223372036854775808", 12, null]) assert.equal(parseRecordHistoryAfter(bad), undefined, String(bad));
});

test("staff reason: masked like the company log; a redundant code or nothing reads as empty", async () => {
  const reason = "Tenant phone 0912345678; email private.person@example.test; ID A123456789";
  const data = await paymentRecordHistory(as("manager"), P, {}, { enabled: on, transaction: client(staffPage([{ ...row(), reason }, { ...row({ id: "40" }), reason: "update" }, { ...row({ id: "39" }), reason: null }])) });
  if (data.state !== "ready") assert.fail(data.state);
  assert.ok(data.rows[0].reason!.includes("•"));
  for (const s of ["0912345678", "private.person@example.test", "A123456789"]) assert.ok(!data.rows[0].reason!.includes(s), s);
  assert.deepEqual(data.rows.slice(1).map(r => r.reason), ["", ""]);
});

test("accountant: the accountant projection only; a reason key, a staff projection or a lease kind is unavailable", async () => {
  const ok = await paymentRecordHistory(as("accountant"), P, {}, { enabled: on, transaction: client(accPage([accRow])) });
  if (ok.state !== "ready") assert.fail(ok.state);
  assert.equal("reason" in ok.rows[0], false);
  for (const bad of [accPage([{ ...accRow, reason: "x" }]), staffPage([{ ...row(), reason: null }]), { ...accPage([accRow]), kind: "lease" }])
    assert.deepEqual(await paymentRecordHistory(as("accountant"), P, {}, { enabled: on, transaction: client(bad) }), { state: "unavailable" });
  // A manager's reader never accepts the accountant projection either.
  assert.deepEqual(await paymentRecordHistory(as("manager"), P, {}, { enabled: on, transaction: client(accPage([accRow])) }), { state: "unavailable" });
});

test("strict parsing: unknown fields, wrong tables, bad shapes and extra keys are refused; NULL is off", () => {
  const amended = parseRecordHistory(accPage([{ ...accRow, changes: [{ field: "payments.payer_account_last5", from: null, to: "13579" }, { field: "payments.reference", from: null, to: "轉帳備註 7781" }] }]), "payment", "accountant")!;
  assert.deepEqual(amended.rows[0].changes.map(c => c.to), ["13579", "轉帳備註 7781"]);
  const good = { ...row(), reason: null };
  assert.equal(parseRecordHistory(null, "payment", "staff"), null);
  const bad: unknown[] = [
    staffPage([{ ...good, changes: [{ field: "payments.proof_file_id", from: null, to: "00000000-0000-4000-8000-0000000000f1" }] }]),
    staffPage([{ ...good, changes: [{ field: "payments.payer_account_last5", from: "11111", to: "2222x" }] }]),
    staffPage([{ ...good, changes: [{ field: "payments.reference", from: null, to: "line\nbreak" }] }]),
    staffPage([{ ...good, changes: [{ field: "payments.amount_minor", from: "1,000", to: "2" }] }]),
    staffPage([{ ...good, changes: [{ field: "leases.due_day", from: "5", to: "6" }] }]),
    staffPage([{ ...good, table: "leases" }]),
    staffPage([{ ...good, table: "contacts" }]),
    staffPage([{ ...good, extra: 1 }]),
    staffPage([{ ...good, actorRole: "owner" }]),
    staffPage([{ ...good, actorKind: "system", actorName: "x" }]),
    staffPage([{ ...good, event: "Not A Code" }]),
    staffPage([{ ...good, at: "2026-11-22 18:05" }]),
    { ...staffPage([good]), currency: "twd" },
    { ...staffPage([good]), next: "0" },
    { ...staffPage([good]), extra: true },
  ];
  for (const value of bad) assert.throws(() => parseRecordHistory(value, "payment", "staff"), JSON.stringify(value).slice(0, 120));
  const parsed = parseRecordHistory(staffPage([good]), "payment", "staff")!;
  assert.deepEqual(parsed.rows[0].changes, [{ field: "payments.status", from: "submitted", to: "rejected" }]);
});

test("the allowlist matches the gateway's: named fields plus the amended last five and reference; never a screenshot, note or contact column", () => {
  const sql = read("supabase/migrations/20261122100000_b076_record_history.sql");
  const listed = [...sql.slice(sql.indexOf("WITH allow(tbl,col) AS (VALUES"), sql.indexOf("), h AS MATERIALIZED"))
    .matchAll(/\('([a-z_]+)','([a-z_0-9]+)'\)/g)].map(m => `${m[1]}.${m[2]}`).sort();
  const ours = [...Object.keys(RECORD_HISTORY_FIELDS.payment), ...Object.keys(RECORD_HISTORY_FIELDS.lease)].sort();
  assert.deepEqual(listed, ours);
  for (const field of ours.filter(f => f !== "payments.payer_account_last5" && f !== "payments.reference"))
    assert.doesNotMatch(field, /reason|reference|last5|note|description|label|name|email|phone|file|proof|bank|tax|legal|id$/, field);
  assert.ok(ours.includes("payments.payer_account_last5") && ours.includes("payments.reference"), "MGT-136-AC4 as amended");
  assert.ok(!ours.some(f => /proof|file/.test(f)), "the transfer screenshot is never a field");
  // The accountant projection never selects the reason (CASE WHEN staff), and no snapshot is returned whole.
  assert.match(sql, /CASE WHEN staff THEN a\.reason END AS reason/);
  const returned = sql.slice(sql.indexOf(" SELECT jsonb_build_object('kind'"), sql.indexOf(" INTO result;"));
  assert.doesNotMatch(returned, /old_row|new_row|email|phone/);
});

test("MGT-136-AC1: invoice accountant reason is masked, and only invoice-specific fields are accepted", async () => {
  const invoice = { ...row(), table: "invoices", changes: [{ field: "invoices.status", from: "open", to: "void" }], reason: "Synthetic correction 0912345678" };
  const payload = { ...accPage([invoice]), kind: "invoice" };
  const parsed = parseRecordHistory(payload, "invoice", "accountant")!;
  assert.match(parsed.rows[0].reason!, /Synthetic correction.*•/);
  assert.doesNotMatch(parsed.rows[0].reason!, /0912345678/);
  assert.throws(() => parseRecordHistory({ ...payload, rows: [{ ...invoice, changes: [{ field: "invoices.void_reason", from: null, to: "x" }] }] }, "invoice", "accountant"));
  assert.throws(() => parseRecordHistory({ ...accPage([{ ...row(), reason: null }]) }, "payment", "accountant"));
  assert.throws(() => parseRecordHistory({ ...accPage([{ ...row({ table: "leases", changes: [] }), reason: null }]), kind: "lease" }, "lease", "accountant"));
  const seen: { sql: string; args?: unknown[] }[] = [];
  const data = await invoiceRecordHistory(as("accountant"), P, { after: "77" }, { enabled: async () => assert.fail("invoice gate lives in SQL"), transaction: client(payload, seen) });
  assert.equal(data.state, "ready");
  assert.deepEqual(seen.find(s => s.sql.includes("app.b076_record_history"))!.args!.slice(4, 7), ["invoice", P, "77"]);
  assert.deepEqual(await invoiceRecordHistory(as("manager"), P, {}, { transaction: client(null) }), { state: "off" });
  assert.equal((await invoiceRecordHistory(as("manager"), P, {}, { transaction: (async () => { throw Object.assign(new Error(), { code: "42501" }); }) as never })).state, "forbidden");
});

test("MGT-136-AC1: marks use one scoped batch; NULL, failures and unexpected IDs yield an empty set", async () => {
  const seen: { sql: string; args?: unknown[] }[] = [];
  assert.deepEqual(await billHistoryMarks(as("accountant"), [P], { transaction: client([P], seen) }), new Set([P]));
  assert.deepEqual(seen.filter(s => s.sql.includes("app.j32_bill_history_marks")).map(s => s.args), [[ORG, ORG, "live", base.sessionId, [P]]]);
  for (const value of [null, [ORG], "bad"]) assert.deepEqual(await billHistoryMarks(as("admin"), [P], { transaction: client(value) }), new Set());
  assert.deepEqual(await billHistoryMarks(as("admin"), [P], { transaction: never }), new Set());
  assert.deepEqual(await billHistoryMarks(as("admin"), [], { transaction: never }), new Set());
});

test("MGT-136-AC1: invoice fields match the gateway allowlist exactly", () => {
  const sql = read("supabase/migrations/20261215100000_j32_bill_history.sql");
  const fields = [...sql.slice(sql.indexOf("WITH allow(tbl,col) AS (VALUES"), sql.indexOf("), h AS MATERIALIZED"))
    .matchAll(/\('invoices','([a-z_0-9]+)'\)/g)].map(m => `invoices.${m[1]}`).sort();
  assert.deepEqual(fields, Object.keys(RECORD_HISTORY_FIELDS.invoice).sort());
});
