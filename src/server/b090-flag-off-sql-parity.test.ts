import { withoutBrandV4HostEdits } from "./brand-v4-reviewed-edits";
import { withoutCopyC2Edits } from "./copy-limits-reviewed-edits";
import { withoutRepairVendorDisplayEdits } from "./repair-vendor-display-reviewed-edits";
import assert from "node:assert/strict";
// B-117 (TEN-53-AC8; Codex code r1 SHOULD): queries.ts = baseline + the B-078 cash edits + the B-124 S2a written_off edits
// + the B-117 withdrawn/replaced edit (withQueriesEdits).
import { withB117TenantHistoryEdits, withB117UiEdits, withQueriesEdits } from "./b117-match-candidates";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as consent from "./consent";
import * as money from "./money";
import * as payNote from "./pay-note";
import * as repairRules from "./repair-rules";
import * as historyRules from "./tenant-payment-history-rules";
import * as monthlyDue from "./tenant-monthly-due-rules";
import * as leaseDue from "./tenant-lease-due";
import { withoutMgt226HostEdits } from "./mgt226-reviewed-edits";
import { withF20TenantHistory } from "./f20-privacy-expectations";
import type { Session } from "./types";

// B-090 slice 1 re-land (PENDING-RON PR-043; the #233 revert reason): the shared tenantPaymentHistory reader, which the
// brand_v3 OFF /t and /t/pay pages call, must issue byte-identical SQL text and parameters to origin/main's. RT-HOME
// reads its facts through its own v3-only reader (b090-tenant-home-reader.ts) instead. This test runs origin/main's
// tenant-payment-history.ts and the working tree's side by side against the same scripted database and compares every
// statement, every parameter list, the transaction options and the result.

const BASE = "a0aa278e3e92732b066fdbd74bd8f7430d76df0b"; // origin/main before B-090 slice 1 (re-land)
const PATH = "src/server/tenant-payment-history.ts";
const ORG = "00000000-0000-4000-8000-0000000000a1", USER = "00000000-0000-4000-8000-0000000000a2", SESSION = "00000000-0000-4000-8000-0000000000a3";
const LEASE = "00000000-0000-4000-8000-0000000000b1", INVOICE = "00000000-0000-4000-8000-0000000000c1", REPORT = "00000000-0000-4000-8000-0000000000d1";

type Log = unknown[][];
type Db = { gate: "on" | "off" | "missing"; lease: { status: string } | null; lineMismatch?: boolean; reports?: number };

function compile(source: string, log: Log, db: Db) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const client = { query: async (sql: string, params?: unknown[]) => { log.push(["query", sql, params ?? null]); return respond(sql, db); } };
  const mocks: Record<string, unknown> = {
    "@/server/b017-custom-role-governance": {
      guardEffectiveSession: async (s: Session, permission: unknown) => { log.push(["guard", permission]); return s; },
      withEffectiveAuthority: async (_c: unknown, _s: Session, permission: unknown, fn: () => Promise<unknown>) => { log.push(["authority", permission]); return fn(); },
    },
    "./db": { tx: async (userId: string, fn: (c: unknown) => Promise<unknown>, scope: unknown, options: unknown) => { log.push(["tx", userId, scope, options]); return fn(client); } },
    "./errors": { logServerError: (tag: string) => { log.push(["error", tag]); } },
    "./consent": consent, "./money": money, "./pay-note": payNote, "./repair-rules": repairRules,
    "./tenant-payment-history-rules": historyRules, "./tenant-monthly-due-rules": monthlyDue, "./tenant-lease-due": leaseDue,
    "./same-payment-reader": { sameReportsOf: async () => { log.push(["same"]); return []; } },
  };
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports.tenantPaymentHistory as (s: Session, leaseId: string, options: Record<string, unknown>) => Promise<unknown>;
}

const rows = (list: unknown[]) => ({ rows: list, rowCount: list.length });
function respond(sql: string, db: Db) {
  const stored = consent.buildStoredConsent("signup", new Date("2026-11-01T00:00:00Z"));
  if (sql.startsWith("SELECT o.feature_flags flags")) {
    if (db.gate === "missing") return rows([]);
    return rows([{ flags: { tenant_payment_history: db.gate === "on" }, global: { enabled: true, allowed_org_ids: [ORG] } }]);
  }
  if (/FROM public\.leases l JOIN public\.organizations o ON o\.id=l\.org_id JOIN public\.properties pr/.test(sql)) {
    return rows(db.lease ? [{ status: db.lease.status, currency: "TWD", timezone: "Asia/Taipei", flags: {}, global: {}, consent: stored }] : []);
  }
  if (sql.includes("FROM public.invoices WHERE")) {
    return rows([{ id: INVOICE, status: "partially_paid", total: "1850000", paid: "350000", settled: "0", balance: "1500000", due_on: "2090-03-05", currency: "TWD" }]);
  }
  if (sql.includes("FROM app.f20_lease_due(")) {
    return rows([{ balance: "1500000", pending: "350000", can_re_report: false }]);
  }
  if (sql.includes("FROM public.invoice_lines")) {
    return rows([{ invoice_id: INVOICE, charge_type: "rent", amount: db.lineMismatch ? "1" : "1850000", description: "Synthetic rent", period_start: "2090-03-01", line_no: 1, invoice_number: "INV-1" }]);
  }
  if (sql.startsWith("SELECT to_char(p.submitted_at")) return rows([{ submitted_at: "2090-01-10T00:00:00.000000Z" }]);
  if (sql.includes("LIMIT 51")) {
    return rows(Array.from({ length: db.reports ?? 1 }, (_, i) => ({ id: i ? `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` : REPORT, status: "submitted", amount: "350000", currency: "TWD",
      paid_on: "2090-01-10", submitted_at: "2090-01-10T00:00:00.000000Z", confirmed_at: null, rejected_reason: null, payer_contact_id: null })));
  }
  if (sql.endsWith(" pending")) return rows([{ pending: true }]);
  if (sql.endsWith("LIMIT 1") && sql.includes("p.status='submitted'")) return rows([{ amount: "350000", currency: "TWD" }]);
  if (sql.endsWith(" own")) return rows([{ own: false }]);
  if (sql.startsWith("SET LOCAL ROLE")) return rows([]);
  if (sql.includes("FROM public.audit_log")) return rows([]);
  if (sql.startsWith("SELECT 1 FROM public.leases")) return rows([{ "?column?": 1 }]);
  throw new Error(`Unscripted SQL: ${sql.slice(0, 80)}`);
}

const session = (over: Partial<Session> = {}): Session => ({
  userId: USER, sessionId: SESSION, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG, liveOrgId: ORG, environment: "live",
  locale: "zh-TW", calendar: "gregorian", leaseId: LEASE, consent: consent.buildStoredConsent("signup", new Date("2026-11-01T00:00:00Z")), ...over,
} as Session);

const scenarios: { label: string; db: Db; options: Record<string, unknown>; s?: Partial<Session>; lease?: string }[] = [
  { label: "tenant_payment_history gate off (the legacy body's own fallback)", db: { gate: "off", lease: { status: "active" } }, options: { view: "current" } },
  { label: "no org/session context", db: { gate: "missing", lease: null }, options: { view: "current" } },
  { label: "/t: current view, ready", db: { gate: "on", lease: { status: "active" } }, options: { view: "current" } },
  { label: "/t/pay: current view with the TEN-51 turn summary", db: { gate: "on", lease: { status: "active" } }, options: { view: "current", turn: true } },
  { label: "next page by cursor", db: { gate: "on", lease: { status: "active" }, reports: 51 }, options: { view: "current", cursor: REPORT } },
  { label: "one exact report", db: { gate: "on", lease: { status: "active" } }, options: { view: "current", reportId: REPORT } },
  { label: "ended lease view", db: { gate: "on", lease: { status: "ended" } }, options: { view: "ended" } },
  { label: "not a party to the lease", db: { gate: "on", lease: null }, options: { view: "current" } },
  { label: "invoice lines do not add up", db: { gate: "on", lease: { status: "active" }, lineMismatch: true }, options: { view: "current" } },
  { label: "pending-signature lease", db: { gate: "on", lease: { status: "pending_signature" } }, options: { view: "current" } },
  { label: "invalid session: nothing is read", db: { gate: "on", lease: { status: "active" } }, options: { view: "current" }, s: { kind: "staff" } as Partial<Session> },
  { label: "invalid lease id: nothing is read", db: { gate: "on", lease: { status: "active" } }, options: { view: "current" }, lease: "not-a-uuid" },
  // B-090 slice 2: the brand_v3 OFF /t/pay body's own calls. A repeated ?cursor / ?reportId arrives as "!" (refused unread).
  { label: "/t/pay: ?cursor= as the page passes it", db: { gate: "on", lease: { status: "active" }, reports: 51 }, options: { view: "current", cursor: REPORT, reportId: undefined } },
  { label: "/t/pay: ?reportId= as the page passes it", db: { gate: "on", lease: { status: "active" } }, options: { view: "current", cursor: undefined, reportId: REPORT } },
  { label: "/t/pay: repeated ?cursor (\"!\")", db: { gate: "on", lease: { status: "active" } }, options: { view: "current", cursor: "!", reportId: undefined } },
  { label: "/t/pay: repeated ?reportId (\"!\")", db: { gate: "on", lease: { status: "active" } }, options: { view: "current", cursor: undefined, reportId: "!" } },
  { label: "/t/pay: both ?cursor and ?reportId", db: { gate: "on", lease: { status: "active" } }, options: { view: "current", cursor: REPORT, reportId: REPORT } },
  { label: "/t/pay: gate off (the legacy money body follows)", db: { gate: "off", lease: { status: "active" } }, options: { view: "current", cursor: REPORT, reportId: undefined } },
];

