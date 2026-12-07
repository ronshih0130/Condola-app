import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { errorText } from "../i18n/errors";
import { makeT } from "../i18n";
import { receiptSourceLabel } from "../components/v3/deposit/deposit";
import { submitBankRequest } from "../components/v3/m/bank/bank";
import { ErrorBanner } from "../components/ui";
import { AuditRows } from "../components/audit-log";
import { entryText } from "../components/v3/m/settings/audit";
import { presentAudit, auditPageQuery, parseAuditFilters } from "./audit-read";
import { presentAuditV3, type RawAuditV3 } from "./b073-audit";
import { FlowError, mapDbError } from "./errors";
import { mapBankMatchingError } from "./bank-matching";
import { decidePaidFirstBillDeposits } from "./j32-c-deposit";
import { allocateAndLedger } from "./domain";
import { paymentReturnTo } from "./payment-return-to";
import { readProxyOwnerConfirmed } from "./b010-proxy-confirm-rules";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import type { Client } from "pg";

// The repository uses classic JSX in node --import tsx tests.
Object.assign(globalThis, { React });

const zhCustodian = "這份租約的押金尚未設定由誰保管，無法確認這筆繳款。請管理員先完成屋主帳務設定，再試一次。";
const enCustodian = "No one is set to hold this lease's deposit, so this payment can't be confirmed. Ask an admin to finish the owner billing settings, then try again.";
const zhReverse = "此筆繳款已自動記錄收到押金。請先在押金頁作廢該筆紀錄，再撤銷確認。";
const enReverse = "This payment already recorded the deposit automatically. Void that record on the deposit page first, then undo the confirmation.";
const zhAmbiguous = "此租約已有押金紀錄，未自動記錄收到押金，請到押金頁確認。";
const enAmbiguous = "This lease already has deposit records, so the deposit was not recorded automatically. Check the deposit page.";
const codes = ["J3201", "J3202", "J3203", "J3211", "J3212", "J3213", "J3214", "J3215", "J3216", "J3217", "55P03"];
const fakeDbError = (code: string) => Object.assign(new Error(code === "55P03" ? "j32_preflight_busy" : "synthetic database refusal"), { code });
const expected = (code: string, locale: "zh-TW" | "en") => code === "J3201" ? (locale === "zh-TW" ? zhCustodian : enCustodian)
  : code === "J3203" ? (locale === "zh-TW" ? zhReverse : enReverse)
    : locale === "zh-TW" ? "沒有完成。請檢查欄位後再試一次。" : "That didn't finish. Please check the fields and try again.";
