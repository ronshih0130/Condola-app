import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { makeT } from "@/i18n";
import { StatementDocument } from "@/components/statement-document";
import { buildStatementPdf } from "./pdf-docs";
import { checkStatement, resolveStatements, statementHistory, type Figures } from "./statement-current";
import { openingChecksOn } from "./statement-opening-change";
import type { StatementCalculation } from "./statement-calculation";
import { appendStatementOffsets } from "./statement-offset-history";
import { appendStatementDetail, buildStatementDetail } from "./statement-version-detail";
import type { Session } from "./types";

const session = { orgId: "org", kind: "owner", sessionId: "session", locale: "en" } as Session;
const versionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const figures: Figures = {
  versionId, versionNo: 2, opening: "0", rent: "0", directRent: "0", other: "0", fee: "0",
  expenses: "0", prepayDraws: "0", payouts: "0", closing: "0", deposit: "0", calculationPolicy: "calc-s3-v1",
};

test("MGT-27 / D9: one authorized batch keeps good rows, denies missing predecessors, and compares exact minor units", async () => {
  const staff: Session = { ...session, role: "accountant", kind: "staff", orgId: versionId, sessionId: versionId };
  const balance = (amount: string) => ({ ...figures, opening: amount, closing: amount });
  const high = balance("9007199254740993"), lower = balance("9007199254740992");
  const ids = ["changed", "clear", "first", "denied", "bad", "incomplete"];
  const rows = [
    { id: "changed", prior_id: "p", subject_doc: high, prior_doc: lower },
    { id: "clear", prior_id: "p", subject_doc: high, prior_doc: high },
    { id: "first", prior_id: null, subject_doc: high, prior_doc: null },
    { id: "denied", prior_id: "p", subject_doc: high, prior_doc: null },
    { id: "bad", prior_id: "p", subject_doc: high, prior_doc: { ...high, closing: 0 } },
    { id: "incomplete", prior_id: "p", subject_doc: high, prior_doc: { unavailable: true } },
  ];
  let calls = 0;
  const client = { query: async (sql: string, params: unknown[]) => {
    if (sql.includes("current_user=session_user")) return { rows: [{ authenticated: true, admitted: true }] };
    if (/^(?:SAVEPOINT|RELEASE SAVEPOINT|SET LOCAL)/.test(sql)) return { rows: [] };
    calls++;
    assert.match(sql, /LEFT JOIN LATERAL[\s\S]+p\.org_id=s\.org_id AND p\.owner_contact_id=s\.owner_contact_id AND p\.currency=s\.currency/);
    assert.match(sql, /p\.status='issued' AND p\.period_end<s\.period_start\s+ORDER BY p\.period_end DESC, p\.id DESC LIMIT 1/);
    assert.match(sql, /statement_document\(p\.id, 'staff', \$2, 'list'\)/);
    assert.deepEqual(params, [staff.orgId, staff.sessionId, ids, null]);
    return { rows: rows.map(row => ({ ...row, admitted: true, bypass: true })) };
  } } as unknown as Client;
  assert.deepEqual([...await openingChecksOn(client, staff, { ids })], [
    ["changed", "changed"], ["clear", "clear"], ["first", "clear"], ["denied", "unavailable"],
    ["bad", "unavailable"], ["incomplete", "unavailable"],
  ]);
  await assert.rejects(openingChecksOn(client, { ...staff, role: "manager" }, { ids }), { key: "errors.forbidden" });
  assert.equal(calls, 1);
});

test("MGT-27 / B017: revoked stmt.view stops both current and history reads in their snapshot", async () => {
  const staff: Session = { ...session, kind: "staff", role: "manager", liveOrgId: "org", userId: "staff",
    customRole: { orgId: "org", userId: "staff", sessionId: "session", nativeRole: "manager",
      keys: ["stmt.view"], photos: false, audit: false } };
  const client = { query: async (sql: string) => {
    if (sql.includes("current_user")) return { rows: [{ role: "authenticated" }] };
    if (sql.includes("b017_resolve")) return { rows: [{ authority: { enabled: true, nativeRole: "manager", keys: ["dash.view"] } }] };
    assert.doesNotMatch(sql, /statement_document/);
    return { rows: [] };
  } } as unknown as Client;
  await assert.rejects(resolveStatements(client, staff, "list"), { key: "errors.forbidden" });
  await assert.rejects(statementHistory(client, staff, "s", [versionId]), { key: "errors.forbidden" });
});