test("PR-043 / OQ-107: the shared tenantPaymentHistory reader preserves the legacy SQL path with F20 privacy", async () => {
  const before = withF20TenantHistory(execFileSync("git", ["show", `${BASE}:${PATH}`], { encoding: "utf8" }));
  const now = readFileSync(PATH, "utf8");
  const quiet = console.error; console.error = () => {};
  try {
    for (const { label, db, options, s, lease } of scenarios) {
      const baseLog: Log = [], headLog: Log = [];
      const baseResult = await compile(before, baseLog, db)(session(s), lease ?? LEASE, { ...options });
      const headResult = await compile(now, headLog, db)(session(s), lease ?? LEASE, { ...options });
      // Spec-Change: F20 (Ron 2026-12-19) compare the exact lease-aggregate and own-report queries and results
      assert.deepEqual(headLog, baseLog, `${label}: statements, parameters and transaction options`);
      assert.deepEqual(headResult, baseResult, `${label}: result`);
      // The #233 revert: the shared reader's invoice query never selects period_start.
      for (const [kind, sql] of headLog) if (kind === "query" && String(sql).includes("FROM public.invoices WHERE")) assert.doesNotMatch(String(sql), /period_start/, label);
    }
  } finally { console.error = quiet; }
  // The scripted database exercised the full ready path at least once (so "equal" is not "both empty").
  const log: Log = [];
  const ready = await compile(now, log, scenarios[3].db)(session(), LEASE, { view: "current", turn: true }) as { state: string };
  assert.equal(ready.state, "ready");
  assert.ok(log.filter(([kind]) => kind === "query").length >= 10);
});

test("PR-043: tenant-payment-history.ts equals the F20 legacy reference plus its admission-rule re-export", () => {
  const before = withF20TenantHistory(execFileSync("git", ["show", `${BASE}:${PATH}`], { encoding: "utf8" }));
  const now = readFileSync(PATH, "utf8");
  // Spec-Change: F20 (Ron 2026-12-19) lease total due and own-report admission
  assert.ok(now.startsWith(before), "every line of the F20 legacy reference is in place");
  const added = now.slice(before.length).replace(/\/\*\*[\s\S]*?\*\//g, "").trim();
  // B-090 slice 2 widens the one re-export with the own-report scope (personal), still without touching a query.
  assert.equal(added, "export { valid as tenantHistorySessionValid, ctx as TENANT_HISTORY_CONTEXT_SQL, party as TENANT_HISTORY_PARTY_SQL, personal as TENANT_HISTORY_OWN_REPORT_SQL };");
});

// Spec-Change: docs/STAGING.md, Session cookies. Apply only these name lookups to the pinned sources.
// All SQL, arguments, control flow and cookie options must still match byte for byte.
// Spec-Change: one brand read per page (CoS 2026-12-22). brand-v2 and brand-v3 share one organization read; only the default lookup's body differs.
function withOneBrandRead(file: string, source: string) {
  const v = file === "src/server/brand-v2.ts" ? "v2" : file === "src/server/brand-v3.ts" ? "v3" : null;
  if (!v) return source;
  const own = `  const { query } = await import("./db");\n  const { rows } = await query<{ flag: unknown }>(\n    "SELECT feature_flags -> 'brand_${v}' AS flag FROM public.organizations WHERE id = $1",\n    [orgId],\n  );\n  return rows[0]?.flag;\n`;
  assert.equal(source.split(own).length, 2, `${file}: the one replaced read`);
  return source.split(own).join(`  const { readBrandSwitches } = await import("./brand-switches");\n  return (await readBrandSwitches(orgId))?.${v};\n`);
}
function withCookieNames(file: string, source: string) {
  if (file === "src/server/payee.ts") return 'import { cookieName } from "@/lib/cookie-names";\n' +
    source.replace(".get(SESSION_COOKIE)", ".get(cookieName(SESSION_COOKIE))");
  if (file === "src/server/session.ts") return 'import { cookieName, LEASE_COOKIE } from "@/lib/cookie-names";\n' +
    source.replace('jar.get("condola_lease")', "jar.get(cookieName(LEASE_COOKIE))")
      .replace("jar.get(SESSION_COOKIE)", "jar.get(cookieName(SESSION_COOKIE))")
      .replace("jar.get(PORTAL_ROLE_COOKIE)", "jar.get(cookieName(PORTAL_ROLE_COOKIE))")
      .replace("jar.get(ORG_COOKIE)", "jar.get(cookieName(ORG_COOKIE))")
      .replace("jar.get(ENV_COOKIE)", "jar.get(cookieName(ENV_COOKIE))");
  if (file === "src/server/actions.ts") return source
    .replace('import { repairCategoryInput }', 'import { cookieName, LEASE_COOKIE, TENANT_FOCUS_COOKIE } from "@/lib/cookie-names";\nimport { repairCategoryInput }')
    .replace('jar.set("condola_tenant_focus",', "jar.set(cookieName(TENANT_FOCUS_COOKIE),")
    .replace("jar.get(SESSION_COOKIE)", "jar.get(cookieName(SESSION_COOKIE))")
    .replace('jar.set("condola_lease",', "jar.set(cookieName(LEASE_COOKIE),");
  return source;
}

const grep = (pattern: string) => execFileSync("git", ["grep", "--untracked", "-l", "-E", pattern, "--", "src"], { encoding: "utf8" }).trim().split("\n").sort();
test("PR-043: only the v3 首頁 path uses the new reader; no caller asks the shared reader for home facts", () => {
  const callers = grep("tenantHomeRead");
  assert.deepEqual(callers.filter(file => !/\.test\.tsx?$/.test(file)), ["src/server/b090-tenant-home-reader.ts", "src/server/b090-tenant-home.ts"]);
  const view = grep("tenantHomeView\\(").filter(file => !/\.test\.tsx?$/.test(file));
  assert.deepEqual(view, ["src/components/v3/tenant/home-route.tsx", "src/server/b090-tenant-home.ts"]);
  // The #233 / #234 shape (an option on the shared reader) is gone: nothing passes `home: true` or `pay: true` to it.
  assert.doesNotMatch(readFileSync(PATH, "utf8"), /(home|pay)\??:\s*boolean|options\.(home|pay)/);
  for (const file of grep("tenantPaymentHistory\\(").filter(file => !/\.test\.tsx?$/.test(file))) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /tenantPaymentHistory\([^)]*\b(home|pay)\s*:/, file);
  }
});

test("PR-043 (B-090 slice 2): only the v3 繳款 path uses the new pay reader", () => {
  const callers = grep("tenantPayRead").filter(file => !/\.test\.tsx?$/.test(file));
  assert.deepEqual(callers, ["src/server/b090-tenant-pay-reader.ts", "src/server/b090-tenant-pay.ts"]);
  const view = grep("tenantPayView\\(").filter(file => !/\.test\.tsx?$/.test(file));
  assert.deepEqual(view, ["src/components/v3/tenant/pay-route.tsx", "src/server/b090-tenant-pay.ts"]);
  const route = grep("TenantPayV3Route").filter(file => !/\.test\.tsx?$/.test(file));
  // Spec-Change: TEN-59-AC1 — an ended lease with an open bill shows the same v3 body on its own page (ended-lease-pay.tsx, /t/history/[leaseId]).
  assert.deepEqual(route, ["src/app/t/pay/page.tsx", "src/components/ended-lease-pay.tsx", "src/components/v3/tenant/pay-route.tsx"]);
  // The v3 view asks the shared reader only for options origin/main already accepts.
  assert.match(readFileSync("src/server/b090-tenant-pay.ts", "utf8"), /readHistory\(session, leaseId, \{ view: "current", turn: true \}\)/);
});

// ---------- B-090 slice 2: the brand_v3 OFF /t/pay page makes origin/main's reads, with origin/main's arguments ----------
// The page, its lease helper (src/lib/tenant-lease.ts) and origin/main's copies run side by side with every reader and
// component recorded with its arguments. The only difference allowed is where the one flag lookup sits (now right after
// consent and session). Every reader the OFF body calls is either the shared reader (SQL compared above) or a file that
// is unchanged from origin/main.
const PAY_BASE = "9e296fd97e2cd52a98ce94c9c10ff0cd56312562"; // origin/main after the slice 1 re-land (#239)
const PAY_PAGE = "src/app/t/pay/page.tsx", LEASE_LIB = "src/lib/tenant-lease.ts";
/** TEN-59-AC1: the older payee block shows nothing to a person the gateway refuses. */
function withPayeeLeftOut(source: string): string {
  const at = "  const t = makeT(session.locale);\n";
  assert.equal(source.split(at).length, 2);
  return source.replace(at, `  // TEN-59-AC1: nothing about the account for somebody who may not see it.\n  if (view.kind === "denied") return null;\n${at}`);
}
// Spec-Change: TEN-59-AC1 — the report dialog can be told that its lease has ended, so the result leads back to that lease's page. Without
// it (繳款, staff) the dialog renders what it did.
function withEndedLeaseDialog(source: string): string {
  for (const [from, to] of [
    ["  requestScope,\n}: {\n  leaseId: string;\n  dueMinor: number;", "  requestScope,\n  ended = false,\n}: {\n  /** TEN-59-AC1: the lease has ended; the report leads back to its own page. */\n  ended?: boolean;\n  leaseId: string;\n  dueMinor: number;"],
    ['value={returnTo === "tenant" ? "tenant" : "staff"} />\n', 'value={returnTo === "tenant" ? "tenant" : "staff"} />\n          {ended ? <input type="hidden" name="endedLease" value={leaseId} /> : null}\n'],
  ]) {
    assert.equal(source.split(from).length, 2, "dialogs.tsx edit applies exactly once");
    source = source.replace(from, () => to);
  }
  return source;
}
// Spec-Change: MGT-176 — a staff save of a payment account that the gateway refuses for what was entered has its own error, so the
// form can say so. Exactly these edits, once each; the tenant's read in payee.ts stays byte for byte.
function withRefusedPayeeSave(source: string): string {
  for (const [from, to] of [
    ['import { tenantPayeeDecision, validUuid } from "./payee-rules";\n', `import { tenantPayeeDecision, validUuid } from "./payee-rules";

/** The gateway read the request and refused what was entered. Every other failure stays the general one. */
export class PayeeInputRefused extends Error {
  constructor() { super("Payee input refused"); }
}

/** The error for a staff write that wasn't saved. */
function writeFailure(result: Result<unknown>) {
  return result.reason === "invalid_input" ? new PayeeInputRefused() : new Error("Payee access unavailable");
}
`],
    ['throw new Error("Payee access unavailable");\n  return result.data.accountId;', 'throw writeFailure(result);\n  return result.data.accountId;'],
    ['{ accountId, invalid: !valid });\n  if (!result.ok || !result.data) throw new Error("Payee access unavailable");', '{ accountId, invalid: !valid });\n  if (!result.ok || !result.data) throw writeFailure(result);'],
  ]) {
    assert.equal(source.split(from).length, 2, "payee.ts edit applies exactly once");
    source = source.replace(from, () => to);
  }
  return source;
}
const show = (rev: string, path: string) => execFileSync("git", ["show", `${rev}:${path}`], { encoding: "utf8" });
type PayCase = { leases: unknown[]; leaseId: string | null; history: unknown; money: unknown };
// B-117: the 修改／撤回 actions are passed to the v3 body only (recorded like the report action).
const payV3Modules = ["@/components/v3/tenant/pay-route", "@/server/actions", "@/components/v3/notifications/tenant-landing", "@/server/b117-report-actions", "@/server/ended-lease-bills", "@/components/v3/tenant/ended-bills", "@/server/brand-v4", "@/components/v4/tenant-past"]; // TEN-64: Brand 3.0 only; B-064: the notification landing (via=n) is v3-only

