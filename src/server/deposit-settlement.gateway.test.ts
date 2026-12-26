import assert from "node:assert/strict";
import test from "node:test";
import {
  addOrUpdateLine,
  attachEvidence,
  changeEvidence,
  finalizeSettlement,
  getDepositSettlementStatus,
  openSettlement,
  parsePosition,
  parseRefundAnswer,
  parseWriteAnswer,
  recordPayment,
} from "./deposit-settlement";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { settlementPosition, settlementTotals } from "../lib/deposit-settlement";
import { FlowError } from "./errors";
import type { Session } from "./types";

test("deposit settlement remains disabled for valid org scopes", () => {
  for (const environment of ["live", "sandbox"] as const) {
    const session = {
      orgId: "10000000-0000-4000-8000-000000000001",
      environment,
    } as Session;
    assert.deepEqual(getDepositSettlementStatus(session), { enabled: false });
  }
});

test("deposit settlement validates org and environment before returning", () => {
  for (const orgId of ["", " ", null, undefined]) {
    const session = { orgId, environment: "live" } as unknown as Session;
    assert.throws(() => getDepositSettlementStatus(session), FlowError);
  }
  for (const environment of ["", "production", null, undefined]) {
    const session = { orgId: "10000000-0000-4000-8000-000000000001", environment } as unknown as Session;
    assert.throws(() => getDepositSettlementStatus(session), FlowError);
  }

});