test("MGT-27 / D9: RLS that can hide a predecessor makes the opening unavailable", async () => {
  const staff: Session = { ...session, role: "accountant", kind: "staff", orgId: versionId, sessionId: versionId };
  const client = { query: async (sql: string) => {
    if (sql.includes("current_user=session_user")) return { rows: [{ authenticated: true, admitted: true }] };
    if (/^(?:SAVEPOINT|RELEASE SAVEPOINT|SET LOCAL)/.test(sql)) return { rows: [] };
    assert.match(sql, /NOT row_security_active\('public\.owner_statements'::regclass\)/);
    return { rows: [{ admitted: true, bypass: false, id: null, prior_id: null, subject_doc: null, prior_doc: null }] };
  } } as unknown as Client;
  assert.deepEqual([...await openingChecksOn(client, staff, { ids: [versionId] })], [[versionId, "unavailable"]]);
  await assert.rejects(openingChecksOn(client, staff, { month: "2095-12" }), { key: "errors.closeStatementOpeningUnavailable" });
});

test("MGT-27: issue and correction write detail inside the admitted offset operation and restore on short writes", async () => {
  const zero = BigInt(0);
  const calc = { orgId: "org", ownerContactId: "o", currency: "USD", start: "2095-11-01", end: "2095-11-30",
    fingerprint: "f", calculationPolicy: "calc-s3-v1", closing: "0", fee: zero, feeOffset: { assessed: zero, applied: zero },
    propertyAmounts: [], expenses: [], payments: [], transfers: [], netInput: { opening: zero, companyRent: zero,
      directRent: zero, otherIncome: zero, managementFee: zero, expenses: zero, payouts: zero, prepayDraws: zero },
  } as unknown as StatementCalculation;
  const detail = buildStatementDetail("s", calc);
  for (const version of [null, versionId]) {
    const trace: string[] = [];
    let offsets = 1, details = 1;
    const client = { query: async (sql: string, args: unknown[]) => {
      if (sql.includes("INSERT INTO app.owner_statement_details")) {
        assert.deepEqual(args, ["org", "s", version, JSON.stringify(detail)]);
        trace.push("detail");
        return { rowCount: details };
      }
      if (sql.includes("INSERT INTO public.owner_statement_lines")) return { rowCount: 0 };
      trace.push(sql);
      return { rowCount: sql.includes("INSERT INTO app.owner_statement_offsets") ? offsets : 1 };
    } } as unknown as Client;
    await appendStatementOffsets(client, "s", version, calc);
    const baseline = trace.splice(0);
    const write = () => appendStatementDetail(client, "s", version, calc, detail);
    await write();
    const paired = [...baseline.slice(0, -1), "detail", baseline.at(-1)];
    assert.deepEqual(trace.splice(0), paired);
    details = 0;
    await assert.rejects(write(), { key: "errors.statementPreviewChanged" });
    assert.deepEqual(trace.splice(0), paired);
    offsets = 0;
    await assert.rejects(write(), { key: "errors.statementPreviewChanged" });
    assert.deepEqual(trace, baseline);
  }
});