async function runPayPage(pageSource: string, libSource: string, c: PayCase, params: Record<string, unknown>) {
  const log: unknown[][] = [];
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const jsx = (source: string, mocks: (name: string) => unknown) => {
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", code)(mocks, exports);
    return exports;
  };
  const session = { orgId: ORG, userId: USER, kind: "tenant", role: null, locale: "zh-TW", name: "Synthetic", leaseId: c.leaseId };
  const record = (name: string, value: unknown) => async (...args: unknown[]) => { log.push([name, ...args]); return value; };
  const component = (name: string) => function Recorded(props: Record<string, unknown>) {
    log.push([`render:${name}`, JSON.stringify(props, (_k, v) => typeof v === "function" ? "fn" : v)]);
    return React.createElement("i", { "data-stub": name });
  };
  const recording = (name: string): unknown => new Proxy(() => undefined, { get(_t, key) { log.push([`v3:${name}.${String(key)}`]); return recording(`${name}.${String(key)}`); }, apply() { log.push([`v3:${name}()`]); return undefined; } });
  const shared: Record<string, unknown> = {
    "@/server/session": { getSession: record("session", session) },
    "@/server/queries": { tenantLeases: record("leases", c.leases), tenantLeaseMoney: record("lease_money", c.money) },
    "next/navigation": { redirect: (to: string) => { log.push(["redirect", to]); throw new Error(`REDIRECT:${to}`); } },
    "@/server/types": {},
  };
  const lib = jsx(libSource, name => { if (name in shared) return shared[name]; throw new Error(`Unmocked lib dependency: ${name}`); });
  const mocks: Record<string, unknown> = {
    ...shared,
    "@/lib/tenant-lease": lib, "@/lib/tenant-pay-home": {},
    "@/lib/lease-open": { openLeaseCompany: () => assert.fail("TEN-64-AC7 is Brand 3.0 only") },
    "@/server/brand-v3": { brandV3EnabledForOrg: async (orgId: string) => { log.push(["flag", orgId]); return false; } },
    "@/server/consent-gate": { requireCurrentConsent: record("consent", undefined) },
    "@/server/brand-v2": { brandV2EnabledForOrg: record("brand_v2", true) },
    "@/server/tenant-payment-history": { tenantPaymentHistory: record("payment_history", c.history) },
    "@/components/v3/wait-mark": { WaitMark: component("wait-mark") },
    "@/i18n": { makeT: () => (key: string, vars?: unknown) => vars ? `${key}:${JSON.stringify(vars)}` : key },
    "@/components/dialogs": { PayDialog: component("pay-dialog") },
    "@/components/ui": { ErrorBanner: component("error-banner"), chargeKey: (k: string) => `charge_${k}` },
    "@/server/format": { electricityMonthLabel: (p: unknown, d: string) => `${p}:${d}`, moneyLabel: (m: unknown, cur: string) => `${cur}:${m}`, signedMoney: (m: unknown, cur: string, _l: unknown, v2: boolean) => `${cur}:${m}:${v2}` },
    "@/server/pay-note": { tenantPayeeVisible: () => true, unsignedRentNoteKey: (status: string, empty: boolean) => status === "pending_signature" && empty ? "i_pay_unsigned_bill" : null },
    "@/server/sandbox-data": { displaySampleName: (x: string) => `«${x}»` },
    "@/components/tenant-payee": { TenantPayee: component("payee") },
    "@/components/tenant-payment-history": { TenantBillSummary: component("bill-summary"), TenantPaymentHistory: component("history") },
    "@/i18n/tenant-payment-history": { tenantPaymentHistoryCopy: () => ({ unavailable: "unavailable" }) },
    "react": React, "react/jsx-runtime": await import("react/jsx-runtime"),
  };
  const page = jsx(pageSource, name => {
    if (name in mocks) return mocks[name];
    if (payV3Modules.includes(name)) return recording(name);
    throw new Error(`Unmocked page dependency: ${name}`);
  });
  log.length = 0; // module loading is not a read
  let html: string;
  try {
    html = renderToStaticMarkup(await (page.default as (p: unknown) => Promise<React.ReactElement>)({ searchParams: Promise.resolve(params) }));
  } catch (error) { html = `THROWN:${(error as Error).message}`; }
  return { log, html };
}

test("PR-043 / OQ-107 (B-090 slice 2): brand_v3 OFF /t/pay makes origin/main's reads with origin/main's arguments", async () => {
  const basePage = show(PAY_BASE, PAY_PAGE), baseLib = show(PAY_BASE, LEASE_LIB);
  const headPage = readFileSync(PAY_PAGE, "utf8"), headLib = readFileSync(LEASE_LIB, "utf8");
  const lease = { lease_id: LEASE, firm_name: "Firm", property_name: "P", unit_label: "2F", room_label: null };
  const other = { ...lease, lease_id: "00000000-0000-4000-8000-0000000000b2" };
  const ready = { state: "ready", lease: { canReport: true, legacyPayeeVisible: true }, bill: { balanceMinor: 1_850_000, currency: "TWD" } };
  const money = (status: string, lines: boolean, dueMinor: number, paidMinor = 0) => ({ lease: { status, place: "P 2F" }, currency: "TWD", dueMinor, paidMinor,
    rentLines: lines ? [{ amount: "1850000" }] : [], depositLines: [], utilityLines: lines ? [{ amount: "30000", periodStart: "2090-02-01", description: "utility" }] : [],
    otherLines: lines ? [{ amount: "-500", chargeType: "credit", description: "" }] : [] });
  const cases: PayCase[] = [
    { leases: [], leaseId: null, history: { state: "off" }, money: null },
    { leases: [lease, other], leaseId: null, history: { state: "off" }, money: null },
    { leases: [lease, other], leaseId: other.lease_id, history: ready, money: null },
    { leases: [lease], leaseId: null, history: { state: "unavailable" }, money: null },
    { leases: [lease], leaseId: null, history: ready, money: null },
    { leases: [lease], leaseId: null, history: { ...ready, lease: { canReport: false, legacyPayeeVisible: false } }, money: null },
    { leases: [lease], leaseId: null, history: { state: "off" }, money: null },
    { leases: [lease], leaseId: null, history: { state: "off" }, money: money("active", true, 1_880_000, 100) },
    { leases: [lease], leaseId: null, history: { state: "off" }, money: money("active", true, 0) },
    { leases: [lease], leaseId: null, history: { state: "off" }, money: money("pending_signature", false, 0) },
  ];
  const paramsList = [{}, { error: "errors.amountOverUnreported" }, { done: "1" }, { cursor: REPORT }, { reportId: REPORT }, { cursor: ["a", "b"], reportId: ["x", "y"] }, { report: "1" }, { report: "1", error: "errors.generic" }];
  let compared = 0;
  for (const c of cases) for (const params of paramsList) {
    const label = JSON.stringify([c.leases.length, c.leaseId, c.history, c.money && (c.money as { dueMinor: number }).dueMinor, params]);
    const base = await runPayPage(basePage, baseLib, c, params);
    const head = await runPayPage(headPage, headLib, c, params);
    assert.equal(head.html, base.html, `${label}: markup`);
    assert.deepEqual(head.log.filter(([name]) => name !== "flag"), base.log.filter(([name]) => name !== "flag"), `${label}: reads, components and their arguments`);
    assert.deepEqual(head.log.filter(([name]) => name === "flag"), [["flag", ORG]], `${label}: exactly one flag lookup`);
    assert.ok(!head.log.some(([name]) => String(name).startsWith("v3:")), `${label}: no v3 module touched`);
    // consent → session → flag, before any data read (the lease list included)
    assert.deepEqual(head.log.slice(0, 3).map(([name]) => name), ["consent", "session", "flag"], label);
    compared += 1;
  }
  assert.equal(compared, cases.length * paramsList.length);
  // The readers the OFF body calls besides the shared reader are unchanged from origin/main.
  for (const file of ["src/server/queries.ts", "src/server/payee.ts", "src/components/tenant-payee.tsx", "src/components/tenant-payment-history.tsx",
    "src/components/dialogs.tsx", "src/server/brand-v3.ts", "src/server/brand-v2.ts", "src/server/session.ts", "src/server/consent-gate.ts"]) {
    // B-078 CEO ruling (a): queries.ts also carries exactly the two legacy /m/bank cash exclusions.
    // Spec-Change (B-117 PR-061 a; TEN-53-AC9a): tenant-payment-history.tsx labels tenant-withdrawn/replaced reports (one edit).
    // Spec-Change: F20 (Ron 2026-12-19) lease total due from app.f20_lease_due
    const expected = file === "src/server/queries.ts" ? withQueriesEdits(show(PAY_BASE, file))
      : file === "src/components/tenant-payment-history.tsx" ? withB117TenantHistoryEdits(show(PAY_BASE, file)).replace("import Link from 'next/link';", "import Link from '@/components/link';")
        // Spec-Change: TEN-64 (CoS, 2026-12-23) — on an ended lease somebody who didn't sign reads their own reports without the balance's note, with 撤回 beside one that waits.
        .replace("allowReport = true, v3 = false }:", "allowReport = true, balance = true, withdraw = false, v3 = false }:")
        .replace("allowReport?: boolean; v3?: boolean }", "allowReport?: boolean; /** The balance stands on the same page. */ balance?: boolean; /** TEN-64: 撤回 beside each report that waits. */ withdraw?: boolean; v3?: boolean }")
        .replace('    <p className="small">{t.currentBillNote}</p>\n', '    {balance ? <p className="small">{t.currentBillNote}</p> : null}\n')
        .replace("import { makeT, type Locale } from '@/i18n';\n", "$&import { brandV3TenantPayCopy } from '@/i18n/lanes/brand-v3-tenant-pay';\n")
        .replace("{t.reportDetails}</Link></p>\n", `$&      {withdraw && report.status === 'submitted' ? <p><Link href={{ pathname, query: { withdraw: report.id } }} data-testid="tenant-report-withdraw">{brandV3TenantPayCopy(locale).withdraw}</Link></p> : null}\n`)
      : file === "src/server/payee.ts" ? withRefusedPayeeSave(show(PAY_BASE, file))
      : file === "src/components/dialogs.tsx" ? withEndedLeaseDialog(show(PAY_BASE, file))
      // Spec-Change: TEN-59-AC1 — nothing about the account for somebody who may not see it (one edit).
      : file === "src/components/tenant-payee.tsx" ? withPayeeLeftOut(show(PAY_BASE, file)) : show(PAY_BASE, file);
    // Spec-Change: copy audit Ruling 3, Z2, Z13, Z15
    // Spec-Change: F20 (Ron 2026-12-19) lease total due from app.f20_lease_due
    // Spec-Change: MGT-226 — minus exactly the lines about a payment that was already recorded.
    // Spec-Change: Brand 4.0 (A2) — minus exactly the named edits to the settings read; without `withStatus` its answer is what it was, and the tenant's read stays byte for byte.
    assert.equal(withoutRepairVendorDisplayEdits(file, withoutCopyC2Edits(file, withoutMgt226HostEdits(file, withoutBrandV4HostEdits(file, readFileSync(file, "utf8"))))), withCookieNames(file, withOneBrandRead(file, expected)), `${file} is origin/main's`);
  }
});

