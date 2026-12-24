import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as i18n from "../i18n";
import * as i18nErrors from "../i18n/errors";
import { FlowError } from "./errors";
import * as copy from "../i18n/lanes/brand-v3";
import { matchAbout } from "@/i18n/lanes/bank-suggestion";
import { withoutMgt226HostEdits } from "./mgt226-reviewed-edits";
import * as mgt226 from "../i18n/lanes/brand-v3-mgt226";
import * as reportHrefs from "../lib/report-href";
import * as bankCopy from "../i18n/bank-matching";
import * as rules from "./bank-matching-rules";
import * as format from "./format";
import { bankCandidateState, type BankMonth, type BankMonthRow } from "./b3-bank-month";
import { EmptyState } from "../components/empty-state";

const requireHere = createRequire(import.meta.url);
const source = (path: string) => readFileSync(path, "utf8");
function compile(text: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const ui = compile(source("src/components/v3/m/bank/bank.tsx"), {
  "../../../../i18n/lanes/brand-v3-mgt226": mgt226, "../../../../lib/report-href": reportHrefs,
  "../../../../i18n": i18n, "../../../../i18n/errors": i18nErrors, "../../../../i18n/lanes/brand-v3": copy, "../../../../i18n/bank-matching": bankCopy,
  "../../../../server/bank-matching-rules": rules, "../../../../server/format": format, "../../../empty-state": { EmptyState },
  "@/components/link": { default: ({ children, ...props }: React.PropsWithChildren<{ href: string }>) => <a {...props}>{children}</a> },
  "next/navigation": { useRouter: () => ({ refresh() {} }) },
});
const View = ui.BankMonthView as typeof import("../components/v3/m/bank/bank").BankMonthView;
const Decision = ui.BankDecision as typeof import("../components/v3/m/bank/bank").BankDecision;
const Loading = ui.BankLoading as typeof import("../components/v3/m/bank/bank").BankLoading;
const submit = ui.submitBankRequest as typeof import("../components/v3/m/bank/bank").submitBankRequest;
const href = ui.bankHref as typeof import("../components/v3/m/bank/bank").bankHref;
const adjacent = ui.adjacentBankMonth as typeof import("../components/v3/m/bank/bank").adjacentBankMonth;
const amount = ui.bankAmount as typeof import("../components/v3/m/bank/bank").bankAmount;
const candidate = { paymentId: "payment", suggestionId: "suggestion", name: "Synthetic", paidOn: "2030-05-12", amountMinor: "3200000", currency: "TWD",
  basis: { amountExact: true, last5Matched: true, dateDeltaDays: 0 }, invoices: [{ id: "invoice", month: "2030-04", number: "INV-1", amountMinor: "3200000" }] };
const row: BankMonthRow = { id: "bank1", postedOn: "2030-05-12", last5: "12345", amountMinor: "3200000", currency: "TWD", memo: "Synthetic memo", account: "Synthetic account", status: "suggested", candidates: [candidate], candidateState: { kind: "exact", count: 1 } };
const ready: Extract<BankMonth, { state: "ready" }> = { state: "ready", month: "2030-05", filter: "review", timezone: "UTC",
  counts: { all: 42, matched: 36, review: 4, ignored: 2 }, filteredCount: 4, lastUploadAt: "2030-06-01T12:00:00Z", lastUploadScope: "org_unarchived_accounts_all_time",
  accounts: [{ id: "account", nickname: "Synthetic account", currency: "TWD" }], rows: [row], nextCursor: null };

test("R1-BANK labels/actions, exactly one solid primary, counts and upload scope; zh/en", () => {
  const several = [candidate, { ...candidate, paymentId: "p2", suggestionId: "s2", basis: { ...candidate.basis, dateDeltaDays: 2 } }];
  const sameDay = [candidate, { ...candidate, paymentId: "p3", suggestionId: "s3" }];
  const rows = [row, { ...row, id: "bank2", candidates: several, candidateState: bankCandidateState(several) },
    { ...row, id: "bank3", candidates: sameDay, candidateState: bankCandidateState(sameDay) },
    { ...row, id: "bank4", candidates: [], candidateState: bankCandidateState([]) }];
  const html = renderToStaticMarkup(<View data={{ ...ready, rows }} locale="zh-TW" />);
  // Spec-Change: copy audit Ruling 3, Z16. Localized labels, unchanged submitted codes.
  assert.match(html, /<option value="iso">西元（例如 2026-11-01）<\/option>/);
  assert.match(html, /<option value="roc">民國（例如 115\/11\/01）<\/option>/);
  const english = renderToStaticMarkup(<View data={{ ...ready, rows }} locale="en" />);
  assert.match(english, /<option value="iso">YYYY-MM-DD<\/option>/);
  // Spec-Change: copy audit Ruling 3 E13 — English names the ROC (Minguo) calendar with an example, never bare "ROC".
  assert.match(english, /<option value="roc">ROC \(Minguo\) calendar \(115\/01\/05 = January 5, 2026\)<\/option>/);
  // Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): pre-r16 3.0 strings, built pages too.
  for (const text of ["5 月銀行明細共 42 筆，36 筆已對帳，4 筆待你查看。", "三項皆相符，尚未確認", "有 2 筆可能", "同一天同金額有 2 筆", "沒有對得上的帳單", "確認配對", "不是此筆", "選一筆", "手動配對", "本組織未封存帳戶，不限月份。", "Synthetic memo", "INV-1", "2030-04"]) assert.ok(html.includes(text), text);
  assert.equal((html.match(/class="btn pri"/g) ?? []).length, 1);
  assert.equal((html.match(/data-testid="bank-row"/g) ?? []).length, 4);
  assert.doesNotMatch(html, /onclick=|自動配對|自動確認/);
  const en = renderToStaticMarkup(<View data={ready} locale="en" />); assert.match(en, /All three match, not confirmed yet/);
  for (const status of ["matched", "ignored"] as const) {
    const done = renderToStaticMarkup(<View data={{ ...ready, rows: [{ ...row, status }] }} locale="zh-TW" />);
    assert.doesNotMatch(done, /<button[^>]*>確認配對|<button[^>]*>不是此筆/);
  }
});

test("loading and failure have no figures; retry preserves context; empty uses shipped BANK copy", () => {
  const loading = renderToStaticMarkup(<Loading locale="zh-TW" />);
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(loading, /0 筆|NT\$|月銀行明細共/);
  const error = renderToStaticMarkup(<View data={{ state: "unavailable" }} locale="zh-TW" month="2030-04" filter="all" cursor="abc" />);
  assert.match(error, /再試一次/); assert.match(error, /month=2030-04/); assert.match(error, /filter=all/); assert.match(error, /cursor=abc/);
  // Spec-Change: copy audit Ruling 1, A P1 empty-state titles
  assert.doesNotMatch(error, /0 筆|NT\$|尚無對帳建議/);
  const empty = renderToStaticMarkup(<View data={{ ...ready, counts: { all: 0, matched: 0, review: 0, ignored: 0 }, filteredCount: 0, rows: [] }} locale="zh-TW" />);
  assert.match(empty, /尚無對帳建議/); assert.match(empty, /上傳銀行明細後，會比對租客的繳租回報讓你確認。/);
  assert.equal((empty.match(/class="btn pri"/g) ?? []).length, 1);
});

test("decision UI keeps explicit reason, stored basis and payment target; no candidates disables confirmation", () => {
  const html = renderToStaticMarkup(<Decision row={row} locale="zh-TW" mode="match" onClose={() => {}} onSuccess={() => {}} />);
  assert.match(html, /name="reason"[^>]*required/); assert.match(html, /建立建議時的依據：/); // Spec-Change: copy audit Ruling 3, Z15
  assert.match(html, /日期相差 0 天/);
  assert.match(html, /value="suggestion:suggestion"/); assert.doesNotMatch(html, /btn pri|name="invoiceId"/);
  const empty = renderToStaticMarkup(<Decision row={{ ...row, candidates: [] }} locale="zh-TW" mode="match" onClose={() => {}} onSuccess={() => {}} />);
  assert.match(empty, /沒有對得上的帳單/); assert.match(empty, /<button class="btn" disabled="">確認配對/);
  assert.match(source("src/components/v3/m/bank/bank.tsx"), /No optimistic financial state/);
});

test("month and chip changes discard cursor; keyset next keeps filter; signed/large minor values survive", () => {
  assert.equal(adjacent("2030-01", -1), "2029-12"); assert.equal(adjacent("2030-12", 1), "2031-01");
  assert.equal(href("2030-05", "matched"), "/m/bank?filter=matched&month=2030-05");
  assert.match(href("2030-05", "all", "abc"), /cursor=abc/);
  assert.match(amount("-10000", "TWD", "zh-TW"), /-NT\$100|NT\$-100/);
  assert.equal(amount("9007199254740993", "USD", "en"), "USD 90071992547409.93");
});

test("v3 submits unchanged decision payloads and file to the existing API; failed responses never count as success", async () => {
  for (const payload of [{ bankId: "b", suggestionId: "s", decision: "match", reason: "confirmed_amount" },
    { bankId: "b", suggestionId: "s", decision: "reject", reason: "wrong_payment" },
    { bankId: "b", paymentId: "p", decision: "match", reason: "other" }] as Record<string, string>[]) {
    await submit(payload, async (url, init) => {
      assert.equal(url, "/api/bank/matching"); assert.equal(init?.method, "POST"); assert.deepEqual(JSON.parse(String(init?.body)), payload);
      return Response.json({ ok: true });
    });
  }
  const file = new FormData(); file.set("file", new File(["date,amount\n2030-05-01,1"], "synthetic.csv"));
  await submit(file, async (_url, init) => { assert.equal(init?.body, file); assert.equal(init?.headers, undefined); return Response.json({ ok: true }); });
  for (const [status, ok] of [[400, false], [403, false], [200, false]] as const) await assert.rejects(submit({}, async () => Response.json({ ok }, { status })));
  await assert.rejects(submit({}, async () => { throw new Error("offline"); }));
});

const baseline = (path: string) => execFileSync("git", ["show", `52e290f1219813968331b9294f58c995ff4e3925:${path}`], { encoding: "utf8" });
test("OFF page is byte-identical after the v3 fork; existing read order and decision checks unchanged", async () => {
  // Spec-Change: MGT-226-AC7 — minus exactly the sentence on the row of a match that wasn't approved.
  // Spec-Change: Design 2026-12-24 — a suggestion says which home and bill it is about, without its score. Exactly these lines, each once.
  const ABOUT = [
    ['import { matchAbout } from "@/i18n/lanes/bank-suggestion";\nimport { bankMatchRows } from "@/server/bank-match-rows";\nimport { latestUnmatchedPayment } from "@/server/queries";', 'import { latestUnmatchedPayment, listMatches } from "@/server/queries";'],
    ["bankMatchRows(session)]", "listMatches(session)]"],
    ["<div>{matchAbout(displaySampleName(match.tenant), match.about, session.locale)}", "{displaySampleName(match.tenant)}"],
    ['{[match.posted_on, match.last5].filter(Boolean).join(" · ")}', '{match.posted_on} · {match.last5} · {t("i_score", { score: match.score })}'],
    ["</div></div>\n                    </td>", "</div>\n                    </td>"],
  ];
  const path = "src/app/m/bank/page.tsx", old = baseline(path), current = withoutMgt226HostEdits(path, ABOUT.reduce((text, [now, before]) => {
    assert.equal(text.split(now).length, 2, now); return text.replace(now, () => before);
  }, source(path)));
  const marker = "  if (await bankMatchingEnabled(session)) {", now = "  if (matching) {";
  // The legacy branches after the matching check are byte-identical; only the condition line now reuses the read value.
  assert.ok(current.includes(now)); assert.equal(current.slice(current.indexOf(now) + now.length), old.slice(old.indexOf(marker) + marker.length));
  assert.match(current, /searchParams: Promise<BankSearchParams>/); assert.doesNotMatch(current, /BankPage\([^\n]*=\s*\{/);
  // Spec-Change: MGT-169-AC6 Deposit Q6 (hub 106545cd) — legacy bank form also returns the approved refusal.
  const legacyActions = baseline("src/server/bank-matching-actions.ts").replace(
    'import { decideBankMatch, importBankFile } from "./bank-matching";',
    'import { decideBankMatch, importBankFile } from "./bank-matching";\nimport { FlowError } from "./errors";');
  const decisionStart = legacyActions.indexOf("export async function actionDecideBankMatch");
  assert.equal(withoutMgt226HostEdits("src/server/bank-matching-actions.ts", source("src/server/bank-matching-actions.ts")), legacyActions.slice(0, decisionStart) + legacyActions.slice(decisionStart).replace(
    '} catch { redirect("/m/bank?error=errors.generic"); }', [
      "} catch (error) {",
      '    const key = error instanceof FlowError && ["errors.firstBillCustodianMissing", "errors.firstBillDepositReversalRefused"].includes(error.key)',
      '      ? error.key : "errors.generic";',
      '    redirect(`/m/bank?error=${key}`);',
      "  }",
    ].join("\n")));
  // B-010 fix-forward (#34 BLK-MAC-02): bank matching changes only by the flag-ON management-collector guard and the
  // server-attributed confirmation record; with payment results OFF (resultEnabled false) both are skipped.
  const fixForward = baseline("src/server/bank-matching.ts")
    .replace("    if (payment.status === \"submitted\") {\n", "    // B-010 CAP-M-35: with payment results ON, bank matching (confirming or\n    // linking an already-confirmed payment) is limited to management-collected\n    // payments; owner-collected ones use the explicit proxy confirmation flow.\n    if (resultEnabled) {\n      const collector = (await client.query<{collector:string}>(`SELECT collector FROM app.b010_payment_collector($1)`,[payment.id])).rows[0];\n      if (!collector || collector.collector !== \"management\") throw fail();\n    }\n    if (payment.status === \"submitted\") {\n")
    .replace("      await allocateAndLedger(client,payment,session.userId,invoices);\n      const source=resultEnabled", "      await allocateAndLedger(client,payment,session.userId,invoices);\n      if (resultEnabled) await client.query(`SELECT app.b010_record_confirmation($1,false,'bank_match')`,[payment.id]);\n      const source=resultEnabled");
  // B-078 CEO ruling 2026-11-21 16:55 PST (a): cash is never a bank-match candidate. Exactly these five edits, each
  // applied once: three candidate queries gain `method IS DISTINCT FROM 'cash'`, and the match path refuses cash.
  const b078CashExclusion = (text: string) => ([
    ["AND p.status IN ('submitted','confirmed') ORDER BY p.paid_on DESC,p.id`", "AND p.status IN ('submitted','confirmed') AND p.method IS DISTINCT FROM 'cash' ORDER BY p.paid_on DESC,p.id`"],
    ["WHERE s.org_id=$1 AND s.status='suggested' AND p.bank_transaction_id IS NULL AND p.status IN ('submitted','confirmed')`", "WHERE s.org_id=$1 AND s.status='suggested' AND p.bank_transaction_id IS NULL AND p.status IN ('submitted','confirmed') AND p.method IS DISTINCT FROM 'cash'`"],
    ["AND bank_transaction_id IS NULL AND status IN ('submitted','confirmed')`,[session.orgId,account.currency", "AND bank_transaction_id IS NULL AND status IN ('submitted','confirmed') AND method IS DISTINCT FROM 'cash'`,[session.orgId,account.currency"],
    ["status:string;bank_transaction_id:string|null}>(`SELECT id::text,org_id::text,property_id::text,lease_id::text,currency,amount_minor::text,payer_contact_id::text,status::text,bank_transaction_id::text FROM payments WHERE org_id=$1 AND id=$2 FOR UPDATE`", "status:string;bank_transaction_id:string|null;method:string}>(`SELECT id::text,org_id::text,property_id::text,lease_id::text,currency,amount_minor::text,payer_contact_id::text,status::text,bank_transaction_id::text,method::text FROM payments WHERE org_id=$1 AND id=$2 FOR UPDATE`"],
    ["    if (!payment || !initialPayment ||", "    // B-078 (CEO 2026-11-21): cash is never matched to a bank line, suggested or picked by hand.\n    if (!payment || payment.method === \"cash\" || !initialPayment ||"],
  ] as const).reduce((out, [from, to]) => { assert.equal(out.split(from).length - 1, 1, from); return out.replace(from, to); }, text);
  // Spec-Change (B-117, TEN-53-AC8 race line / Round 10 batch 2 Q39; design note r3 §3.4, Codex r2 S4): decideBankMatch also
  // runs inside the bounded 55P03 retry, and operation() keeps the SQLSTATE on its unchanged public fail() (non-enumerable).
  const b117 = b078CashExclusion(fixForward)
    .replace('import { allocateAndLedger, lockAllocationInvoices } from "./domain";', 'import { allocateAndLedger, lockAllocationInvoices, retryPaymentRowBusy } from "./domain";')
    .replace('    } catch { await client.query("ROLLBACK"); throw fail(); }\n', [
      "    } catch (error) {",
      '      await client.query("ROLLBACK");',
      "      // B-117 (design note r3 §3.4): the public failure stays fail(); the SQLSTATE rides along, non-enumerable and never",
      "      // serialized, so retryPaymentRowBusy can tell a held payment row (55P03) from any other failure after the rollback.",
      "      const failure = fail();",
      "      const code = (error as { code?: unknown } | null)?.code;",
      '      if (typeof code === "string") Object.defineProperty(failure, "dbCode", { value: code, enumerable: false });',
      "      throw failure;",
      "    }", ""].join("\n"))
    .replace("  return operation(session,true,async (client) => {\n    if (requestId) {", "  return retryPaymentRowBusy(() => operation(session,true,async (client) => {\n    if (requestId) {")
    .replace(/    return true;\n  \}\);\n\}\n$/, "    return true;\n  }));\n}\n");
  assert.notEqual(b117, b078CashExclusion(fixForward));
  // Spec-Change: MGT-169-AC6 Deposit Q6 (hub 106545cd); preserve the full B-117
  // baseline apart from the exact SQLSTATE mapper and the shared allocation actor.
  const j32 = 'import { mapDbError } from "./errors";\n' + b117
    .replace("async function authorize", [
      "export function mapBankMatchingError(error: unknown): Error {",
      "  const code = (error as { code?: unknown } | null)?.code;",
      '  if (code === "J3201" || code === "J3203") return mapDbError(error);',
      "  const failure = fail();",
      '  if (typeof code === "string") Object.defineProperty(failure, "dbCode", { value: code, enumerable: false });',
      "  return failure;",
      "}",
      "async function authorize",
    ].join("\n"))
    .replace([
      "      const failure = fail();",
      "      const code = (error as { code?: unknown } | null)?.code;",
      '      if (typeof code === "string") Object.defineProperty(failure, "dbCode", { value: code, enumerable: false });',
      "      throw failure;",
    ].join("\n"), "      throw mapBankMatchingError(error);")
    .replace("await allocateAndLedger(client,payment,session.userId,invoices);", "await allocateAndLedger(client,payment,session.userId,invoices,session.role ?? session.kind);");
  // Spec-Change: GO F1 fix PR (CoS 12/08, B-009 integrity): suggestionId is lowercased before the digest, exactly like
  // bankId and paymentId, so a mixed-case retry hashes to the same request. Exactly this one line is added.
  const paymentIdLine = "  if (isUuid(input.paymentId)) input = {...input,paymentId:input.paymentId.toLowerCase()};\n";
  assert.equal(j32.split(paymentIdLine).length - 1, 1, "B-009 lowercase anchor");
  const b009 = j32.replace(paymentIdLine, paymentIdLine + "  if (isUuid(input.suggestionId)) input = {...input,suggestionId:input.suggestionId.toLowerCase()};\n");
  // Spec-Change: MGT-200 — a match that confirms a payment first takes the owner-month lock and then stores the month it
  // counts in. The database knows who is acting, and
  // where, also without payment results. Exactly these four edits, each once.
  const mgt200 = ([
    ['import { bankMatchBasis } from "../lib/bank-match-basis";\n', 'import { bankMatchBasis } from "../lib/bank-match-basis";\nimport { lockOwnerMonths } from "./owner-open-month";\nimport { paymentReportMonthSql } from "./payment-report-month";\n'],
    ["      resultEnabled=flag && await lockPaymentResultContext(client,session,initialPayment.lease_id);\n", "      // MGT-200: before any payment or invoice row is locked (owner-open-month.ts).\n      await lockOwnerMonths(client,session.orgId);\n      resultEnabled=flag && await lockPaymentResultContext(client,session,initialPayment.lease_id);\n"],
    ["      if (flag) await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`,[session.userId]);\n", "      // Also without payment results: the owner-month functions (MGT-200) check who is asking, and for a sandbox where.\n      await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)`,[session.userId,session.orgId,session.environment]);\n"],
    ["confirmed_at=now(),bank_transaction_id=$3 WHERE", 'confirmed_at=now(),bank_transaction_id=$3,report_month=${paymentReportMonthSql("org_id","property_id","currency","paid_on")} WHERE'],
  ] as const).reduce((out, [from, to]) => { assert.equal(out.split(from).length - 1, 1, from); return out.replace(from, () => to); }, b009);
  // Spec-Change: PLT-55-AC1 (LINE messages right after the save) — after the commit a matched payment is handed to the
  // sender, which sends only the message the database wrote. Every write also says whether the app may send by LINE (tx-settings.ts). Exactly these six edits, each once.
  const plt55 = ([
    ['import { paymentReportMonthSql } from "./payment-report-month";\n', 'import { paymentReportMonthSql } from "./payment-report-month";\nimport { scheduleLineSend } from "./line/send-now";\n'],
    ['import type { Session } from "./types";\n', 'import type { Session } from "./types";\nimport { transactionSettings } from "./tx-settings";\n'],
    ["    try {\n      if (!await authorize(client,session,write))", "    try {\n      if (write) await client.query(`SELECT ${transactionSettings()}`);\n      if (!await authorize(client,session,write))"],
    ["  return retryPaymentRowBusy(() => operation(session,true,async (client) => {\n    if (requestId) {", "  let matchedPayment: string | null = null;\n  const done = await retryPaymentRowBusy(() => operation(session,true,async (client) => {\n    if (requestId) {"],
    ['suggestion ? "suggestion" : "manual",reason,session.userId,requestId ?? null,requestId ? digest : null]);\n    return true;\n', 'suggestion ? "suggestion" : "manual",reason,session.userId,requestId ?? null,requestId ? digest : null]);\n    matchedPayment = payment.id;\n    return true;\n'],
    ["    return true;\n  }));\n}\n", '    return true;\n  }));\n  scheduleLineSend("payment", matchedPayment, session);\n  return done;\n}\n'],
  ] as const).reduce((out, [from, to]) => { assert.equal(out.split(from).length - 1, 1, from); return out.replace(from, () => to); }, mgt200);
  assert.equal(withoutMgt226HostEdits("src/server/bank-matching.ts", source("src/server/bank-matching.ts")), plt55);
  // B009 requestId forwarding and the approved J3.2 C refusal keys only.
  assert.equal(withoutMgt226HostEdits("src/app/api/bank/matching/route.ts", source("src/app/api/bank/matching/route.ts")), ('import { FlowError } from "@/server/errors";\n' + baseline("src/app/api/bank/matching/route.ts")).replace(
    'suggestionId:typeof body.suggestionId === "string" ? body.suggestionId : undefined});',
    'suggestionId:typeof body.suggestionId === "string" ? body.suggestionId : undefined,...(typeof body.requestId === "string" ? {requestId:body.requestId} : {})});')
    .replace('} catch { return Response.json({ok:false},{status:400,headers:{"Cache-Control":"private, no-store"}}); }',
      '} catch (error) { return Response.json({ok:false,...(error instanceof FlowError && ["errors.firstBillCustodianMissing", "errors.firstBillDepositReversalRefused"].includes(error.key) ? {error:error.key} : {})},{status:400,headers:{"Cache-Control":"private, no-store"}}); }'));
  for (const matching of [false, true]) {
    const trace: string[] = [];
    const box = (name: string) => function Box(props: Record<string, unknown>) { return <div data-test={name}>{JSON.stringify(props, (_key, v) => typeof v === "function" ? undefined : v)}</div>; };
    const mocks = {
      "@/server/consent-gate": { requireCurrentConsent: async () => { trace.push("consent"); } },
      "@/server/session": { getSession: async () => { trace.push("session"); return { orgId: "org", locale: "en" }; } },
      "@/i18n": { makeT: () => (key: string) => key }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => false },
      "@/components/v3/m/bank/page": { BankV3Page: () => { throw new Error("OFF invokes v3"); } },
      "@/components/v3/m/bank/bank": { BankLoading: () => null },
      "@/server/bank-matching": { bankMatchingEnabled: async () => { trace.push("enabled"); return matching; }, bankBoard: async () => { trace.push("board"); return { synthetic: true }; } },
      "@/server/queries": { latestUnmatchedPayment: async () => { trace.push("payment"); return null; }, listMatches: async () => { trace.push("matches"); return []; } },
      "@/components/management-empty-state": { ManagementEmptyState: box("empty") }, "@/components/bank-matching": { BankMatching: box("bank") },
      "@/components/dialogs": { ApproveForm: box("approve"), BankImport: box("upload") }, "@/components/ui": { ErrorBanner: box("error"), PageHeader: box("header") },
      "@/components/recorded-row": {}, "@/server/payment-panel-links": {}, "@/server/waiting-report-rows": { matchReportHref: () => assert.fail("only after a refused approval") },
      "@/server/domain": { sampleCsv: () => "" }, "@/server/format": format, "@/server/sandbox-data": { displaySampleName: (s: string) => s },
    };
    const render = async (text: string) => {
      trace.length = 0;
      const page = compile(text, mocks).default as (props: { searchParams: Promise<{ error?: string }> }) => Promise<React.ReactNode>;
      const html = renderToStaticMarkup(await page({ searchParams: Promise.resolve({}) })); return { html, trace: [...trace] };
    };
    assert.deepEqual(await render(current), await render(old));
  }
});