const ORG = "10000000-0000-4000-8000-000000000001";
const target = {
  requestId: "70000000-0000-4000-8000-000000000001",
  leaseId: "20000000-0000-4000-8000-000000000001",
  settlementId: "30000000-0000-4000-8000-000000000001",
  expectedRevision: "1",
};
const staff = (role: Session["role"], extra: Partial<Session> = {}): Session => ({
  kind: "staff", role, orgId: ORG, liveOrgId: ORG, environment: "live", userId: "80000000-0000-4000-8000-000000000001",
  sessionId: "90000000-0000-4000-8000-000000000001", name: "Synthetic", email: "", locale: "zh-TW", calendar: "gregorian", leaseId: null, ...extra,
} as Session);
/** A transaction stub: records the SQL and returns `answer` from the gateway call. */
function stub(answer: unknown) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const transaction = (async (_user: string | null, fn: (client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
    fn({ query: async (sql: string, params: unknown[] = []) => { calls.push({ sql, params }); return { rows: [{ result: answer }] }; } })) as never;
  return { calls, transaction };
}

// MGT-107-AC7 as amended by 1124b #320: maintenance, tenants and owners never reach a writer; admin and manager (pay.record + leases.edit) do.
test("writers refuse non-pay.record sessions before any database call (MGT-107-AC7)", async () => {
  for (const session of [staff("maintenance"), { ...staff(null), kind: "tenant" } as Session, { ...staff(null), kind: "owner" } as Session]) {
    const s = stub({ status: "saved" });
    assert.deepEqual(await openSettlement(session, { requestId: target.requestId, leaseId: target.leaseId, depositHeldMinor: "100" }, s), { ok: false, reason: "forbidden" });
    assert.deepEqual(await addOrUpdateLine(session, { ...target, op: "begin_correction" }, s), { ok: false, reason: "forbidden" });
    assert.deepEqual(await finalizeSettlement(session, { ...target, expectedReceiptSourceRevision: "0", expectedDepositMinor: "0", expectedTotalDeductionMinor: "0", expectedLineCount: 0 }, s), { ok: false, reason: "forbidden" });
    assert.equal(s.calls.length, 0);
  }
});

// 1124b #320, Ron 2026-12-02 「Split by duty」: open/edit/send need leases.edit AND pay.record; refund/top-up money stays pay.record.
test("1124b #320 (Split by duty): an accountant (pay.record, no leases.edit) is refused by open/edit/evidence/send before any database call; refund recording still reaches the gateway", async () => {
  const session = staff("accountant");
  const s = stub({ status: "saved" });
  const fin = { ...target, expectedReceiptSourceRevision: "0", expectedDepositMinor: "0", expectedTotalDeductionMinor: "0", expectedLineCount: 0 };
  const line = "40000000-0000-4000-8000-000000000001", evidence = "50000000-0000-4000-8000-000000000001";
  assert.deepEqual(await openSettlement(session, { requestId: target.requestId, leaseId: target.leaseId, depositHeldMinor: "100" }, s), { ok: false, reason: "forbidden" });
  assert.deepEqual(await addOrUpdateLine(session, { ...target, op: "begin_correction" }, s), { ok: false, reason: "forbidden" });
  assert.deepEqual(await attachEvidence(session, { ...target, lineId: line, evidenceId: evidence, source: { kind: "settlement_upload", completedUploadId: evidence } }, s), { ok: false, reason: "forbidden" });
  assert.deepEqual(await changeEvidence(session, { ...target, op: "detach_evidence", lineId: line, evidenceId: evidence }, s), { ok: false, reason: "forbidden" });
  assert.deepEqual(await finalizeSettlement(session, fin, s), { ok: false, reason: "forbidden" });
  assert.equal(s.calls.length, 0);
  // 「Split by duty」: recording the refund money stays allowed for an accountant (pay.record); it reaches the gateway.
  const r = stub({ status: "recorded" });
  await recordPayment(session, { leaseId: target.leaseId, settlementId: target.settlementId, requestId: target.requestId,
    amountMinor: "100", paidOn: "2026-11-20", method: "cash" } as Parameters<typeof recordPayment>[1], r);
  assert.ok(r.calls.length > 0, "accountant refund reaches the gateway");
  // The same calls from a manager (both permissions) reach the gateway.
  const m = stub({ status: "saved" });
  await finalizeSettlement(staff("manager"), fin, m);
  assert.ok(m.calls.length > 0);
});

test("writers reject malformed input before any database call", async () => {
  for (const role of ["admin", "manager"] as const) {
    const s = stub({ status: "saved" });
    const bad = [
      openSettlement(staff(role), { requestId: "x", leaseId: target.leaseId, depositHeldMinor: "100" }, s),
      openSettlement(staff(role), { requestId: target.requestId, leaseId: target.leaseId, depositHeldMinor: "1.5" }, s),
      openSettlement(staff(role), { requestId: target.requestId, leaseId: target.leaseId, depositHeldMinor: "1000000000000001" }, s),
      addOrUpdateLine(staff(role), { ...target, op: "save_line", category: " ", amountMinor: "100" }, s),
      addOrUpdateLine(staff(role), { ...target, op: "save_line", category: "清潔", amountMinor: "0" }, s),
      addOrUpdateLine(staff(role), { ...target, op: "save_line", category: "清潔", amountMinor: "-1" }, s),
      addOrUpdateLine(staff(role), { ...target, op: "remove_line", lineId: "nope" }, s),
      addOrUpdateLine(staff(role), { ...target, expectedRevision: "0", op: "begin_correction" }, s),
      addOrUpdateLine(staff(role), { ...target, expectedRevision: "9999999999999999999", op: "begin_correction" }, s),
      finalizeSettlement(staff(role), { ...target, expectedDepositMinor: "0", expectedTotalDeductionMinor: "0", expectedLineCount: 201 }, s),
    ];
    for (const result of await Promise.all(bad)) assert.deepEqual(result, { ok: false, reason: "invalid" });
    assert.equal(s.calls.length, 0);
  }
});

test("writers pin org and env, call exactly one gateway, and parse a saved answer strictly", async () => {
  const s = stub({ status: "saved", settlementId: target.settlementId, revision: 2, draftVersion: 1, lineId: null, replayed: false });
  const out = await addOrUpdateLine(staff("manager"), { ...target, op: "save_line", category: "  清潔費  ", amountMinor: "150000", note: null }, s);
  assert.deepEqual(out, { ok: true, settlementId: target.settlementId, revision: "2", draftVersion: 1, lineId: null, replayed: false });
  assert.match(s.calls[1].sql, /set_config\('app\.active_org_id'/);
  assert.deepEqual(s.calls[1].params, [ORG, "live"]);
  assert.match(s.calls[2].sql, /^SELECT app\.b011_edit_draft\(/);
  assert.equal((s.calls[2].params as unknown[])[10], "清潔費");
  assert.equal(s.calls.filter(c => /app\.b011_/.test(c.sql)).length, 1);
});

test("answers: unexpected shapes are failures, never success; stale/exists/conflict map through", () => {
  assert.deepEqual(parseWriteAnswer("open", { status: "saved", settlementId: target.settlementId, revision: 1, replayed: false }), { ok: false, reason: "failed" });
  assert.deepEqual(parseWriteAnswer("open", { status: "weird" }), { ok: false, reason: "failed" });
  assert.deepEqual(parseWriteAnswer("open", { status: "exists", settlementId: target.settlementId }), { ok: false, reason: "exists", settlementId: target.settlementId });
  assert.deepEqual(parseWriteAnswer("edit", { status: "stale", revision: 4 }), { ok: false, reason: "stale", revision: "4" });
  assert.deepEqual(parseWriteAnswer("send", { status: "stale", revision: 4, depositMinor: "10", totalMinor: "12", lineCount: 2 }),
    { ok: false, reason: "stale", revision: "4", depositMinor: "10", totalMinor: "12", lineCount: 2 });
  for (const status of ["disabled", "invalid", "state", "conflict"]) assert.deepEqual(parseWriteAnswer("send", { status }), { ok: false, reason: status });
  // A send whose position is internally inconsistent is a failure.
  const position = { versionNo: 1, depositMinor: "1000", totalMinor: "1200", refundDueMinor: "0", topupDueMinor: "200", refundedMinor: "0",
    toppedUpMinor: "0", remainingRefundMinor: "0", remainingTopupMinor: "200" };
  assert.equal(parseWriteAnswer("send", { status: "saved", settlementId: target.settlementId, revision: 3, versionNo: 1, position, replayed: false }).ok, true);
  assert.equal(parseWriteAnswer("send", { status: "saved", settlementId: target.settlementId, revision: 3, versionNo: 1,
    position: { ...position, remainingTopupMinor: "100" }, replayed: false }).ok, false);
  assert.equal(parsePosition({ ...position, remainingRefundMinor: "1" }), null);
  // C01: the gross figures must follow from D and T, versions must be positive and match, revisions fit bigint.
  assert.equal(parsePosition({ ...position, refundDueMinor: "999", topupDueMinor: "999" }), null);
  assert.equal(parseWriteAnswer("send", { status: "saved", settlementId: target.settlementId, revision: 3, versionNo: -1, position, replayed: false }).ok, false);
  assert.equal(parseWriteAnswer("send", { status: "saved", settlementId: target.settlementId, revision: 3, versionNo: 2, position, replayed: false }).ok, false);
  assert.equal(parseWriteAnswer("open", { status: "saved", settlementId: target.settlementId, revision: 1, draftVersion: 0, replayed: false }).ok, false);
});

test("money rules (G7, PR-071): refund never negative, excess is 應補, remaining position net of recorded money", () => {
  assert.deepEqual(settlementTotals("1000000", ["700000", "500000"]), { depositMinor: "1000000", totalMinor: "1200000", refundDueMinor: "0", topupDueMinor: "200000" });
  assert.deepEqual(settlementTotals("1000000", []), { depositMinor: "1000000", totalMinor: "0", refundDueMinor: "1000000", topupDueMinor: "0" });
  assert.deepEqual(settlementTotals("0", []), { depositMinor: "0", totalMinor: "0", refundDueMinor: "0", topupDueMinor: "0" });
  assert.throws(() => settlementTotals("0", ["0"]));
  assert.throws(() => settlementTotals("0", ["1000000000000000", "1"]));
  // Q1: v1 T>D, top-up recorded; v2 lowers T below D → the remaining refund includes returning the top-up.
  assert.deepEqual(settlementPosition({ depositMinor: "1000000", totalMinor: "800000" }, "0", "200000"), { remainingRefundMinor: "400000", remainingTopupMinor: "0" });
  assert.deepEqual(settlementPosition({ depositMinor: "1000000", totalMinor: "1300000" }, "0", "200000"), { remainingRefundMinor: "0", remainingTopupMinor: "100000" });
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 2000; i++) {
    const d = String(rnd(10) === 0 ? 0 : rnd(5_000_000));
    const lines = Array.from({ length: rnd(5) }, () => String(1 + rnd(2_000_000)));
    const t = settlementTotals(d, lines);
    assert.ok(t.refundDueMinor === "0" || t.topupDueMinor === "0");
    assert.equal(BigInt(t.refundDueMinor) - BigInt(t.topupDueMinor), BigInt(d) - BigInt(t.totalMinor));
    const p = settlementPosition(t, String(rnd(3_000_000)), String(rnd(3_000_000)));
    assert.ok(BigInt(p.remainingRefundMinor) >= BigInt(0) && BigInt(p.remainingTopupMinor) >= BigInt(0));
    assert.ok(p.remainingRefundMinor === "0" || p.remainingTopupMinor === "0");
  }
});

// Spec-Change: .s1c-ref/DESIGN-r2.md (S1c real gateway; OFF still fails closed).
test("S1c evidence gateway respects disabled result", async () => {
  assert.deepEqual(await attachEvidence(staff("admin"), { ...target, evidenceId: target.settlementId, lineId: target.leaseId,
    source: { kind: "handover_attachment", recordId: target.leaseId, versionId: target.leaseId, attachmentId: target.leaseId } }, stub({ status: "disabled" })), { ok: false, reason: "disabled" });
});

// S1b (MGT-107-AC6): recordPayment records a refund. Permission and input are refused before any SQL; answers parse strictly.
const refund = { leaseId: target.leaseId, settlementId: target.settlementId, requestId: target.requestId, amountMinor: "100", paidOn: "2026-11-20", method: "bank_transfer" as const };
test("recordPayment (refund): pay.record only; malformed input refused before SQL", async () => {
  for (const session of [staff("maintenance"), { ...staff(null), kind: "tenant" } as Session, { ...staff(null), kind: "owner" } as Session]) {
    const s = stub({ status: "recorded" });
    assert.deepEqual(await recordPayment(session, refund, s), { ok: false, reason: "forbidden" });
    assert.equal(s.calls.length, 0);
  }
  const s = stub({ status: "recorded" });
  for (const bad of [{ amountMinor: "0" }, { amountMinor: "-1" }, { amountMinor: "1000000000000001" }, { paidOn: "2026/11/20" },
    { method: "offset" }, { requestId: "x" }])
    assert.deepEqual(await recordPayment(staff("accountant"), { ...refund, ...bad } as typeof refund, s), { ok: false, reason: "invalid" });
  assert.equal(s.calls.length, 0);
});

test("recordPayment (refund): answers map strictly; an inconsistent position is a failure", async () => {
  const position = { versionNo: 1, depositMinor: "1000", totalMinor: "800", refundDueMinor: "200", topupDueMinor: "0", refundedMinor: "100",
    toppedUpMinor: "0", remainingRefundMinor: "100", remainingTopupMinor: "0" };
  const ok = { status: "recorded", paymentId: target.requestId, settlementId: target.settlementId, revision: 5, position, replayed: false };
  assert.deepEqual(parseRefundAnswer(ok), { ok: true, paymentId: target.requestId, settlementId: target.settlementId, revision: "5", position, replayed: false });
  assert.equal(parseRefundAnswer({ ...ok, position: { ...position, remainingRefundMinor: "99" } }).ok, false);
  assert.deepEqual(parseRefundAnswer({ status: "over_refund", remainingRefundMinor: "100", refundedMinor: "100", toppedUpMinor: "0" }),
    { ok: false, reason: "over_refund", remainingRefundMinor: "100", refundedMinor: "100", toppedUpMinor: "0" });
  for (const status of ["disabled", "invalid", "state", "conflict", "limit", "unavailable"]) assert.deepEqual(parseRefundAnswer({ status }), { ok: false, reason: status });
  assert.deepEqual(parseRefundAnswer({ status: "weird" }), { ok: false, reason: "failed" });
  const s = stub(ok);
  assert.deepEqual(await recordPayment(staff("manager"), refund, s), { ok: true, paymentId: target.requestId, settlementId: target.settlementId, revision: "5", position, replayed: false });
  assert.match(s.calls[2].sql, /^SELECT app\.b011_record_refund\(/);
});

// MGT-168-AC4: only an admitted stale revision can supply a verified staff name.
test("stale edit/send resolve the last editor in the same scoped transaction; replay conflict and figure-only mismatch do not", async () => {
  for (const [answer, name, expectedLookups] of [
    [{ status: "stale", revision: 2 }, "王怡君", 1],
    [{ status: "stale", revision: 2 }, null, 1],
    [{ status: "stale", revision: 1 }, "王怡君", 0],
    [{ status: "conflict" }, "王怡君", 0],
    [{ status: "disabled" }, "王怡君", 0],
  ] as const) {
    for (const op of ["edit", "send"] as const) {
      const lookups: unknown[][] = [];
      const transaction = (async (_user: string, fn: (client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
        fn({ query: async (sql, params = []) => {
          if (sql.includes("app.b011_stale_editor(")) { lookups.push(params); return { rows: [{ name }] }; }
          if (sql.includes("app.b011_view(")) return { rows: [{ same: true, result: { draft: { snapshot: { lines: [] } } } }] };
          return { rows: [{ result: { ...answer, lastEditorName: "unverified" } }] };
        } })) as never;
      const session = staff("manager");
      const result = op === "edit"
        ? await addOrUpdateLine(session, { ...target, op: "begin_correction" }, { transaction })
        : await finalizeSettlement(session, { ...target, expectedReceiptSourceRevision: "0", expectedDepositMinor: "0", expectedTotalDeductionMinor: "0", expectedLineCount: 0 }, { transaction });
      assert.equal(lookups.length, expectedLookups);
      if (expectedLookups) assert.deepEqual(lookups[0], [ORG, ORG, "live", session.sessionId, target.leaseId, target.settlementId, "2"]);
      assert.equal("lastEditorName" in result ? result.lastEditorName : undefined, expectedLookups && name ? name : undefined);
      assert.equal(!result.ok && result.reason, answer.status);
    }
  }
});

test("switch closed: a draft whose lines can't be read isn't sent; without a draft the writer answers", async () => {
  const send = async (row: object | undefined, on: boolean) => {
    let sent = 0;
    const transaction = (async (_user: string, fn: (client: { query: (sql: string) => Promise<unknown> }) => Promise<unknown>) => fn({ query: async sql => {
      if (sql.includes("app.b011_view(")) return { rows: row ? [row] : [] };
      if (sql === DAILY_OPS_FLAG_SQL) return { rows: [{ on }] };
      if (sql.includes("app.b011_send(")) { sent++; return { rows: [{ result: { status: "state" } }] }; }
      return { rows: [] };
    } })) as never;
    const result = await finalizeSettlement(staff("manager"), { ...target, expectedReceiptSourceRevision: "0", expectedDepositMinor: "0", expectedTotalDeductionMinor: "0", expectedLineCount: 0 }, { transaction });
    return [!result.ok && result.reason, sent];
  };
  const lines = (value: unknown) => ({ same: true, result: { draft: { snapshot: { lines: value } } } });
  for (const row of [undefined, { same: null, result: null }, { same: true, result: {} }, { same: true, result: { draft: {} } }, { same: true, result: { draft: { snapshot: null } } }, lines(undefined), lines("none"), lines({}),
    { ...lines([]), same: false }]) {
    assert.deepEqual(await send(row, false), ["disabled", 0], JSON.stringify(row));
    assert.deepEqual(await send(row, true), ["state", 1], JSON.stringify(row));
  }
  for (const row of [lines([]), { same: true, result: { draft: null } }]) assert.deepEqual(await send(row, false), ["state", 1], JSON.stringify(row));
});

test("MGT-168-AC4 a failed optional name lookup retains stale status and figures", async () => {
  const transaction = (async (_user: string, fn: (client: { query: (sql: string) => Promise<unknown> }) => Promise<unknown>) => fn({ query: async sql => {
    if (sql.includes("app.b011_stale_editor(")) throw Error("Synthetic lookup unavailable");
    if (sql.includes("app.b011_view(")) return { rows: [{ same: true, result: { draft: { snapshot: { lines: [] } } } }] };
    return { rows: [{ result: { status: "stale", revision: 2, depositMinor: "100", totalMinor: "20", lineCount: 1 } }] };
  } })) as never;
  const result = await finalizeSettlement(staff("manager"), { ...target, expectedReceiptSourceRevision: "0", expectedDepositMinor: "0", expectedTotalDeductionMinor: "0", expectedLineCount: 0 }, { transaction });
  assert.deepEqual(result, { ok: false, reason: "stale", revision: "2", depositMinor: "100", totalMinor: "20", lineCount: 1 });
});