// ---------- B-090 slice 3: the brand_v3 OFF /t/repair and /t/lease pages make origin/main's reads, with its arguments ----------
// Same method as /t/pay above: each page and its lease helper run against origin/main's copies with every reader and
// component recorded with its arguments. The only difference allowed is the one flag lookup, now right after consent and
// session. Slice 3 changes no shared reader: every reader these pages call (tenantLeases, tenantRepairs, ticketDetail,
// ticketPhotoRecovery, tenantLeaseMoney, tenantSignedLeasePdfs, loadLeaseIdCheck, identityRequiredForSigningFor) sits in
// a file pinned to origin/main with the reviewed edits below, including the F06/F07 upload date projection.
const S3_BASE = "df2478e433b09a5c705acd0169111421e47ed32e"; // origin/main before B-090 slice 3 (re-land), after #254
const S3_PAGES = { repair: "src/app/t/repair/page.tsx", lease: "src/app/t/lease/page.tsx" } as const;
const s3V3Modules = ["@/components/v3/tenant/repair-route", "@/components/v3/tenant/lease-route", "@/server/b090-tenant-lease-repair", "@/components/v3/notifications/tenant-landing"]; // B-064: the notification landing (via=n) is v3-only
const T_OPEN = "00000000-0000-4000-8000-0000000000e1", T_ASSIGNED = "00000000-0000-4000-8000-0000000000e2", T_CANCELLED = "00000000-0000-4000-8000-0000000000e3";
const T_OTHER = "00000000-0000-4000-8000-0000000000e9";
type S3Case = { leases: unknown[]; leaseId: string | null; repairs?: { id: string; number: string; title: string; status: string; category: string }[];
  money?: unknown; idReady?: boolean; idRequired?: boolean; signed?: unknown[] };

async function runS3Page(pageSource: string, libSource: string, c: S3Case, params: Record<string, unknown>) {
  const log: unknown[][] = [];
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const jsx = (source: string, mocks: (name: string) => unknown) => {
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", code)(mocks, exports);
    return exports;
  };
  const session = { orgId: ORG, userId: USER, kind: "tenant", role: null, locale: "zh-TW", calendar: "gregorian", name: "Synthetic", leaseId: c.leaseId };
  const record = (name: string, value: unknown) => async (...args: unknown[]) => { log.push([name, ...args]); return value; };
  const props = (p: Record<string, unknown>) => JSON.stringify(p, (_k, v) => typeof v === "function" ? "fn" : v);
  const component = (name: string) => function Recorded(p: Record<string, unknown>) {
    log.push([`render:${name}`, props(p)]);
    return React.createElement("i", { "data-stub": name });
  };
  const recording = (name: string): unknown => new Proxy(() => undefined, { get(_t, key) { log.push([`v3:${name}.${String(key)}`]); return recording(`${name}.${String(key)}`); }, apply() { log.push([`v3:${name}()`]); return undefined; } });
  const repairs = c.repairs ?? [];
  const detail = (id: string) => {
    const r = repairs.find(x => x.id === id) ?? (id === T_OTHER ? { id, number: "9", title: "Other", status: "open", category: "plumbing" } : null);
    return r ? { ticket: { ...r, description: "Synthetic description", vendor_name: "Synthetic vendor", estimated_cost: "450000" },
      comments: [{ id: "c1", body: "Reply", internal: false }], photos: [{ id: "f1", name: "p.jpg", internal: false }], hiddenPhotoCount: 0 } : null;
  };
  const shared: Record<string, unknown> = {
    "@/server/session": { getSession: record("session", session) },
    "@/server/queries": {
      tenantLeases: record("leases", c.leases),
      tenantRepairs: record("repairs", repairs),
      ticketDetail: async (...args: unknown[]) => { log.push(["ticket_detail", ...args]); return detail(String(args[1])); },
      tenantLeaseMoney: record("lease_money", c.money ?? null),
      tenantSignedLeasePdfs: record("signed_pdfs", c.signed ?? []),
    },
    "next/navigation": { redirect: (to: string) => { log.push(["redirect", to]); throw new Error(`REDIRECT:${to}`); } },
    "@/server/types": {},
  };
  const lib = jsx(libSource, name => { if (name in shared) return shared[name]; throw new Error(`Unmocked lib dependency: ${name}`); });
  const mocks: Record<string, unknown> = {
    ...shared,
    "@/lib/tenant-lease": lib,
    "@/lib/lease-open": { openLeaseCompany: () => assert.fail("TEN-64-AC7 is Brand 3.0 only") },
    "@/server/b089-tenant-intent": { tenantIntentEnabledForOrg: async () => { throw new Error("B089 gate while brand_v3 OFF"); } },
    "@/server/tenant-lease-history": { tenantLatestClosedLeaseForHandover: async () => { assert.fail("closed handover history while brand_v3 OFF"); }, tenantEndedLeaseList: async () => { assert.fail("ended history while brand_v3 OFF"); } },
    "@/i18n/lanes/brand-v3-b089": { B089_COPY: {} },
    "@/server/brand-v3": { brandV3EnabledForOrg: async (orgId: string) => { log.push(["flag", orgId]); return false; } },
    "@/server/consent-gate": { requireCurrentConsent: record("consent", undefined) },
    "@/i18n": { makeT: () => (key: string, vars?: unknown) => vars ? `${key}:${JSON.stringify(vars)}` : key, dictionary: () => ({ dict: true }) },
    [pageSource.includes("@/components/link") ? "@/components/link" : "next/link"]: { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: unknown }) => React.createElement("a", { href, ...rest }, children as never) },
    "@/components/v3/illustrations": { Illustration: component("illustration") },
    "@/components/repair-thread": { RepairThread: component("repair-thread") },
    "@/components/ui": { ErrorBanner: component("error-banner"), statusClass: (s: string) => `st-${s}`, statusKey: (s: string) => `status_${s}` },
    "@/lib/repair-labels": { REPAIR_CAT_KEY: { plumbing: "i_cat_plumbing" } },
    "@/server/actions": { actionCancelRepair: "/cancel", actionTicket: "/ticket" },
    "@/server/repair-rules": repairRules,
    "@/server/upload-recovery": { ticketPhotoRecovery: record("photo_recovery", { recover: true }) },
    "@/components/pdf-download-button": { PdfDownloadButton: component("pdf") },
    "@/components/first-period-summary": { FirstPeriodSummary: component("first-period") },
    "@/server/format": { formatDate: (d: string, l: string, cal: string) => `D(${d},${l},${cal})`, moneyLabel: (m: unknown, cur: string) => `${cur}:${m}` },
    "@/server/id-docs": { loadLeaseIdCheck: record("id_check", { ready: c.idReady ?? true }) },
    "@/server/id-sign-gate": { identityRequiredForSigningFor: record("id_required", c.idRequired ?? true) },
    "@/server/sandbox-data": { displaySampleName: (x: string) => `«${x}»` },
    "@/i18n/tenant-signed-pdf": { tenantSignedPdfStrings: () => ({ title: "Signed", notice: "n", current: "cur", historical: "old", uploaded: "up", view: "view", download: "dl" }) },
    "@/server/paper-lease-history-time": { signedPdfUploadedAt: (v: string) => ({ label: `T(${v})` }) },
    "react": React, "react/jsx-runtime": await import("react/jsx-runtime"),
  };
  const page = jsx(pageSource, name => {
    if (name in mocks) return mocks[name];
    if (s3V3Modules.includes(name)) return recording(name);
    throw new Error(`Unmocked page dependency: ${name}`);
  });
  log.length = 0; // module loading is not a read
  let html: string;
  try {
    html = renderToStaticMarkup(await (page.default as (p: unknown) => Promise<React.ReactElement>)({ searchParams: Promise.resolve(params) }));
  } catch (error) { html = `THROWN:${(error as Error).message}`; }
  return { log, html };
}

