import assert from "node:assert/strict";
import test from "node:test";
import { fullBillRequestId, generateFullBills } from "./j32-full-bill-generate";
import { fullBillRequest, fullBillView, type FullBillRequestRow } from "./j32-full-bill-view";
import { parseFullBillRow } from "./j32-full-bill-preview";
import type { Session } from "./types";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session: Session = { userId: id(90), sessionId: id(91), orgId: id(99), liveOrgId: id(99), environment: "live",
  kind: "staff", role: "admin", locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "", email: "" };
const month = "2030-12";
const digest = "a".repeat(64);
const row = (n: number) => ({ leaseId: id(n), digest });
const raw = (n: number, state: string, reason: string | null, parts: object[], totalMinor: string | null, planDigest: string | null = digest) =>
  ({ leaseId: id(n), place: "房屋", tenant: null, state, reason, currency: "TWD", parts, totalMinor, digest: planDigest });
const rent = { kind: "rent", state: "ready", amountMinor: "10000" };
const deferred = { kind: "electricity", state: "deferred", amountMinor: null };
const pending = { kind: "other", state: "pending_confirmation", amountMinor: null };

test("MGT-169-AC7: same org/month/lease/digest gives the same UUID; any tuple change gives a different UUID", () => {
  const request = fullBillRequestId(session.orgId, month, id(1), digest);
  assert.match(request, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(request, fullBillRequestId(session.orgId, month, id(1), digest));
  assert.notEqual(request, fullBillRequestId(session.orgId, month, id(1), "b".repeat(64)));
  assert.notEqual(request, fullBillRequestId(id(98), month, id(1), digest));
  assert.notEqual(request, fullBillRequestId(session.orgId, "2030-11", id(1), digest));
  assert.notEqual(request, fullBillRequestId(session.orgId, month, id(2), digest));
});

test("MGT-169-AC6 amended: deferred/pending-only, voided, and generated rows are not sent; partially ready is sent", async () => {
  const rows = [
    raw(1, "ready", null, [rent, deferred, pending], "10000"),
    raw(2, "ready", null, [deferred, pending], "0"),
    raw(3, "unsupported", "voided_month", [], null, null),
    raw(4, "generated", null, [{ ...rent, state: "already_issued" }], "10000", null),
  ].map(parseFullBillRow);
  const request = fullBillRequest(fullBillView({ state: "ready", month, rows }));
  assert.deepEqual(request, { month, rows: [row(1)] });
  const sent: FullBillRequestRow[] = [];
  await generateFullBills(session, request, { issue: async (_s, _m, r) => { sent.push(r); return { status: "created" }; } });
  assert.deepEqual(sent, [row(1)]);
});

test("MGT-169-AC7: one failure does not stop other leases; mixed results and replay IDs", async () => {
  const sent: { row: FullBillRequestRow; request: string }[] = [];
  const replies = [{ status: "created" }, { status: "rejected_conflict" }, { status: "created", replay: true },
    { status: "already_issued" }, { status: "unsupported", reason: "payer_missing" }, null, { status: "created" }];
  const result = await generateFullBills(session, { month, rows: [...replies.map((_, i) => row(i + 1)), row(1), { leaseId: id(9), digest: null }] }, {
    issue: async (s, m, r, request) => {
      assert.equal(s.orgId, session.orgId); assert.equal(m, month); sent.push({ row: r, request });
      const reply = replies[sent.length - 1];
      if (!reply) throw new Error("writer failed");
      return reply;
    },
  });
  assert.deepEqual(result, { outcomes: [
    { leaseId: id(1), status: "issued" }, { leaseId: id(2), status: "failed", code: "rejected_conflict" },
    { leaseId: id(3), status: "replayed" }, { leaseId: id(4), status: "already_issued" },
    { leaseId: id(5), status: "failed", code: "payer_missing" }, { leaseId: id(6), status: "failed", code: "error" },
    { leaseId: id(7), status: "issued" },
  ], totals: { generated: 4, failed: 3 } });
  assert.equal(sent.length, 7);
  await generateFullBills(session, { month, rows: [row(2)] }, {
    issue: async (_s, _m, r, request) => { assert.deepEqual(r, sent[1].row); assert.equal(request, sent[1].request); return { status: "created" }; },
  });
});

test("MGT-169-AC8: existing role/scope gate stops non-admitted sessions before the writer", async () => {
  for (const s of [{ ...session, role: "manager" }, { ...session, role: "maintenance" }, { ...session, kind: "tenant" },
    { ...session, liveOrgId: id(98) }, { ...session, needsSandbox: true }] as Session[]) {
    await assert.rejects(generateFullBills(s, { month, rows: [row(1)] }, { issue: async () => assert.fail("writer was reached") }), /errors.forbidden/);
  }
});

test("MGT-169-AC7: the real gateway adapter opens one service transaction per lease with session scope and the pinned digest", async () => {
  const calls: { sql: string; params?: unknown[]; tx: number }[] = [];
  let transactions = 0;
  const transaction = (async (actor: string, fn: (client: never) => Promise<unknown>, options: unknown) => {
    assert.equal(actor, session.userId);
    assert.deepEqual(options, { isolation: "read committed" });
    const tx = ++transactions;
    return fn({ query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params, tx });
      if (sql.includes("current_user")) return { rows: [{ role: "service_role" }] };
      if (sql.includes("j32_full_bill_issue")) return { rows: [{ r: { status: "created", replay: false } }] };
      return { rows: [] };
    } } as never);
  }) as never;
  const result = await generateFullBills(session, { month, rows: [row(1), row(2)] }, { transaction });
  assert.deepEqual(result.totals, { generated: 2, failed: 0 });
  assert.equal(transactions, 2);
  for (let tx = 1; tx <= 2; tx++) {
    const seen = calls.filter(c => c.tx === tx);
    assert.deepEqual(seen.find(c => c.sql.includes("app.active_org_id"))?.params, [session.orgId, session.environment]);
    // The service-role switch is asService's (b109b-run-split); the DB test j32-full-bill-issue proves the real call.
    const gateway = seen.find(c => c.sql.includes("j32_full_bill_issue"));
    assert.deepEqual(gateway?.params, [session.orgId, session.liveOrgId, session.environment, session.sessionId,
      fullBillRequestId(session.orgId, month, id(tx), digest), id(tx), `${month}-01`, digest]);
  }
});