const id = "43ada016-f9e4-4e5e-9bb8-1ac57d574a33";
const noLink = (text: string) => assert.doesNotMatch(text, /<a\b|https?:|\/m\//);

// Run the real HTTP/form adapters with only their I/O mocked. The tx rollback
// mapper (shared by record, confirm, approve and reverse) is fed fake SQLSTATEs.
function loadAdapter(path: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => mocks[name] ?? {}, exports);
  return exports;
}
for (const [action, writer, file, back] of [
  ["actionConfirmPayment", "confirmPayment", "actions", "/m/payments?month=2026-12&tab=all"],
  ["actionRecordPayment", "recordPayment", "actions", "/m/leases/" + id],
  ["actionApproveMatch", "approveMatch", "actions", "/m/bank"],
  ["actionReversePayment", "reversePayment", "auth-actions", "/m/payments/list"],
  ["actionDecideBankMatch", "decideBankMatch", "bank-matching-actions", "/m/bank"],
] as const) {
  test(`MGT-169-AC6: ${action} maps every J3.2 refusal through its real redirect and plain error banner`, async () => {
    for (const code of codes) {
      let called = false;
      let location = "";
      const adapter = loadAdapter(`src/server/${file}.ts`, {
        "./errors": { FlowError }, "./payment-return-to": { paymentReturnTo },
        "./session": { getSession: async () => ({}) },
        "./consent-gate": { requireCurrentConsent: async () => undefined },
        "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => ({}) },
        "./domain": { [writer]: async () => { called = true; throw mapDbError(fakeDbError(code)); } },
        "./bank-matching": { decideBankMatch: async () => { called = true; throw mapBankMatchingError(fakeDbError(code)); } },
        "./b010-proxy-confirm-rules": { readProxyOwnerConfirmed },
        "next/navigation": { redirect: (value: string) => { location = value; throw new Error("redirect"); } },
      })[action] as (form: FormData) => Promise<unknown>;
      const form = new FormData();
      for (const [key, value] of Object.entries({ returnTo: back, paymentId: id, leaseId: id, suggestionId: id, bankId: id, decision: "match", confirmPanel: "1", paidOn: "2026-12-06", amount: "100", reason: "synthetic" })) form.set(key, value);
      await assert.rejects(adapter(form), { message: "redirect" });
      assert.ok(called);
      assert.ok(location.startsWith(back));
      const params = new URL(location, "http://localhost").searchParams;
      if (action === "actionConfirmPayment" && code === "J3201") assert.equal(params.get("confirm"), id);
      for (const locale of ["zh-TW", "en"] as const) {
        const key = params.get("error") ?? undefined;
        const t = makeT(locale);
        assert.equal(errorText(t, key), expected(code, locale));
        const html = renderToStaticMarkup(React.createElement(ErrorBanner, { t, error: key }));
        noLink(html);
        assert.ok(html.includes(expected(code, locale).replaceAll("'", "&#x27;")), html);
      }
    }
  });
}

test("MGT-169-AC6: bank matching SQLSTATE adapter, API response and UI request map every refusal", async () => {
  for (const code of codes) {
    const post = loadAdapter("src/app/api/bank/matching/route.ts", {
      "@/server/errors": { FlowError },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => ({}) },
      "@/server/consent-gate": { requireCurrentConsent: async () => undefined },
      "@/server/session": { readSession: async () => ({}) },
      "@/server/bank-matching": { decideBankMatch: async () => { throw mapBankMatchingError(fakeDbError(code)); } },
    }).POST as (request: Request) => Promise<Response>;
    await assert.rejects(submitBankRequest({ decision: "match", bankId: id, reason: "other" }, async (_url, init) =>
      post(new Request("http://localhost/api/bank/matching", init))), error => {
      assert.ok(error instanceof Error);
      for (const locale of ["zh-TW", "en"] as const) {
        const text = errorText(makeT(locale), error.message);
        assert.equal(text, expected(code, locale));
        noLink(text);
      }
      return true;
    });
  }
});

test("MGT-169-AC6: flows API preserves J3201/J3203 approved FlowError keys", async () => {
  // The generic flows adapter exposes confirm/record/approve (not reverse).
  // Exercise its actual FlowError mapping independently of which writer raised it.
  for (const [code, key] of [["J3201", "errors.firstBillCustodianMissing"], ["J3203", "errors.firstBillDepositReversalRefused"]] as const) {
    const error = mapDbError(fakeDbError(code));
    let called = false;
    const post = loadAdapter("src/app/api/flows/[action]/route.ts", {
      "next/server": { NextResponse: { json: Response.json } },
      "@/server/errors": { FlowError },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => ({}) },
      "@/server/consent-gate": { requireCurrentConsent: async () => undefined },
      "@/server/session": { readSession: async () => ({}) },
      "@/server/domain": { confirmPayment: async () => { called = true; throw error; } },
    }).POST as (request: Request, context: { params: Promise<{ action: string }> }) => Promise<Response>;
    const response = await post(new Request("http://localhost/api/flows/confirmPayment", {
      method: "POST", body: JSON.stringify({ paymentId: id }),
    }), { params: Promise.resolve({ action: "confirmPayment" }) });
    assert.ok(called);
    assert.equal(response.status, 400);
    const result = await response.json();
    assert.deepEqual(result, { ok: false, error: key });
    for (const locale of ["zh-TW", "en"] as const) {
      const text = errorText(makeT(locale), result.error);
      assert.equal(text, expected(code, locale));
      noLink(text);
    }
  }
});