const s3Lease = { lease_id: LEASE, firm_name: "Firm", property_name: "P", unit_label: "2F", room_label: null };
const s3Other = { ...s3Lease, lease_id: "00000000-0000-4000-8000-0000000000b2" };
const s3Repairs = [
  { id: T_OPEN, number: "1", title: "Leak", status: "open", category: "plumbing" },
  { id: T_ASSIGNED, number: "2", title: "AC", status: "assigned", category: "hvac" },
  { id: T_CANCELLED, number: "3", title: "Bulb", status: "cancelled", category: "plumbing" },
];
const s3Money = { currency: "TWD", lease: { place: "P 2F", start_date: "2026-05-01", end_date: "2027-04-30", rent: "1850000", deposit: "3700000", due_day: 5, firm: "Firm", status: "active", first_period_basis: null } };
const s3Signed = [{ id: "pdf1", current: true, created_at: "2026-05-01T00:00:00Z" }, { id: "pdf0", current: false, created_at: "2026-04-01T00:00:00Z" }];

async function compareS3(page: string, base: string, cases: S3Case[], paramsList: Record<string, unknown>[]) {
  const basePage = show(base, page), baseLib = show(base, LEASE_LIB);
  const headPage = readFileSync(page, "utf8"), headLib = readFileSync(LEASE_LIB, "utf8");
  let compared = 0, readsSeen = 0;
  for (const c of cases) for (const params of paramsList) {
    const label = `${page} ${JSON.stringify([c.leases.length, c.leaseId, c.repairs?.length, Boolean(c.money), c.idReady, c.signed?.length, params])}`;
    const before = await runS3Page(basePage, baseLib, c, params);
    const head = await runS3Page(headPage, headLib, c, params);
    assert.equal(head.html, before.html, `${label}: markup`);
    assert.deepEqual(head.log.filter(([name]) => name !== "flag"), before.log.filter(([name]) => name !== "flag"), `${label}: reads, components and their arguments`);
    assert.deepEqual(head.log.filter(([name]) => name === "flag"), [["flag", ORG]], `${label}: exactly one flag lookup`);
    assert.ok(!head.log.some(([name]) => String(name).startsWith("v3:")), `${label}: no v3 module touched`);
    assert.deepEqual(head.log.slice(0, 3).map(([name]) => name), ["consent", "session", "flag"], `${label}: consent → session → flag before any data read`);
    assert.doesNotMatch(head.html, /v3-tenant-(repair|lease)|t-rp-|t-ls-/, label);
    readsSeen += head.log.filter(([name]) => !["consent", "session", "flag", "leases"].includes(String(name)) && !String(name).startsWith("render:")).length;
    compared += 1;
  }
  assert.equal(compared, cases.length * paramsList.length);
  assert.ok(readsSeen > 0, "the comparison exercised the page's own readers (not only empty pages)");
}

test("PR-043 / OQ-107 (B-090 slice 3): brand_v3 OFF /t/repair makes origin/main's reads with origin/main's arguments", async () => {
  const cases: S3Case[] = [
    { leases: [], leaseId: null },
    { leases: [s3Lease, s3Other], leaseId: null },
    { leases: [s3Lease, s3Other], leaseId: s3Other.lease_id, repairs: s3Repairs },
    { leases: [s3Lease], leaseId: null, repairs: [] },
    { leases: [s3Lease], leaseId: null, repairs: s3Repairs },
  ];
  const paramsList = [{}, { error: "errors.generic" }, { done: "1" }, { done: "1", id: T_OPEN }, { id: T_OPEN }, { id: T_OPEN, cancel: "1" }, { id: T_ASSIGNED, cancel: "1" },
    { id: T_ASSIGNED }, { id: T_CANCELLED, cancelled: "1" }, { id: T_OTHER }, { id: "not-a-uuid" }];
  await compareS3(S3_PAGES.repair, S3_BASE, cases, paramsList);
});

test("PR-043 / OQ-107 (B-090 slice 3): brand_v3 OFF /t/lease makes origin/main's reads with origin/main's arguments", async () => {
  const cases: S3Case[] = [
    { leases: [], leaseId: null },
    { leases: [s3Lease, s3Other], leaseId: null },
    { leases: [s3Lease], leaseId: null, money: null },
    { leases: [s3Lease], leaseId: null, money: s3Money, idReady: true, signed: [] },
    { leases: [s3Lease], leaseId: null, money: s3Money, idReady: false, idRequired: true, signed: s3Signed },
    { leases: [s3Lease], leaseId: null, money: s3Money, idReady: false, idRequired: false, signed: s3Signed },
    { leases: [s3Lease, s3Other], leaseId: s3Other.lease_id, money: s3Money, signed: s3Signed },
  ];
  await compareS3(S3_PAGES.lease, S3_BASE, cases, [{}]);
});

test("PR-043 (B-090 slice 3): the extracted ID check reader changes only the F06/F07 upload date", () => {
  // Spec-Change: docs/id-photo-legal-audit.md F02/F03 — separate the shared status reader
  // from the upload and photo access operations. The reader and its SQL move verbatim.
  const original = show(S3_BASE, "src/server/id-docs.ts");
  const readerImports = [
    'import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";',
    'import { DEFAULT_RETENTION_DAYS, type IdCheckView, type IdDocType, type IdReviewStatus, type IdSlot } from "@/lib/idv";',
    'import { maybe, tx } from "./db";',
    'import { requireOrgScope } from "./org-guard";',
    'import type { Session } from "./types";',
  ].join("\n") + "\n\n";
  // Spec-Change: Privacy F06/F07, docs/privacy-id-retention/reconciliation.md. Both brands show the accepted revision date.
  const helpers = original.slice(original.indexOf("type CheckRow ="), original.indexOf("export async function loadFirmNoticeContact("))
    .replace("d.number_masked, d.created_at::text AS uploaded_at", "d.number_masked, coalesce(d.accepted_upload_at, d.consent_accepted_at, d.created_at)::text AS uploaded_at");
  const reader = original.slice(original.indexOf("export async function loadLeaseIdCheck("), original.indexOf("/**\n * A lease can be signed"));
  assert.equal(readFileSync("src/server/id-docs-reader.ts", "utf8"), readerImports + helpers + reader.trimEnd() + "\n");
  assert.match(readFileSync("src/server/id-docs.ts", "utf8"), /^export \{ loadLeaseIdCheck \} from "\.\/id-docs-reader";$/m);
});

// Spec-Change: MGT-199-AC1b (adopted 2026-12-22): a company that doesn't collect ID photos receives none. The gate's one read is
// shared with a second question, "does this company collect photos"; the signing answer and its SQL stay as they were.
// Spec-Change: MGT-199-AC1b (follow-up to PR 672): a setting that can't be read refuses every save; showing a page is unchanged.
function withPhotosOffGate(source: string) {
  return source.replace('import { tx } from "./db";', 'import { svc, tx } from "./db";\nimport { logServerError } from "./errors";').replace("import { idSignGateFlagOn,", "import { identityCollected, idSignGateFlagOn,")
    .replace(/(\/\*\* Whether signing this [^\n]+\n)export async function identityRequiredForSigning\(client: Client, orgId: string\): Promise<boolean> \{\n([\s\S]*?)  if \(!row\) return true;\n  return signingRequiresIdentity\((.*)\);\n\}\n/,
      "async function gateOn(client: Client, orgId: string) {\n$2  return row ? [$3] as const : null;\n}\n\n$1export async function identityRequiredForSigning(client: Client, orgId: string): Promise<boolean> {\n"
        + "  const gate = await gateOn(client, orgId);\n  return gate ? signingRequiresIdentity(...gate) : true;\n}\n") + `
/**
 * MGT-199-AC1b: whether this company collects ID photos at all; null when the setting can't be read. Read apart from the
 * caller's transaction, so a failed read can't abort it.
 */
export async function identityCollectionSetting(session: Session): Promise<boolean | null> {
  session = await guardEffectiveSession(session, null);
  try {
    const gate = await svc(session.userId, (client) => gateOn(client, session.orgId));
    return gate ? identityCollected(...gate) : null;
  } catch (error) {
    logServerError("id-collection.read", error);
    return null;
  }
}

/** For showing a page only: a setting that can't be read counts as collecting, as before. Saving asks the setting itself. */
export async function identityCollectedFor(session: Session): Promise<boolean> {
  return await identityCollectionSetting(session) ?? true;
}
`;
}
/** The five upload and send entries refuse right after the tenant check, before any input is read. */
function withPhotosOffRefusal(source: string) {
  const tenant = '  if (session.kind !== "tenant") throw new FlowError("errors.forbidden");\n';
  const edited = ["requireIdUploadAcknowledgement", "acknowledgeIdUpload", "submitTenantId", "storeIdPhoto", "commitTenantId"].reduce((text, name) => {
    const start = text.search(new RegExp(`async function ${name}\\(`)), at = text.indexOf(tenant, start) + tenant.length;
    assert.ok(start >= 0 && at > start + tenant.length, name);
    return text.slice(0, at) + "  await requireIdCollection(session);\n" + text.slice(at);
  }, source);
  return edited.replace('import { allowIdUpload } from "./id-upload-guard";\n', '$&import { identityCollectionSetting } from "./id-sign-gate";\n')
    .replace("async function requireIdUploadAcknowledgementOn(", `/** MGT-199-AC1b: a company that doesn't collect photos receives none, whichever entry they come through. Unknown saves nothing either. */
async function requireIdCollection(session: Session) {
  const collected = await identityCollectionSetting(session);
  if (collected === null) throw new FlowError("errors.generic");
  if (!collected) throw new FlowError("errors.forbidden");
}

$&`);
}