test("S2c round 2: requests beyond the 2000 row cap never reach the issue adapter", async () => {
  const rows = Array.from({ length: 2002 }, (_, i) => row(i + 1));
  const sent: FullBillRequestRow[] = [];
  const result = await generateFullBills(session, { month, rows }, {
    issue: async (_s, _m, r) => { sent.push(r); return { status: "created" }; },
  });
  assert.deepEqual(sent, rows.slice(0, 2000));
  assert.deepEqual(result.totals, { generated: 2000, failed: 0 });
});

test("S2c round 2: unsupported without a reason produces the unsupported code and generic failure line", async () => {
  const { fullBillFailureMessage } = await import("../components/v3/m/money/full-bills");
  const result = await generateFullBills(session, { month, rows: [row(1)] }, {
    issue: async () => ({ status: "unsupported" }),
  });
  assert.deepEqual(result.outcomes, [{ leaseId: id(1), status: "failed", code: "unsupported" }]);
  assert.deepEqual(result.totals, { generated: 0, failed: 1 });
  assert.equal(fullBillFailureMessage(result.outcomes[0].code, "zh-TW"), "沒有存成功，請再試一次。");
});

test("S2c round 2: invalid months make no issue calls", async () => {
  for (const month of ["1999-12", "2030-13", "abc"]) {
    let calls = 0;
    const result = await generateFullBills(session, { month, rows: [row(1)] }, {
      issue: async () => { calls++; return { status: "created" }; },
    });
    assert.equal(calls, 0, month);
    assert.deepEqual(result, { outcomes: [], totals: { generated: 0, failed: 0 } });
  }
});

test("S2c round 2: mixed-case duplicates issue once with lower-case lease ID and first digest", async () => {
  const leaseId = "abcdefab-cdef-4000-8000-abcdefabcdef";
  const sent: FullBillRequestRow[] = [];
  const result = await generateFullBills(session, { month, rows: [
    { leaseId: leaseId.toUpperCase(), digest }, { leaseId, digest: "b".repeat(64) },
  ] }, {
    issue: async (_s, _m, r) => { sent.push(r); return { status: "created" }; },
  });
  assert.deepEqual(sent, [{ leaseId, digest }]);
  assert.deepEqual(result.outcomes, [{ leaseId, status: "issued" }]);
});