test("existing API executes consent + literal bank.reconcile + existing ops for accept/reject/manual/import", async () => {
  const trace: unknown[] = [];
  const session = { orgId: "synthetic" };
  const api = compile(source("src/app/api/bank/matching/route.ts"), {
    "@/server/errors": { FlowError },
    "@/server/session": { readSession: async () => session },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown, key: string) => { trace.push(key); return s; } },
    "@/server/consent-gate": { requireCurrentConsent: async () => { trace.push("consent"); return null; } },
    "@/server/bank-matching": { decideBankMatch: async (s: unknown, input: unknown) => { assert.equal(s, session); trace.push(input); return true; },
      importBankFile: async (...args: unknown[]) => { trace.push(args); return { duplicate: true }; } },
    "next/server": { NextResponse: Response },
  }).POST as (r: Request) => Promise<Response>;
  for (const body of [{ bankId: "b", suggestionId: "s", decision: "match", reason: "confirmed_amount" },
    { bankId: "b", suggestionId: "s", decision: "reject", reason: "wrong_payment" }, { bankId: "b", paymentId: "p", decision: "match", reason: "other" }]) {
    trace.length = 0; const response = await api(new Request("http://localhost/api/bank/matching", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    assert.equal(response.status, 200); assert.deepEqual(trace.slice(0, 2), ["bank.reconcile", "consent"]);
    assert.deepEqual(trace[2], { paymentId: undefined, suggestionId: undefined, ...body });
  }
  const form = new FormData(); form.set("file", new File(["date,amount\n2030-05-01,1"], "synthetic.csv")); form.set("account", "a"); form.set("encoding", "utf-8"); form.set("dateFormat", "iso");
  trace.length = 0; const response = await api(new Request("http://localhost/api/bank/matching", { method: "POST", body: form }));
  assert.equal(response.status, 200); assert.deepEqual(trace.slice(0, 2), ["bank.reconcile", "consent"]); assert.equal((trace[2] as unknown[])[1], "a");
});