test("MGT-136-AC1/AC2: ambiguous invoice event is a localized audit label in both renderers", () => {
  const event = "j32_first_bill_deposit_ambiguous";
  const row: RawAuditV3 = { id: "42", occurred_key: "2026-12-06T00:00:00.000000Z", occurred_at: "2026-12-06T00:00:00Z",
    actor_name: "Synthetic", has_actor: true, table_name: "invoices", row_id: id, action: "update", event_type: event,
    changed_cols: null, reason: null, plain_col: null, plain_old: null, plain_new: null, plain_currency: null };
  assert.equal(parseAuditFilters({ action: event }).eventType, event);
  const query = auditPageQuery({ orgId: id, actorId: null, action: null, eventType: null, tableName: "invoices", rowId: id, from: null, to: null, cursor: null, limit: 9 });
  assert.match(query.sql, /a\.table_name = \$\d+/);
  assert.match(query.sql, /a\.row_id = \$\d+/);
  assert.doesNotMatch(query.sql, /(?:AND|WHERE) a\.(?:event_type|action) =/);
  for (const locale of ["zh-TW", "en"] as const) {
    const t = makeT(locale), label = locale === "zh-TW" ? zhAmbiguous : enAmbiguous;
    const entry = presentAudit(row, null);
    assert.equal(t(entry.actionKey), label);
    assert.ok(renderToStaticMarkup(React.createElement(AuditRows, { entries: [entry], t, testId: "bill-history" })).includes(label));
    const settings = presentAuditV3(row, null, { locale, calendar: "gregorian" }, Date.parse("2026-12-06T00:00:00Z"));
    assert.equal(settings.legacy?.action, label);
    assert.ok(entryText(locale, settings).includes(label));
  }
});

test("MGT-110: only sourced receipt rows have the approved label", () => {
  assert.equal(receiptSourceLabel({ sourceInvoiceId: id }), "來自第一期帳單");
  assert.equal(receiptSourceLabel({ sourceInvoiceId: null }), null);
  assert.equal(receiptSourceLabel({}), null);
});