test("PR-043 (B-090 slice 3): ID document operations match the F02/F03, F06/F07 and F25 changes exactly", () => {
  // Spec-Change: Privacy F06/F07, docs/privacy-id-retention/reconciliation.md.
  // F02/F03 already extracted the reader and added consent and access auditing.
  // Pin the lease-before-document lock order and replacement-clock writes against that exact source.
  const idPhotoBase = "ea99707e4fa36fd061fae7c9dbb80c799e59f351";
  const file = "src/server/id-docs.ts";
  const clock = show(idPhotoBase, file)
    .replace("  const digest = hashIdNumber(input.number, input.orgId);\n  const existing", "  const digest = hashIdNumber(input.number, input.orgId);\n  if (input.leaseId) {\n    await client.query(\"SELECT id FROM leases WHERE id = $1 AND org_id = $2 FOR SHARE\", [input.leaseId, input.orgId]);\n  }\n  const existing")
    .replace("is_sample = $6, consent_accepted_at = now(), consent_notice_sha256 = $7,", "is_sample = $6, retention_legacy_row = false, accepted_upload_at = now(), consent_accepted_at = now(), consent_notice_sha256 = $7,")
    .replace(/(async function commitTenantId\([\s\S]*?WHERE l\.id = \$1 AND c\.user_id = \$2)`/, "$1 FOR SHARE OF l`")
    .replace("is_sample = false, consent_accepted_at = now(), consent_notice_sha256 = $8,", "is_sample = false, retention_legacy_row = false, accepted_upload_at = now(), consent_accepted_at = now(), consent_notice_sha256 = $8,");
  // Spec-Change: docs/privacy/f25-id-consent-row.md AC1/2. Build the full expected
  // source from the two reviewed revisions, never from the working tree.
  const f25 = show("068c7b497d8967e56418b3446407a324965d5af9", file);
  const section = (source: string, start: string, end: string) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `missing reviewed source: ${start}`);
    return source.slice(from, to);
  };
  const notice = section(f25, "    const firm = await firmNoticeContact(client, party.org_id);", "    const documentId = await saveIdCheck(");
  const append = section(f25, "    await appendIdConsent(client,", "    await client.query(");
  const consume = "    await client.query(`DELETE FROM id_upload_acknowledgements WHERE user_id = $1 AND lease_id = $2`, [session.userId, input.leaseId]);\n";
  const expected = clock
    .replace("fullNoticeSha256Subtle, resolveFirmContact, uploadPageSha256Subtle", "resolveFirmContact, type IdNoticeAcceptance")
    .replace("  acceptUploadBytes,", "  createIdNoticeAcceptance,\n  matchesIdNoticeAcceptance,\n  acceptUploadBytes,")
    .replace(section(clock, "async function shownNotice(", "async function requireIdUploadAcknowledgementOn("),
      section(f25, "async function shownNotice(", "export async function submitTenantId("))
    .replace("requireIdUploadAcknowledgementOn(client: Client, userId: string,", "requireIdUploadAcknowledgementOn(client: Client, session: Session,")
    .replaceAll("requireIdUploadAcknowledgementOn(client, session.userId,", "requireIdUploadAcknowledgementOn(client, session,")
    .replace("JOIN leases l ON l.id = a.lease_id", "JOIN leases l ON l.id = a.lease_id AND l.org_id = $4")
    .replace("lp.lease_id = l.id AND lp.role = 'primary'", "lp.lease_id = l.id AND lp.org_id = l.org_id AND lp.role = 'primary'")
    .replace("c.id = lp.contact_id AND c.user_id = a.user_id", "c.id = lp.contact_id AND c.org_id = lp.org_id AND c.user_id = a.user_id\n         AND c.is_tenant AND c.archived_at IS NULL")
    .replaceAll("lp.lease_id = l.id AND lp.role = 'primary'\n         JOIN contacts c ON c.id = lp.contact_id\n        WHERE l.id = $1 AND c.user_id = $2",
      section(f25, "lp.lease_id = l.id AND lp.org_id = l.org_id AND lp.role = 'primary'", "IS NULL`,\n      [input.leaseId, session.userId, session.orgId]") + "IS NULL")
    .replace("[userId, leaseId, ID_NOTICE_SHA256]", "[session.userId, leaseId, ID_NOTICE_SHA256, session.orgId]")
    .replaceAll("[input.leaseId, session.userId]", "[input.leaseId, session.userId, session.orgId]")
    .replaceAll("input: { leaseId: string; docType: string; number: string; consent: boolean },", "input: TenantIdSubmission,")
    .replace("input: { leaseId: string; docType: string; number: string; consent: boolean; photos:", "input: TenantIdSubmission & { photos:")
    .replaceAll("    const firm = await firmNoticeContact(client, party.org_id);\n    const notice = await shownNotice(firm);\n", "")
    .replace("    const documentId = await saveIdCheck(client,", notice + "$&")
    .replace("    await client.query(\n      `INSERT INTO identity_document_access_log", append + consume + "$&")
    .replace("    const existing = await liveIdDocument(client, party.org_id, party.contact_id, input.leaseId);\n    if (idLocked(existing?.review_status)) {", notice + "$&")
    .replace("    await client.query(`DELETE FROM id_upload_slots WHERE user_id = $1::uuid AND lease_id = $2::uuid`, [session.userId, input.leaseId]);\n" + consume, append + "$&");
  // Spec-Change: Hyperdrive staging — watermark lock is transaction-scoped.
  const watermark = section(expected, "/**\n * Build the watermarked copy", "/**\n * One `id_photo_open` call");
  const watermarkBody = section(watermark, "    const existing = await readCiphertext(", "  } finally {\n")
    .replace(/^  /gm, "");
  const expectedWithWatermarkTransaction = withPhotosOffRefusal(expected
    .replace(watermark,
      `type WatermarkInput = { orgId: string; documentId: string; slot: string; storagePath: string; firm: string; keyRef: string };

/** Photo delivery owns this transaction. Backfill already runs inside svc(). */
async function materializeWatermark(client: Client, input: WatermarkInput) {
  await client.query("BEGIN");
  try {
    const made = await materializeWatermarkInTransaction(client, input);
    // A handled image or storage failure returns null, possibly after a partial write.
    await client.query(made ? "COMMIT" : "ROLLBACK");
    return made;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Build the watermarked copy when a row has none. The original is decrypted
 * only as input to the burn. A failure returns null and never the original.
 */
async function materializeWatermarkInTransaction(client: Client, input: WatermarkInput): Promise<Buffer | null> {
  const lockKey = \`\${input.documentId}:\${input.slot}:wm\`;
  await client.query(\`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)\`, [lockKey]);
${watermarkBody}}

`)
    .replace("    for (const row of missing.rows) {\n      const made = await materializeWatermark(client, {",
      "    for (const row of missing.rows) {\n      const made = await materializeWatermarkInTransaction(client, {"));
  // Spec-Change: Hyperdrive staging — watermark lock is transaction-scoped.
  assert.equal(readFileSync(file, "utf8"), expectedWithWatermarkTransaction);
});