test("client uses the existing closed reason set without importing server crypto", () => {
  for (const locale of ["zh-TW", "en"] as const) assert.deepEqual(Object.keys(bankCopy.bankMatchingStrings(locale).reasons), [...rules.BANK_MATCH_REASON_CODES]);
  assert.doesNotMatch(source("src/components/v3/m/bank/bank.tsx"), /import.*bank-matching-rules|node:crypto/);
});

test("R1-BANK-ROW / B009: the JSON decision route forwards requestId; the v3 panel reuses one id per operation (Codex r1)", async () => {
  const seen: unknown[] = [];
  const route = compile(source("src/app/api/bank/matching/route.ts"), {
    "@/server/errors": { FlowError },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => ({ orgId: "org", userId: "user" }) },
    "@/server/consent-gate": { requireCurrentConsent: async () => null },
    "@/server/bank-matching": { decideBankMatch: async (_session: unknown, input: unknown) => { seen.push(input); return true; }, importBankFile: async () => null },
    "@/server/session": { readSession: async () => ({}) },
    "next/server": { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
  }).POST as (request: Request) => Promise<Response>;
  const id = "0b9c3a52-5d0e-4c6b-9a3a-2f6f1b6f8c11";
  const post = (body: Record<string, string>) => route(new Request("http://x/api/bank/matching", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  assert.equal((await post({ bankId: "bank1", decision: "match", reason: "r", suggestionId: "s", requestId: id })).status, 200);
  assert.equal((seen[0] as { requestId?: string }).requestId, id);
  await post({ bankId: "bank1", decision: "reject", reason: "r", suggestionId: "s" });
  assert.equal((seen[1] as { requestId?: string }).requestId, undefined, "absent id stays absent (legacy callers)");
  // Client: the operation key covers bank row, decision, candidate and reason; the same key keeps its id (retry after a
  // lost response returns the stored receipt), a different key gets a fresh id.
  const ui = source("src/components/v3/m/bank/bank.tsx");
  assert.match(ui, /const key = JSON\.stringify\(\[row\.id, mode, candidateKey\(selected\), reason\]\);/);
  assert.match(ui, /if \(operation\.current\?\.key !== key\) operation\.current = \{ key, id: crypto\.randomUUID\(\) \};/);
  assert.match(ui, /requestId: operation\.current\.id/);
});

test("R1-BANK: brand_v3 ON without bank_matching keeps today's import/match page (no v3 unavailable state)", async () => {
  const trace: string[] = [];
  const box = (name: string) => function Box() { return <div data-test={name} />; };
  for (const [matching, expectV3] of [[false, false], [true, true]] as const) {
    let v3Rendered = false;
    const mocks = {
      "@/server/consent-gate": { requireCurrentConsent: async () => {} },
      "@/server/session": { getSession: async () => ({ orgId: "org", locale: "en" }) },
      "@/i18n": { makeT: () => (key: string) => key }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => { trace.push("v3"); return true; } },
      "@/components/v3/m/bank/page": { BankV3Page: () => { v3Rendered = true; return <div data-test="v3" />; } },
      "@/components/v3/m/bank/bank": { BankLoading: () => null },
      "@/server/bank-matching": { bankMatchingEnabled: async () => matching, bankBoard: async () => ({ synthetic: true }) },
      "@/server/queries": { latestUnmatchedPayment: async () => null }, "@/server/bank-match-rows": { bankMatchRows: async () => [] }, "@/i18n/lanes/bank-suggestion": { matchAbout },
      "@/components/management-empty-state": { ManagementEmptyState: box("empty") }, "@/components/bank-matching": { BankMatching: box("bank") },
      "@/components/dialogs": { ApproveForm: box("approve"), BankImport: box("upload") }, "@/components/ui": { ErrorBanner: box("error"), PageHeader: box("header") },
      "@/components/recorded-row": {}, "@/server/payment-panel-links": {}, "@/server/waiting-report-rows": { matchReportHref: () => assert.fail("only after a refused approval") },
      "@/server/domain": { sampleCsv: () => "" }, "@/server/format": format, "@/server/sandbox-data": { displaySampleName: (x: string) => x },
    };
    const page = compile(source("src/app/m/bank/page.tsx"), mocks).default as (props: { searchParams: Promise<Record<string, string>> }) => Promise<React.ReactNode>;
    const html = renderToStaticMarkup(await page({ searchParams: Promise.resolve({}) }));
    if (expectV3) assert.match(html, /<link rel="stylesheet" href="\/brand\/v3\/bank.css"/);
    else { assert.equal(v3Rendered, false); assert.match(html, /data-test="upload"/); assert.doesNotMatch(html, /bank\.css/); }
  }
});

test("after-start 12/24: a suggestion says whose home and which bill it is about, and not its score", async () => {
  assert.equal(matchAbout("林小美", { place: "青田街 3 樓 A", months: ["2026-12"] }, "zh-TW"), "林小美，青田街 3 樓 A，12 月帳單");
  assert.equal(matchAbout("林小美", { place: "青田街 3 樓", months: ["2026-11", "2026-12"] }, "zh-TW"), "林小美，青田街 3 樓，11、12 月帳單");
  assert.equal(matchAbout("May Lin", { place: "Qingtian 3F A", months: ["2026-12"] }, "en"), "May Lin, Qingtian 3F A, December bill");
  assert.equal(matchAbout("May Lin", { place: "Qingtian 3F A", months: ["2026-11", "2026-12"] }, "en"), "May Lin, Qingtian 3F A, November and December bills");
  assert.equal(matchAbout("林小美", { place: "青田街 3 樓 A", months: [] }, "zh-TW"), "林小美，青田街 3 樓 A", "which bill can't be told");
  const page = compile(source("src/app/m/bank/page.tsx"), {
    "@/server/consent-gate": { requireCurrentConsent: async () => {} }, "@/server/session": { getSession: async () => ({ orgId: "org", locale: "zh-TW" }) },
    "@/i18n": { makeT: () => (key: string) => key }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/components/v3/m/bank/page": {}, "@/components/v3/m/bank/bank": {}, "@/server/bank-matching": { bankMatchingEnabled: async () => false },
    "@/server/queries": { latestUnmatchedPayment: async () => null }, "@/i18n/lanes/bank-suggestion": { matchAbout },
    "@/server/bank-match-rows": { bankMatchRows: async () => [{ id: "s1", score: "0.5000", amount: "1680000", currency: "TWD", posted_on: "2026-12-20", last5: null, tenant: "林小美",
      payment_amount: "1680000", about: { place: "青田街 3 樓 A", months: ["2026-12"] } }] },
    "@/components/management-empty-state": {}, "@/components/bank-matching": {}, "@/components/dialogs": { ApproveForm: () => null, BankImport: () => null },
    "@/components/ui": { ErrorBanner: () => null, PageHeader: () => null }, "@/components/recorded-row": {}, "@/server/payment-panel-links": {}, "@/server/waiting-report-rows": {},
    "@/server/domain": { sampleCsv: () => "" }, "@/server/format": format, "@/server/sandbox-data": { displaySampleName: (x: string) => x },
  }).default as (props: { searchParams: Promise<Record<string, string>> }) => Promise<React.ReactNode>;
  const html = renderToStaticMarkup(await page({ searchParams: Promise.resolve({}) }));
  assert.match(html, /<td><div>林小美，青田街 3 樓 A，12 月帳單<div class="small muted">2026-12-20<\/div><\/div><\/td>/);
  assert.match(html, /NT\$16,800/); assert.doesNotMatch(html, /i_score|0\.5/);
});