test("J3.2 fixture refuses non-local, template, and mismatched clone targets before any mutation", async () => {
  const url = process.env.DATABASE_URL, consent = process.env.CONDOLA_RLS_DISPOSABLE;
  const clone = "condola_test_" + "a".repeat(32);
  const queries: string[] = [];
  const db = { host: "localhost", port: 5432, database: clone,
    query: async (sql: string) => { queries.push(sql); return { rows: [{ name: "not_the_clone" }] }; } } as unknown as Client;
  try {
    process.env.CONDOLA_RLS_DISPOSABLE = "YES";
    for (const target of [
      "postgres://example.invalid:5432/" + clone,
      "postgres://localhost:5432/condola_template",
      "postgres://localhost:5433/" + clone,
      "postgres://localhost:5432/condola_test_" + "b".repeat(32),
    ]) {
      process.env.DATABASE_URL = target;
      await assert.rejects(enableFullBillForTest(db, id), /disposable/);
      assert.deepEqual(queries, []);
    }
    process.env.DATABASE_URL = "postgres://localhost:5432/" + clone;
    await assert.rejects(enableFullBillForTest(db, id), /disposable cloned test database/);
    assert.deepEqual(queries, ["SELECT pg_catalog.current_database() AS name"]);
  } finally {
    if (url === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = url;
    if (consent === undefined) delete process.env.CONDOLA_RLS_DISPOSABLE; else process.env.CONDOLA_RLS_DISPOSABLE = consent;
  }
});


test("MGT-169-AC6: partial allocation adds no C queries; only newly fully paid locked invoices reach C", async () => {
  const payment = { id: "payment", org_id: "org", property_id: "property", lease_id: "lease",
    currency: "TWD", amount_minor: "0", payer_contact_id: null };
  const invoices = [{ id: "first", balance_minor: "100" }, { id: "second", balance_minor: "200" },
    { id: "third", balance_minor: "300" }];
  const trace: { sql: string; params?: unknown[] }[] = [];
  const client = { query: async (sql: string, params?: unknown[]) => {
    trace.push({ sql, params });
    return { rows: sql.includes("current_user") ? [{ role: "authenticated", owner: false }] : [{ id: "ledger" }] };
  } } as unknown as Client;

  await allocateAndLedger(client, { ...payment, amount_minor: "50" }, "actor", invoices, "admin");
  assert.equal(trace.length, 4, "only the allocation and three legacy ledger/payment writes");
  assert.ok(trace[0].sql.includes("INSERT INTO payment_allocations"));
  assert.deepEqual(trace[0].params, ["org", "payment", "first", 50, "actor"]);

  trace.length = 0;
  await allocateAndLedger(client, { ...payment, amount_minor: "150" }, "actor", invoices, "admin");
  assert.equal(trace.length, 11, "two allocations, three legacy writes, six C queries (including transaction assertion)");
  assert.deepEqual(trace[1].params, ["org", "payment", "second", 50, "actor"]);
  assert.deepEqual(trace.filter(q => q.sql.includes("app.j32_decide_paid_deposits")).map(q => q.params),
    [["org", "payment", ["first"], "actor", "admin"]]);

  trace.length = 0;
  await allocateAndLedger(client, { ...payment, amount_minor: "300" }, "actor", invoices, "admin");
  assert.deepEqual(trace.filter(q => q.sql.includes("app.j32_decide_paid_deposits")).map(q => q.params),
    [["org", "payment", ["first", "second"], "actor", "admin"]]);
});

test("MGT-169-AC6: temporary role change is transaction-local, guarded and restored on success", async () => {
  for (const role of ["authenticated", "service_role", "owner"]) {
    const trace: string[] = [];
    const c = { query: async (sql: string) => {
      trace.push(sql);
      return { rows: [{ role, owner: role === "owner" }] };
    } } as unknown as Client;
    await decidePaidFirstBillDeposits(c, "org", "payment", ["invoice"], "actor", "admin");
    assert.deepEqual(trace.slice(1, 4), ["SAVEPOINT j32_role_check", "RELEASE SAVEPOINT j32_role_check", "SET LOCAL ROLE NONE"]);
    assert.ok(trace[4].includes("app.j32_decide_paid_deposits"));
    assert.deepEqual(trace.slice(5), role === "owner" ? [] : ["SET LOCAL ROLE " + role]);
    assert.ok(trace.every(sql => !/^(RESET ROLE|SET ROLE)/.test(sql)));
  }
});

test("MGT-169-AC6: transaction guard and decision errors propagate unchanged, no role restore on aborted transaction", async () => {
  for (const failing of ["SAVEPOINT", "SELECT app.j32_decide_paid_deposits"]) {
    const error = fakeDbError(failing === "SAVEPOINT" ? "25P01" : "J3201");
    const trace: string[] = [];
    const c = { query: async (sql: string) => {
      trace.push(sql);
      if (sql.startsWith(failing)) throw error;
      return { rows: [{ role: "authenticated", owner: false }] };
    } } as unknown as Client;
    await assert.rejects(decidePaidFirstBillDeposits(c, "org", "payment", ["invoice"], "actor", "admin"), e => e === error);
    assert.ok(!trace.includes("SET LOCAL ROLE authenticated"));
    if (failing === "SAVEPOINT") assert.ok(!trace.includes("SET LOCAL ROLE NONE"));
    assert.ok(trace.at(-1)?.startsWith(failing));
  }
});