test("MGT-27 / D8: empty corrected lines are authoritative, incomplete or failed reads refuse", async () => {
  const read = (doc: unknown) => resolveStatements({ query: async () => ({ rows: [{ id: "s", doc }] }) } as unknown as Client,
    session, "detail", ["s"]);
  assert.deepEqual(await read(null), []);
  const complete = { ...figures, lines: [], properties: "", addresses: [] };
  assert.deepEqual(await read(complete), [{ id: "s", ...complete }]);
  for (const bad of [{ unavailable: true }, figures, { ...complete, closing: "16000" },
    { ...complete, lines: null }, { ...complete, versionId: "bad" }, { ...complete, addresses: null },
    { ...complete, lines: [{ line_type: "rent", amount: "16000", description: "Original" }] },
    { ...complete, rent: "16000", closing: "16000" }, { ...complete, versionId: null }, { ...complete, versionNo: 1 }]) {
    await assert.rejects(read(bad), /Statement unavailable/);
  }
  await assert.rejects(resolveStatements({ query: async () => { throw new Error("read failed"); } } as unknown as Client,
    session, "list"), /read failed/);
  const legacy = { ...complete, versionNo: 1, versionId: null, directRent: null, calculationPolicy: null };
  assert.deepEqual(checkStatement(legacy, true, session), legacy);
});

test("MGT-25 / MGT-60: exact allocation, direct, deposit, payout and receipt evidence reconciles once", () => {
  const n = BigInt, rent = n("9007199254740993"), zero = n(0);
  const payment = (collector: string, amount: bigint) => ({
    id: collector, property_id: "p", collector, is_deposit: false, allocations: [{
      id: "a", invoice_id: "i", attributed: { rent: amount, utility: n(10), other: n(2), deposit: n(5) },
    }],
  });
  const calc = {
    ownerContactId: "o", currency: "USD", start: "2095-11-01", end: "2095-11-30", fingerprint: "f",
    calculationPolicy: "calc-s3-v1", previous: { version_id: versionId, closing_balance_minor: "2" },
    netInput: { opening: n(2), companyRent: rent, directRent: n(50), otherIncome: n(12),
      managementFee: n(5), expenses: n(3), payouts: n(-10), prepayDraws: zero },
    closing: String(rent + n(16)), fee: n(5), rule: { name: "Fee" },
    propertyAmounts: [{ name: "P", propertyId: "p", rent, utility: n(10), other: n(2) }],
    payments: [payment("company", rent), payment("owner_direct", n(50)),
      { id: "deposit", property_id: "p", is_deposit: true, amount_minor: "120", allocations: [
        { id: "d", invoice_id: "i", attributed: { rent: zero, utility: zero, other: zero, deposit: n(100) } },
      ] }],
    expenses: [{ id: "e", property_id: "p", category: "repair", receipt_file_id: "file", applied: n(3) }],
    transfers: [{ transaction_id: "tx", amount: "-10", property_id: "p" }],
  } as unknown as StatementCalculation;
  const detail = buildStatementDetail("s", calc);
  assert.equal(detail.snapshot.company_rent_minor, String(rent));
  assert.equal(detail.deposit, "110");
  assert.equal(detail.deposits[0].amount, "120");
  assert.equal(detail.lines.at(-1)?.receipt_file_id, "file");
  assert.equal(detail.previous?.version_id, versionId);
  assert.doesNotMatch(JSON.stringify(detail.snapshot), /payment_id|receipt_file|property_id|open_minor|transfers|receipts/);
  for (const patch of [{ transfers: [] }, { fee: zero }, { expenses: [] }, { previous: null }, { payments: [] }, { propertyAmounts: [] }]) {
    assert.throws(() => buildStatementDetail("s", { ...calc, ...patch }), /statementPreviewChanged/);
  }
});

test("OWN-02 / MGT-27: document and PDF render corrected items and a separate deposit in both locales", () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const t = makeT(locale);
    const row = { ...figures, currency: "USD", rent: "700", closing: "700", deposit: "200" };
    const html = renderToStaticMarkup(<StatementDocument row={row} locale={locale} t={t}
      lines={[{ line_type: "rent", amount: "700", description: "Current property" }]} />);
    assert.match(html, /data-version-no="2"/);
    assert.ok(html.includes(versionId));
    const pdf = buildStatementPdf({ ...row, id: "s", orgId: "org", ownerName: "Owner", audience: "owner",
      periodStart: "2095-11-01", periodEnd: "2095-11-30", addresses: [],
      lines: [{ lineType: "rent", amount: "700", description: "Current property" }] }, locale, "gregorian", t);
    for (const output of [html, JSON.stringify(pdf)]) {
      assert.match(output, /Current property/);
      assert.match(output, /7\.00/);
      assert.match(output, /2\.00/);
      assert.doesNotMatch(output, /9\.00|160\.00/);
    }
  }
});