test("PR-043 (B-090 slice 3): no shared reader changes; only the v3 報修 / 我的租約 routes call the slice-3 view", () => {
  // Every file whose code the OFF pages run (readers, helpers, components) is origin/main's, byte for byte.
  // Spec-Change: CALC-1 (hub b4142bfe calc-rows-proposed.md CALC-1/CALC-RPR; CoS 2026-12-10)
  // Statement-only BigInt formatting lives in statement-format.ts; format.ts stays pinned, without an exception.
  for (const file of ["src/server/queries.ts", "src/server/upload-recovery.ts", "src/server/id-sign-gate.ts", "src/server/repair-rules.ts",
    "src/lib/tenant-lease.ts", "src/lib/repair-labels.ts", "src/components/repair-thread.tsx", "src/components/ui.tsx", "src/components/pdf-download-button.tsx",
    "src/components/first-period-summary.tsx", "src/components/v3/illustrations.tsx", "src/server/brand-v3.ts", "src/server/session.ts", "src/server/consent-gate.ts",
    "src/server/actions.ts", "src/server/format.ts", "src/server/sandbox-data.ts", "src/i18n/tenant-signed-pdf.ts", "src/server/paper-lease-history-time.ts"]) {
    // B-078 CEO ruling (a): queries.ts also carries exactly the two legacy /m/bank cash exclusions.
    // Spec-Change (B-117 PR-061 a; TEN-53-AC9a): ui.tsx statusKey also labels the two B-117 statuses (one edit).
    // Spec-Change (Design 12/21 N1): the same edit also labels a reversed payment, which had fallen back to the column name.
    // Spec-Change: F20 (Ron 2026-12-19) lease total due from app.f20_lease_due
    const expected = file === "src/server/queries.ts" ? withQueriesEdits(show(S3_BASE, file))
      // Spec-Change: a link from LINE (PLT-60) — a page that needs a lease first can say where the choice leads. Without `to` the address is the same.
      : file === "src/lib/tenant-lease.ts" ? show(S3_BASE, file)
        .replace("passes it in. */", "passes it in. `to`: where the list of leases leads after the choice. */").replace("(current?: Session)", "(current?: Session, to?: string)")
        .replace('redirect("/t")', 'redirect(to ? `/t?${new URLSearchParams({ to })}` : "/t")')
      : file === "src/components/ui.tsx" ? withB117UiEdits(show(S3_BASE, file))
      : file === "src/server/id-sign-gate.ts" ? withPhotosOffGate(show(S3_BASE, file))
      // Spec-Change: Round 25 TEN-56-AC11 adds only optional category parsing to the shared create action.
      : file === "src/server/actions.ts" ? show(S3_BASE, file)
        // Spec-Change: MGT-198-AC1 — 試算 also sends who pays the Taipower bill; nothing else in the shared action changes.
        .replace('    overrideReason: text(formData.get("overrideReason")),\n', '$&    taipowerPayer: text(formData.get("taipowerPayer")) || undefined,\n')
        // Spec-Change: MGT-208 (Design 2026-12-24) — under 3.0 a refused 更正 also says which parts were taken from a deposit.
        .replace('  params.set("error", key);\n', '$&  if (error instanceof FlowError && error.vars?.held) params.set("held", String(error.vars.held));\n')
        // Spec-Change: a billed electricity reading (CoS 2026-12-22) — under 3.0 a refused 試算 keeps the typed readings and price; without it the address is the same.
        .replace('import { meterUsageKwh } from "./utility-post";\n', '$&import { brandV3ReadForOrg } from "./brand-v3";\nimport { typedReadingParams } from "../lib/typed-readings";\n')
        .replace("function utilityBack(formData: FormData) {\n", "/** `keep` (3.0): the readings and the price too, so a refused registration isn't typed again. */\nfunction utilityBack(formData: FormData, keep = false) {\n")
        .replace('  if (kwh) params.set("kwh", kwh);\n', `$&  if (keep) {
    params.set("rate", text(formData.get("rate")).trim().slice(0, 16));
    for (const row of typedReadingParams(formData.getAll("spaceId").map((space, index) => ({ space: String(space), prev: fieldAt(formData, "prevKwh", index) ?? "", curr: fieldAt(formData, "currKwh", index) ?? "" })))) params.append("typed", row);
  }
`)
        .replace('  const back = utilityBack(formData);\n  try {\n    const session = await guardEffectiveSession(await getSession(), "leases.edit");\n', '  let keep = false;\n  try {\n    const session = await guardEffectiveSession(await getSession(), "leases.edit");\n    keep = await brandV3ReadForOrg(session.orgId);\n')
        .replace(/(await prepareUtilityRun\(session, utilityInput\(formData\)\);\n[^\n]*\n  \} catch \(error\) \{\n    bounce\()back, error/, "$1utilityBack(formData, keep), error")
        // Spec-Change: MGT-182-AC6 — 「產生報表」 refused because an earlier report comes first goes back to the preview, which names it. Only with statement_money_check.
        .replace('    bounce("/m/statements", error);\n', `    if (error instanceof FlowError && error.key === "errors.earlierReportMissing") {
      redirect(\`/m/statements/preview?\${new URLSearchParams({ owner: text(formData.get("ownerContactId")), month: text(formData.get("month")) })}\`);
    }
$&`)
        // Spec-Change: MGT-220 (CoS 2026-12-23) — under 3.0 試算 of a registered month is a review of its own, and 確認登記電費 confirms it.
        .replace('import { brandV3ReadForOrg } from "./brand-v3";\n', '$&import { confirmElectricityReview, reviewElectricity } from "./utility-correction";\n')
        .replace('    taipowerPayer: text(formData.get("taipowerPayer")) || undefined,\n', '$&    twoMeters: text(formData.get("meters")) === "2",\n')
        .replace("  if (keep) {\n", `$&    for (const [key, field] of [["bill", "billTotal"], ["kwh", "totalKwh"], ["again", "again"], ["meters", "meters"]]) if (formData.has(field)) params.set(key, text(formData.get(field)).trim().slice(0, 16));\n`)
        // Spec-Change: MGT-198-AC4c — the typed days of a refused registration stay as well.
        .replace('    params.set("rate", text(formData.get("rate")).trim().slice(0, 16));\n', `    // MGT-198-AC4c: a new registration's days are typed. A correction keeps its own.\n    if (!sourceRunId) for (const [key, field] of [["from", "periodStart"], ["to", "periodEnd"]]) params.set(key, text(formData.get(field)).trim().slice(0, 10));\n$&`)
        .replace("    const result = await prepareUtilityRun(session, utilityInput(formData));\n", '    const result = keep ? await reviewElectricity(session, utilityInput(formData), text(formData.get("again"))) : { ...await prepareUtilityRun(session, utilityInput(formData)), review: null };\n')
        .replace("&month=${encodeURIComponent(month)}`);\n  } catch (error) {\n    bounce(utilityBack", () => '&month=${encodeURIComponent(month)}${result.review ? `&review=${result.review}` : ""}`);\n  } catch (error) {\n    bounce(utilityBack')
        .replace("    await confirmUtilityRun(session, runId);\n", '    const review = text(formData.get("review"));\n    if (review) next.set("review", review);\n    await (review ? confirmElectricityReview(session, runId, review) : confirmUtilityRun(session, runId));\n    next.delete("review");\n')
        // Spec-Change: docs/privacy/f25-id-consent-row.md AC1 — forward all four rendered notice fields.
        .replace('      consent: text(formData.get("consent")) === "on",\n', '$&' +
          ["noticeSha", "fullTextSha", "uploadTextSha", "noticeBinding"].map(field =>
            `      ${field}: text(formData.get("${field}")),\n`).join(""))
        .replace('import { paymentReturnTo }', 'import { repairCategoryInput } from "./b128-repair-category";\nimport { paymentReturnTo }')
        .replace('    const id = await createTicket(session, {\n', '    const id = await createTicket(session, {\n      ...repairCategoryInput(formData),\n')
        // Spec-Change: PLT-60 (Ron 2026-12-22, one staging test) — forward the LINE group draft a tenant's form was opened from; absent on every other form.
        .replace('import { repairCategoryInput } from "./b128-repair-category";\n', '$&import { helperDraftInput } from "./b088-visit-rules";\n')
        .replace('      ...repairCategoryInput(formData),\n', '$&      ...helperDraftInput(formData),\n')
        // Spec-Change: PLT-78-AC4 a form opened from the LINE group returns to the group's lease; every other form as before.
        .replace('import { helperDraftInput } from', 'import { helperDraftInput, repairReturn } from')
        .replace('"staff" ? "/m/tickets" : "/t/repair";\n  try {\n    const session = await guardEffectiveSession(await getSession(), "tickets.update");\n    const id = await createTicket(', '"staff" ? "/m/tickets" : repairReturn(formData);\n  try {\n    const session = await guardEffectiveSession(await getSession(), "tickets.update");\n    const id = await createTicket(')
        .replace('`/m/tickets/${id}` : `/t/repair?done=1&id=${id}`', '`/m/tickets/${id}` : repairReturn(formData, id)')
        // Spec-Change: TEN-53-AC2/8, hub stories at 8d26d2b; B086 accepts only the optional screenshot intent.
        .replace('      requestId: text(formData.get("requestId")) || undefined,\n', '      requestId: text(formData.get("requestId")) || undefined,\n      ...(formData.has("screenshotIntentId") ? { screenshotIntentId: text(formData.get("screenshotIntentId")) } : {}),\n')
        // Spec-Change: TEN-59-AC1 — a tenant's report leads back to the page it was sent from: 繳款, or the ended lease's own page.
        .replace('import { paymentReturnTo } from "./payment-return-to";\n', '$&import { tenantPayHome } from "../lib/tenant-pay-home";\n')
        .replace('  const back = staff ? `/m/leases/${leaseId}?tab=ledger` : "/t/pay";\n', '  const back = staff ? `/m/leases/${leaseId}?tab=ledger` : tenantPayHome(formData);\n')
        .replace('redirect(staff ? `/m/leases/${leaseId}?tab=ledger` : "/t/pay?done=1");', 'redirect(staff ? back : `${back}?done=1`);')
        // Spec-Change: CoS 12/22 owner links — the owner page also sends which properties it showed
        .replace(/(await updateOwner\(session, ownerId, \{[^}]*propertyIds: propertyIds\(formData\),\n)/, '$1      shownPropertyIds: formData.getAll("shownPropertyId").map(String),\n')
        // Spec-Change: MGT-172 AC7 create-lease result carries the signing outcome
        .replace("  leaseHref?: string;\n", "  leaseHref?: string;\n  signing?: import(\"./esign/create-signing-state\").CreateSigningResult;\n")
        .replace("    if (created.billKept) notice.set(\"bill\", \"kept\");\n", "    if (created.billKept) notice.set(\"bill\", \"kept\");\n    const signing = \"signing\" in created ? created.signing : undefined;\n    if (signing) notice.set(\"signing\", signing.state);\n")
        .replace("    return { error: \"\", leaseHref: `/m/leases/${created.leaseId}?created=1${extra ? `&${extra}` : \"\"}` };", "    return { error: \"\", leaseHref: `/m/leases/${created.leaseId}?created=1${extra ? `&${extra}` : \"\"}`, ...(signing ? {signing} : {}) };")
        // Spec-Change: MGT-172 stories.md:1941 — precise signing refusal projection (all other actions pinned).
        .replace("export type ActionState = {\n", "export type ActionState = {\n  signingRefusal?: import(\"./esign/failure-v3\").SigningFailureReason;\n")
        .replace("    return actionError(error, \"errors.leaseFailed\");\n  }\n}\n\nexport async function actionUpdateLease", "    const { EsignDenied, EsignUnavailable } = await import(\"./esign/access\");\n    if (error instanceof EsignDenied || error instanceof EsignUnavailable) {\n      const { signingFailure } = await import(\"./esign/failure-v3\");\n      return { error: \"errors.leaseFailed\", signingRefusal: signingFailure(error).reason };\n    }\n    return actionError(error, \"errors.leaseFailed\");\n  }\n}\n\nexport async function actionUpdateLease")
        // Spec-Change: MGT-169-AC6 amended (hub #335) custodian backstop keeps the review panel open
        .replace("    redirect(returnTo);\n  } catch (error) {\n    bounce(returnTo, error);\n  }\n}\n\nexport async function actionRejectPayment(", "    redirect(returnTo);\n  } catch (error) {\n    // MGT-169-AC6: retain the review drawer for this specific refusal.\n    const panel = error instanceof FlowError && error.key === \"errors.firstBillCustodianMissing\"\n      && formData.get(\"confirmPanel\") === \"1\" && returnTo.startsWith(\"/m/payments?\")\n      && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);\n    bounce(panel ? `${returnTo}&confirm=${encodeURIComponent(id)}` : returnTo, error);\n  }\n}\n\nexport async function actionRejectPayment(")
        // Spec-Change: UX review 12/07 item (d) — 分攤方式 required server-side when a shared meter is configured
        .replace("  const rateRaw = text(formData.get(\"electricRate\")).trim();", "  // The create-property wizard always presents the shared-meter step; owner pays is an explicit choice.\n  if (!split) throw new FlowError(\"errors.required\", { field: \"i_split\", step: 4 });\n  const rateRaw = text(formData.get(\"electricRate\")).trim();")
        // Spec-Change: GO F1 (CoS 12/08, MGT-120): the 確認已繳款 panel maps proxy refusals back into the drawer; proxySaveFailed only for genuine failures
        .replace("import { readProxyOwnerConfirmed } from \"./b010-proxy-confirm-rules\";\n\nexport async function actionConfirmPayment(formData: FormData) {\n  await requireCurrentConsent();\n  const returnTo = paymentReturnTo(formData.get(\"returnTo\"));\n  const id = text(formData.get(\"paymentId\"));\n  try {\n    const session = await guardEffectiveSession(await getSession(), \"pay.record\");\n    await confirmPayment(session, id, {\n      proxyOwnerConfirmed: readProxyOwnerConfirmed(formData.get(\"proxyOwnerConfirmed\")),\n      source: \"staff_ui\",\n    });\n    redirect(returnTo);\n  } catch (error) {\n    // MGT-169-AC6: retain the review drawer for this specific refusal.\n    const panel = error instanceof FlowError && error.key === \"errors.firstBillCustodianMissing\"\n      && formData.get(\"confirmPanel\") === \"1\" && returnTo.startsWith(\"/m/payments?\")\n      && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);\n    bounce(panel ? `${returnTo}&confirm=${encodeURIComponent(id)}` : returnTo, error);\n", "import { ERRORS } from \"../i18n/errors\";\nimport { readProxyOwnerConfirmed } from \"./b010-proxy-confirm-rules\";\n\nexport async function actionConfirmPayment(formData: FormData) {\n  await requireCurrentConsent();\n  const returnTo = paymentReturnTo(formData.get(\"returnTo\"));\n  const id = text(formData.get(\"paymentId\"));\n  const panel = formData.get(\"confirmPanel\") === \"1\" && returnTo.startsWith(\"/m/payments?\")\n    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);\n  const reopen = `${returnTo}&confirm=${encodeURIComponent(id)}`;\n  const proxy = readProxyOwnerConfirmed(formData.get(\"proxyOwnerConfirmed\"));\n  const shownOwner = text(formData.get(\"proxyOwnerContactId\"));\n  const proxyOwnerContactId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(shownOwner) ? shownOwner.toLowerCase() : undefined;\n  try {\n    const session = await guardEffectiveSession(await getSession(), \"pay.record\");\n    const result = await confirmPayment(session, id, {\n      proxyOwnerConfirmed: proxy,\n      source: \"staff_ui\",\n      ...(panel ? { confirmPanel: true, ...(proxy && proxyOwnerContactId ? { proxyOwnerContactId } : {}) } : {}),\n    });\n    redirect(panel && result.proxied ? `${returnTo}&proxyDone=${encodeURIComponent(id)}` : returnTo);\n  } catch (error) {\n    if (isRedirect(error)) throw error;\n    const key = error instanceof FlowError ? error.key : \"errors.generic\";\n    if (panel && (key === \"errors.proxyOwnerConfirmRequired\" || key === \"errors.proxyCollectorChanged\")) redirect(reopen);\n    if (panel && (key === \"errors.proxyAlreadyConfirmed\" || key === \"errors.firstBillCustodianMissing\" || proxy && key === \"errors.paymentChangedByTenant\")) {\n      bounce(reopen, error);\n    }\n    if (panel && proxy && (key === \"errors.generic\" || !Object.hasOwn(ERRORS, key))) {\n      logServerError(\"b010_f1_confirm\", error);\n      redirect(`${reopen}&error=errors.proxySaveFailed`);\n    }\n    bounce(returnTo, error);\n")
        // Spec-Change: MGT-195-AC1/AC2 — the panel sends the bills it showed, a changed plan reopens it, and success names the payment.
        .replace('import { readProxyOwnerConfirmed } from "./b010-proxy-confirm-rules";\n', '$&import { confirmedHref } from "./mgt195-after-confirm";\n')
        .replace('  const shownOwner = text(formData.get("proxyOwnerContactId"));\n', '$&  const confirmPlan = formData.has("confirmPlan") ? text(formData.get("confirmPlan")) : undefined;\n')
        .replace('      ...(panel ? { confirmPanel: true, ', '      ...(confirmPlan === undefined ? {} : { confirmPlan }),\n$&')
        .replace('redirect(panel && result.proxied ? `${returnTo}&proxyDone=${encodeURIComponent(id)}` : returnTo);', 'redirect(panel ? await confirmedHref(session, returnTo, id, result.proxied === true) : returnTo);')
        .replace('key === "errors.firstBillCustodianMissing" || proxy &&', 'key === "errors.firstBillCustodianMissing" || key === "errors.paymentPlanChanged" || proxy &&')
        // Spec-Change: MGT-120-AC13 (Design 2026-12-26) — the dialog for the owner also sends what it said about a deposit in the report.
        .replace('...(proxy && proxyOwnerContactId ? { proxyOwnerContactId } : {}) } : {}),\n', '...(proxy && proxyOwnerContactId ? { proxyOwnerContactId } : {}),\n        ...(proxy && formData.has("depositShown") ? { depositShown: text(formData.get("depositShown")) } : {}) } : {}),\n')
        // Spec-Change: MGT-223-AC3 — a refused 編輯物件 answers the open form, which keeps what was typed, instead of leaving the page.
        .replace("export async function actionUpdateProperty(formData: FormData) {", "/** A refusal goes back to the open form, which keeps what was typed; a finished save leaves by redirect. */\nexport async function actionUpdateProperty(formData: FormData): Promise<ActionState> {")
        .replace("  const back = `/m/properties/${propertyId}/edit`;\n", "")
        // Spec-Change: 編輯物件 also sends the last bill as it was shown, so that an unchanged one isn't registered again for this month.
        .replace('        rate: text(formData.get("rate")),\n      },\n    });\n    redirect(`/m/properties/${propertyId}`);', '        rate: text(formData.get("rate")),\n        ...(formData.has("openedBill") ? { opened: { bill: text(formData.get("openedBill")), usage: text(formData.get("openedUsage")) } } : {}),\n      },\n    });\n    redirect(`/m/properties/${propertyId}`);')
        // Spec-Change: MGT-238-AC1, and the split and the price, so that unchanged ones aren't written to every home and room.
        .replace('usage: text(formData.get("openedUsage")) } } : {}),', 'usage: text(formData.get("openedUsage")),\n          ...(formData.has("openedSplit") ? { split: text(formData.get("openedSplit")), rate: text(formData.get("openedRate")) } : {}) } } : {}),')
        // Spec-Change: MGT-241-AC8, and that it showed the price of the rooms: opened and left empty, no price changes.
        .replace('rate: text(formData.get("openedRate")) } : {}) } } : {}),', 'rate: text(formData.get("openedRate")) } : {}),\n          ...(formData.has("openedRates") ? { rooms: true } : {}) } } : {}),')
        // Spec-Change: MGT-241-AC1/AC2 — under 3.0 each room sends its own price per kWh, a missing one is asked for, and a refusal keeps every one of them. Outside it nothing changes.
        .replace('        currentKwh: hasEnds ? currentKwh : null,\n', '$&        ...(byRoom && { rateMajor: num(fieldAt(formData, "roomRate", index)) }),\n')
        .replace("function utilityInput(formData: FormData) {", "/** `byRoom` (3.0): every row brings its own price. One that is missing is asked for, never replaced by another. */\nfunction utilityInput(formData: FormData, byRoom: boolean) {")
        .replace("reviewElectricity(session, utilityInput(formData), ", "reviewElectricity(session, utilityInput(formData, true), ")
        .replace("prepareUtilityRun(session, utilityInput(formData))", "prepareUtilityRun(session, utilityInput(formData, false))")
        .replace('    params.set("rate", text(formData.get("rate"))', '    if (formData.has("rate")) params.set("rate", text(formData.get("rate"))')
        .replace('curr: fieldAt(formData, "currKwh", index) ?? "" }))))', 'curr: fieldAt(formData, "currKwh", index) ?? "", ...(formData.has("roomRate") && { rate: fieldAt(formData, "roomRate", index) ?? "" }) }))))')
        .replace("    redirect(`/m/properties/${propertyId}`);\n  } catch (error) {\n    bounce(back, error);\n", "    redirect(`/m/properties/${propertyId}`);\n  } catch (error) {\n    if (!(error instanceof FlowError) && !isRedirect(error)) console.error(\"action failed:\", error instanceof Error ? error.message : String(error));\n    return actionError(error);\n")
      : show(S3_BASE, file);
    // Spec-Change: copy audit Ruling 3, Z2, Z13, Z15
    // Spec-Change: F20 (Ron 2026-12-19) lease total due from app.f20_lease_due
    // Spec-Change: MGT-226 — minus exactly the lines about a payment that was already recorded.
    assert.equal(withoutRepairVendorDisplayEdits(file, withoutCopyC2Edits(file, withoutMgt226HostEdits(file, readFileSync(file, "utf8")))), withCookieNames(file, withOneBrandRead(file, expected)), `${file} is origin/main's`);
  }
  // B-089 exact-once reviewed edits contain the prior/current JSX as inert strings, not runtime callers.
  const callers = (pattern: string) => grep(pattern).filter(file => !/\.test\.tsx?$/.test(file) && file !== "src/server/b089-tenant-reviewed-edits.ts");
  assert.deepEqual(callers("tenantRepairView\\("), ["src/components/v3/tenant/repair-route.tsx", "src/server/b090-tenant-lease-repair.ts"]);
  assert.deepEqual(callers("tenantLeaseView\\("), ["src/components/v3/tenant/lease-route.tsx", "src/server/b090-tenant-lease-repair.ts"]);
  assert.deepEqual(callers("TenantRepairV3Route"), ["src/app/t/repair/page.tsx", "src/components/v3/tenant/repair-route.tsx"]);
  assert.deepEqual(callers("TenantLeaseV3Route"), ["src/app/t/lease/page.tsx", "src/components/v3/tenant/lease-route.tsx"]);
  // The slice-3 view issues no SQL of its own and writes nothing: it only calls the existing readers.
  const view = readFileSync("src/server/b090-tenant-lease-repair.ts", "utf8");
  assert.doesNotMatch(view, /from "\.\/db"|\bquery\(|\btx\(|SELECT|INSERT|UPDATE|DELETE|writeAudit/);
});

test('TEN-57 B-089 S2 lease page: exact-once reversal matches the fixed pre-S2 source', async () => {
  const {withoutB089TenantLeasePageEdits}=await import('./b089-tenant-reviewed-edits');
  const baseline = '0247ca58e8b5c92c7fe7ac0853e966e83f0ac1a6';
  assert.equal(withoutB089TenantLeasePageEdits(readFileSync(S3_PAGES.lease,'utf8')),show(baseline,S3_PAGES.lease).replace('import Link from "next/link";', 'import Link from "@/components/link";'));
});