test("MGT-156-AC5: B086 changes only the owner predicate and retains service-only admission", () => {
  const migration = readFileSync("supabase/migrations/20261231130000_stmt_v1b_version_details.sql", "utf8");
  const old = readFileSync("supabase/migrations/20261126130000_b086_payment_report_screenshots.sql", "utf8");
  const fn = (sql: string) => sql.slice(sql.indexOf("FUNCTION app.b086_read(")).split("END $$;")[0];
  const parts = (s: string) => [s.split(" AND p_statement IS NOT NULL THEN")[0], s.split(" END IF;\n IF allowed IS NOT TRUE")[1]];
  assert.deepEqual(parts(fn(migration)), parts(fn(old)));
  assert.ok(migration.includes(createHash("md5").update(fn(old).split("$$")[1]+"END ").digest("hex")));
  assert.match(fn(migration), /app\.statement_document\(p_statement,'owner',p_session,'rent'\)/);
  assert.deepEqual(migration.match(/GRANT EXECUTE[^;]+/g),
    ["GRANT EXECUTE ON FUNCTION app.statement_document(uuid,text,uuid,text,uuid) TO authenticated"]);
  assert.match(migration, /DEFERRABLE INITIALLY DEFERRED/);
  assert.match(migration, /UNIQUE NULLS NOT DISTINCT \(org_id, statement_id, version_id\)/);
});

test("V1B-R3 / MGT-27: batch reads isolate denied, incomplete and malformed documents", async () => {
  const complete = { ...figures, rent: "700", closing: "700", properties: "Good", feeRule: null, addresses: [],
    lines: [{ line_type: "rent", description: "Good", amount: "700" }] };
  const rows = [
    { id: "denied", doc: null },
    { id: "legacy", doc: { unavailable: true } },
    { id: "good", doc: complete },
    { id: "invalid", doc: { ...complete, closing: "16000" } },
  ];
  const client = { query: async () => ({ rows }) } as unknown as Client;
  for (const mode of ["list", "roster", "detail"] as const) {
    const found = await resolveStatements(client, session, mode, rows.map(r => r.id));
    assert.deepEqual(found, [
      { id: "legacy", unavailable: true },
      { id: "good", ...complete },
      { id: "invalid", unavailable: true },
    ]);
  }
});

test("V1B-R4 / MGT-27: only the history projection consults the ledger flag", () => {
  const sql = readFileSync("supabase/migrations/20261231130000_stmt_v1b_version_details.sql", "utf8");
  const reader = sql.split("CREATE FUNCTION app.statement_document(")[1].split("END $$;")[0];
  const [before, history] = reader.split("IF p_mode='history' THEN");
  assert.equal(before.includes("app.b014_flag_on"), false, "current documents must not consult the ledger flag");
  assert.equal(reader.match(/app\.b014_flag_on\(/g)?.length, 1);
  assert.match(history.split("IF p_version IS NOT NULL")[0], /app\.b014_flag_on\(s\.org_id,'owner_net_ledger'\) IS NOT TRUE/);
});

test("V1B-R4 / D8: an all-legacy month stays navigable without a ledger flag lookup", async () => {
  const client = { query: async (sql: string) => {
    assert.match(sql, /app\.statement_document/);
    assert.doesNotMatch(sql, /platform_settings|owner_net_ledger/);
    return { rows: [{ id: "legacy", doc: { unavailable: true } }] };
  } } as unknown as Client;
  for (const mode of ["list", "roster"] as const) {
    assert.deepEqual(await resolveStatements(client, session, mode), [{ id: "legacy", unavailable: true }]);
  }
  assert.deepEqual(await resolveStatements(client, session, "properties", ["legacy"]), [{ id: "legacy", unavailable: true }]);
});
