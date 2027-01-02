import { listSuite } from "../../scripts/run-test-lists.mjs";
import { withoutMgt172HostEdits } from "./mgt172-reviewed-edits";
import { withoutCopyC2Edits } from "./copy-limits-reviewed-edits";
import { FlowError } from "./errors";
import { withoutPaperOwnerUi } from "./b001-s3-paper-ui-reviewed-edits";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { brandV2EnabledForOrg } from "./brand-v2";
import { brandV3EnabledForOrg } from "./brand-v3";
import { ASSIGN_BODY_LIMIT, maintUnitAssignEnabledForOrg } from "./b059-maint-unit-assign";
import { ownerHomeV1EnabledForOrg, ownerOverviewLayoutBypass } from "./b062-owner-overview";
import { importGridEnabledForOrg } from "./b058-import-grid";
import { billPreviewEnabledForOrg } from "./b169-bills";
import { remindersNotSentAllowed } from "./reminders-not-sent";
import { photoRepairEnabledForOrg } from "./b074-photo-repair";
import { recordMoneyEnabledForOrg } from "./b074-quick-action-access";
import { tenantVisitEnabledForOrg } from "./b088-visit";
import { asIntentView } from "../components/v3/tenant/intent-model";
import { FLAG_GATE } from "./flag-gate";
import { NOTIFY_BLOCKS } from "./b073-notify-settings";
import { readCappedJson } from "./read-capped-json";
import { isUuid } from "./repair-rules";
import { withoutB011R3moEntryEdits } from "./b011-deposit-reviewed-edits";
import { withoutB071HostEdits } from "./b071-renewal-reviewed-edits";
import { withoutKitGalleryLayoutEdit } from "./kit-gallery-reviewed-edits";

const requireHere = createRequire(import.meta.url);
const read = (p: string) => readFileSync(p, "utf8");
const ORG = "00000000-0000-4000-8000-000000000001";
const UNIT = "00000000-0000-4000-8000-000000000002";
const URL = "http://localhost";
function compile(source: string, mocks: Record<string, unknown> | ((name: string) => unknown)) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "@/lib/cookie-names") return requireHere("../lib/cookie-names");
    if (name === "@/lib/signing-mail") return requireHere("../lib/signing-mail");
    if (name === "@/lib/pay-link") return requireHere("../lib/pay-link");
    if (name === "@/server/public-origin") return requireHere("./public-origin");
    // Lauren 2b: migrated routes import the real wrapper, compiled with the same mocks (consent, session, errors).
    if (name === "@/server/flag-gate" && (typeof mocks === "function" || !(name in mocks))) return compile(read("src/server/flag-gate.ts"), mocks);
    // Lauren 2d: migrated gate pages import the real page wrapper, compiled with the same mocks (consent, session, notFound).
    if (name === "@/server/page-flag-gate" && (typeof mocks === "function" || !(name in mocks))) return compile(read("src/server/page-flag-gate.ts"), mocks);
    if (name === "@/components/v3/tenant/intent-model") return { asIntentView };
    if (name === "@/server/line/shell-switch" && typeof mocks === "function") return { readLineSwitchForShell: async () => null };
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (typeof mocks === "function") return mocks(name);
    if (name in mocks) return mocks[name];
    if (name === "@/server/line/shell-switch") return { readLineSwitchForShell: async () => null };
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}

const cases = [
  { path: "src/app/api/m/global-search/route.ts", input: { q: "陳家" } },
  { path: "src/app/api/owner-view/route.ts", input: { field: "showPhone", value: true } },
  { path: "src/app/api/team-security/route.ts", input: { required: true } },
  ...NOTIFY_BLOCKS.map(block => ({ path: "src/app/api/notify-settings/route.ts", input: { block, field: "leaseExpiry", value: true } })),
  { path: "src/app/o/units/[unitId]/page.tsx" },
  // B-059 (MGT-118): brand_v3 first, then maint_unit_assign (second table below).
  { path: "src/app/api/maint-unit-assign/route.ts", input: { requestId: UNIT, target: UNIT, units: [UNIT] } },
  { path: "src/app/api/m/photo-repair/route.ts", input: { requestId: UNIT, unitId: UNIT, description: "" } },
  { path: "src/app/m/assign/page.tsx" },
  { path: "src/app/m/assign/[id]/page.tsx" },
  // B-094 RO-RULES (B-113 / OWN-34-AC6 adds the no-limit lines): brand_v3 OFF or a failed lookup 404s before any rule or limit read.
  { path: "src/app/o/rules/page.tsx" },
  // B-062 O-OVW (屋主・總覽, OWN-27): brand_v3 OFF or a failed lookup 404s before the units or money reads, params or input.
  { path: "src/app/o/overview/page.tsx" },
  // B-064 (PLT-43-AC2): open = mark + landing; brand_v3 (and the session kind) before the body, any gateway call or write.
  { path: "src/app/api/notification-center/open/route.ts", input: { recipientId: UNIT } },
  // B-077 / MGT-142 今天「稍後再說」: brand_v3 OFF or a failed lookup 404s before permission, body, re-read or write.
  { path: "src/app/api/today-snooze/route.ts", input: { action: "save", key: "bank", choice: "tomorrow" } },
  // B-058 (MGT-117-AC10): brand_v3 first, then ai_import_grid (second table below).
  { path: "src/app/api/import/mapping/route.ts", input: { headerSignature: "0".repeat(64) } },
  // B-114 (TEN-58, code r2): the v3 tenant's session-bound upload discard.
  { path: "src/app/api/handover/[leaseId]/discard/route.ts", input: { intentId: UNIT } },
  // components-basic-spec §8: the admin-only components gallery; brand_v3 OFF or a failed lookup 404s before admission.
  { path: "src/app/m/settings/components/page.tsx" },
  // MGT-169 R1-BILL (帳單預覽, rent only): brand_v3 first, then billing_previews (second table below).
  { path: "src/app/m/payments/bills/page.tsx" },
  // B-135(b) MGT-83 / S2-custodian: brand_v3 first, then b135b_custodian_settings (b135b-custodian-access.test.tsx).
  { path: "src/app/m/properties/[id]/financial/page.tsx" },
  { path: "src/app/m/owners/[id]/billing/page.tsx" },
  // B-074 / MGT-143 R6-FAB 「記錄收到的錢」: brand_v3 OFF or a failed lookup 404s before params or the pay.record reader.
  { path: "src/app/m/payments/record/page.tsx" },
  { path: "src/app/m/tickets/new/photo/page.tsx" },
  // MGT-200-AC8, money in no owner's report: brand_v3 OFF or a failed lookup 404s before the list is read.
  { path: "src/app/m/statements/unreported/page.tsx" },
  // MGT-229-AC3, reminders that weren't sent: brand_v3 OFF or a failed lookup 404s before the list is read.
  { path: "src/app/m/payments/reminders/page.tsx" },
  // MGT-198-AC8, 更正: brand_v3 OFF or a failed lookup 404s before the expense or the registration is read.
  { path: "src/app/m/expenses/[id]/correct/page.tsx" },
  { path: "src/app/m/expenses/bill/page.tsx" },
];
/** Routes behind brand_v3 AND their own flag: with brand_v3 ON, the item flag OFF (or a throwing lookup) is the 404. */
const itemCases = [
  { path: "src/app/api/maint-unit-assign/route.ts", input: { requestId: UNIT, target: UNIT, units: [UNIT] }, guard: "maintUnitAssignEnabledForOrg" },
  { path: "src/app/m/assign/page.tsx", guard: "maintUnitAssignEnabledForOrg" },
  { path: "src/app/m/assign/[id]/page.tsx", guard: "maintUnitAssignEnabledForOrg" },
  { path: "src/app/api/import/mapping/route.ts", input: { headerSignature: "0".repeat(64) }, guard: "importGridEnabledForOrg" },
  // B-062 O-OVW (PENDING-RON PR-008 a): brand_v3 ON with owner_home_v1 OFF or a failed lookup 404s before any read.
  { path: "src/app/o/overview/page.tsx", guard: "ownerHomeV1EnabledForOrg" },
  { path: "src/app/m/payments/bills/page.tsx", guard: "billPreviewEnabledForOrg" },
  // B-074 記錄收到的錢 (CoS 12/05 a): brand_v3 ON with payment_results_v2 OFF or a failed lookup 404s before params or the reader.
  { path: "src/app/m/payments/record/page.tsx", guard: "recordMoneyEnabledForOrg" },
  // B-074 A3 拍照建立報修 (MGT-143-AC3): the page and its POST, brand_v3 ON with photo_repair_v1 OFF or a failed lookup.
  { path: "src/app/m/tickets/new/photo/page.tsx", guard: "photoRepairEnabledForOrg" },
  { path: "src/app/api/m/photo-repair/route.ts", input: { requestId: UNIT, unitId: UNIT, description: "" }, guard: "photoRepairEnabledForOrg" },
];
/** The real fail-closed item predicate behind each guard name (so a throwing lookup is exercised through it). */
const ITEM_PREDICATES: Record<string, (orgId: string, lookup: (orgId: string) => Promise<unknown>) => Promise<boolean>> = {
  maintUnitAssignEnabledForOrg: (orgId, lookup) => maintUnitAssignEnabledForOrg(orgId, lookup as (orgId: string) => Promise<boolean>),
  importGridEnabledForOrg,
  ownerHomeV1EnabledForOrg: (orgId, lookup) => ownerHomeV1EnabledForOrg(orgId, lookup as (orgId: string) => Promise<boolean>),
  billPreviewEnabledForOrg: (orgId, lookup) => billPreviewEnabledForOrg(orgId, lookup),
  photoRepairEnabledForOrg,
  recordMoneyEnabledForOrg: (orgId, lookup) => recordMoneyEnabledForOrg(orgId, lookup),
};
const encode = (text: string) => new TextEncoder().encode(text);
function streamed(chunks: Uint8Array[], contentLength?: string, path = "/api/owner-view") {
  const calls = { pulls: 0, cancels: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[calls.pulls++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() { calls.cancels += 1; },
  }, { highWaterMark: 0 }); // Don't prefetch independently of the handler.
  const init: RequestInit & { duplex: "half" } = { method: "POST", body, duplex: "half",
    headers: { Origin: URL, "Content-Type": "application/json", ...(contentLength === undefined ? {} : { "Content-Length": contentLength }) } };
  return { request: new Request(`${URL}${path}`, init), calls };
}

// B-044 is intentionally not in gateRoutes: signup_verification is not registered yet.
function compileSmsFlags(lookup: (keys: string[]) => unknown) {
  return compile(read("src/server/sms/flags.ts"), {
    "@/server/repair-rules": { isUuid },
    "@/server/db": {
      svc: (_role: unknown, run: (client: unknown) => unknown) => run({
        async query(_sql: string, [orgId, keys]: [string, string[]]) {
          assert.equal(orgId, ORG);
          return { rows: lookup(keys) };
        },
      }),
    },
  }) as unknown as typeof import("./sms/flags");
}

test("B-044 SMS flag readers require strict true and signup requires both of its flags", async () => {
  for (const enabled of [undefined, null, false, "true", 1, true]) {
    const flags = compileSmsFlags(keys => enabled === undefined ? [] : keys.map(key => ({ key, enabled })));
    for (const reader of [flags.smsOtpFlagOn, flags.signupVerificationFlagOn, flags.tenantInviteFlagOn, flags.signupRouteFlagsOn]) {
      assert.equal(await reader(ORG), enabled === true);
    }
  }
  for (const only of ["sms_otp", "signup_verification", "tenant_invite"]) {
    const flags = compileSmsFlags(keys => keys.map(key => ({ key, enabled: key === only })));
    assert.equal(await flags.signupRouteFlagsOn(ORG), false, only);
    if (only === "tenant_invite") assert.equal(await flags.tenantInviteFlagOn(ORG), true);
  }
  const broken = compileSmsFlags(() => { throw new Error("lookup failed"); });
  assert.equal(await broken.tenantInviteFlagOn(ORG), false);
});

function compileSignupRoute(lookup: (keys: string[]) => unknown) {
  const effects: string[] = [];
  const inputs: unknown[] = [];
  const { smsRateIp } = compile(read("src/server/sms/guards.ts"), {
    "node:crypto": requireHere("node:crypto"),
    "node:net": requireHere("node:net"),
  });
  const post = compile(read("src/app/api/signup-verification/route.ts"), {
    "@/server/consent-gate": { requireCurrentConsent: async () => null },
    "@/server/session": { readSession: async () => ({ orgId: ORG, userId: UNIT }) },
    "@/server/errors": { logServerError: () => effects.push("log") },
    "@/server/read-capped-json": { readCappedJson },
    "@/server/sms/guards": { smsRateIp },
    "@/server/unit-qr-ingress": { unitQrIngress: () => ({ cloudflare: true }) },
    "@/server/sms/flags": {
      ...compileSmsFlags(lookup),
      tenantInviteFlagOn: async () => { effects.push("tenant_invite"); return true; },
    },
    "@/server/sms/request-otp": {
      createAuditLogSmsLedger: () => { effects.push("ledger"); return {}; },
      auditLogSmsAudit: () => effects.push("audit"),
      requestSmsOtp: async (input: unknown) => {
        effects.push("request");
        inputs.push(input);
        return { ok: true, status: "captured", mode: "capture" };
      },
    },
    "@/server/sms/transport": {
      selectTransport: () => { effects.push("transport"); return { transport: { mode: "capture" } }; },
    },
  }).POST as ((request: Request) => Promise<Response>) & { readonly [FLAG_GATE]: string };
  return { post, effects, inputs };
}

test("B-044 signup verification is wrapped and fails closed before body or side effects", async () => {
  for (const invalid of [false, undefined, null, "true", "throw"] as const) {
    for (const disabled of ["sms_otp", "signup_verification"]) {
      const lookups: string[][] = [];
      const { post, effects } = compileSignupRoute(keys => {
        lookups.push(keys);
        if (invalid === "throw") throw new Error("lookup failed");
        return keys.flatMap<{ key: string; enabled: boolean | null | "true" }>(key => key !== disabled ? [{ key, enabled: true }]
          : invalid === undefined ? [] : [{ key, enabled: invalid }]);
      });
      assert.equal(post[FLAG_GATE], "signup_verification");
      const { request, calls } = streamed([encode("{}")], undefined, "/api/signup-verification");
      const response = await post(request);
      assert.equal(response.status, 404);
      assert.equal(await response.text(), "");
      assert.equal(request.bodyUsed, false);
      assert.deepEqual(calls, { pulls: 0, cancels: 0 });
      assert.deepEqual(lookups, [["sms_otp", "signup_verification"]]);
      assert.deepEqual(effects, []);
    }
  }
});

test("B-044 admitted signup requests force the server purpose and never consult tenant_invite", async () => {
  const lookups: string[][] = [];
  const { post, effects, inputs } = compileSignupRoute(keys => {
    lookups.push(keys);
    return keys.map(key => ({ key, enabled: key !== "tenant_invite" }));
  });
  const to = "+12025550123";
  const { request } = streamed([encode(JSON.stringify({
    purpose: "tenant_invite", to, deviceId: "device-1", requestId: "signup-1",
  }))], undefined, "/api/signup-verification");
  request.headers.set("cf-connecting-ip", "192.0.2.1");
  request.headers.set("x-forwarded-for", "198.51.100.9");
  const response = await post(request);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { ok: true, status: "captured", mode: "capture" });
  assert.deepEqual(lookups, [["sms_otp", "signup_verification"]]);
  assert.deepEqual(inputs, [{
    purpose: "signup_verification", orgId: ORG, actorUserId: UNIT, ip: "192.0.2.1",
    to, deviceId: "device-1", requestId: "signup-1",
  }]);
  assert.deepEqual(effects, ["transport", "ledger", "request"]);
});


function recordingDependency(name: string, calls: string[], allowed?: Record<string, unknown>): unknown {
  return new Proxy(() => undefined, {
    get(_target, key) {
      if (allowed && Object.prototype.hasOwnProperty.call(allowed, key)) return Reflect.get(allowed, key);
      const member = `${name}.${String(key)}`;
      calls.push(`read:${member}`);
      return recordingDependency(member, calls);
    },
    apply() {
      calls.push(`read:${name}`);
      return undefined;
    },
  });
}

function trackPageInput<T>(name: string, value: T, calls: string[]) {
  const promise = Promise.resolve(value);
  return new Proxy({ then: promise.then.bind(promise) }, {
    get(target, key, receiver) {
      calls.push(name);
      return Reflect.get(target, key, receiver);
    },
  });
}

function assertPageGuardOrder(path: string, source: string,
  expected: string[] = ["requireCurrentConsent", "getSession", "brandV3EnabledForOrg"], nth = 1) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  // Lauren 2d: a migrated gate page is `export default withPageFlagGate({ flagKey, flag }, page)`. The wrapper runs
  // requireCurrentConsent(undefined, "page"), getSession(), then the inline flag predicate, then notFound() (its order is
  // proven at runtime below and in page-flag-gate.test.ts). The predicate may only call flag lookups, in the old order;
  // several flags in one `&&` predicate share the single notFound(), so they are compared as a prefix of `expected`.
  const wrapped = file.statements.find(ts.isExportAssignment);
  if (wrapped && ts.isCallExpression(wrapped.expression) && ts.isIdentifier(wrapped.expression.expression)
    && wrapped.expression.expression.text === "withPageFlagGate") {
    const spec = wrapped.expression.arguments[0];
    assert.ok(spec && ts.isObjectLiteralExpression(spec), `${path}: inline withPageFlagGate spec`);
    const flag = spec.properties.find(p => p.name?.getText(file) === "flag");
    assert.ok(flag && ts.isPropertyAssignment(flag) && (ts.isArrowFunction(flag.initializer) || ts.isFunctionExpression(flag.initializer)),
      `${path}: inline flag predicate`);
    const flagCalls: string[] = [];
    const visitFlag = (node: ts.Node): void => {
      ts.forEachChild(node, visitFlag);
      if (ts.isCallExpression(node)) flagCalls.push(node.expression.getText(file));
    };
    visitFlag(flag.initializer.body);
    assert.ok(flagCalls.every(call => /^[A-Za-z0-9]+EnabledForOrg$/.test(call)), `${path}: the flag predicate only looks up flags: ${flagCalls}`);
    const gate = ["requireCurrentConsent", "getSession", ...flagCalls];
    assert.ok(gate.length >= expected.length, `${path}: ${gate}`);
    assert.deepEqual(gate.slice(0, expected.length), expected, path);
    return;
  }
  const page = file.statements.find(statement => ts.isFunctionDeclaration(statement)
    && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword));
  assert.ok(page && ts.isFunctionDeclaration(page) && page.body, `${path}: expected a default page function with a body`);

  const calls: string[] = [];
  let foundNotFound = false, seen = 0;
  function visit(node: ts.Node): void {
    if (foundNotFound) return;
    // Visit arguments first so a call inside notFound(...) counts before the 404.
    ts.forEachChild(node, visit);
    if (foundNotFound || !ts.isCallExpression(node)) return;
    const callee = node.expression.getText(file);
    if (callee === "notFound") foundNotFound = ++seen === nth;
    else calls.push(callee);
  }
  for (const statement of page.body.statements) {
    visit(statement);
    if (foundNotFound) break;
  }

  assert.ok(foundNotFound, `${path}: expected a notFound() call in the default export`);
  assert.deepEqual(calls, expected, path);
}

test("brand_v3-only endpoints: OFF and a throwing lookup both return 404 before API permission or body, unit reads, writes or audit", async () => {
  for (const { path, input } of cases) for (const fail of [false, true]) {
    const label = `${path} ${JSON.stringify(input)} ${fail ? "lookup failure" : "flag OFF"}`;
    const calls: string[] = [], lookups: string[] = [];
    const record = (name: string) => () => { calls.push(name); };
    const write = record("write"), writeAudit = record("audit");
    const save = async () => { calls.push("save"); write(); writeAudit(); return { ok: false, status: 404 }; };
    const source = read(path);
    const mocks = {
      "@/server/brand-v3": { brandV3EnabledForOrg: (orgId: string) => brandV3EnabledForOrg(orgId, {}, async id => {
        calls.push("flag"); lookups.push(id);
        if (fail) throw new Error("flag lookup failed");
        return false;
      }, async () => true) },
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); return null; } },
      "@/server/session": {
        readSession: async () => { calls.push("session"); return { orgId: ORG, kind: input ? "staff" : "owner", role: input ? "admin" : null }; },
        getSession: async () => { calls.push("session"); return { orgId: ORG, kind: "owner", role: null }; },
      },
      "@/server/b074-global-search": { canGlobalSearch: record("permission"), globalSearch: record("read") },
      "@/lib/global-search": { parseSearchInput: record("input") },
      "@/server/b073-owner-view": { authorizeSettingsEdit: record("permission"), saveOwnerView: save },
      "@/server/b073-team": { saveTeamSecurity: save },
      "@/server/b073-notify-settings": { authorizeNotifySettings: record("permission"), saveNotifySetting: save },
      "@/server/read-capped-json": { readCappedJson: (request: Request) => { calls.push("body"); return readCappedJson(request); } },
      "@/server/errors": { logServerError: record("log") },
      "@/server/b092-owner-unit": { ownerUnit: record("read") },
      "@/server/b059-maint-unit-assign": { maintUnitAssignEnabledForOrg: record("item-flag"), authorizeAssign: record("permission"), saveAssign: save, ASSIGN_BODY_LIMIT: 96 * 1024 },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: record("guard") },
      "@/server/notification-center": { centerSessionOpen: record("write"), CenterBusyError: class extends Error {}, CenterDeniedError: class extends Error {} },
      "@/server/b064-notification-landing": { readOpenForm: record("body"), sessionLanding: record("read"), landingResponse: record("write") },
      "@/server/b3-money-month": { moneyMonthBillCursor: record("read") },
      "@/server/handover": { discardTenantHandoverUpload: save },
      "@/server/b077-today-snooze": { saveTodaySnooze: save, clearTodaySnooze: save },
      "@/server/today-v3": { readTodayTurns: record("read") },
      "@/server/b058-import-grid": { importGridEnabledForOrg: record("item-flag"), authorizeImportGrid: record("permission"), rememberedImportMapping: save,
        isHeaderSignature: () => true, GRID_LOOKUP_BODY_LIMIT: 1024 },
      "@/server/b074-photo-repair": { photoRepairEnabledForOrg: record("item-flag"), photoRepairAllowed: record("permission"), createPhotoRepair: save },
      "@/components/v3/owner/unit": {},
      "@/components/v3/owner/units": {},
      "next/navigation": { notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); } },
    };
    if (input) {
      const route = compile(source, mocks);
      const { request, calls: stream } = streamed([encode(JSON.stringify(input))], undefined, path.slice("src/app".length, -"/route.ts".length));
      const response = await (route.POST as (request: Request) => Promise<Response>)(request);
      assert.equal(response.status, 404, label);
      assert.equal(request.bodyUsed, false, label);
      assert.deepEqual(stream, { pulls: 0, cancels: 0 }, label);
      assert.deepEqual(calls, ["consent", "session", "flag"], label);
    } else {
      assertPageGuardOrder(path, source);
      const allowed = new Map<string, Record<string, unknown>>([
        ["@/server/consent-gate", {
          requireCurrentConsent: async (...args: unknown[]) => {
            calls.push("consent");
            assert.deepEqual(args, [undefined, "page"], label);
            return null;
          },
        }],
        ["@/server/session", { getSession: mocks["@/server/session"].getSession }],
        ["@/server/brand-v3", mocks["@/server/brand-v3"]],
        ["next/navigation", mocks["next/navigation"]],
      ]);
      const route = compile(source, (name: string) => recordingDependency(name, calls, allowed.get(name)));
      const Page = route.default as (props: unknown) => Promise<unknown>;
      // Ignore module-load accesses; CJS export reads during Page still hit the proxies.
      calls.length = 0;
      await assert.rejects(() => Page({
        params: trackPageInput("params", { unitId: UNIT }, calls),
        searchParams: trackPageInput("searchParams", {}, calls),
      }), /^Error: NEXT_NOT_FOUND$/, label);
      // Destructuring binds the tracked values; reading a property or awaiting either records an access.
      assert.deepEqual(calls, ["consent", "session", "flag", "notFound"], label);
    }
    assert.deepEqual(lookups, [ORG], label);
  }
});

test("brand_v3 + item-flag endpoints: brand_v3 ON with the item flag OFF or its lookup throwing return 404 before permission, body, reads, writes or audit", async () => {
  for (const { path, input, guard } of itemCases) for (const fail of [false, true]) {
    const label = `${path} ${fail ? "item lookup failure" : "item flag OFF"}`;
    const calls: string[] = [], lookups: string[] = [];
    const record = (name: string) => () => { calls.push(name); };
    const save = async () => { calls.push("save", "write", "audit"); return { ok: false, status: 404 }; };
    const brand = { brandV3EnabledForOrg: (orgId: string) => brandV3EnabledForOrg(orgId, {}, async () => { calls.push("flag"); return true; }, async () => true) };
    const item = { [guard]: (orgId: string) => ITEM_PREDICATES[guard](orgId, async id => {
      calls.push("item-flag"); lookups.push(id);
      if (fail) throw new Error("item flag lookup failed");
      return false;
    }) };
    const session = { orgId: ORG, kind: "staff", role: "admin" };
    const source = read(path);
    const notFound = () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); };
    if (input) {
      const route = compile(source, {
        "@/server/brand-v3": brand,
        "@/server/b059-maint-unit-assign": { ...item, authorizeAssign: record("permission"), saveAssign: save, ASSIGN_BODY_LIMIT: 96 * 1024 },
        "@/server/b058-import-grid": { ...item, authorizeImportGrid: record("permission"), rememberedImportMapping: save, isHeaderSignature: () => true,
          GRID_LOOKUP_BODY_LIMIT: 1024 },
        "@/server/b074-photo-repair": { ...item, photoRepairAllowed: () => { calls.push("permission"); return true; }, createPhotoRepair: save },
        "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => { calls.push("permission"); return s; } },
        "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); return null; } },
        "@/server/session": { readSession: async () => { calls.push("session"); return session; } },
        "@/server/read-capped-json": { readCappedJson: (request: Request) => { calls.push("body"); return readCappedJson(request); } },
        "@/server/errors": { logServerError: record("log") },
      });
      const { request, calls: stream } = streamed([encode(JSON.stringify(input))], undefined, path.slice("src/app".length, -"/route.ts".length));
      const response = await (route.POST as (request: Request) => Promise<Response>)(request);
      assert.equal(response.status, 404, label);
      assert.equal(request.bodyUsed, false, label);
      assert.deepEqual(stream, { pulls: 0, cancels: 0 }, label);
      assert.deepEqual(calls, ["consent", "session", "flag", "item-flag"], label);
    } else {
      assertPageGuardOrder(path, source, ["requireCurrentConsent", "getSession", "brandV3EnabledForOrg", guard], 2);
      const allowed = new Map<string, Record<string, unknown>>([
        ["@/server/consent-gate", { requireCurrentConsent: async (...args: unknown[]) => {
          calls.push("consent"); assert.deepEqual(args, [undefined, "page"], label); return null; } }],
        ["@/server/session", { getSession: async () => { calls.push("session"); return session; } }],
        ["@/server/brand-v3", brand],
        ["@/server/b059-maint-unit-assign", item],
        ["@/server/b062-owner-overview", item],
        ["@/server/b169-bills", item],
        ["@/server/b074-quick-action-access", item],
        ["@/server/b074-photo-repair", item],
        ["next/navigation", { notFound }],
      ]);
      const route = compile(source, (name: string) => recordingDependency(name, calls, allowed.get(name)));
      const Page = route.default as (props: unknown) => Promise<unknown>;
      calls.length = 0;
      await assert.rejects(() => Page({ params: trackPageInput("params", { id: UNIT }, calls), searchParams: trackPageInput("searchParams", {}, calls) }),
        /^Error: NEXT_NOT_FOUND$/, label);
      assert.deepEqual(calls, ["consent", "session", "flag", "item-flag", "notFound"], label);
    }
    assert.deepEqual(lookups, [ORG], label);
  }
});

test("B-062 composed /o/overview (owner layout + page): brand_v3 or owner_home_v1 OFF, or a failed lookup, is a 404 with no layout business read", async () => {
  // Codex r1 BLOCKING (299c082e): the page gate alone left the parent layout's property, policy, privacy, admission and
  // receipt reads before the flag. The layout's static route-identity branch (B-071 S2 precedent) now runs first.
  const layoutSource = read("src/app/o/layout.tsx"), pageSource = read("src/app/o/overview/page.tsx");
  for (const sc of [{ brand: "off" }, { brand: "throw" }, { item: "off" }, { item: "throw" }, { on: true }] as const) {
    const label = JSON.stringify(sc);
    const calls: string[] = [];
    const brandOff = "brand" in sc, itemOff = "item" in sc;
    const brand = { brandV3EnabledForOrg: (orgId: string) => brandV3EnabledForOrg(orgId, {}, async () => {
      calls.push("flag"); if (brandOff && sc.brand === "throw") throw new Error("brand lookup failed"); return !brandOff; }, async () => true) };
    const item = { ownerHomeV1EnabledForOrg: (orgId: string) => ownerHomeV1EnabledForOrg(orgId, async () => {
      calls.push("item-flag"); if (itemOff && sc.item === "throw") throw new Error("item lookup failed"); return !itemOff; }) };
    const session = { orgId: ORG, kind: "owner", role: null, locale: "zh-TW", name: "" };
    const allowed = new Map<string, Record<string, unknown>>([
      ["@/server/session", { getSession: async () => { calls.push("session"); return session; } }],
      ["@/server/brand-v2", { brandV2EnabledForOrg: async () => { calls.push("v2"); return true; } }],
      ["next/headers", { headers: async () => { calls.push("headers"); return { get: () => "/o/overview" }; } }],
      ["@/server/consent-gate", { requireCurrentConsent: async () => { calls.push("consent"); return null; } }],
      ["@/server/brand-v3", brand],
      ["@/server/b062-owner-overview", { ...item, ownerOverviewLayoutBypass: (orgId: string, path: string) =>
        ownerOverviewLayoutBypass(orgId, path, { v3: brand.brandV3EnabledForOrg, flag: item.ownerHomeV1EnabledForOrg }) }],
      ["next/navigation", { notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); }, redirect: () => { calls.push("redirect"); throw new Error("REDIRECT"); } }],
    ]);
    const Layout = compile(layoutSource, (name: string) => recordingDependency(name, calls, allowed.get(name))).default as (p: { children: React.ReactNode }) => Promise<unknown>;
    const Page = compile(pageSource, (name: string) => recordingDependency(name, calls, allowed.get(name))).default as (p: unknown) => Promise<unknown>;
    calls.length = 0;
    const child = <i data-page="" />;
    if ("on" in sc) {
      // ON keeps the normal layout: it goes on to its data reads (here recording stubs), proving the branch is the gate.
      await Layout({ children: child }).catch(() => undefined);
      // Spec-Change: OWN-37-AC1 — the layout reads the request's headers first, so a signed-out owner keeps the mail's target; no other order changes.
      assert.deepEqual(calls.slice(0, 6), ["headers", "session", "v2", "consent", "flag", "item-flag"], label);
      assert.ok(calls.includes("read:@/server/queries.ownerPropertyNames"), label);
      continue;
    }
    assert.equal(await Layout({ children: child }), child, `${label}: the layout returns the page alone`);
    // Spec-Change: OWN-37-AC1 — as above.
    assert.deepEqual(calls, ["headers", "session", "v2", "consent", "flag", ...(brandOff ? [] : ["item-flag"])], `${label}: ${calls.join(",")}`);
    calls.length = 0;
    await assert.rejects(() => Page({ params: trackPageInput("params", {}, calls), searchParams: trackPageInput("searchParams", { via: "n" }, calls) }),
      /^Error: NEXT_NOT_FOUND$/, label);
    assert.deepEqual(calls, ["consent", "session", "flag", ...(brandOff ? [] : ["item-flag"]), "notFound"], `${label}: ${calls.join(",")}`);
  }
  // Every other /o path takes no lookup in the branch (the owner-shell OFF/ON layout tests pin their calls and markup).
  for (const path of ["/o", "/o/statements", "/o/overview/x", "/o/overviews", "/o/units/x"])
    assert.equal(await ownerOverviewLayoutBypass(ORG, path, { v3: () => assert.fail(path), flag: () => assert.fail(path) }), false, path);
  assert.equal(await ownerOverviewLayoutBypass(ORG, "/o/overview/", { v3: async () => true, flag: async () => true }), false);
});

// B-090 slice 1 re-land (PENDING-RON PR-043, OQ-107, REVIEW-CHECKLIST 13): existing tenant pages that gained a brand_v3
// branch. They are not OFF 404s: OFF they render the legacy page. With the flag OFF and with a throwing flag lookup, the
// v3 modules are never touched (no v3 data read), the reads are exactly origin/main's plus the one flag lookup, nothing
// is written or audited, and the flag is read after consent and session (for the page: consent → session → flag first).
const TENANT_BASE = "a0aa278e3e92732b066fdbd74bd8f7430d76df0b"; // origin/main before the B-090 slice 1 re-land
const TICKET = "00000000-0000-4000-8000-000000000003"; // a repair on the tenant's lease (B-090 slice 3 cases)
const tenantCases = [
  { path: "src/app/t/page.tsx", kind: "page", at: ["/t"] },
  { path: "src/app/t/layout.tsx", kind: "layout", at: ["/t", "/t/pay", "/t/id"] },
  // B-090 slice 2 (RT-PAY / RT-REPORT): 繳款, its 回報已繳 form (?report=1) and a bounced send (?report=1&error=…).
  { path: "src/app/t/pay/page.tsx", kind: "page", at: ["/t/pay", "/t/pay?report=1", "/t/pay?report=1&error=errors.generic", "/t/pay?done=1",
    // B-117 (TEN-53-AC8): the 修改 form and the 撤回 sheet, plus a bounced change; OFF ignores them.
    `/t/pay?edit=${UNIT}`, `/t/pay?withdraw=${UNIT}`, `/t/pay?edit=${UNIT}&error=errors.reportConfirmed`] },
  // B-090 slice 3 (RT-REPAIR / RT-LEASE, read parts): 報修 list, one repair's progress (and its cancel step), 我的租約.
  { path: "src/app/t/repair/page.tsx", kind: "page", at: ["/t/repair", `/t/repair?id=${TICKET}`, `/t/repair?id=${TICKET}&cancel=1`, "/t/repair?done=1"] },
  { path: "src/app/t/lease/page.tsx", kind: "page", at: ["/t/lease"] },
  // TEN-64-AC7: 訊息 opens the company of the lease it shows; OFF it is today's page.
  { path: "src/app/t/messages/page.tsx", kind: "page", at: ["/t/messages", "/t/messages?error=errors.generic"] },
  // WALK-1222 E11: the e-sign section under 我的租約. A nested layout that reads in a page's order; OFF keeps the section, also empty.
  { path: "src/app/t/lease/layout.tsx", kind: "page", at: ["/t/lease"] },
  // B-114 (TEN-58, TEN-58-AC10): the tenant handover page, with and without the phase parameter (OFF ignores it).
  { path: "src/app/t/handover/[leaseId]/page.tsx", kind: "page", at: [`/t/handover/${UNIT}`, `/t/handover/${UNIT}?phase=move_in`, `/t/handover/${UNIT}?phase=move_out`] },
  // B-064 (N-TEN, PLT-43-AC8): the 3.0 list branch; and the notification-landing context on 繳款 / 報修 is ignored OFF.
  { path: "src/app/t/notifications/page.tsx", kind: "page", at: ["/t/notifications", "/t/notifications?denied=1", `/t/notifications?cursor=${TICKET}`] },
  { path: "src/app/t/pay/page.tsx", kind: "page", at: [`/t/pay?via=n&nk=rent_due&nt=2026-11-20T00:00:00.000Z&lease=${UNIT}&invoice=${TICKET}&month=2026-11&switched=1`] },
  { path: "src/app/t/repair/page.tsx", kind: "page", at: [`/t/repair?via=n&nk=vendor_job_assigned&nt=2026-11-20T00:00:00.000Z&lease=${UNIT}&id=${TICKET}`] },
] as const;
const tenantV3Modules = ["@/components/v3/tenant/home-route", "@/components/v3/tenant/shell", "@/server/b090-tenant-shell",
  "@/server/b090-tenant-home", "@/server/b090-tenant-home-reader",
  "@/components/v3/tenant/pay-route", "@/server/b090-tenant-pay", "@/server/b090-tenant-pay-reader",
  "@/components/v3/tenant/repair-route", "@/components/v3/tenant/lease-route", "@/server/b090-tenant-lease-repair",
  "@/components/v3/tenant/handover-route",
  // B-064: the notification list branch and the landing helpers are v3-only.
  "@/components/v3/notifications/route", "@/components/v3/notifications/tenant-landing", "@/lib/notification-context",
  // B-117: the 修改／撤回 actions are passed to the v3 body only; touching the module at all counts as a v3 read.
  "@/server/b117-report-actions"];
// /t/pay reads its lease through this helper; each side runs its own revision of it, so the helper's reads are counted.
const TENANT_LEASE_LIB = "src/lib/tenant-lease.ts";

async function runTenantEntry(source: string, kind: "page" | "layout", at: string, fail: boolean, libSource: string) {
  const [path, query = ""] = at.split("?");
  const calls: string[] = [], lookups: string[] = [];
  const read = <T,>(name: string, value: T) => async () => { calls.push(name); return value; };
  const link = ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>;
  const stub = (name: string) => () => { calls.push(`render:${name}`); return null; };
  const lease = { lease_id: UNIT, firm_name: "Firm", property_name: "P", unit_label: "2F", room_label: null, address_display: null, lease_status: "active" };
  const mocks: Record<string, unknown> = {
    "@/server/b089-tenant-intent": { tenantIntentEnabledForOrg: async () => { throw new Error("B089 gate while brand_v3 OFF"); } },
    "@/server/tenant-lease-history": { tenantCancelledThreads: async () => [], tenantLatestClosedLeaseForHandover: async () => { assert.fail("closed handover history while brand_v3 OFF"); }, tenantEndedLeaseList: async () => { assert.fail("ended history while brand_v3 OFF"); } },
    "@/i18n/lanes/brand-v3-b089": { B089_COPY: {} },
    "@/server/brand-v3": { brandV3EnabledForOrg: (orgId: string) => brandV3EnabledForOrg(orgId, {}, async id => {
      calls.push("flag"); lookups.push(id);
      if (fail) throw new Error("flag lookup failed");
      return false;
    }, async () => true) },
    "@/server/consent-gate": { requireCurrentConsent: read("consent", null) },
    "@/server/session": { getSession: read("session", { orgId: ORG, kind: "tenant", role: null, locale: "zh-TW", name: "Tenant", leaseId: null }) },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => { calls.push("guard"); return s; } },
    "@/server/brand-v2": { brandV2EnabledForOrg: read("brand_v2", true) },
    "@/server/line/tenant-entry": { tenantLineEntryEnabled: read("line", true) },
    "@/server/tenant-account": { tenantHomeLeases: async () => ({
      leases: await read("leases", [lease])(),
      accountAllowed: await read("account_gate", false)(),
    }) },
    "@/i18n/tenant-account": { tenantAccountCopy: () => ({homeLink:"帳號與資料"}) },
    "@/server/queries": { tenantLeases: read("leases", [lease]), tenantLeaseMoney: read("lease_money", { lease: { rent: "1", deposit: "2", currency: "TWD", status: "active", place: "P 2F" }, dueMinor: 1, paidMinor: 0, currency: "TWD",
      rentLines: [{ amount: "1" }], depositLines: [], utilityLines: [], otherLines: [] }),
      tenantRepairs: read("repairs", [{ id: TICKET, number: "1", title: "Leak", status: "open", category: "plumbing", created_at: "2026-11-15" }]),
      ticketDetail: read("ticket_detail", { ticket: { id: TICKET, number: "1", title: "Leak", description: null, status: "open", category: "plumbing" }, comments: [], photos: [], hiddenPhotoCount: 0 }),
      tenantSignedLeasePdfs: read("signed_pdfs", [{ id: "pdf1", current: true, created_at: "2026-05-01T00:00:00Z" }]) },
    "@/server/upload-recovery": { ticketPhotoRecovery: read("photo_recovery", null) },
    "@/server/repair-rules": { isUuid: (v: string) => /^[0-9a-f-]{36}$/.test(v) },
    "@/lib/repair-labels": { REPAIR_CAT_KEY: { plumbing: "i_cat_plumbing" } },
    "@/server/esign/access": { EsignDenied: class extends Error {}, EsignUnavailable: class extends Error {}, esignEnabled: () => true, esignAvailableFor: read("esign_available", true) },
    "@/server/esign/flow": { esignFlow: { list: read("esign_list", { versions: [] }) } },
    "@/components/esign-section": { EsignSection: stub("esign-section") },
    "@/components/repair-thread": { RepairThread: stub("repair-thread") },
    // MGT-207: each message with its sender and time, and the line for a shared lease, are not behind the flag; this lease has no conversation and no roommate.
    "@/components/conversation": { ConversationMessages: () => null }, "@/i18n/lanes/brand-v3-messages": {},
    "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/messages": {}, "@/components/v4/tenant-lease": {},
    "@/server/conversations": { conversationMessages: () => assert.fail("no conversation to read"), sharesLease: async () => false },
    "@/components/line-join-notice": { LineJoinNotice: stub("line-join-notice") },
    "@/components/v3/illustrations": { Illustration: stub("illustration") },
    "@/server/ended-lease-bills": recordingDependency("v3:@/server/ended-lease-bills", calls), "@/components/v3/tenant/ended-bills": {}, "@/components/v4/tenant-past": {}, "@/lib/tenant-pay-home": {},
    "@/lib/lease-open": { openLeaseCompany: () => assert.fail("TEN-64-AC7 is Brand 3.0 only") },
    "@/components/pdf-download-button": { PdfDownloadButton: stub("pdf") },
    "@/components/first-period-summary": { FirstPeriodSummary: stub("first-period") },
    "@/i18n/tenant-signed-pdf": { tenantSignedPdfStrings: () => ({ title: "x", notice: "x", current: "x", historical: "x", uploaded: "x", view: "x", download: "x" }) },
    "@/server/paper-lease-history-time": { signedPdfUploadedAt: () => ({ label: "x" }) },
    "@/server/tenant-payment-history": { tenantPaymentHistory: read("payment_history", { state: "off" }) },
    "@/server/id-docs": { loadLeaseIdCheck: read("id_check", { ready: true }) },
    "@/server/id-sign-gate": { identityRequiredForSigningFor: read("id_required", false) },
    "@/server/tenant-reminder-preferences": { tenantDuePreference: read("due_preference", null) },
    "@/server/db": { query: read("write", null), tx: read("write", null) },
    "@/server/audit": { writeAudit: read("audit", null) },
    "@/components/notification-center-entry": { NotificationCenterEntry: stub("notification-entry") },
    // B-064: the legacy /t/notifications page's own readers (OFF: exactly origin/main's).
    "@/server/notification-center": { centerSessionAdmission: read("center_admission", "enabled"), centerSessionItems: read("center_items", { items: [], continuation: null }),
      CenterBusyError: class extends Error {}, CenterDeniedError: class extends Error {} },
    "@/components/notification-center": { NotificationCenter: stub("notification-center"), NotificationCenterBusy: stub("notification-busy") },
    "@/components/handover-entry": { HandoverEntry: stub("handover-entry") },
    "@/components/handover-page": { HandoverPage: read("handover_page", null) },
    "@/components/tenant-payment-history": { TenantBillSummary: stub("bill-summary"), TenantPaymentHistory: stub("history") },
    "@/components/brand": { BrandImage: () => null },
    // The report action is passed to the v3 form only: touching it at all counts as a v3 read.
    "@/server/actions": recordingDependency("v3:@/server/actions", calls, { actionPickLease: "/pick", actionTicket: "/ticket", actionCancelRepair: "/cancel", actionMessage: "/message", actionStartTenantThread: "/thread" }),
    "@/components/v3/wait-mark": { WaitMark: stub("wait-mark") },
    "@/server/tenant-thread": { tenantThreadCreateEnabled: read("thread_create", true) }, "@/server/errors": { logServerError() {} }, "@/i18n/lanes/brand-v3-mgt190": {}, "node:crypto": { randomUUID: () => UNIT },
    "@/components/dialogs": { PayDialog: stub("pay-dialog") },
    "@/components/ui": { ErrorBanner: stub("error-banner"), chargeKey: (k: string) => k, statusClass: (k: string) => k, statusKey: (k: string) => k },
    "@/components/tenant-payee": { TenantPayee: stub("payee") },
    "@/server/pay-note": { tenantPayeeVisible: () => true, unsignedRentNoteKey: () => null },
    "@/server/format": { moneyLabel: () => "NT$1", electricityMonthLabel: () => "m", signedMoney: () => "NT$1", formatDate: () => "d" },
    "@/server/sandbox-data": { displaySampleName: (x: string) => x },
    "@/server/esign/signer-ui": { leasesToSign3: async () => [] },
    "@/i18n": { makeT: () => (key: string) => key, dictionary: () => ({}) },
    "@/i18n/lanes/reminders": { reminderCopy: () => ({ tenantTitle: "x" }) },
    "@/i18n/tenant-payment-history": { tenantPaymentHistoryCopy: () => ({ unavailable: "x" }) },
    "@/i18n/line-tenant": { lineTenantCopy: () => ({ manage: "x" }) },
    "@/i18n/tenant-lease-history": { tenantLeaseHistoryCopy: () => ({ link: "x" }) },
    "next/headers": { headers: async () => ({ get: () => path }), cookies: async () => ({ get: () => undefined }) },
    "@/components/link": { __esModule: true, default: link },
    "next/navigation": { redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); }, notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); } },
  };
  mocks["@/lib/tenant-lease"] = compile(libSource, (name: string) => {
    if (name in mocks) return mocks[name];
    if (name === "@/server/types") return {};
    throw new Error(`Unmocked lease-helper dependency: ${name}`);
  });
  const entry = compile(source, (name: string) => {
    if (name in mocks) return mocks[name];
    if ((tenantV3Modules as readonly string[]).includes(name)) return recordingDependency(`v3:${name}`, calls);
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  });
  calls.length = 0; // module-load accesses are not reads
  const Entry = entry.default as (props: unknown) => Promise<React.ReactElement>;
  const searchParams = Promise.resolve(Object.fromEntries(new URLSearchParams(query)));
  // B-114: the handover page also takes its lease id from `params` (other pages ignore it).
  const params = Promise.resolve({ leaseId: UNIT });
  const html = renderToStaticMarkup(await (kind === "page" ? Entry({ params, searchParams }) : Entry({ children: <main>page</main> })));
  return { calls, lookups, html };
}

test("brand_v3 tenant 首頁, 繳款 and layout (B-090): OFF and a throwing lookup add no v3 read, write or audit; flag after consent and session", async () => {
  const baseLib = execFileSync("git", ["show", `${TENANT_BASE}:${TENANT_LEASE_LIB}`], { encoding: "utf8" });
  for (const { path, kind, at: paths } of tenantCases) for (const at of paths) for (const fail of [false, true]) {
    const label = `${path} ${at} ${fail ? "lookup failure" : "flag OFF"}`;
    const base = await runTenantEntry(execFileSync("git", ["show", `${TENANT_BASE}:${path}`], { encoding: "utf8" }), kind, at, fail, baseLib);
    const head = await runTenantEntry(read(path), kind, at, fail, read(TENANT_LEASE_LIB));
    assert.equal(head.html, base.html, `${label}: the legacy markup`);
    // /t/pay already read the flag on origin/main (after its lease read); the 首頁 and the layout did not.
    // B047 Q9: precisely one additional account admission on /t home, independent from brand.
    assert.equal(head.calls.filter(call=>call==="account_gate").length,path==="src/app/t/page.tsx"?1:0,label);
    assert.deepEqual(head.calls.filter(call => call !== "flag" && call !== "account_gate"), base.calls.filter(call => call !== "flag"), `${label}: origin/main's reads, in order, plus approved flag lookups`);
    assert.ok(base.calls.filter(call => call === "flag").length <= 1, label);
    assert.equal(head.calls.filter(call => call === "flag").length, 1, label);
    assert.ok(!head.calls.some(call => call.startsWith("read:v3:") || call === "write" || call === "audit" || call === "notFound"), `${label}: ${head.calls.join(",")}`);
    const flag = head.calls.indexOf("flag");
    assert.ok(head.calls.indexOf("consent") < flag && head.calls.indexOf("session") < flag, label);
    if (kind === "page") assert.deepEqual(head.calls.slice(0, 3), ["consent", "session", "flag"], label);
    else assert.equal(head.calls[flag - 1], "consent", `${label}: no data read between consent and the flag`);
    assert.deepEqual(head.lookups, [ORG], label);
  }
});

// B-117 (CEO 2026-11-21 16:55 PST, Q6; PR-008): the tenant 修改／撤回 server actions are gated by brand_v3 AND the item flag
// tenant_report_edit. Registry: every exported action of src/server/b117-report-actions.ts. OFF, item flag OFF and a
// throwing lookup: 404 (notFound) after consent and session only, no form field read, no change call, no write, no audit.
const B117_ACTIONS = ["actionEditTenantReport", "actionWithdrawTenantReport"] as const;
async function runB117Action(name: (typeof B117_ACTIONS)[number], gate: "v3_off" | "item_off" | "throws") {
  const calls: string[] = [];
  const { tenantReportEditEnabledForOrg } = await import("./b117-report-change");
  const actions = compile(read("src/server/b117-report-actions.ts"), {
    "next/navigation": { redirect: (to: string) => { calls.push(`redirect:${to}`); throw new Error("NEXT_REDIRECT"); }, notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); } },
    "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "@/server/session": { getSession: async () => { calls.push("session"); return { orgId: ORG, kind: "tenant", role: null }; } },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => { calls.push("guard"); return s; } },
    "@/server/errors": { FlowError: class extends Error { constructor(public key: string) { super(key); } } },
    "@/lib/tenant-pay-home": { tenantPayHome: (form: FormData) => { form.get("endedLease"); return "/t/pay"; } },
    "@/server/b117-report-change": {
      changeTenantReport: async () => { calls.push("write"); return { state: "changed" }; },
      tenantReportEditEnabledForOrg: (orgId: string) => tenantReportEditEnabledForOrg(orgId,
        async () => { calls.push("flag:item"); if (gate === "throws") throw new Error("lookup failed"); return false; },
        async () => { calls.push("flag:v3"); return gate !== "v3_off"; }),
    },
  }) as Record<string, (form: FormData) => Promise<void>>;
  const form = new Proxy(new FormData(), { get(target, key) { if (key === "get" || key === "getAll" || key === "has") calls.push(`form:${String(key)}`); const v = Reflect.get(target, key); return typeof v === "function" ? v.bind(target) : v; } });
  await assert.rejects(actions[name](form), /NEXT_NOT_FOUND/);
  return calls;
}

test("B-117 tenant 修改／撤回 actions: brand_v3 OFF, tenant_report_edit OFF and a throwing lookup are a 404 with no form read, write or audit", async () => {
  const exported = [...read("src/server/b117-report-actions.ts").matchAll(/^export async function (\w+)/gm)].map(m => m[1]).sort();
  assert.deepEqual(exported, [...B117_ACTIONS].sort(), "every b117 action is in the flag-OFF registry");
  for (const name of B117_ACTIONS) for (const gate of ["v3_off", "item_off", "throws"] as const) {
    const calls = await runB117Action(name, gate);
    assert.deepEqual(calls.slice(0, 3), ["consent", "session", "guard"], `${name} ${gate}`);
    assert.equal(calls.at(-1), "notFound", `${name} ${gate}: ${calls.join(",")}`);
    assert.ok(!calls.some(c => c.startsWith("form:") || c === "write" || c === "audit" || c.startsWith("redirect:")), `${name} ${gate}: ${calls.join(",")}`);
  }
  assert.match(read("ops/flags.yaml"), /^  tenant_report_edit:$/m, "tenant_report_edit is a registry key");
});

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const path = `${dir}/${e.name}`;
  return e.isDirectory() ? walk(path) : [path];
});
// B-114 (TEN-58): the brand_v3 tenant handover server actions. OFF, or a throwing lookup (caught inside brandV3EnabledForOrg),
// returns { ok: false } right after consent → session → flag: no argument use, no guard, no gateway, no DB, no audit.
const B114_ACTIONS = "src/server/b114-tenant-handover-actions.ts";
async function runB114Action(name: string, on: boolean, fail: boolean) {
  const calls: string[] = [];
  const gateway = (label: string, value: unknown) => async () => { calls.push(`gateway:${label}`); calls.push("write"); calls.push("audit"); return value; };
  const actions = compile(read(B114_ACTIONS), {
    "next/cache": { revalidatePath: () => { calls.push("revalidate"); } },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => { calls.push("guard"); return s; } },
    "./brand-v3": { brandV3EnabledForOrg: (orgId: string) => brandV3EnabledForOrg(orgId, {}, async () => { calls.push("flag"); if (fail) throw new Error("flag lookup failed"); return on; }, async () => true) },
    "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "./session": { getSession: async () => { calls.push("session"); return { orgId: ORG, kind: "tenant", userId: "u", sessionId: "s" }; } },
    "./errors": { FlowError: class FlowError extends Error { constructor(public key: string) { super(key); } } },
    "./handover": { replyTenantHandover: gateway("reply", "r"), prepareTenantHandoverUpload: gateway("prepare", { intentId: UNIT }), readTenantHandoverIntent: gateway("intent", { status: "none", current: false }) },
  }) as Record<string, (...args: unknown[]) => Promise<{ ok: boolean }>>;
  const poison = new Proxy({}, { get: () => { calls.push("argument"); return ""; } });
  const args: Record<string, unknown[]> = {
    replyTenantHandoverAction: [UNIT, "move_in", UNIT, UNIT, "confirm", ""],
    prepareTenantHandoverUploadAction: [UNIT, "move_in", UNIT, UNIT, poison],
    tenantHandoverIntentAction: [UNIT, UNIT],
  };
  const result = await actions[name](...args[name]);
  return { calls, result };
}
test("B-114 tenant handover actions: brand_v3 OFF or a failed lookup stops after consent → session → flag (no guard, gateway, write or audit)", async () => {
  for (const name of ["replyTenantHandoverAction", "prepareTenantHandoverUploadAction", "tenantHandoverIntentAction"]) {
    for (const fail of [false, true]) {
      const off = await runB114Action(name, false, fail);
      assert.deepEqual(off.result, { ok: false }, `${name} ${fail ? "lookup failure" : "OFF"}`);
      assert.deepEqual(off.calls, ["consent", "session", "flag"], `${name} ${fail ? "lookup failure" : "OFF"}: ${off.calls.join(",")}`);
    }
    const on = await runB114Action(name, true, false);
    assert.deepEqual(on.calls.slice(0, 4), ["consent", "session", "flag", "guard"], `${name} ON: ${on.calls.join(",")}`);
    assert.ok(on.calls.some(call => call.startsWith("gateway:")), `${name} ON reaches its gateway`);
    assert.equal(on.result.ok, true, `${name} ON`);
  }
  // The actions file is in the B017 inventory and imports the flag helper directly.
  assert.match(read(B114_ACTIONS), /from "\.\/brand-v3"/);
});

// Spec-Change: TEN-56-AC12 (CoS 2026-12-22): the fourth action, choosing the times again after a reopen, passes the same gate.
// B-088 TEN-VISIT (REVIEW-CHECKLIST 13; CEO Q5 ruling 2026-11-21 16:55 PST, PR-008): the server actions behind
// brand_v3 AND the tenant_visit item flag. brand_v3 OFF, the item flag OFF, or an item lookup that throws: the action
// redirects notFound right after consent, session and the flag reads; it reads no form field, calls no gateway or
// createTicket (no write) and writes no audit row.
const visitActionCases = ["actionTenantRepairV3", "actionWithdrawEntry", "actionRespondTime", "actionChooseVisitAgain", "actionChangeAnswer"] as const;
test("B-088 visit actions: brand_v3 OFF, tenant_visit OFF or its lookup throwing redirect notFound before any form read, write or audit", async () => {
  for (const mode of ["brand_v3 OFF", "tenant_visit OFF", "tenant_visit lookup throws"] as const) {
    const calls: string[] = [];
    const actions = compile(read("src/server/b088-visit-actions.ts"), {
      "next/navigation": { redirect: (to: string) => { calls.push(`redirect:${to}`); throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;${to}` }); } },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => { calls.push("guard"); return s; } },
      "./brand-v3": { brandV3EnabledForOrg: (orgId: string) => brandV3EnabledForOrg(orgId, {}, async () => { calls.push("flag"); return mode !== "brand_v3 OFF"; }, async () => true) },
      "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "./domain": { createTicket: async () => { calls.push("WRITE:createTicket"); return ORG; } },
      "./errors": await import("./errors"),
      "./repair-rules": { isUuid },
      "./session": { getSession: async () => { calls.push("session"); return { kind: "tenant", orgId: ORG, userId: ORG }; } },
      "./b088-visit": {
        tenantVisitEnabledForOrg: (orgId: string) => tenantVisitEnabledForOrg(orgId, async () => {
          calls.push("item-flag");
          if (mode === "tenant_visit lookup throws") throw new Error("item flag lookup failed");
          return false;
        }),
        respondTime: async () => { calls.push("WRITE:respond"); return "recorded"; },
        withdrawEntry: async () => { calls.push("WRITE:withdraw"); return "recorded"; },
        chooseVisitAgain: async () => { calls.push("WRITE:chooseAgain"); return "recorded"; },
        changeRecordedAnswer: async () => { calls.push("WRITE:changeAnswer"); return "recorded"; },
      },
      "./b128-repair-category": { repairCategoryInput: () => { calls.push("READ:repairCategory"); return {}; } },
      "./b088-visit-rules": await import("./b088-visit-rules"),
      "./audit": { writeAudit: async () => { calls.push("AUDIT"); } },
    }) as Record<string, (fd: FormData) => Promise<void>>;
    for (const name of visitActionCases) {
      calls.length = 0;
      const form = new Proxy(new FormData(), { get(target, key) {
        if (key === "get" || key === "getAll") return (field: string) => { calls.push(`READ:${field}`); return null; };
        return Reflect.get(target, key);
      } });
      // actionTenantRepairV3 is a useActionState action: (previous state, form)
      const run = name === "actionTenantRepairV3" ? (actions[name] as unknown as (p: null, f: FormData) => Promise<unknown>)(null, form as FormData) : actions[name](form as FormData);
      await assert.rejects(run, /NEXT_REDIRECT/, `${name} ${mode}`);
      const flags = mode === "brand_v3 OFF" ? ["flag"] : ["flag", "item-flag"];
      assert.deepEqual(calls, ["consent", "session", "guard", ...flags, "redirect:/t/repair?error=errors.notFound"], `${name} ${mode}`);
    }
  }
  // every exported action of the module is in the table above
  const exported = [...read("src/server/b088-visit-actions.ts").matchAll(/^export async function (\w+)/gm)].map(m => m[1]).sort();
  assert.deepEqual(exported, [...visitActionCases].sort());
});

// Spec-Change: MGT-176 — both new endpoints have their own two-flag runtime case below (GET, POST and owner page).
const mgt176GatePaths = { api: "src/app/api/mgt176-payee/route.ts", page: "src/app/o/payee/page.tsx" } as const;

test("brand_v3 endpoint registry covers every added route and page importing the flag", () => {
  const prod = "a4bf67306147a14cbd5b6c463521d8cb34cba874";
  const added = new Set(execFileSync("git", ["diff", "--name-only", "--diff-filter=A", prod, "HEAD", "--", "src/app"], { encoding: "utf8" }).trim().split("\n"));
  const covered = new Set([...cases.map(row => row.path), depositPagePath, sentSettlementFileRoute, closedHandoverRoute, signingMailRoute, ownerSigningMailRoute, "src/app/api/notifications/preferences/route.ts", "src/app/api/tenant-intent/route.ts", ...Object.values(mgt176GatePaths)]);
  const flagged = walk("src/app").filter(path => /\/(?:route\.ts|page\.tsx)$/.test(path)).filter(path =>
    ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest).statements.some(s =>
      ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === "@/server/brand-v3"));
  for (const path of flagged) if (added.has(path)) assert.ok(covered.has(path), `Missing flag-OFF case: ${path}`);
  // An added route or page behind an item flag as well (B-059 maint_unit_assign) also needs its item-flag case.
  const itemCovered = new Set([...itemCases.map(row => row.path), closedHandoverRoute, "src/app/api/tenant-intent/route.ts", "src/app/t/lease/page.tsx", ...Object.values(mgt176GatePaths)]);
  const itemFlagged = walk("src/app").filter(path => /\/(?:route\.ts|page\.tsx)$/.test(path)).filter(path =>
    /(?:maintUnitAssignEnabledForOrg|importGridEnabledForOrg|tenantIntentEnabledForOrg|ownerHomeV1EnabledForOrg|billPreviewEnabledForOrg|photoRepairEnabledForOrg)\(/.test(read(path)) || /flagKey:\s*"mgt176_payee_s1"/.test(read(path)));
  for (const path of itemFlagged) if (added.has(path)) assert.ok(itemCovered.has(path), `Missing item-flag OFF case: ${path}`);
  // B-090: every tenant page or layout that started reading the flag after TENANT_BASE is in the tenant table above.
  const tenantCovered = new Set<string>(tenantCases.map(row => row.path));
  const importsFlag = (text: string) => /from "@\/server\/brand-v3"/.test(text);
  const atBase = (path: string) => { try { return execFileSync("git", ["show", `${TENANT_BASE}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };
  for (const path of walk("src/app/t").filter(path => /\/(?:page|layout)\.tsx$/.test(path))) {
    if (importsFlag(read(path)) && !importsFlag(atBase(path))) assert.ok(tenantCovered.has(path), `Missing tenant flag-OFF case: ${path}`);
  }
  for (const { path } of tenantCases) assert.ok(importsFlag(read(path)), `${path} no longer reads the flag: drop its tenant case`);
});

test("existing management pages and layout keep their flag-OFF regression tests", () => {
  // /m/settings, /m/roles, /m/notify, /m/account, /m/team, /m/audit and /m/layout are not OFF 404s.
  for (const [file, labels] of [
    ["b073-owner-view.test.tsx", ["/m/settings", "/m/roles", "/m/notify", "/m/account"]],
    ["b073-team.test.tsx", ["/m/team"]],
    ["b073-audit.test.tsx", ["/m/audit"]],
    ["b073-notify-settings.test.tsx", ["/m/notify page and layout"]],
    // B-057 (daily_ops_panel, default OFF): branch pages, not OFF 404s; OFF renders the base page.
    ["b057-s1.test.tsx", ["/m/properties", "/m/leases"]],
    // B-057 S2: /m/tickets branch page and the drawer server actions (OFF → 404 before any input is read).
    ["b057-s2.test.tsx", ["/m/tickets", "S2 actions"]],
    // B-057 S3: the 補這筆資料 server action (OFF → 404 before the input is read); /m/leases is covered by b057-s1.
    ["b057-s3.test.tsx", ["S3 action"]],
    // B-057 S4: the brand_v3 money month page with daily_ops_pay_confirm OFF is exactly today's page.
    ["b057-s4.test.tsx", ["money month page"]],
  ] as const) {
    const titles = read(`src/server/${file}`).split("\n").filter(line => line.startsWith('test("') && line.includes("flag OFF"));
    for (const label of labels) assert.ok(titles.some(title => title.includes(label)), `Missing flag OFF test for ${label} in ${file}`);
  }
});

test("readCappedJson cancels an oversized stream as soon as it crosses 1 KiB, without Content-Length", async () => {
  const { request, calls } = streamed([new Uint8Array(1024), new Uint8Array(1024)]);
  assert.equal(request.headers.has("content-length"), false);
  assert.deepEqual(await readCappedJson(request), { ok: false, status: 413 });
  assert.deepEqual(calls, { pulls: 2, cancels: 1 });
});

test("readCappedJson rejects declared Content-Length 5000 without a pull", async () => {
  const { request, calls } = streamed([encode("{}")], "5000");
  assert.deepEqual(await readCappedJson(request), { ok: false, status: 413 });
  assert.equal(request.bodyUsed, false);
  assert.equal(calls.pulls, 0);
});

test("readCappedJson accepts exactly 1024 bytes, rejects invalid JSON and decodes split UTF-8", async () => {
  const value = "x".repeat(1022), exact = encode(JSON.stringify(value));
  assert.equal(exact.byteLength, 1024);
  assert.deepEqual(await readCappedJson(streamed([exact]).request), { ok: true, value });
  assert.deepEqual(await readCappedJson(streamed([encode("{")]).request), { ok: false, status: 400 });
  const utf8 = encode('"屋🙂"');
  assert.deepEqual(await readCappedJson(streamed([utf8.slice(0, 2), utf8.slice(2, 6), utf8.slice(6)]).request), { ok: true, value: "屋🙂" });
});

// Lauren 2b: the four org-flag API routes moved to withFlagGate (src/server/flag-gate.ts). Byte-identical proof: each
// scenario runs the pre-migration source (GATE_BASE, origin/main before 2b) and the current source through the same
// harness and compares status, every header, body bytes, the dependency calls in order and the request-stream pulls.
// Flag OFF (brand_v3 OFF, a throwing brand_v3/brand_v2 lookup caught inside brandV3EnabledForOrg, and for
// maint-unit-assign the item flag OFF or throwing) must also be a 404 with no body read, permission, save or log.
const GATE_BASE = "614e952172e641a80d8fd5b952d3f10104f41842";
const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"];
const gateRoutes = [
  { path: "src/app/api/owner-view/route.ts", flagKey: "brand_v3", limit: 1024, input: { field: "showPhone", value: true } },
  { path: "src/app/api/team-security/route.ts", flagKey: "brand_v3", limit: 1024, input: { required: true } },
  { path: "src/app/api/notify-settings/route.ts", flagKey: "brand_v3", limit: 1024, input: { block: "tenant", field: "leaseExpiry", value: true } },
  { path: "src/app/api/maint-unit-assign/route.ts", flagKey: "maint_unit_assign", limit: ASSIGN_BODY_LIMIT, item: true,
    input: { requestId: UNIT, target: UNIT, units: [UNIT] } },
] as const;
type GateRoute = (typeof gateRoutes)[number];
type GateScenario = {
  name: string; expect: number; flagOff?: true; itemOnly?: true;
  consent?: "deny"; session?: "null" | "throw"; origin?: string | null;
  brand?: "off" | "v3-throw" | "v2-throw"; item?: "off" | "throw";
  permission?: "deny" | "throw"; contentType?: string | null;
  body?: (route: GateRoute) => { chunks: Uint8Array[]; contentLength?: string };
  save?: "fail" | "throw";
};
const gateScenarios: GateScenario[] = [
  { name: "brand_v3 OFF", brand: "off", expect: 404, flagOff: true },
  { name: "brand_v3 lookup throws (caught in brandV3EnabledForOrg)", brand: "v3-throw", expect: 404, flagOff: true },
  { name: "brand_v2 lookup throws (caught in brandV3EnabledForOrg)", brand: "v2-throw", expect: 404, flagOff: true },
  { name: "brand_v3 OFF with a non-JSON type and an oversized declared body", brand: "off", contentType: "text/plain",
    body: route => ({ chunks: [encode("{")], contentLength: String(route.limit * 4) }), expect: 404, flagOff: true },
  { name: "item flag OFF (brand_v3 ON)", item: "off", expect: 404, flagOff: true, itemOnly: true },
  { name: "item flag lookup throws (brand_v3 ON)", item: "throw", expect: 404, flagOff: true, itemOnly: true },
  { name: "consent denied", consent: "deny", expect: 409 },
  { name: "session read throws", session: "throw", expect: 500 },
  { name: "no session", session: "null", expect: 401 },
  { name: "cross-origin", origin: "http://evil.example", expect: 403 },
  { name: "no Origin header", origin: null, expect: 403 },
  { name: "cross-origin with brand_v3 OFF", origin: "http://evil.example", brand: "off", expect: 403 },
  { name: "permission denied", permission: "deny", expect: 403 },
  { name: "permission throws", permission: "throw", expect: 500 },
  { name: "text/plain", contentType: "text/plain", expect: 415 },
  { name: "no content type", contentType: null, expect: 415 },
  { name: "declared Content-Length over the cap", body: route => ({ chunks: [encode("{}")], contentLength: String(route.limit + 1) }), expect: 413 },
  { name: "streamed body over the cap", body: route => ({ chunks: [new Uint8Array(route.limit), new Uint8Array(1)] }), expect: 413 },
  { name: "invalid JSON", body: () => ({ chunks: [encode("{")] }), expect: 400 },
  { name: "save refused", save: "fail", expect: 409 },
  { name: "save throws", save: "throw", expect: 500 },
  { name: "success (charset parameter)", contentType: "application/json; charset=utf-8", expect: 200 },
  { name: "success", expect: 200 },
];

async function runGateRoute(source: string, route: GateRoute, sc: GateScenario) {
  const calls: string[] = [];
  const SESSION = { orgId: ORG, kind: "staff", role: "admin" }, AUTH = { orgId: ORG, kind: "staff", role: "admin", authorized: true };
  const denied = new Response("consent", { status: 409, headers: { "X-Consent": "required" } });
  const permission = async (...args: unknown[]) => {
    calls.push(`permission:${args.length}:${args[0] === SESSION}`);
    if (sc.permission === "throw") throw new Error("permission boom");
    return sc.permission === "deny" ? null : AUTH;
  };
  const save = async (...args: unknown[]) => {
    calls.push(`save:${args.length}:${args[0] === AUTH}:${JSON.stringify(args[1])}`);
    if (sc.save === "throw") throw new Error("save boom");
    if (sc.save === "fail") return { ok: false, status: 409 };
    return { ok: true, privacy: { showName: true, showPhone: true }, required: true, block: "tenant", toggles: { leaseExpiry: true },
      status: "saved", units: 1, replayed: false };
  };
  const mocks = {
    "@/server/consent-gate": { requireCurrentConsent: async (...args: unknown[]) => {
      calls.push(`consent:${JSON.stringify(args)}:${args.length}`); return sc.consent === "deny" ? denied : null; } },
    "@/server/session": { readSession: async (...args: unknown[]) => {
      calls.push(`session:${args.length}`);
      if (sc.session === "throw") throw new Error("session boom");
      return sc.session === "null" ? null : SESSION;
    } },
    "@/server/brand-v3": { brandV3EnabledForOrg: (...args: unknown[]) => {
      calls.push(`flag:${args.length}:${String(args[0])}`);
      return brandV3EnabledForOrg(args[0] as string, {}, async () => {
        calls.push("flag:v3");
        if (sc.brand === "v3-throw") throw new Error("brand_v3 lookup failed");
        return sc.brand !== "off";
      }, async () => {
        calls.push("flag:v2");
        if (sc.brand === "v2-throw") throw new Error("brand_v2 lookup failed");
        return true;
      });
    } },
    "@/server/b073-owner-view": { authorizeSettingsEdit: permission, saveOwnerView: save },
    "@/server/b073-team": { saveTeamSecurity: save },
    "@/server/b073-notify-settings": { authorizeNotifySettings: permission, saveNotifySetting: save },
    "@/server/b059-maint-unit-assign": { ASSIGN_BODY_LIMIT, authorizeAssign: permission, saveAssign: save,
      maintUnitAssignEnabledForOrg: (...args: unknown[]) => {
        calls.push(`item-flag:${args.length}:${String(args[0])}`);
        return maintUnitAssignEnabledForOrg(args[0] as string, async () => {
          calls.push("item-flag:lookup");
          if (sc.item === "throw") throw new Error("item flag lookup failed");
          return sc.item !== "off";
        });
      } },
    "@/server/read-capped-json": { readCappedJson: (request: Request, ...rest: unknown[]) => {
      calls.push(`body:${rest.length}:${String(rest[0])}`);
      return readCappedJson(request, ...(rest as [number?]));
    } },
    "@/server/errors": { logServerError: (...args: unknown[]) => {
      calls.push(`log:${args.length}:${String(args[0])}:${(args[1] as Error)?.message}`); } },
  };
  const exports = compile(source, mocks);
  const stream = { pulls: 0, cancels: 0 };
  const { chunks, contentLength } = sc.body?.(route) ?? { chunks: [encode(JSON.stringify(route.input))] };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[stream.pulls++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() { stream.cancels += 1; },
  }, { highWaterMark: 0 }); // Don't prefetch independently of the handler.
  const headers: Record<string, string> = {};
  if (sc.origin !== null) headers.Origin = sc.origin ?? URL;
  if (sc.contentType !== null) headers["Content-Type"] = sc.contentType ?? "application/json";
  if (contentLength !== undefined) headers["Content-Length"] = contentLength;
  const request = new Request(`${URL}${route.path.slice("src/app".length, -"/route.ts".length)}`,
    { method: "POST", body, duplex: "half", headers } as RequestInit & { duplex: "half" });
  const response = await (exports.POST as (request: Request, ctx: unknown) => Promise<Response>)(request, { params: Promise.resolve({}) });
  const bytes = [...new Uint8Array(await response.arrayBuffer())];
  return {
    response: { status: response.status, statusText: response.statusText, headers: [...response.headers], bytes },
    calls, stream, bodyUsed: request.bodyUsed, exports,
  };
}

test("Lauren 2b withFlagGate routes: flag OFF and every flag-ON path answer byte-for-byte as before the migration", async () => {
  for (const route of gateRoutes) {
    const base = execFileSync("git", ["show", `${GATE_BASE}:${route.path}`], { encoding: "utf8" });
    const head = read(route.path);
    for (const sc of gateScenarios) {
      if (sc.itemOnly && !("item" in route)) continue;
      const label = `${route.path} ${sc.name}`;
      const before = await runGateRoute(base, route, sc), after = await runGateRoute(head, route, sc);
      assert.deepEqual(after.response, before.response, `${label}: status, headers and body bytes`);
      assert.deepEqual(after.calls, before.calls, `${label}: the same dependency calls in the same order`);
      assert.deepEqual([after.stream, after.bodyUsed], [before.stream, before.bodyUsed], `${label}: the same body reads`);
      assert.equal(after.response.status, sc.expect, label);
      const gateHeaders = [["cache-control", "private, no-store"], ...(sc.expect === 200 ? [["content-type", "application/json"]] : []), ["vary", "Cookie"]];
      assert.deepEqual(after.response.headers, sc.consent ? [["content-type", "text/plain;charset=UTF-8"], ["x-consent", "required"]] : gateHeaders, label);
      if (sc.flagOff) {
        assert.deepEqual(after.response.bytes, [], label);
        assert.equal(after.bodyUsed, false, label);
        assert.deepEqual(after.stream, { pulls: 0, cancels: 0 }, label);
        assert.ok(!after.calls.some(call => /^(permission|body|save|log):/.test(call)), `${label}: ${after.calls.join(",")}`);
      }
    }
  }
});

test("Lauren 2b withFlagGate routes: every exported method carries FLAG_GATE, the module loads, and the gate is a direct call", async () => {
  const loaded: Record<string, Record<string, unknown>> = {
    "src/app/api/owner-view/route.ts": await import("../app/api/owner-view/route"),
    "src/app/api/team-security/route.ts": await import("../app/api/team-security/route"),
    "src/app/api/notify-settings/route.ts": await import("../app/api/notify-settings/route"),
    "src/app/api/maint-unit-assign/route.ts": await import("../app/api/maint-unit-assign/route"),
  };
  // The real module (real wrapper, real dependencies) and the harness-compiled source both carry the metadata.
  const unwrapped: string[] = [];
  for (const route of gateRoutes) {
    const compiled = (await runGateRoute(read(route.path), route, { name: "load", expect: 200 })).exports;
    for (const [where, mod] of [["import", loaded[route.path]], ["compiled", compiled]] as const) {
      const label = `${route.path} (${where})`;
      assert.equal(mod.dynamic, "force-dynamic", label);
      const handlers = Object.keys(mod).filter(key => typeof mod[key] === "function");
      assert.ok(handlers.length > 0, label);
      for (const key of handlers) {
        assert.ok(HTTP_METHODS.includes(key), `${label}: unexpected runtime export ${key}`);
        const marker = (mod[key] as Record<symbol, unknown>)[FLAG_GATE];
        if (typeof marker !== "string") unwrapped.push(`${label}#${key}`);
        else assert.equal(marker, route.flagKey, `${label}#${key}`);
      }
    }
  }
  assert.deepEqual(unwrapped, [], "every exported method is wrapped in withFlagGate (typeof handler[FLAG_GATE] === \"string\")");
  for (const route of gateRoutes) {
    // Source shape (HANDOFF-MAC lessons r1/r2/r3/B1/B2): only `export const <METHOD> = withFlagGate(spec, handler)`.
    const file = ts.createSourceFile(route.path, read(route.path), ts.ScriptTarget.Latest, true);
    for (const statement of file.statements) {
      assert.ok(!ts.isExportDeclaration(statement), `${route.path}: no export { } / export … from`);
      assert.ok(!ts.isExportAssignment(statement), `${route.path}: no export default`);
      assert.ok(!(ts.isExpressionStatement(statement) && ts.isAwaitExpression(statement.expression)), `${route.path}: no top-level await`);
      const exported = (ts.isFunctionDeclaration(statement) || ts.isVariableStatement(statement))
        && statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!exported) continue;
      assert.ok(!ts.isFunctionDeclaration(statement) || !HTTP_METHODS.includes(statement.name?.text ?? ""), `${route.path}: hand-written method`);
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const name = declaration.name.getText(file);
        if (!HTTP_METHODS.includes(name)) continue;
        const init = declaration.initializer;
        assert.ok(init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "withFlagGate",
          `${route.path}#${name}: a direct withFlagGate(...) call`);
        assert.equal(init.arguments.length, 2, `${route.path}#${name}: no deps argument in production`);
        const spec = init.arguments[0];
        assert.ok(ts.isObjectLiteralExpression(spec), `${route.path}#${name}: inline spec`);
        const prop = (key: string) => spec.properties.find(p => p.name?.getText(file) === key);
        const sameOrigin = prop("sameOrigin"), flagKey = prop("flagKey");
        assert.ok(sameOrigin && ts.isPropertyAssignment(sameOrigin) && sameOrigin.initializer.kind === ts.SyntaxKind.TrueKeyword, `${route.path}#${name}: sameOrigin: true`);
        assert.ok(flagKey && ts.isPropertyAssignment(flagKey) && ts.isStringLiteral(flagKey.initializer) && flagKey.initializer.text === route.flagKey, `${route.path}#${name}: flagKey`);
      }
    }
    assert.match(read("ops/flags.yaml"), new RegExp(`^  ${route.flagKey}:$`, "m"), `${route.flagKey} is a registry key`);
  }
});

test("Lauren 2b predicates never reject: brandV3EnabledForOrg and maintUnitAssignEnabledForOrg fail closed to false", async () => {
  const boom = () => { throw new Error("sync boom"); };
  const reject = async () => { throw new Error("async boom"); };
  const hostileEnv = new Proxy({}, { get: boom }) as Record<string, string | undefined>;
  for (const orgId of [ORG, "", null, undefined, "not-a-uuid"]) {
    for (const [v3, v2, env] of [[boom, async () => true, {}], [reject, async () => true, {}], [async () => true, boom, {}],
      [async () => true, reject, {}], [async () => "true", async () => true, {}]] as const) {
      // Rejection would surface here as a thrown await; the gate's flag catch would turn it into a 404 instead of a 500.
      assert.equal(await brandV3EnabledForOrg(orgId, env, v3 as never, v2 as never), false, String(orgId));
    }
    // With the real brand_v2 predicate (the v2 default): a throwing env read (outside brandV2EnabledForOrg's own try) or a
    // rejecting brand_v2 lookup is still OFF, because brandV3EnabledForOrg calls v2 inside its try.
    for (const env of [hostileEnv, {}]) {
      assert.equal(await brandV3EnabledForOrg(orgId, env, async () => true, (id, e) => brandV2EnabledForOrg(id, e, reject)), false, String(orgId));
    }
    for (const lookup of [boom, reject, async () => "true" as never, async () => 1 as never]) {
      assert.equal(await maintUnitAssignEnabledForOrg(orgId, lookup as never), false, String(orgId));
    }
  }
  assert.equal(await brandV3EnabledForOrg(ORG, {}, async () => true, async () => true), true);
  assert.equal(await maintUnitAssignEnabledForOrg(ORG, async () => true), true);
});

// Lauren 2d (CEO option a; hub 20-build/lauren-1-6/page-gate-proposal.md): the 10 gate pages moved to withPageFlagGate
// (src/server/page-flag-gate.ts). Proof as in 2b: each scenario runs the pre-migration page source (PAGE_GATE_BASE,
// origin/main before 2d) and the current source through the same harness, and compares every dependency call in order
// (consent, session, each flag lookup, every params/searchParams read, every data read or helper call, notFound) and the
// outcome: the returned element tree (components and data are recording stubs) or the error. Flag OFF must be
// notFound() with no params/searchParams read and no data read. /t/settlement is not a gate page here (it reads the
// lease and may redirect before its flag check), so it stays hand-written.
const PAGE_GATE_BASE = "7150b2f684b91aed1ea5f85423a2d6bfd4bdfc56";
type GatePage = { path: string; flagKey: string; kind: "staff" | "owner"; item?: true; kindGate?: true; params: Record<string, string> };
const gatePages: GatePage[] = [
  { path: "src/app/m/assign/page.tsx", flagKey: "maint_unit_assign", kind: "staff", item: true, params: {} },
  { path: "src/app/m/assign/[id]/page.tsx", flagKey: "maint_unit_assign", kind: "staff", item: true, params: { id: UNIT } },
  { path: "src/app/m/leases/[id]/settlement/page.tsx", flagKey: "brand_v3", kind: "staff", params: { id: UNIT } },
  { path: "src/app/m/more/page.tsx", flagKey: "brand_v3", kind: "staff", kindGate: true, params: {} },
  { path: "src/app/m/properties/[id]/shared-meter/page.tsx", flagKey: "brand_v3", kind: "staff", params: { id: UNIT } },
  { path: "src/app/m/tenants/[id]/phone-history/page.tsx", flagKey: "brand_v3", kind: "staff", params: { id: UNIT } },
  { path: "src/app/o/decided/page.tsx", flagKey: "brand_v3", kind: "owner", params: {} },
  { path: "src/app/o/leases/[id]/settlement/page.tsx", flagKey: "brand_v3", kind: "owner", kindGate: true, params: { id: UNIT } },
  { path: "src/app/o/rules/page.tsx", flagKey: "brand_v3", kind: "owner", params: {} },
  { path: "src/app/o/units/[unitId]/page.tsx", flagKey: "brand_v3", kind: "owner", params: { unitId: UNIT } },
];
type PageScenario = {
  name: string; flagOff?: true; itemOnly?: true; consent?: "redirect"; session?: "redirect" | "throw";
  brand?: "off" | "v3-throw" | "v2-throw"; item?: "off" | "throw"; otherKind?: true; badId?: true;
  reads?: unknown; search?: Record<string, string>; role?: string;
};
const pageScenarios: PageScenario[] = [
  { name: "brand_v3 OFF", brand: "off", flagOff: true },
  { name: "brand_v3 lookup throws (caught in brandV3EnabledForOrg)", brand: "v3-throw", flagOff: true },
  { name: "brand_v2 lookup throws (caught in brandV3EnabledForOrg)", brand: "v2-throw", flagOff: true },
  { name: "brand_v3 OFF with query params", brand: "off", search: { after: "2026-11-01", trail: "a", room: "r1" }, flagOff: true },
  { name: "item flag OFF (brand_v3 ON)", item: "off", flagOff: true, itemOnly: true },
  { name: "item flag lookup throws (brand_v3 ON)", item: "throw", flagOff: true, itemOnly: true },
  { name: "the other session kind, brand_v3 OFF", otherKind: true, brand: "off", flagOff: true },
  { name: "the other session kind, brand_v3 ON", otherKind: true },
  { name: "consent redirects", consent: "redirect" },
  { name: "no session (getSession redirects to /login)", session: "redirect" },
  { name: "session read throws", session: "throw" },
  { name: "ON, readers return stubs", },
  { name: "ON, a manager role", role: "manager" },
  { name: "ON, a bad id", badId: true },
  { name: "ON, query params", search: { after: "2026-11-01", trail: "a", room: "r1" } },
  { name: "ON, reader says off", reads: { state: "off" } },
  { name: "ON, reader says forbidden", reads: { state: "forbidden" } },
  { name: "ON, reader fails", reads: { state: "error" } },
  { name: "ON, ready and vacant", reads: { state: "ready", unit: { vacant: true } } },
  { name: "ON, ready", reads: { state: "ready", unit: { vacant: false, id: UNIT }, rows: [] } },
];

// Data readers, helpers and components are recording stubs: a call records its name and argument count and returns
// the scenario's `reads` value (or another stub); a stub is never thenable, so awaiting one resolves to it.
const pageStubNames = new WeakMap<object, string>();
function pageStub(name: string, calls: string[], sc: PageScenario): unknown {
  const stub: unknown = new Proxy(function stub() { /* recording stub */ }, {
    get(_target, key) {
      if (key === Symbol.toPrimitive) return () => `«${name}»`;
      if (typeof key === "symbol" || key === "then") return undefined;
      return pageStub(`${name}.${key}`, calls, sc);
    },
    apply(_target, _this, args: unknown[]) {
      // Codex 2d r1 SHOULD: record the normalized arguments, not just their count, so a changed id or session is caught.
      calls.push(`call:${name}(${JSON.stringify(args.map(arg => pageOutcome(arg)))})`);
      return sc.reads !== undefined ? sc.reads : pageStub(`${name}()`, calls, sc);
    },
  });
  pageStubNames.set(stub as object, name);
  return stub;
}
function pageOutcome(value: unknown, seen = new Set<unknown>()): unknown {
  if (value === null || typeof value !== "object" && typeof value !== "function") return value;
  if (pageStubNames.has(value as object)) return `stub:${pageStubNames.get(value as object)}`;
  if (typeof value === "function") return `fn:${(value as { name: string }).name}`;
  if (seen.has(value)) return "seen";
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => pageOutcome(item, seen));
  if (React.isValidElement(value)) {
    const element = value as React.ReactElement<Record<string, unknown>>;
    return { type: pageOutcome(element.type, seen), key: element.key, props: pageOutcome(element.props, seen) };
  }
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, pageOutcome((value as Record<string, unknown>)[key], seen)]));
}

async function runGatePage(source: string, page: GatePage, sc: PageScenario) {
  const calls: string[] = [];
  const kind = sc.otherKind ? (page.kind === "staff" ? "owner" : "staff") : page.kind;
  const SESSION = { orgId: ORG, kind, role: sc.role ?? "admin", locale: "zh-TW", calendar: "gregorian", customRole: null };
  const known: Record<string, Record<string, unknown>> = {
    "@/server/consent-gate": { requireCurrentConsent: async (...args: unknown[]) => {
      calls.push(`consent:${JSON.stringify(args)}:${args.length}`);
      if (sc.consent === "redirect") throw new Error("NEXT_REDIRECT /consent");
      return null;
    } },
    "@/server/session": { getSession: async (...args: unknown[]) => {
      calls.push(`session:${args.length}`);
      if (sc.session === "redirect") throw new Error("NEXT_REDIRECT /login");
      if (sc.session === "throw") throw new Error("session boom");
      return SESSION;
    } },
    "@/server/brand-v3": { brandV3EnabledForOrg: (...args: unknown[]) => {
      calls.push(`flag:${args.length}:${String(args[0])}`);
      return brandV3EnabledForOrg(args[0] as string, {}, async () => {
        calls.push("flag:v3");
        if (sc.brand === "v3-throw") throw new Error("brand_v3 lookup failed");
        return sc.brand !== "off";
      }, async () => {
        calls.push("flag:v2");
        if (sc.brand === "v2-throw") throw new Error("brand_v2 lookup failed");
        return true;
      });
    } },
    // Brand 4.0 draws a page of its own when it is on (brand-v4*.test.tsx, shell-v3.test.tsx). OFF, which this test runs, everything stays as it was.
    "@/server/brand-v4": { pageBrandV4: async () => false },
    "@/server/bank-menu-v4": { bankMenuOffV4: async () => false }, "@/server/lease-menu": { leaseListClosed: async () => false }, "@/server/owner-group-setup": { ownerGroupMenu: async () => false },
    "@/server/b059-maint-unit-assign": { maintUnitAssignEnabledForOrg: (...args: unknown[]) => {
      calls.push(`item-flag:${args.length}:${String(args[0])}`);
      return maintUnitAssignEnabledForOrg(args[0] as string, async () => {
        calls.push("item-flag:lookup");
        if (sc.item === "throw") throw new Error("item flag lookup failed");
        return sc.item !== "off";
      });
    } },
    "@/server/repair-rules": { isUuid: (...args: unknown[]) => { calls.push(`isUuid:${String(args[0])}`); return isUuid(args[0] as string); } },
    "next/navigation": {
      notFound: (...args: unknown[]) => { calls.push(`notFound:${args.length}`); throw new Error("NEXT_NOT_FOUND"); },
      redirect: (...args: unknown[]) => { calls.push(`redirect:${JSON.stringify(args)}`); throw new Error("NEXT_REDIRECT"); },
    },
  };
  const resolve = (name: string): unknown => {
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    const members = known[name] ?? {};
    return new Proxy(members, { get(target, key) {
      if (typeof key === "symbol" || key === "then" || key === "__esModule") return undefined;
      return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : pageStub(`${name}.${key}`, calls, sc);
    } });
  };
  const exports = compile(source, resolve);
  calls.length = 0; // module-load reads are not part of a request
  const params = sc.badId ? Object.fromEntries(Object.keys(page.params).map(key => [key, "not-a-uuid"])) : page.params;
  let outcome: unknown;
  try {
    outcome = { result: pageOutcome(await (exports.default as (props: unknown) => Promise<unknown>)({
      params: trackPageInput("params", params, calls), searchParams: trackPageInput("searchParams", sc.search ?? {}, calls) })) };
  } catch (error) {
    outcome = { error: (error as Error).message };
  }
  return { calls, outcome, exports };
}

test("Lauren 2d withPageFlagGate pages: flag OFF and every other path behave exactly as before the migration", async () => {
  for (const page of gatePages) {
    const base = execFileSync("git", ["show", `${PAGE_GATE_BASE}:${page.path}`], { encoding: "utf8" });
    // Spec-Change: OWN-37-AC3, hub 07-brand/brand-3.0-1113/stories.md. The new slot has separate paper admission tests.
    const head = page.path === "src/app/o/units/[unitId]/page.tsx" ? withoutPaperOwnerUi(read(page.path)) : read(page.path);
    assert.notEqual(head, base, `${page.path} is migrated`);
    for (const sc of pageScenarios) {
      if (sc.itemOnly && !page.item) continue;
      const label = `${page.path} ${sc.name}`;
      const before = await runGatePage(base, page, sc), after = await runGatePage(head, page, sc);
      assert.deepEqual(after.calls, before.calls, `${label}: the same dependency calls in the same order`);
      // Spec-Change: hub 07-brand/brand-3.0-1113/stories.md OWN-37-AC3 / R15-OWN-FILES.
      // The approved ON-only lease/files child is new since the wrapper migration. Prove its exact props,
      // then retain the original comparison for every pre-existing node. OFF/error outcomes are untouched.
      let comparable = after.outcome;
      if (page.path === "src/app/o/units/[unitId]/page.tsx") {
        const result = (after.outcome as { result?: { props?: { children?: unknown[] } } }).result;
        const children = result?.props?.children;
        if (Array.isArray(children)) {
          const entry = children.at(-1) as { type?: string; props?: Record<string, unknown> } | undefined;
          if (entry?.type === "stub:@/components/esign-signer-v3-route.OwnerLeaseFilesEntry3") {
            assert.equal(sc.flagOff, undefined, `${label}: no files entry when OFF`);
            assert.equal(entry.props?.unitId, sc.badId ? "bad" : UNIT);
            const original = children.slice(0, -1);
            comparable = { result: original.length === 1 ? original[0] : { ...result, props: { ...result?.props, children: original } } };
          }
        }
      }
      assert.deepEqual(comparable, before.outcome, `${label}: the same pre-existing element tree or error`);
      assert.match(after.calls[0] ?? "", /^consent:\[null,"page"\]:2$/, label);
      if (sc.flagOff || (sc.otherKind && page.kindGate)) {
        assert.deepEqual(after.outcome, { error: "NEXT_NOT_FOUND" }, label);
        assert.equal(after.calls.at(-1), "notFound:0", label);
        assert.ok(!after.calls.some(call => /^(params|searchParams|call:|isUuid:)/.test(call)), `${label}: ${after.calls.join(",")}`);
      }
      if (sc.otherKind && page.kindGate) assert.ok(!after.calls.some(call => call.startsWith("flag")), `${label}: no lookup for the wrong kind`);
    }
  }
});

test("Lauren 2d withPageFlagGate pages: the default export carries FLAG_GATE, the module loads, and the gate is a direct inline call", async () => {
  const loaded: Record<string, Record<string, unknown>> = {
    "src/app/m/assign/page.tsx": await import("../app/m/assign/page"),
    "src/app/m/assign/[id]/page.tsx": await import("../app/m/assign/[id]/page"),
    "src/app/m/leases/[id]/settlement/page.tsx": await import("../app/m/leases/[id]/settlement/page"),
    "src/app/m/more/page.tsx": await import("../app/m/more/page"),
    "src/app/m/properties/[id]/shared-meter/page.tsx": await import("../app/m/properties/[id]/shared-meter/page"),
    "src/app/m/tenants/[id]/phone-history/page.tsx": await import("../app/m/tenants/[id]/phone-history/page"),
    "src/app/o/decided/page.tsx": await import("../app/o/decided/page"),
    "src/app/o/leases/[id]/settlement/page.tsx": await import("../app/o/leases/[id]/settlement/page"),
    "src/app/o/rules/page.tsx": await import("../app/o/rules/page"),
    "src/app/o/units/[unitId]/page.tsx": await import("../app/o/units/[unitId]/page"),
  };
  assert.deepEqual(Object.keys(loaded).sort(), gatePages.map(page => page.path).sort());
  for (const page of gatePages) {
    const compiled = (await runGatePage(read(page.path), page, { name: "load", brand: "off" })).exports;
    for (const [where, mod] of [["import", loaded[page.path]], ["compiled", compiled]] as const) {
      const label = `${page.path} (${where})`;
      assert.equal(mod.dynamic, "force-dynamic", label);
      assert.equal(typeof mod.default, "function", label);
      assert.equal((mod.default as Record<symbol, unknown>)[FLAG_GATE], page.flagKey, `${label}: typeof default[FLAG_GATE] === "string"`);
    }
    // Source shape: only `export default withPageFlagGate({ flagKey: "<key>", flag: <inline> }, <inline page>)`.
    const file = ts.createSourceFile(page.path, read(page.path), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const defaults = file.statements.filter(statement => ts.isExportAssignment(statement)
      || ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)));
    assert.equal(defaults.length, 1, `${page.path}: one default export`);
    const [statement] = defaults;
    assert.ok(ts.isExportAssignment(statement) && !statement.isExportEquals, `${page.path}: export default <expression>`);
    const call = statement.expression;
    assert.ok(ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === "withPageFlagGate",
      `${page.path}: a direct withPageFlagGate(...) call`);
    assert.equal(call.arguments.length, 2, `${page.path}: no deps argument in production`);
    const [spec, body] = call.arguments;
    assert.ok(ts.isObjectLiteralExpression(spec), `${page.path}: inline spec`);
    assert.deepEqual(spec.properties.map(p => ts.isPropertyAssignment(p) ? p.name.getText(file) : `<${ts.SyntaxKind[p.kind]}>`), ["flagKey", "flag"], page.path);
    const [flagKey, flag] = spec.properties as unknown as [ts.PropertyAssignment, ts.PropertyAssignment];
    assert.ok(ts.isStringLiteral(flagKey.initializer) && flagKey.initializer.text === page.flagKey, `${page.path}: flagKey`);
    assert.ok(ts.isArrowFunction(flag.initializer), `${page.path}: inline flag predicate`);
    assert.ok(ts.isArrowFunction(body), `${page.path}: inline page`);
    assert.ok(file.statements.some(s => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === "@/server/page-flag-gate"
      && s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)
      && s.importClause.namedBindings.elements.some(e => e.name.text === "withPageFlagGate" && !e.propertyName)), `${page.path}: imported unaliased`);
    assert.ok(!/requireCurrentConsent|getSession/.test(read(page.path)), `${page.path}: the wrapper alone runs consent and session`);
    assert.match(read("ops/flags.yaml"), new RegExp(`^  ${page.flagKey}:$`, "m"), `${page.flagKey} is a registry key`);
  }
});

// B-124 S2a (MGT-157-AC8; AGENTS §7; Codex code r1 #4): the 「不再收這筆」 server action. With lease_end_invoices OFF, or
// a failed lookup (through the real fail-closed predicate), it is a 404 after consent and session only: no input read,
// no gateway call, no write and no audit row.
test("B-124 stopLeaseEndBillAction and stopReceiptAction: flag OFF and a failed lookup are 404 before the input is read; ON reaches the gate once", async () => {
  const lease = await import("./b124-lease-end").catch(() => null);
  assert.ok(lease, "B-124 S2: the lease-end gate is missing");
  const { leaseEndEnabledForOrg } = lease;
  const session = { kind: "staff", role: "admin", orgId: ORG, liveOrgId: ORG, userId: UNIT, sessionId: UNIT, environment: "live" };
  for (const [label, item, v3] of [
    ["item OFF", async () => false, async () => true], ["brand_v3 OFF", async () => true, async () => false],
    ["item lookup fails", async () => { throw new Error("lookup failed"); }, async () => true],
    ["brand_v3 lookup fails", async () => true, async () => { throw new Error("lookup failed"); }],
    ["ON", async () => true, async () => true],
  ] as const) for (const name of ["stopLeaseEndBillAction", "stopReceiptAction"] as const) {
    const calls: string[] = [];
    const action = compile(read("src/server/b124-actions.ts"), {
      "next/navigation": { notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); } },
      "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "./session": { getSession: async () => { calls.push("session"); return session; } },
      "./b124-lease-end": {
        leaseEndEnabledForOrg: (org: string) => { calls.push("flag"); return leaseEndEnabledForOrg(org, { item, v3 }); },
        stopLeaseEndBill: async () => { calls.push("gate"); return { ok: true, status: "stopped", replayed: false }; },
        stopReceipt: async () => { calls.push("gate"); return { ok: true, status: "stopped", replayed: false }; },
      },
    })[name] as (input: unknown) => Promise<unknown>;
    const input = new Proxy({}, { get() { calls.push("input"); throw new Error("input read"); }, ownKeys() { calls.push("input"); return []; } });
    if (label === "ON") {
      assert.deepEqual(await action(input), { ok: true, status: "stopped", replayed: false });
      assert.deepEqual(calls, ["consent", "session", "flag", "gate"], `${name} ${label}`);
    } else {
      await assert.rejects(action(input), /^Error: NEXT_NOT_FOUND$/, `${name} ${label}`);
      assert.deepEqual(calls, ["consent", "session", "flag", "notFound"], `${name} ${label}: no input, gateway or write before the 404`);
    }
  }
});

// MGT-169 (AGENTS §7): 「確認不通過」 (rejectReportAction, behind daily_ops_pay_confirm on brand_v3) and 「產生 {月} 月帳單」／
// 「再試一次」 (generateBillsAction, behind brand_v3 + billing_previews + monthly_rent_posting). OFF, or a failed lookup
// through the real fail-closed predicates, is a 404 after consent and session only: no input or form read, no writer
// call, no write and no audit row. ON reaches the guarded command once.
test("MGT-169 rejectReportAction and generateBillsAction: flag OFF and a failed lookup are 404 before the input is read; ON reaches the command once", async () => {
  const { dailyOpsPayConfirmEnabledForOrg } = await import("./b057-daily-ops-flags");
  const bills = await import("./b169-bills");
  const session = { kind: "staff", role: "admin", orgId: ORG, liveOrgId: ORG, userId: UNIT, sessionId: UNIT, environment: "live" };
  const fail = async () => { throw new Error("lookup failed"); };
  type Case = readonly [string, () => Promise<boolean>, (o: string, k: string) => Promise<boolean>];
  const cases: Case[] = [
    ["item OFF", async () => true, async () => false], ["brand_v3 OFF", async () => false, async () => true],
    ["item lookup fails", async () => true, fail], ["brand_v3 lookup fails", fail, async () => true],
    ["posting OFF (previews ON)", async () => true, async (_o, k) => k === "billing_previews"],
    ["ON", async () => true, async () => true],
  ];
  for (const [label, v3, item] of cases) for (const name of ["rejectReportAction", "samePaymentAction", "generateBillsAction"] as const) {
    if (name !== "generateBillsAction" && label.startsWith("posting")) continue;
    const calls: string[] = [];
    const brandOn = async () => { try { return (await v3()) === true; } catch { return false; } };
    const action = compile(read("src/server/b169-actions.ts"), {
      "next/navigation": { notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); },
        redirect: (to: string) => { calls.push(`redirect:${to}`); throw new Error("NEXT_REDIRECT"); } },
      "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "./session": { getSession: async () => { calls.push("session"); return session; } },
      "./b057-daily-ops-flags": { dailyOpsPayConfirmEnabledForOrg: (org: string) => { calls.push("flag"); return dailyOpsPayConfirmEnabledForOrg(org, { v3, item: async () => item(org, "daily_ops_pay_confirm") }); } },
      "./brand-v3": { brandV3EnabledForOrg: () => { calls.push("flag"); return brandOn(); } },
      "./b169-bills": {
        billWarningsAvailable: async () => true,
        billPostingEnabledForOrg: (org: string) => { calls.push("item-flag"); return bills.billPostingEnabledForOrg(org, item); },
        generateBills: async () => { calls.push("command"); return { month: "2026-12", outcomes: [] }; },
        readBillPreview: async () => { calls.push("readback"); return { state: "ready", month: "2026-12", rows: [] }; },
        billsView: bills.billsView,
      },
      "./b169-paths": await import("./b169-paths"),
      "./errors": { FlowError },
      "./b169-reject": { rejectReport: async () => { calls.push("command"); return { ok: true }; } },
      "./same-payment": { recordSamePayment: async () => { calls.push("command"); return { ok: true }; } },
    })[name] as (input: unknown) => Promise<unknown>;
    const input = new Proxy({}, { get() { calls.push("input"); throw new Error("input read"); }, ownKeys() { calls.push("input"); return []; } });
    const off = label !== "ON";
    const gate = name !== "generateBillsAction" ? ["flag"] : label.startsWith("brand") ? ["flag"] : ["flag", "item-flag"];
    if (!off) {
      if (name !== "generateBillsAction") assert.deepEqual(await action(input), { ok: true });
      else {
        const form = new FormData(); form.set("month", "2026-12"); form.append("lease", `${UNIT}:${"a".repeat(64)}`);
        // Spec-Change: Design hub #332 — only a row that failed in this visit is a failed row
        assert.deepEqual(await action(form), bills.billsView({ state: "ready", month: "2026-12", rows: [] }, true));
        assert.equal(calls.at(-1), "readback");
      }
      assert.deepEqual(calls.slice(0, 2 + gate.length + 1), ["consent", "session", ...gate, "command"], `${name} ${label}`);
    } else {
      await assert.rejects(action(input), /^Error: NEXT_NOT_FOUND$/, `${name} ${label}`);
      assert.deepEqual(calls, ["consent", "session", ...gate, "notFound"], `${name} ${label}: no input, command or write before the 404`);
    }
  }
});

// MGT-169 R1-BILL composed route (manager layout + page): the /m layout reads cookies, the chrome and the trial banner,
// so the new route decides its gate in the layout by static route identity first. brand_v3 OFF, billing_previews OFF
// or either lookup failing is notFound() after session and consent only; a viewer without stmt.generate is refused
// there too. Neither reads permissions-by-path, cookies, chrome, trial or any business data; the page repeats the gate.
test("MGT-169 帳單預覽 layout + page: OFF, a failed lookup, or a refused role stop in the layout before cookies, chrome or trial reads", async () => {
  const bills = await import("./b169-bills");
  const perms = await import("./perms");
  const fail = async () => { throw new Error("lookup failed"); };
  type Sc = { name: string; v3: () => Promise<boolean>; item: () => Promise<boolean>; role: string; expect: "notFound" | "noperm" | "shell" };
  const scenarios: Sc[] = [
    { name: "brand_v3 OFF", v3: async () => false, item: async () => true, role: "admin", expect: "notFound" },
    { name: "billing_previews OFF", v3: async () => true, item: async () => false, role: "admin", expect: "notFound" },
    { name: "brand_v3 lookup fails", v3: fail, item: async () => true, role: "accountant", expect: "notFound" },
    { name: "billing_previews lookup fails", v3: async () => true, item: fail, role: "accountant", expect: "notFound" },
    { name: "ON, manager refused", v3: async () => true, item: async () => true, role: "manager", expect: "noperm" },
    { name: "OFF, manager", v3: async () => false, item: async () => true, role: "manager", expect: "notFound" },
    { name: "ON, accountant", v3: async () => true, item: async () => true, role: "accountant", expect: "shell" },
  ];
  for (const sc of scenarios) for (const path of ["/m/payments/bills", "/m/payments/bills/"]) {
    const calls: string[] = [];
    const session = { orgId: ORG, liveOrgId: ORG, kind: "staff", role: sc.role, locale: "zh-TW", name: "Synthetic", environment: "live", customRole: null };
    const stub = () => null;
    const Layout = compile(read("src/app/m/layout.tsx"), {
      "@/i18n/lanes/brand-v3": { shellTodayTitle: () => "" }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => { calls.push("brand"); return true; } },
      "@/server/nav-v3": { areasFor: () => [], tabsFor: () => [] }, "@/components/v3/shell/manager-shell": { ManagerShellV3: stub }, "@/server/b074-quick-action-access": { loadQuickActions: async () => [] }, "@/server/staff-bell-v4": { staffBellV4: async () => false }, "@/server/bank-menu-v4": { bankMenuOffV4: async () => false }, "@/server/lease-menu": { leaseListClosed: async () => false }, "@/server/owner-group-setup": { ownerGroupMenu: async () => false },
      "@/server/b059-maint-unit-assign": { maintUnitAssignEnabledForOrg: async () => false },
      "next/headers": { headers: async () => ({ get: () => path }), cookies: async () => { calls.push("cookies"); return { get: () => undefined }; } },
      "next/navigation": { notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); }, redirect: (to: string) => { calls.push(`redirect:${to}`); throw new Error("NEXT_REDIRECT"); } },
      "@/build-info": { BUILD_SHA: "x" }, "@/components/chrome": { Sidebar: stub, TaskPanel: stub },
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "@/server/demo": { demoModeEnabled: () => false },
      "@/server/perms": { ...perms, noPermHref: (...args: Parameters<typeof perms.noPermHref>) => { calls.push("permission"); return perms.noPermHref(...args); } },
      "@/server/queries": { loadManagerChrome: async () => { calls.push("chrome"); return { flags: {}, firm: { name: "x" }, badge: {} }; } },
      "@/server/company-switches": { loadShellV3: async () => { calls.push("chrome"); return { flags: {}, firm: { name: "x" }, badge: {} }; } },
      "@/server/session": { getSession: async () => { calls.push("session"); return session; } },
      "@/server/b056-trial": { trialBannerFor: async () => { calls.push("trial"); return null; } }, "@/components/b056-trial-banner": { TrialBanner: stub },
      "@/server/b169-bills": { billsRouteEnabledForOrg: (org: string) => { calls.push("flag"); return bills.billsRouteEnabledForOrg(org, { v3: sc.v3, lookup: sc.item }); } },
    }).default as (props: { children: React.ReactNode }) => Promise<unknown>;
    const label = `${sc.name} ${path}`;
    if (sc.expect === "shell") {
      await Layout({ children: null });
      assert.deepEqual(calls.slice(0, 4), ["session", "consent", "flag", "permission"], label);
      assert.ok(calls.includes("chrome"), label);
      continue;
    }
    await assert.rejects(Layout({ children: null }), sc.expect === "notFound" ? /^Error: NEXT_NOT_FOUND$/ : /^Error: NEXT_REDIRECT$/, label);
    assert.deepEqual(calls, ["session", "consent", "flag", sc.expect === "notFound" ? "notFound" : "redirect:/m/noperm?need=stmt.generate"], `${label}: no permission, cookie, chrome or trial read`);
  }
  // The page half of the composed route: OFF and a failed lookup are 404 before params (cases / itemCases above).
  assert.ok(cases.some(c => c.path === "src/app/m/payments/bills/page.tsx") && itemCases.some(c => c.path === "src/app/m/payments/bills/page.tsx"));
});

// B001-S3 paper UI / OWN-37-AC3. paperContractAvailableFor includes the env kill + org paper flag + brand_v3.
const paperUiPages = ["src/app/o/units/[unitId]/contracts/page.tsx"];
test("paper UI page registry: OFF or failed admission reads no input/data and writes nothing", async () => {
  for (const path of paperUiPages) for (const fail of [false, true]) {
    const calls: string[] = [];
    const allowed = new Map<string, Record<string, unknown>>([
      ["@/server/consent-gate", { requireCurrentConsent: async () => { calls.push("consent"); } }],
      ["@/server/session", { getSession: async () => { calls.push("session"); return { orgId: ORG, kind: "owner" }; } }],
      ["@/server/flag-gate", { FLAG_GATE }],
      // OWN-37-AC3 composition: independently exercise online admission OFF/lookup failure too.
      ["@/server/esign/signer-ui", { signerAvailableFor3: async () => {
        const { signerAvailableFor3 } = await import("./esign/signer-ui");
        return signerAvailableFor3({ orgId: ORG, kind: "owner" } as Parameters<typeof signerAvailableFor3>[0], {
          enabled: () => true,
          brand: async () => { if (fail) throw new Error("lookup failed"); return false; },
          available: async () => { throw new Error("unexpected availability read"); },
          flow: {} as never,
        });
      } }],
      ["@/server/paper-contract-v3", { paperContractAvailableFor: async () => {
        calls.push("paper-admission");
        // Exercise the real predicate's fail-closed semantics with no DB/environment access.
        const { paperContractAvailableFor } = await import("./paper-contract-v3");
        return paperContractAvailableFor({ orgId: ORG }, { env: { PAPER_CONTRACT_V3_ENABLED: "true" },
          lookupFlag: async () => { if (fail) throw new Error("lookup failed"); return false; }, brand: async () => { throw new Error("unexpected brand read"); } });
      } }],
      ["next/navigation", { notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); } }],
    ]);
    const route = compile(read(path), (name: string) => recordingDependency(name, calls, allowed.get(name)));
    const Page = route.default as (props: unknown) => Promise<unknown>;
    calls.length = 0;
    await assert.rejects(() => Page({ params: trackPageInput("params", { unitId: UNIT }, calls), searchParams: trackPageInput("searchParams", {}, calls) }), /^Error: NEXT_NOT_FOUND$/);
    assert.deepEqual(calls, ["consent", "session", "paper-admission", "notFound"]);
  }
});

// MGT-158-AC6: the company signer's page. companySigningAvailable3 = e-sign switch + brand_v3 + the company's
// e-sign rollout. A lookup that fails is an error, so the named signer never meets a 404 while signing waits for them.
test("company signing page: OFF or a refused role is a 404, a failed lookup an error, all before input, signing or lease reads", async () => {
  const { companySigningAvailable3 } = await import("./esign/signer-ui");
  const boom = async () => { throw new Error("lookup failed"); };
  const path = "src/app/m/leases/[id]/esign/page.tsx";
  for (const [label, kind, role, enabled, brand, available] of [
    ["e-sign off", "staff", "admin", false, async () => true, async () => true], ["brand_v3 off", "staff", "admin", true, async () => false, async () => true],
    ["brand_v3 lookup fails", "staff", "admin", true, boom, async () => true], ["not rolled out", "staff", "admin", true, async () => true, async () => false],
    ["rollout lookup fails", "staff", "admin", true, async () => true, boom], ["accountant", "staff", "accountant", true, async () => true, async () => true],
    ["tenant", "tenant", null, true, async () => true, async () => true],
  ] as const) {
    const calls: string[] = [];
    const allowed = new Map<string, Record<string, unknown>>([
      ["@/server/consent-gate", { requireCurrentConsent: async () => { calls.push("consent"); } }],
      ["@/server/session", { getSession: async () => { calls.push("session"); return { orgId: ORG, kind, role, customRole: null }; } }],
      ["@/server/flag-gate", { FLAG_GATE }],
      ["@/server/esign/signer-ui", { companySigningAvailable3: (s: Parameters<typeof companySigningAvailable3>[0]) => companySigningAvailable3(s,
        { enabled: () => enabled, brand, available }) }],
      ["next/navigation", { notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); } }],
    ]);
    const Page = compile(read(path), (name: string) => recordingDependency(name, calls, allowed.get(name))).default as ((props: unknown) => Promise<unknown>) & Record<symbol, unknown>;
    assert.equal(Page[FLAG_GATE], "brand_v3");
    calls.length = 0;
    const failed = label.endsWith("lookup fails");
    await assert.rejects(() => Page({ params: trackPageInput("params", { id: UNIT }, calls), searchParams: trackPageInput("searchParams", {}, calls) }), failed ? /^Error: lookup failed$/ : /^Error: NEXT_NOT_FOUND$/, label);
    assert.deepEqual(calls, failed ? ["consent", "session"] : ["consent", "session", "notFound"], label);
  }
});

// S3ALINE-AUTH-6: dedicated routes have no request, cookie, provider or business access before the gate.
const s3lineRoutes = [
  {path:"src/app/api/esign/line/start/route.ts",method:"POST"},
  {path:"src/app/api/esign/line/callback/route.ts",method:"GET"},
] as const;
test("S3ALINE-AUTH-6 endpoint registry: every e-sign LINE route OFF/throwing returns 404 before input",async()=>{
  const actual=readdirSync('src/app/api/esign/line').map(x=>`src/app/api/esign/line/${x}/route.ts`).sort();
  assert.deepEqual(actual,s3lineRoutes.map(x=>x.path).sort());
  for(const route of s3lineRoutes)for(const mode of ['off','throw']){
    let business=0;
    const mod=compile(read(route.path),{
      '@/server/consent-gate':{requireCurrentConsent:async()=>null},
      '@/server/session':{readSession:async()=>({kind:'tenant',role:null})},
      '@/server/errors':{logServerError:()=>{}},
      '@/server/b017-custom-role-governance':{guardEffectiveSession:async(s:unknown)=>s},
      '@/server/esign/line-identity':{lineIdentity:{available:async()=>{if(mode==='throw')throw new Error('lookup');return false;}}},
      '@/server/esign/line-routes':{esignLineHandlers:{start:()=>{business++;},callback:()=>{business++;}}},
    });
    const fn=mod[route.method] as ((r:Request,ctx:unknown)=>Promise<Response>) & {[FLAG_GATE]:string};
    assert.equal(fn[FLAG_GATE],'esign_line_identity');
    const poison=new Proxy({},{get(){throw new Error('input read');}}) as Request;
    assert.equal((await fn(poison,{})).status,404);
    assert.equal(business,0);
  }
});

// B-086 TEN-53-AC2; every HTTP export is independently gated before ANY request access.
const B086_ROUTES = [
  { path: 'src/app/api/payment-report-screenshots/route.ts', methods: ['POST'] },
  { path: 'src/app/api/payment-report-screenshots/[id]/route.ts', methods: ['DELETE','GET','PUT'] },
];
test('B-086 screenshot registry: OFF and failed lookup touch no input, business data, storage or audit', async()=>{
  const discovered=walk('src/app/api/payment-report-screenshots').filter(p=>p.endsWith('/route.ts')).sort();
  assert.deepEqual(discovered,B086_ROUTES.map(r=>r.path).sort());
  for(const row of B086_ROUTES) for(const fail of [false,true]) {
    const die=()=>{throw new Error('input or business access before flag');};
    const gate=compile(read('src/server/flag-gate.ts'),{
      '@/server/consent-gate':{requireCurrentConsent:async()=>null},
      '@/server/session':{readSession:async()=>({orgId:ORG})},
      '@/server/errors':{logServerError:()=>undefined},
    });
    const route=compile(read(row.path),{
      '@/server/flag-gate':gate,
      '@/server/b086-screenshots':{screenshotsEnabledForOrg:async()=>{if(fail)throw new Error('lookup');return false;},
        prepareScreenshot:die,uploadScreenshot:die,discardScreenshot:die,openScreenshot:die,receiveScreenshot:die},
      '@/server/handover-input':{readHandoverJson:die},
    });
    assert.deepEqual(Object.keys(route).filter(k=>HTTP_METHODS.includes(k)).sort(),row.methods);
    for(const method of row.methods) {
      const fn=route[method] as (r:Request,c:unknown)=>Promise<Response>;
      const poison=new Proxy({},{get:die});
      assert.equal((await fn(poison as Request,poison)).status,404);
    }
  }
});

// MGT-168: the backend-only settlement loader/action/upload entry points share a lazy-input gate.
test('R3-MO registered route GET/POST return 404 before request input on OFF or failed lookup', async () => {
 for (const throws of [false, true]) {
  const calls: string[] = [];
  const mod = compile(read('src/app/api/settlement-r3mo/route.ts'), {
   '@/server/consent-gate': { requireCurrentConsent: async () => null },
   '@/server/session': { readSession: async () => ({ orgId: ORG }) },
   '@/server/errors': { logServerError: () => {} },
   '@/server/b017-custom-role-governance': { guardEffectiveSession: () => { calls.push('permission'); throw Error('unexpected'); } },
   '@/server/b011-r3mo': { r3moEnabled: async () => { if (throws) throw Error('lookup'); return false; },
    r3moAction: () => { calls.push('write'); }, loadR3mo: () => { calls.push('read'); },
    uploadR3moRefundProof: () => { calls.push('proofUpload'); }, readR3moRefundProof: () => { calls.push('proofRead'); } },
   '@/server/read-capped-json': { readCappedJson: () => { calls.push('body'); } },
  });
  for (const method of ['GET','POST']) {
   const route = mod[method] as (r: Request, c: unknown) => Promise<Response>;
   const response = await route(new Request('http://localhost/api/settlement-r3mo', { method, headers: { origin: 'http://localhost' } }), {});
   assert.equal(response.status, 404);
  }
  for (const method of ['GET','POST']) {
   const route = mod[method] as (r: Request, c: unknown) => Promise<Response>;
   const response = await route(new Request('http://localhost/api/settlement-r3mo?action=refundProof', {method,headers:{origin:'http://localhost','content-type':'application/octet-stream'}}), {});
   assert.equal(response.status,404);
  }
  const electricity=await (mod.POST as (r:Request,c:unknown)=>Promise<Response>)(new Request('http://localhost/api/settlement-r3mo?action=addElectricity',{method:'POST',headers:{origin:'http://localhost','content-type':'application/json'},body:'{}'}),{});
  assert.equal(electricity.status,404);
  for(const op of ['detach_evidence','restore_evidence']){
   const response=await (mod.POST as (r:Request,c:unknown)=>Promise<Response>)(new Request('http://localhost/api/settlement-r3mo',{method:'POST',headers:{origin:'http://localhost','content-type':'application/json'},body:JSON.stringify({action:'evidenceLink',form:{op}})}),{});
   assert.equal(response.status,404);
  }
  assert.deepEqual(calls, []);
 }
});

test('MGT-110-AC7 PR-097(a) receipt route GET/POST return 404 before request input on OFF or failed lookup', async () => {
 for (const throws of [false, true]) {
  const calls: string[] = [];
  const mod = compile(read('src/app/api/deposit-receipts/route.ts'), {
   '@/server/consent-gate': { requireCurrentConsent: async () => null },
   '@/server/session': { readSession: async () => ({ orgId: ORG }) },
   '@/server/errors': { logServerError: () => {} },
   '@/server/b017-custom-role-governance': { guardEffectiveSession: () => { calls.push('permission'); throw Error('unexpected'); } },
   '@/server/b011-r3mo': { receiveR3moBytes: () => { calls.push('bytes'); } },
   '@/server/b011-receipts': { receiptsEnabled: async () => { if (throws) throw Error('lookup'); return false; },
    receiptAction: () => { calls.push('write'); }, readReceipts: () => { calls.push('read'); } },
   '@/server/read-capped-json': { readCappedJson: () => { calls.push('body'); } },
  });
  for (const method of ['GET','POST']) {
   const route = mod[method] as (r: Request, c: unknown) => Promise<Response>;
   const response = await route(new Request('http://localhost/api/deposit-receipts', { method, headers: { origin: 'http://localhost' } }), {});
   assert.equal(response.status, 404);
  }
  assert.deepEqual(calls, []);
 }
});

test('Round 33 MGT-110-AC10 receipt void POST stays inside flag-before-input registry boundary', async () => {
 for(const throws of [false,true]) {
 const calls:string[]=[];
 const mod=compile(read('src/app/api/deposit-receipts/route.ts'),{
 '@/server/consent-gate':{requireCurrentConsent:async()=>null},
 '@/server/session':{readSession:async()=>({orgId:ORG})},
 '@/server/errors':{logServerError:()=>{}},
 '@/server/b017-custom-role-governance':{guardEffectiveSession:()=>{calls.push('authority');throw Error('unexpected');}},
 '@/server/b011-r3mo':{receiveR3moBytes:()=>{calls.push('bytes');}},
 '@/server/b011-receipts':{receiptsEnabled:async()=>{if(throws)throw Error('lookup');return false;},receiptAction:()=>{calls.push('void');}},
 '@/server/read-capped-json':{readCappedJson:()=>{calls.push('body');}},
 });
 const route=mod.POST as (r:Request,c:unknown)=>Promise<Response>;
 const request=new Request('http://localhost/api/deposit-receipts',{method:'POST',headers:{origin:'http://localhost','content-type':'application/json'},body:JSON.stringify({action:'void',form:{receiptId:UNIT,reason:'重複記錄'}})});
 assert.equal((await route(request,{})).status,404);assert.equal(request.bodyUsed,false);assert.deepEqual(calls,[]);
 }
});

// S1 has no HTTP or server-action module; these are the complete lazy server gateway surface.
// S2 must additionally register each concrete route/action when it is introduced.
test('B-089 TEN-57 AC2/5/6 server gateway registry: OFF or throwing lookup precedes all input', async () => {
  const b089 = await import('./b089-tenant-intent');
  const session = { orgId: '00000000-0000-4000-8000-000000000001', kind: 'tenant' } as import('./types').Session;
  for (const enabled of [async () => false, async () => { throw new Error('lookup'); }]) {
    const input = () => { throw new Error('B089_INPUT_READ_WHILE_OFF'); };
    const deps = { enabled, transaction: async () => { throw new Error('B089_DB_WHILE_OFF'); } };
    for (const fn of [b089.answerRenewal,b089.fileMoveOut,b089.changeAnswer,b089.withdrawNotice,b089.correctTenantIntent])
      await assert.rejects(fn(session,input,deps), /errors.notFound/);
    await assert.rejects(b089.readTenantIntent(session,input,deps), /errors.notFound/);
  }
});

// MGT-159 AC1/2: global acquisition gate precedes even poisoned input. Waiting is deliberately unflagged.
const B005_ACQUISITION = ['previewSignupV3','startSignupV3','resendSignupV3','changeSignupEmailV3','createFirmV3'] as const;
for (const failure of [false,true]) test(`B005 S4a new-only wrappers stop before input (lookup failure=${failure})`,async()=>{
  const disabled=Symbol('not-found');let reads=0;
  const policy=compile(read('src/server/signup-v3-policy.ts'),{});
  const admission=compile(read('src/server/signup-admission.ts'),{
    './db':{query:async()=>{reads++;if(failure)throw new Error('settings unavailable');return {rows:[{value:{enabled:false}}]};}},
    './signup-v3-policy':policy,
  });
  const functions=compile(read('src/server/signup-v3.ts'),name=>{
    if(name==='./signup-admission')return admission;
    if(name==='next/navigation')return {notFound:()=>{throw disabled;}};
    return new Proxy({}, {get:()=>()=>{throw new Error('OFF touched downstream dependency');}});
  });
  const poison=new Proxy({}, {get:()=>{throw new Error('OFF parsed input');}});
  for(const name of B005_ACQUISITION){
    const fn=functions[name] as (...args:unknown[])=>Promise<unknown>;
    // Spec-Change: .s4-ref/S4A-AMENDMENTS.md code review fix: stale verify tabs show GS-02.
    if(name==='resendSignupV3'||name==='changeSignupEmailV3') assert.equal(await fn('',poison),'load');
    else await assert.rejects(fn(...(name==='previewSignupV3'?[poison]:['',poison])),e=>e===disabled);
  }
  assert.equal(reads,B005_ACQUISITION.length);
});
test('B005 S4a shared dispatch and status continuation are explicitly inventoried',()=>{
  assert.match(read('src/app/signup/page.tsx'),/if \(await brandV3SignupEnabled\(\)\) return <AccountV3/);
  const waiting=read('src/app/signup/waiting/page.tsx');
  assert.doesNotMatch(waiting,/brandV3SignupEnabled|\bgetSession\(/);
  assert.ok(waiting.indexOf('if(firm) redirect')<waiting.indexOf('await readOwnSignupAdmission'));
  assert.match(read('src/app/signup/firm/page.tsx'),/continuation === "start"\) redirect\("\/signup"\)/);
});

test('B005 S4a OFF /signup matches baseline render and adds exactly one settings read',async()=>{
  let flagReads=0;
  // Baseline = main just before B-005 S4a (#365 merge). A moving origin/main stops being "before" once S4a merges.
  const base=execFileSync('git',['show','69ae3a9dbd5a89dbd87f02e393f5dff9e4cbd13f:src/app/signup/page.tsx'],{encoding:'utf8'});
  const mocks={
    '@/server/signup-admission':{brandV3SignupEnabled:async()=>{flagReads++;return false;}},
    '@/components/v3/signup/account':{AccountV3:()=>{throw Error('OFF v3 rendered');}},
    '@/i18n':{makeT:()=> (key:string)=>key},
    '@/components/brand':{AuthBrand:()=>React.createElement('span',null,'brand')},
    '@/server/brand-v2':{brandV2Enabled:()=>false},
    '@/components/signup-form':{SignupForm:()=>React.createElement('form')},
    '@/server/shown-terms':{shownTerms:async()=>'shown'},
    '@/server/session':{requestPrefs:async()=>({locale:'zh-TW'})},
  };
  const props={searchParams:Promise.resolve({})};
  const old=compile(base,mocks).default as (p:typeof props)=>Promise<React.ReactElement>;
  const current=compile(read('src/app/signup/page.tsx'),mocks).default as typeof old;
  assert.equal(renderToStaticMarkup(await current(props)),renderToStaticMarkup(await old(props)));
  assert.equal(flagReads,1);
});

test('MGT-131-AC9 schedule S1 read/write registry: OFF and lookup error before input',async()=>{
 const r34=await import('./r34-handover-schedule');
 const session={orgId:'10000000-0000-4000-8000-000000000001',liveOrgId:'10000000-0000-4000-8000-000000000001',environment:'live',userId:'actor',sessionId:'session',kind:'staff',role:'admin'} as import('./types').Session;
 for(const admission of [async()=>false,async()=>{throw new Error('lookup');}]) {
  const deps={admission,readTransaction:async()=>assert.fail('read'),writeTransaction:async()=>assert.fail('write')};
  const input=()=>assert.fail('input');
  await assert.rejects(r34.readHandoverSchedule(session,input,deps),/errors.notFound/);
  await assert.rejects(r34.saveHandoverSchedule(session,input,deps),/errors.notFound/);
 }
});

// MGT-110-AC7/8: new page has no old counterpart. Compare the old lease
// summary source at the fixed pre-UI SHA as well as exercising the actual lazy page gate.
// TEN-48-AC1 / OWN-22-AC2: one file of a sent settlement. OFF or a failed lookup is a 404 before the address is read; so is every
// session that isn't the tenant's or the owner's, and every refusal of the gateway.
const sentSettlementFileRoute = "src/app/api/sent-settlement/route.ts";
test("TEN-48/OWN-22 sent settlement file: flag OFF, other sessions and refusals are a 404 without a byte", async () => {
  const get = async (state: { flag?: "off" | "throws"; kind?: string; file?: "none" | "denied" | "forbidden" | "storage" } = {}) => {
    const opened: unknown[] = [], session = { orgId: ORG, kind: state.kind ?? "tenant" };
    const mod = compile(read(sentSettlementFileRoute), {
      "@/server/session": { readSession: async () => session, getSession: async () => session }, "@/server/consent-gate": { requireCurrentConsent: async () => null },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => { if (state.flag === "throws") throw new Error("lookup"); return state.flag !== "off"; } },
      "@/server/errors": { FlowError, logServerError() {} }, "@/server/read-retry": requireHere("./read-retry"),
      "@/server/deposit-settlement-evidence": { openSettlementEvidence: async (_: unknown, form: unknown) => { opened.push(form);
        if (state.file === "denied") throw Object.assign(new Error("denied"), { code: "42501" });
        if (state.file === "forbidden") throw new FlowError("errors.forbidden");
        if (state.file === "storage") throw new FlowError("errors.photoStorage");
        return state.file === "none" ? null : { bytes: new Uint8Array([1, 2, 3]), mime: "image/png", fileName: "private-name.png" }; } },
    });
    const response = await (mod.GET as (r: Request, c?: unknown) => Promise<Response>)(new Request(`${URL}/api/sent-settlement?leaseId=${UNIT}&settlementId=${UNIT}&lineId=${UNIT}&evidenceId=${UNIT}&versionNo=2`), {});
    return { response, opened };
  };
  for (const state of [{ flag: "off" }, { flag: "throws" }, { kind: "staff" }, { kind: "vendor" }] as const) {
    const { response, opened } = await get(state); assert.equal(response.status, 404, JSON.stringify(state)); assert.deepEqual(opened, []);
  }
  for (const file of ["none", "denied", "forbidden"] as const) assert.equal((await get({ file })).response.status, 404, file);
  for (const kind of ["tenant", "owner"]) {
    const { response, opened } = await get({ kind });
    assert.equal(response.status, 200); assert.equal((await response.arrayBuffer()).byteLength, 3); assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.doesNotMatch(JSON.stringify([...response.headers]), /private-name/); assert.deepEqual(opened, [{ leaseId: UNIT, settlementId: UNIT, lineId: UNIT, evidenceId: UNIT, versionNo: 2 }]);
  }
});

const depositPagePath = "src/app/m/leases/[id]/deposit/page.tsx";
const DEPOSIT_UI_BASE = "174ca5541bb3637adc13e29060ca9e0f7fa75011";

test("Round 33 deposit page registry: OFF or failed lookup precedes params, authority and receipt reads", async () => {
  const session = { orgId: ORG, kind: "staff", role: "admin" };
  for (const scenario of ["brand OFF", "brand failed", "deposit OFF", "deposit failed"]) {
    const calls: string[] = [];
    const mod = compile(read(depositPagePath), {
      "@/server/flag-gate": { FLAG_GATE },
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "@/server/session": { getSession: async () => { calls.push("session"); return session; } },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => { calls.push("brand"); if (scenario === "brand failed") throw Error("lookup"); return !scenario.startsWith("brand"); } },
      "@/server/b011-receipts": {
        receiptsEnabled: async () => { calls.push("deposit"); if (scenario === "deposit failed") throw Error("lookup"); return false; },
        readReceipts: () => { assert.fail("business read while OFF"); },
      },
      "@/server/repair-rules": { isUuid },
      "@/components/v3/deposit/deposit": { DepositView: () => { assert.fail("render while OFF"); } },
      "@/server/mgt180-old-routes": { mgt180OldRoute: () => { assert.fail("MGT-180 redirect while OFF"); } },
      "next/navigation": { notFound: () => { calls.push("404"); throw Error("NEXT_NOT_FOUND"); }, redirect: () => assert.fail("redirect before flag") },
    });
    const page = mod.default as ((props: unknown) => Promise<unknown>) & { [FLAG_GATE]: string };
    assert.equal(page[FLAG_GATE], "deposit_settlement");
    const props = new Proxy({}, { get() { assert.fail("params read while OFF"); } });
    await assert.rejects(page(props), /NEXT_NOT_FOUND/);
    assert.deepEqual(calls, ["consent", "session", "brand", ...(scenario.startsWith("deposit") ? ["deposit"] : []), "404"]);
  }
  const previous = execFileSync("git", ["show", `${DEPOSIT_UI_BASE}:src/app/m/leases/[id]/page.tsx`], { encoding: "utf8" });
  assert.doesNotMatch(previous, /\/deposit\x60/);
  // Spec-Change: copy audit Ruling 3, Z2, Z9
  const current = withoutCopyC2Edits("src/app/m/leases/[id]/page.tsx", withoutMgt172HostEdits("src/app/m/leases/[id]/page.tsx",read("src/app/m/leases/[id]/page.tsx")));
  const entry = current.match(/^      \{depositEntry && <Link[^\n]+\n/m)?.[0];
  const gate = current.match(/^  \/\/ MGT-110-AC8:[^\n]+\n  const depositEntry =[^;]+;\n/m)?.[0];
  assert.ok(entry && gate, "only the conditional entry and its gate are added");
  // MGT-168 R3-MO: its entry component gates itself (OFF test below); strip exactly its lines.
  assert.equal(withoutB011R3moEntryEdits(withoutB071HostEdits("src/app/m/leases/[id]/page.tsx", current)).replace('import { receiptsEnabled } from "@/server/b011-receipts";\n', "").replace(gate, "").replace(entry, ""), previous.replace('import Link from "next/link";', 'import Link from "@/components/link";'),
    "the flag-OFF lease summary preserves the entire pre-UI source apart from the gated addition");
  const entrySource = `import React from "react"; export async function render(session: unknown, tab: string, brandV3EnabledForOrg: () => Promise<boolean>, receiptsEnabled: () => Promise<boolean>, can: () => boolean) {
    const id = "lease"; const Link = (props: React.ComponentProps<"a">) => <a {...props} />;
    ${gate} return <>${entry.trim()}</>;
  }`;
  const render = compile(entrySource, { react: React }).render as (session: unknown, tab: string, brand: () => Promise<boolean>, deposit: () => Promise<boolean>, can: () => boolean) => Promise<React.ReactElement>;
  for (const [brand, deposit, permit] of [[false,true,true],[true,false,true],[true,true,false]] as const)
    assert.equal(renderToStaticMarkup(await render(session,"summary",async()=>brand,async()=>deposit,()=>permit)), "");
  assert.match(renderToStaticMarkup(await render(session,"summary",async()=>true,async()=>true,()=>true)), /href="\/m\/leases\/lease\/deposit"/);
  assert.match(read("ops/flags.yaml"), /^  deposit_settlement:$/m);
});

// MGT-168 AC1: standalone R30-MO page. Unlike the migrated Lauren 2d pages, it has no pre-feature baseline.
test('R30-MO page registry: deposit_settlement OFF or failed lookup returns 404 without params or business reads', async () => {
 const path='src/app/m/settlement-r3mo/[id]/page.tsx';
 for(const throws of [false,true]) {
  const calls:string[]=[];
  const die=()=>{throw Error('unexpected business access');};
  const mod=compile(read(path),{
   'next/navigation':{notFound:()=>{calls.push('404');throw Error('NEXT_NOT_FOUND');},redirect:die},
   '@/server/consent-gate':{requireCurrentConsent:async()=>{calls.push('consent');}},
   '@/server/session':{getSession:async()=>{calls.push('session');return {orgId:ORG};}},
   './flag-gate':{FLAG_GATE},
   '@/server/b011-r3mo':{r3moEnabled:async()=>{calls.push('flag');if(throws)throw Error('lookup');return false;},loadR3mo:die},
   '@/server/b017-custom-role-governance':{guardEffectiveSession:die},
   '@/server/errors':{}, '@/server/repair-rules':{isUuid:die}, '@/server/queries':{leaseDetail:die,leasePdfSource:die},
   '@/components/v3/settlement-r3mo/editor':{SettlementEditor:die}, '@/server/sandbox-data':{displaySampleName:die},
   '@/server/expense-correction-action':{actionCollectSettledRent:die}, '@/server/money':{taipeiToday:die}, '@/server/perms':{can:die},
   '@/server/mgt180-old-routes':{mgt180OldRoute:die},
  });
  assert.equal((mod.default as Record<symbol,unknown>)[FLAG_GATE],'deposit_settlement');
  await assert.rejects((mod.default as (p:unknown)=>Promise<unknown>)(new Proxy({},{get:die})),/NEXT_NOT_FOUND/);
  assert.deepEqual(calls,['consent','session','flag','404']);
 }
});

test('MGT-168 AC1/7: OFF entry has identical empty markup; maintenance never sees it', async()=>{
 const path='src/components/v3/settlement-r3mo/entry.tsx';
 for(const enabled of [false,true]) for(const role of ['admin','manager','accountant','maintenance']) {
  let flags=0;
  const mod=compile(read(path),{
   '../../../server/b011-r3mo':{r3moEnabled:async()=>{flags++;return enabled;}},
   '../../../server/perms':{can:()=>true},
   '../../../i18n/lanes/brand-v3-r3mo':{R3MO_COPY:{title:'退租結算'}},
  });
  const entry=await (mod.SettlementEntry as (p:unknown)=>Promise<React.ReactNode>)({session:{kind:'staff',role},leaseId:UNIT});
  if(!enabled||role==='maintenance')assert.equal(renderToStaticMarkup(<>{entry}</>),'');
  else assert.match(renderToStaticMarkup(<>{entry}</>),/退租結算/);
  if(role==='maintenance')assert.equal(flags,0);
 }
});

// R30-MO-PAGE: only the admitted staff lease reader's scoped primary owner is passed to the editor.
test('R30-MO page passes the verified owner; denies non-staff before any business read', async () => {
 for(const [kind,role,sourceOrg] of [['staff','admin',ORG],['staff','manager',ORG],['staff','accountant',ORG],['staff','admin',UNIT],['staff','maintenance',ORG],['owner',null,ORG],['tenant',null,ORG]] as const) {
  const session={orgId:ORG,kind,role}; const calls:string[]=[];
  const allowed=kind==='staff'&&role!=='maintenance';
  const mod=compile(read('src/app/m/settlement-r3mo/[id]/page.tsx'),{
   'next/navigation':{notFound:()=>{throw Error('NEXT_NOT_FOUND');},redirect:()=>{throw Error('NEXT_REDIRECT');}},
   '@/server/consent-gate':{requireCurrentConsent:async()=>{}}, '@/server/session':{getSession:async()=>session},
   './flag-gate':{FLAG_GATE}, '@/server/b011-r3mo':{r3moEnabled:async()=>true,loadR3mo:async()=>{calls.push('settlement');return {state:'none'};}},
   '@/server/b017-custom-role-governance':{guardEffectiveSession:async()=>session}, '@/server/errors':{}, '@/server/repair-rules':{isUuid},
   '@/server/queries':{leaseDetail:async()=>{calls.push('lease');return {lease:{place:'地址',tenant:'租客'}};},leasePdfSource:async(s:unknown,id:string)=>{calls.push('owner');assert.equal(s,session);assert.equal(id,UNIT);return {id,orgId:sourceOrg,ownerName:'張先生'};}},
   '@/components/v3/settlement-r3mo/editor':{SettlementEditor:({owner}:{owner:string|null})=><span>{owner??'—'}</span>}, '@/server/sandbox-data':{displaySampleName:(v:string)=>v},
   '@/server/expense-correction-action':{actionCollectSettledRent:()=>{throw Error('nothing is recorded by opening the page');}}, '@/server/money':{taipeiToday:()=>'2026-12-25'}, '@/server/perms':{can:()=>true},
   '@/server/mgt180-old-routes':{mgt180OldRoute:async()=>undefined},
  });
  const page=mod.default as (props:unknown)=>Promise<React.ReactElement>;
  if(!allowed){await assert.rejects(page({params:Promise.resolve({id:UNIT})}),/NEXT_REDIRECT/);assert.deepEqual(calls,[]);continue;}
  const html=renderToStaticMarkup(await page({params:Promise.resolve({id:UNIT})}));
  assert.deepEqual(calls,['settlement','lease','owner']);
  assert.match(html,sourceOrg===ORG?/<span>張先生<\/span>/:/<span>—<\/span>/);
 }
});

// MGT-131-AC9 S2: public server actions, actual backend admission, poisoned arguments.
test('R34 schedule actions registry: either flag OFF or lookup failure is notFound before input/data/write/audit', async () => {
 for (const mode of ['brand-off','brand-failure','schedule-off','schedule-failure','schedule-off-identity-42501']) {
  const calls:string[]=[];
  const die=()=>{throw Error('unexpected input/business access');};
  const session={orgId:ORG,liveOrgId:ORG,sessionId:UNIT,userId:UNIT,environment:'live',kind:'staff',role:'admin'};
  const backend=compile(read('src/server/r34-handover-schedule.ts'),{
   '../i18n/lanes/brand-v3-handover-schedule':{},
   './brand-v2':{brandV2Enabled:()=>true},
   './b017-custom-role-governance':{guardEffectiveSession:die},
   './errors':{FlowError:(await import('./errors')).FlowError},
   './db':{svc:die,tx:async(_u:unknown,run:(c:unknown)=>Promise<unknown>)=>run({query:async(sql:string)=>{
    assert.match(sql,/SELECT app.r34_admission/);assert.fail('identity admission reached while presentation OFF');
    if(mode==='schedule-failure')throw Error('lookup');return {rows:[{enabled:false}]};
   }})},
  });
  const uiGate=compile(read('src/server/r34-handover-schedule-ui.ts'),{
   './brand-v3':{brandV3EnabledForOrg:async()=>{calls.push('brand');return brandV3EnabledForOrg(ORG,{BRAND_V2:'true'},async()=>{if(mode==='brand-failure')throw Error('lookup');return mode!=='brand-off';},async()=>true);}},
   './b057-daily-ops-flags':{DAILY_OPS_FLAG_SQL:(await import('./b057-daily-ops-flags')).DAILY_OPS_FLAG_SQL},
   './r34-handover-schedule':{},'../lib/handover-schedule-ui':{},
   './db':{query:async()=>{calls.push('schedule');if(mode==='schedule-failure')throw Error('lookup');return {rows:[{on:false}]};}},
  });
  const actions=compile(read('src/server/r34-handover-schedule-actions.ts'),{
   'next/navigation':{notFound:()=>{calls.push('404');throw Error('NEXT_NOT_FOUND');}},
   './consent-gate':{requireCurrentConsent:async()=>{calls.push('consent');}},
   './session':{getSession:async()=>{calls.push('session');return session;}},
   './brand-v3':{brandV3EnabledForOrg:async()=>{calls.push('brand');return brandV3EnabledForOrg(ORG,{BRAND_V2:'true'},async()=>{if(mode==='brand-failure')throw Error('lookup');return mode!=='brand-off';},async()=>true);}},
   './errors':{FlowError:(await import('./errors')).FlowError},
   './r34-handover-schedule':backend,
   './r34-handover-schedule-ui':uiGate,
   './b017-custom-role-governance':{guardEffectiveSession:die},
  });
  for(const name of ['readHandoverScheduleAction','saveHandoverScheduleAction']) {
   calls.length=0;
   await assert.rejects((actions[name] as (input:unknown)=>Promise<unknown>)(new Proxy({},{get:die})),/NEXT_NOT_FOUND/);
   assert.deepEqual(calls,['consent','session','brand',...(mode.startsWith('schedule')?['schedule']:[]),'404']);
  }
 }
});

test('R34 schedule entry registry: OFF adds empty markup and no business read; maintenance is absent', async () => {
 for(const mode of ['brand-off','schedule-off','schedule-failure','maintenance']) {
  let reads=0;
  const {FlowError}=await import('./errors');
  const mod=compile(read('src/components/v3/handover-schedule/entry.tsx'),{
   './schedule.css':{},
   '../../../server/brand-v3':{brandV3EnabledForOrg:async()=>mode!=='brand-off'},
   '../../../server/r34-handover-schedule-ui':{handoverScheduleUiEnabled:async()=>false},
   '../../../server/b017-custom-role-governance':{guardEffectiveSession:()=>assert.fail('permission while OFF')},
   '../../../server/queries':{leaseDetail:()=>assert.fail('business read while OFF')},
   '../../../server/r34-handover-schedule':{readHandoverSchedule:async(_s:unknown,input:()=>unknown)=>{
    reads++;assert.equal(typeof input,'function');throw new FlowError('errors.notFound');}},
   '../../../server/errors':{FlowError},
   '../../../lib/handover-schedule-ui':{scheduleState:()=>assert.fail('business data')},
   './editor':{HandoverScheduleEditor:()=>assert.fail('UI')},
  });
  const entry=await (mod.HandoverScheduleEntry as (p:unknown)=>Promise<React.ReactNode>)({session:{kind:'staff',role:mode==='maintenance'?'maintenance':'manager'},leaseId:UNIT});
  assert.equal(renderToStaticMarkup(<>{entry}</>),'');
  // Spec-Change: UI review r1 m2: flag-only gate precedes identity admission.
  assert.equal(reads,0);
 }
});

// Spec-Change: .r34ui-ref/R34-DESIGN-r1.md UI review r1, m2.
test('R34 entry OFF precedes identity 42501: no schedule, input, data, write or audit',async()=>{
 const {FlowError}=await import('./errors');
 for(const failure of [false,true]){
  const calls:string[]=[];
  const gate=compile(read('src/server/r34-handover-schedule-ui.ts'),{
   './brand-v3':{brandV3EnabledForOrg:async()=>true},
   './b057-daily-ops-flags':{DAILY_OPS_FLAG_SQL:(await import('./b057-daily-ops-flags')).DAILY_OPS_FLAG_SQL},
   './r34-handover-schedule':{}, '../lib/handover-schedule-ui':{},
   './db':{query:async()=>{calls.push('flags');if(failure)throw Error('lookup');return {rows:[{on:false}]};}},
  });
  const mod=compile(read('src/components/v3/handover-schedule/entry.tsx'),{
   './schedule.css':{},'../../../server/brand-v3':{brandV3EnabledForOrg:async()=>true},
   '../../../server/r34-handover-schedule-ui':gate,
   '../../../server/r34-handover-schedule':{readHandoverSchedule:async()=>{calls.push('identity 42501');throw new FlowError('errors.forbidden');}},
   '../../../server/b017-custom-role-governance':{guardEffectiveSession:()=>assert.fail('permission/data read while OFF')},
   '../../../server/queries':{leaseDetail:()=>assert.fail('business read while OFF')},
   '../../../lib/handover-schedule-ui':{scheduleState:()=>assert.fail('business projection while OFF')},
   '../../../server/errors':{FlowError},'./editor':{HandoverScheduleEditor:()=>assert.fail('UI while OFF')},
  });
  // The feature lookup models either OFF or a failed lookup (both fail closed).
  const element=await (mod.HandoverScheduleEntry as (p:unknown)=>Promise<unknown>)({session:{kind:'staff',role:'manager'},leaseId:UNIT});
  assert.equal(element,null);assert.deepEqual(calls,['flags']);
 }
});

test('B-089 S2 tenant-intent GET/POST: either flag OFF or failed lookup precedes any params/body/authority read', async () => {
  for (const mode of ['brand-off','intent-off','brand-throws','intent-throws']) {
    const calls: string[] = [];
    const die = () => { calls.push('business'); throw Error('unexpected'); };
    const mod = compile(read('src/app/api/tenant-intent/route.ts'), {
      '@/server/consent-gate': { requireCurrentConsent: async () => null },
      '@/server/session': { readSession: async () => ({ orgId: ORG, kind: 'tenant' }) },
      '@/server/errors': { logServerError: () => {} },
      '@/server/brand-v3': { brandV3EnabledForOrg: async () => { if(mode==='brand-throws')throw Error('lookup'); return mode!=='brand-off'; } },
      '@/server/b089-tenant-intent': { tenantIntentEnabledForOrg: async () => { if(mode==='intent-throws')throw Error('lookup');return false; },
        readTenantIntent:die,answerRenewal:die,fileMoveOut:die,changeAnswer:die,withdrawNotice:die },
      '@/server/b017-custom-role-governance': { guardEffectiveSession: die },
      '@/server/read-capped-json': { readCappedJson: die }, '@/server/repair-rules': { isUuid: die },
    });
    for (const method of ['GET','POST']) {
      const route = mod[method] as (r:Request,c:unknown)=>Promise<Response>;
      assert.equal((route as unknown as Record<symbol,unknown>)[FLAG_GATE], 'tenant_intent');
      const req = new Request('http://localhost/api/tenant-intent', {method,headers:{origin:'http://localhost'},...(method==='POST'?{body:'poison'}:{})});
      assert.equal((await route(req,{})).status,404);
      assert.equal(req.bodyUsed,false);
    }
    assert.deepEqual(calls,[]);
  }
  assert.match(read('ops/flags.yaml'), /^  tenant_intent:$/m);
});

test('TEN-57 AC2/6/8 GET serializes only the view and tokens for writable frames', async () => {
  const common = {status:'ready', revision:1, fingerprint:'a'.repeat(32), today:'2026-11-26', endDate:'2027-01-15',
    calendar:'gregorian', active:true, eligible:false, editable:true, staffActed:false, isAnswerer:true,
    choice:'decline', answererName:'Synthetic tenant', recordedOn:'2026-11-26', recordedAt:'2026-11-25T18:30:00Z',
    answerer:TICKET, leaseId:UNIT, activation:{ready:true,missing:[]}, modified:true, currentTerms:{}, proposal:null,
    notice:{planned_on:'2027-01-10',source:'tenant_app',revision:1,managed:true,declined:true,lease_id:UNIT}};
  // Spec-Change: Design #223 L1 adds the boolean questionHidden (no notice detail) to the tenant view.
  const keys = ['status','today','endDate','calendar','active','eligible','editable','staffActed','isAnswerer','choice','answererName','recordedOn','notice','questionHidden'];
  for (const [name, result, writable] of [
    ['unanswered primary', {...common,revision:0,eligible:true,editable:false,isAnswerer:false,choice:null,answererName:null,recordedOn:null,notice:null}, true],
    ['answered primary', common, true],
    ['co-tenant', {...common,editable:false,isAnswerer:false}, false],
    ['locked', {...common,editable:false,staffActed:true}, false],
  ] as const) {
    const mod = compile(read('src/app/api/tenant-intent/route.ts'), {
      '@/server/consent-gate':{requireCurrentConsent:async()=>null}, '@/server/session':{readSession:async()=>({orgId:ORG,kind:'tenant'})},
      '@/server/errors':{logServerError:()=>{}}, '@/server/brand-v3':{brandV3EnabledForOrg:async()=>true},
      '@/server/b089-tenant-intent':{tenantIntentEnabledForOrg:async()=>true,readTenantIntent:async()=>result},
      '@/server/b017-custom-role-governance':{guardEffectiveSession:async(s:unknown)=>s},
      '@/server/read-capped-json':{readCappedJson:()=>assert.fail('GET reads body')}, '@/server/repair-rules':{isUuid},
    });
    const get = mod.GET as (r:Request,c:unknown)=>Promise<Response>;
    const reply = await get(new Request('http://localhost/api/tenant-intent?leaseId='+UNIT),{});
    assert.equal(reply.status,200,name);
    const json = await reply.json();
    assert.deepEqual(Object.keys(json).sort(), [...keys,...(writable?['revision','fingerprint']:[])].sort(),name);
    assert.deepEqual(json.notice,result.notice ? {planned_on:result.notice.planned_on,source:result.notice.source} : null,name);
    assert.equal(json.recordedOn,result.recordedOn,name);
    if (writable) {assert.equal(json.revision,result.revision);assert.equal(json.fingerprint,result.fingerprint);}
    assert.doesNotMatch(JSON.stringify(json),/"(?:answerer|activation|recordedAt|modified|leaseId|lease_id|managed|declined)"|2026-11-25T18:30:00Z/);
  }
});

test('B-089 S2 admitted tenant routes preserve shown revision, fingerprint and request id, without staff dispatch', async () => {
  const seen: unknown[]=[];
  const session={orgId:ORG,kind:'tenant'};
  const record=(action:string)=>(s:unknown,input:()=>unknown)=>{assert.equal(s,session);seen.push([action,input()]);return {status:'saved',revision:2};};
  const mod=compile(read('src/app/api/tenant-intent/route.ts'),{
    '@/server/consent-gate':{requireCurrentConsent:async()=>null}, '@/server/session':{readSession:async()=>session},
    '@/server/errors':{logServerError:()=>{}}, '@/server/brand-v3':{brandV3EnabledForOrg:async()=>true},
    '@/server/b089-tenant-intent':{tenantIntentEnabledForOrg:async()=>true,readTenantIntent:record('read'),answerRenewal:record('answer'),fileMoveOut:record('file'),changeAnswer:record('change'),withdrawNotice:record('withdraw')},
    '@/server/b017-custom-role-governance':{guardEffectiveSession:async(s:unknown)=>s},
    '@/server/read-capped-json':{readCappedJson:async(r:Request)=>({ok:true,value:await r.json()})},
    '@/server/repair-rules':{isUuid:(id:unknown)=>typeof id==='string' && /^[a-f0-9-]{36}$/.test(id)},
  });
  const get=mod.GET as (r:Request,c:unknown)=>Promise<Response>;
  const post=mod.POST as (r:Request,c:unknown)=>Promise<Response>;
  const form={leaseId:UNIT,requestId:TICKET,expectedRevision:1,fingerprint:'a'.repeat(32)};
  assert.equal((await get(new Request('http://localhost/api/tenant-intent?leaseId='+UNIT),{})).status,200);
  for(const [action,extra] of [['answer',{choice:'renew'}],['file',{choice:'decline',plannedOn:'2027-01-01'}],['change',{choice:'undecided'}],['withdraw',{}]] as const){
    const input={...form,...extra};
    const req=new Request('http://localhost/api/tenant-intent',{method:'POST',headers:{origin:'http://localhost','content-type':'application/json'},body:JSON.stringify({action,form:input})});
    assert.equal((await post(req,{})).status,200);
    assert.deepEqual(seen.at(-1),[action,input]);
  }
  const req=new Request('http://localhost/api/tenant-intent',{method:'POST',headers:{origin:'http://localhost','content-type':'application/json'},body:JSON.stringify({action:'staff_change',form})});
  assert.equal((await post(req,{})).status,422);
  assert.equal(seen.length,5);
});

// TEN-63-AC3: the signing mail's route. The flag that counts is the signing's company's, so the reader's own signing is
// found first. OFF, or a failed lookup, hands on to today's page and writes nothing.
const signingMailRoute = 'src/app/t/lease/signing/route.ts';
test('TEN-63-AC3 signing mail route: flag OFF for the company of the signing sets no cookie', async () => {
  for (const mode of ['off', 'on']) {
    const calls: string[] = [];
    const mod = compile(read(signingMailRoute), {
      'next/navigation': { redirect: () => assert.fail('signed in') }, '@/lib/signing-mail': requireHere('../lib/signing-mail'),
      '@/server/session': { readSession: async () => { calls.push('session'); return { orgId: ORG, kind: 'tenant' }; } },
      '@/server/consent-gate': { requireCurrentConsent: async () => { calls.push('consent'); return null; } },
      '@/server/brand-v3': { brandV3EnabledForOrg: async (org: string) => { calls.push('flag:' + org); return mode === 'on'; } },
      '@/server/b017-custom-role-governance': { guardEffectiveSession: async (s: unknown) => { calls.push('guard'); return s; } },
      '@/server/signing-mail': { signingMailLease: async () => { calls.push('lease'); return { leaseId: UNIT, orgId: TICKET }; } },
      '@/server/errors': { logServerError: () => assert.fail('no failure') },
      '@/server/b064-notification-landing': requireHere('./b064-notification-landing'),
    });
    const answer = await (mod.GET as (r: Request) => Promise<Response>)(new Request(`https://app.test/t/lease/signing?caseId=${UNIT}&versionId=${UNIT}`));
    assert.equal(answer.headers.get('location'), `/t/lease?caseId=${UNIT}&versionId=${UNIT}&opened=1`);
    assert.equal(answer.headers.has('set-cookie'), mode === 'on');
    assert.deepEqual(calls, ['session', 'consent', 'guard', 'lease', 'flag:' + TICKET]);
  }
});

// OWN-37-AC1: the same for an owner's signing mail; what it writes is the remembered company.
const ownerSigningMailRoute = 'src/app/o/leases/signing/route.ts';
test('OWN-37-AC1 owner signing mail route: flag OFF for the company of the signing sets no cookie', async () => {
  for (const mode of ['off', 'on']) {
    const calls: string[] = [];
    const mod = compile(read(ownerSigningMailRoute), {
      'next/navigation': { redirect: () => assert.fail('signed in') }, '@/lib/signing-mail': requireHere('../lib/signing-mail'),
      '@/server/session': { readSession: async () => { calls.push('session'); return { orgId: ORG, kind: 'owner' }; } },
      '@/server/consent-gate': { requireCurrentConsent: async () => { calls.push('consent'); return null; } },
      '@/server/brand-v3': { brandV3EnabledForOrg: async (org: string) => { calls.push('flag:' + org); return mode === 'on'; } },
      '@/server/b017-custom-role-governance': { guardEffectiveSession: async (s: unknown) => { calls.push('guard'); return s; } },
      '@/server/signing-mail': { signingMailOwnerLease: async () => { calls.push('lease'); return { leaseId: UNIT, orgId: TICKET }; } },
      '@/server/errors': { logServerError: () => assert.fail('no failure') },
      '@/server/b064-notification-landing': requireHere('./b064-notification-landing'),
    });
    const answer = await (mod.GET as (r: Request) => Promise<Response>)(new Request(`https://app.test/o/leases/signing?caseId=${UNIT}&versionId=${UNIT}`));
    assert.equal(answer.headers.get('location'), `/o/leases/${UNIT}/esign?caseId=${UNIT}&versionId=${UNIT}&opened=1`);
    assert.equal(answer.headers.has('set-cookie'), mode === 'on');
    assert.deepEqual(calls, ['session', 'consent', 'guard', 'lease', 'flag:' + TICKET]);
  }
});

// TEN-58-AC1/AC2, Ron review r1: selecting a closed lease is a server-only GET transition.
const closedHandoverRoute = 'src/app/t/lease/closed-handover/route.ts';
function closedHandoverHarness(mode: string) {
  const calls: string[] = [];
  const session = { orgId: ORG, kind: 'tenant', leaseId: null };
  const step = (name: string) => { calls.push(name); if (mode === `${name}-throws`) throw Error(name); };
  const mod = compile(read(closedHandoverRoute), {
    '@/server/session': { readSession: async () => { step('session'); return mode === 'no-session' ? null : session; } },
    '@/server/consent-gate': { requireCurrentConsent: async (s: unknown, kind: string) => { step('consent'); assert.equal(s, session); assert.equal(kind, 'api'); return mode === 'consent-denied' ? new Response(null, {status:403}) : null; } },
    '@/server/brand-v3': { brandV3EnabledForOrg: async () => { step('brand'); return mode !== 'brand-off'; } },
    '@/server/b089-tenant-intent': { tenantIntentEnabledForOrg: async () => { step('intent'); return mode !== 'intent-off'; } },
    '@/server/b017-custom-role-governance': { guardEffectiveSession: async (s: unknown, key: unknown) => { step('guard'); assert.equal(key,null); return s; } },
    '@/server/tenant-lease-history': { tenantLatestClosedLeaseForHandover: async (s: unknown) => { step('reader'); assert.equal(s,session); return mode === 'unavailable' ? {state:'unavailable'} : {state:'ready',leaseId:mode === 'empty' ? null : UNIT}; } },
    '@/server/queries': { tenantLeases: async (s: unknown) => { step('current'); assert.equal(s,session); return mode === 'current-lease' ? [{lease_id:'current'}] : []; } },
    '@/server/handover': { assertTenantHandoverAdmitted: async (s: unknown, id: string) => { step('admission'); assert.deepEqual(s,{...session,leaseId:UNIT}); assert.equal(id,UNIT); } },
    // Use the exact production serializer, including public-origin cookie options.
    '@/server/b064-notification-landing': requireHere('./b064-notification-landing'),
  });
  const get = mod.GET as (r: Request) => Promise<Response>;
  // All request fields (including client-supplied lease IDs) are forbidden, even ON.
  const request = new Proxy({} as Request, {get: () => { assert.fail('closed selection read client input'); }});
  return { run: () => get(request), calls, session };
}

test('TEN-58 r1 closed selection: either flag OFF/failed lookup gives 404 after consent, without business/input reads or cookie', async () => {
  for (const mode of ['brand-off','brand-throws','intent-off','intent-throws']) {
    const h = closedHandoverHarness(mode), r = await h.run();
    assert.equal(r.status,404,mode); assert.equal(r.headers.get('set-cookie'),null);
    // Consent precedes flags, as in every other flag-gated tenant entry (review r2).
    assert.deepEqual(h.calls,mode.startsWith('brand') ? ['session','consent','brand'] : ['session','consent','brand','intent']);
  }
});

test('TEN-58 r1 closed selection: consent/current lease/reader/admission failures return empty page without cookie', async () => {
  for (const mode of ['no-session','session-throws','consent-denied','consent-throws','guard-throws','reader-throws','unavailable','empty','current-lease','current-throws','admission-throws']) {
    const h = closedHandoverHarness(mode), r = await h.run();
    assert.equal(r.status,303,mode); assert.equal(r.headers.get('location'),'/t/lease',mode);
    assert.equal(r.headers.get('set-cookie'),null,mode);
    if (mode.startsWith('consent')) assert.deepEqual(h.calls,['session','consent']);
    if (mode === 'current-lease') assert.equal(h.calls.includes('admission'),false);
  }
});

test('TEN-58 r1 closed selection: server choice, real notification cookie shape, admission before cookie', async () => {
  const h = closedHandoverHarness('ok'), r = await h.run();
  assert.equal(r.status,303); assert.equal(r.headers.get('location'),`/t/handover/${UNIT}`);
  const {landingResponse} = requireHere('./b064-notification-landing');
  assert.equal(r.headers.get('set-cookie'),landingResponse({location:'/',leaseCookie:UNIT},{}).headers.get('set-cookie'));
  assert.match(r.headers.get('set-cookie')!,/condola_lease=.*; Path=\/; SameSite=Lax/);
  assert.doesNotMatch(r.headers.get('set-cookie')!,/HttpOnly|Max-Age|Expires/i);
  assert.equal(r.headers.get('cache-control'),'private, no-store');
  assert.equal(r.headers.get('vary'),'Cookie');
  assert.equal(h.session.leaseId,null);
  assert.deepEqual(h.calls,['session','consent','brand','intent','guard','reader','current','admission']);
});

test('MGT-130 AC9 B071 S1 entry registry: all lazy services OFF/failed lookup and scope mismatch',async()=>{
 const b071=await import('./b071-renewal');
 const session={orgId:'10000000-0000-4000-8000-000000000001',liveOrgId:'10000000-0000-4000-8000-000000000001',environment:'live',userId:'actor',sessionId:'session',kind:'staff',role:'admin'} as import('./types').Session;
 const registry=[b071.readRenewal,b071.recordPartyIntent,b071.compareRenewalTerms,b071.saveRenewalTerms,b071.readRenewalPrefill,b071.openRenewalCreate];
 for(const admission of [async()=>false,async()=>{throw Error('lookup');}]) for(const entry of registry)
  await assert.rejects(entry(session,()=>assert.fail('input'),{admission,transaction:async()=>assert.fail('business')}),/errors.notFound/);
 for(const entry of registry) await assert.rejects(entry({...session,liveOrgId:'other'},()=>assert.fail('input'),{admission:async()=>assert.fail('flag')}),/errors.forbidden/);
});
test('MGT-130 AC9 renewal create action returns 404 before FormData or create on OFF',async()=>{
 const deny=()=>assert.fail('business or input');
 const action=compile(read('src/server/b071-renewal-actions.ts'),{
  'next/navigation':{notFound:()=>{throw Error('404');}},'next/cache':{revalidatePath:deny},
  './consent-gate':{requireCurrentConsent:async()=>{}},'./session':{getSession:async()=>({})},
  './b017-custom-role-governance':{guardEffectiveSession:deny},
  './b071-renewal':{requireRenewalAdmission:async()=>{throw new FlowError('errors.notFound');},openRenewalCreate:deny},
  './lease-form':{createRenewalLeaseFromForm:deny},'./errors':{FlowError},'../lib/b071-renewal':{RENEWAL_REPLY_KEYS:{}},
 });
 const form=new Proxy({},{get:deny});
 await assert.rejects((action.actionCreateRenewalLease as (p:unknown,f:unknown)=>Promise<unknown>)({error:''},form),/404/);
 await assert.rejects((action.actionOpenRenewalCreate as (p:unknown)=>Promise<unknown>)(form),/404/);
});

test('MGT-130 AC6 renewal form never reads linked client fields and OFF/failed admission never reads any input',async()=>{
 const money=await import('./money'),rules=await import('./lease-rules'),context=await import('./b071-renewal-context');
 const handoffId='10000000-0000-4000-8000-000000000001';
 for(const mode of ['on','off','failed']) {
  const compiledForm=compile(read('src/server/lease-form.ts'),{
   '@/server/b017-custom-role-governance':{guardEffectiveSession:async(s:unknown)=>s},
   './domain':{createLease:async(_s:unknown,input:{rentMajor:unknown;roomId:string;idempotencyKey:string},id:string)=>{
    assert.equal(mode,'on');assert.equal(id,handoffId);assert.equal(input.rentMajor,null);assert.equal(input.roomId,'');assert.equal(input.idempotencyKey,'');return {leaseId:ORG};
   }},'./lease-rules':rules,'./money':money,'./b071-renewal-context':context,
   './b071-renewal':{requireRenewalAdmission:async(s:unknown)=>{if(mode!=='on')throw new FlowError('errors.notFound');return s;}},
  });
  const run=(compiledForm.createRenewalLeaseFromForm as (s:unknown,lazy:()=>unknown)=>Promise<{leaseId:string}>)({},()=>{
   assert.equal(mode,'on');return {get:(field:string)=>{
    if(field==='renewalHandoffId')return handoffId;
    assert.ok(['splitMethod','billTotal','usage','rate','overrideReason','firstPeriodProrate'].includes(field),field);return null;
   }};
  });
  if(mode==='on')assert.equal((await run).leaseId,ORG);else await assert.rejects(run,/errors.notFound/);
 }
});

/** PLT-34-AC4: shared LINE OFF boundary, separate from brand-v3 and selected-portal admission. */
const ONE_LIFF_ENDPOINTS = [
 ["src/app/(line)/liff/route.ts", "GET"], ["src/app/api/line/entry/route.ts", "POST"], ["src/app/api/line/handoff/redeem/route.ts", "POST"], // Spec-Change: docs/plt59/fix2-handoff.md
 ["src/app/api/line/switch/route.ts", "GET"], ["src/app/api/line/switch/route.ts", "POST"],
 ["src/app/(line)/t/liff/route.ts", "GET"], ["src/app/(line)/o/liff/route.ts", "GET"], ["src/app/(line)/v/liff/route.ts", "GET"],
] as const;
test("PLT-34-AC4 shared/alias OFF and failed lookup precede every input, cookie, business read and write", async () => {
 const { createUnifiedLiffHandlers } = await import("./line/entry");
 const { createLineSwitchHandlers } = await import("./line/switch");
 const { createLegacyLiffAlias } = await import("./line/alias");
 const { createHandoffRedeemHandler } = await import("./line/invite-handoff-route");
 for (const failed of [false, true]) {
  const gate = async () => { if (failed) throw new Error("flag lookup failed"); return null; };
  const entries = createUnifiedLiffHandlers({ admission: gate, resolve: async () => { throw new Error("business read while OFF"); } });
  const switches = createLineSwitchHandlers({ admission: gate });
  const handlers = [entries.GET, entries.POST, switches.GET, switches.POST, createHandoffRedeemHandler({ admission: gate }),
   ...(["tenant", "owner", "vendor"] as const).map(persona => createLegacyLiffAlias(persona, { admission: async () => Boolean(await gate()), legacy: async () => { throw new Error("legacy work while OFF"); } }))];
  for (const handler of handlers) {
   const request = new Proxy({}, { get(_target, key) { throw new Error(`OFF read ${String(key)}`); } }) as Request;
   const response = await handler(request); assert.equal(response.status, 404); assert.equal(response.headers.get("set-cookie"), null);
   assert.doesNotMatch(await response.text(), /<script|line-bootstrap|line-confirm/);
  }
 }
});
test("PLT-34-AC4 new LINE entry handlers and changed aliases are complete in the OFF inventory", () => {
 const discovered: string[] = [];
 function routes(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
   const p = `${dir}/${entry.name}`; if (entry.isDirectory()) routes(p);
   else if (entry.name === "route.ts" && /unifiedLiffHandlers|lineSwitchHandlers|createLegacyLiffAlias|redeemHandoffHandler/.test(read(p))) {
    for (const match of read(p).matchAll(/export const (GET|POST)\s*=\s*(unifiedLiffHandlers|lineSwitchHandlers|createLegacyLiffAlias|redeemHandoffHandler)/g)) discovered.push(`${p}#${match[1]}`);
   }
  }
 }
 routes("src/app");
 assert.deepEqual(discovered.sort(), ONE_LIFF_ENDPOINTS.map(([file, method]) => `${file}#${method}`).sort());
});

test("PLT-34-AC4 initial shell sheet OFF or failed gate reads no cookies or identity data", async () => {
 for (const failed of [false, true]) {
  const fail = () => assert.fail("OFF accessed request or identity data");
  const helper = compile(read("src/server/line/shell-switch.ts"), {
   "next/headers": { cookies: fail },
   "./entry": { unifiedEntryAdmission: async () => { if (failed) throw new Error("lookup failed"); return null; } },
   "./login-routes": { browserProof: fail }, "./switch": { readLineSwitchView: fail },
  }).readLineSwitchForShell as () => Promise<unknown>;
  assert.equal(await helper(), null);
 }
 for (const file of ["src/app/t/layout.tsx", "src/app/o/layout.tsx", "src/components/v3/vendor/workbench-page.tsx"]) {
  assert.match(read(file), /\{\.\.\.await readLineSwitchForShell\((session|scope)\.orgId, "(tenant|owner|vendor)"\)\}/, file);
 }
});

// B-071 S2 / MGT-130 AC9 (design r2 §6 lane matrix): every S2 action, page, route, entry and the inherited
// [id]/layout.tsx branch. lease_renewal OFF, malformed or a failed lookup → 404 before params, FormData or any business
// read; brand_v3 OFF/failed → the legacy lane only (its own positive gate). Completeness: the action registry equals the
// module's exports, and every app file importing the lane module is listed here.
const B071_S2_ACTIONS = ["actionCompareRenewalTerms", "actionReadRenewal", "actionRecordRenewalIntent", "actionSaveRenewalTerms"] as const;
const B071_S2_LANE_FILES = ["src/app/m/leases/[id]/layout.tsx", "src/app/m/leases/[id]/renewal/page.tsx", "src/app/m/leases/new/renewal/[id]/page.tsx"] as const;
function b071Lane(mode: "off" | "malformed" | "throws" | "legacy" | "brand-throws" | "v3", calls: string[], path = "/m/leases/" + UNIT + "/renewal") {
  return compile(read("src/server/b071-renewal-lane.ts"), {
    react: { cache: <T,>(fn: T) => fn },
    "next/headers": { headers: async () => { calls.push("path"); return new Headers({ "x-pathname": path }); } },
    "./session": { getSession: async () => { calls.push("session"); return { orgId: ORG, kind: "staff", role: "admin" }; } },
    "./db": { query: async (sql: string, args: unknown[]) => {
      calls.push("renewal-flag"); assert.match(sql, /key='lease_renewal'/); assert.deepEqual(args, [ORG]);
      if (mode === "throws") throw Error("lookup");
      return { rows: [{ on: mode !== "off" && mode !== "malformed" }] };
    } },
    "./brand-v3": { brandV3EnabledForOrg: async () => { calls.push("brand"); return brandV3EnabledForOrg(ORG, { BRAND_V2: "true" }, async () => { if (mode === "brand-throws") throw Error("lookup"); return mode === "v3"; }, async () => true); } },
  });
}
test("B-071 S2 lane predicate: strict lease_renewal (OFF/malformed/throwing → off, no brand read); brand OFF/throwing → legacy; both → v3", async () => {
  for (const [mode, lane] of [["off", "off"], ["malformed", "off"], ["throws", "off"], ["legacy", "legacy"], ["brand-throws", "legacy"], ["v3", "v3"]] as const) {
    const calls: string[] = [];
    assert.equal(await (b071Lane(mode, calls).renewalLane as (org: string) => Promise<string>)(ORG), lane, mode);
    assert.deepEqual(calls, ["renewal-flag", ...(lane === "off" ? [] : ["brand"])], mode);
  }
  // The SQL keeps the strict allowlist semantics of app.b071_enabled and the legacy gate (every element a UUID string).
  const sql = (await import("./b071-renewal-lane")).LEASE_RENEWAL_FLAG_SQL;
  assert.match(sql, /jsonb_typeof\(item\.value\)<>'string'/); assert.match(sql, /feature_flags->'lease_renewal'='true'::jsonb/);
  assert.equal((b071Lane("v3", []).renewalLane as (org: string) => Promise<string>)("not-a-uuid") instanceof Promise, true);
  assert.equal(await (b071Lane("v3", []).renewalLane as (org: string) => Promise<string>)("not-a-uuid"), "off");
});
test("B-071 S2 actions registry: lane off/failed or legacy → notFound after consent → session → lane, before admission or any input", async () => {
  const exported = [...read("src/server/b071-renewal-ui-actions.ts").matchAll(/^export async function (\w+)/gm)].map(m => m[1]).sort();
  assert.deepEqual(exported, [...B071_S2_ACTIONS].sort(), "every B-071 S2 action is in the flag-OFF registry");
  for (const mode of ["off", "malformed", "throws", "legacy", "brand-throws"] as const) {
    const calls: string[] = [];
    const die = () => assert.fail("admission, input or business access while OFF");
    const actions = compile(read("src/server/b071-renewal-ui-actions.ts"), {
      "next/navigation": { notFound: () => { calls.push("404"); throw Error("NEXT_NOT_FOUND"); } },
      "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "./session": { getSession: async () => { calls.push("session"); return { orgId: ORG, kind: "staff", role: "admin" }; } },
      "./b017-custom-role-governance": { guardEffectiveSession: die }, "./errors": { FlowError },
      "./b071-renewal-lane": b071Lane(mode, calls),
      "./b071-renewal": { requireRenewalAdmission: die },
      "./b071-renewal-ui": { compareRenewalTermsFor: die, loadRenewalState: die, recordRenewalIntentFor: die, saveRenewalTermsFor: die },
    });
    for (const name of B071_S2_ACTIONS) {
      calls.length = 0;
      await assert.rejects((actions[name] as (input: unknown) => Promise<unknown>)(new Proxy({}, { get: die })), /NEXT_NOT_FOUND/);
      assert.deepEqual(calls, ["consent", "session", "renewal-flag", ...(mode === "legacy" || mode === "brand-throws" ? ["brand"] : []), "404"], `${name} ${mode}`);
    }
  }
});
test("B-071 S2 pages, entry and inherited layout branch: OFF reads no params, no lease/e-sign data and adds no entry", async () => {
  const importsLane = walk("src/app").filter(p => /\.tsx?$/.test(p) && /b071-renewal-lane/.test(read(p))).sort();
  assert.deepEqual(importsLane, [...B071_S2_LANE_FILES].sort(), "every app file selecting the B-071 lane is in this registry");
  const params = (calls: string[]) => ({ then: (resolve: (v: unknown) => void) => { calls.push("params"); resolve({ id: UNIT }); } });
  for (const mode of ["off", "malformed", "throws"] as const) {
    // Host page: one lane decision, notFound, no params and no legacy reader.
    const calls: string[] = [];
    const host = compile(read("src/app/m/leases/[id]/renewal/page.tsx"), {
      "@/components/link": { default: () => null }, "next/navigation": { notFound: () => { calls.push("404"); throw Error("NEXT_NOT_FOUND"); } },
      "@/components/renewal-comparison": { RenewalComparison: () => assert.fail("legacy UI while OFF") }, "@/i18n/renewal": { renewalCopy: () => ({}) },
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "@/server/renewal-comparison": { renewalComparisonView: () => assert.fail("legacy read while OFF") },
      "@/server/session": { getSession: async () => { calls.push("session"); return { orgId: ORG, kind: "staff", role: "admin" }; } },
      "@/server/b071-renewal-lane": b071Lane(mode, calls), "@/components/v3/m/renewal/page": { RenewalPageV3: () => assert.fail("v3 while OFF") },
      "@/server/mgt180-old-routes": { mgt180RenewalOldRoute: () => assert.fail("MGT-180 redirect while OFF") },
    });
    await assert.rejects((host.default as (p: unknown) => Promise<unknown>)({ params: params(calls) }), /NEXT_NOT_FOUND/);
    assert.deepEqual(calls, ["consent", "session", "renewal-flag", "404"], `host ${mode}`);
    // Wizard adapter route: withPageFlagGate → notFound before params.
    calls.length = 0;
    const gateMocks = {
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "@/server/session": { getSession: async () => { calls.push("session"); return { orgId: ORG, kind: "staff", role: "admin" }; } },
      "next/navigation": { notFound: () => { calls.push("404"); throw Error("NEXT_NOT_FOUND"); } },
      "@/server/flag-gate": { FLAG_GATE },
    };
    const wizard = compile(read("src/app/m/leases/new/renewal/[id]/page.tsx"), {
      ...gateMocks, "@/server/b071-renewal-lane": b071Lane(mode, calls),
      "@/components/v3/m/renewal/wizard": { RenewalWizardPage: () => assert.fail("wizard while OFF") },
    });
    assert.equal((wizard.default as Record<symbol, unknown>)[FLAG_GATE], "lease_renewal");
    await assert.rejects((wizard.default as (p: unknown) => Promise<unknown>)({ params: params(calls) }), /NEXT_NOT_FOUND/);
    assert.deepEqual(calls, ["consent", "session", "renewal-flag", "404"], `wizard ${mode}`);
    // Inherited [id]/layout.tsx: the static renewal route identity returns the page alone before params or e-sign reads.
    calls.length = 0;
    const layout = compile(read("src/app/m/leases/[id]/layout.tsx"), {
      "next/navigation": { notFound: () => assert.fail("layout 404") },
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "@/server/session": { getSession: async () => assert.fail("layout session read while OFF") },
      "@/server/esign/access": { EsignUnavailable: class extends Error {}, esignEnabled: () => true, management: () => assert.fail("management while OFF"), esignAvailableFor: async () => assert.fail("e-sign read while OFF") },
      "@/server/esign/flow": { esignFlow: { list: async () => assert.fail("lease e-sign data while OFF") } },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => assert.fail("layout brand read while OFF") },
      "@/components/esign-section": { EsignSection: () => null }, "@/server/paper-contract-v3": { paperContractAvailableFor: async () => assert.fail("paper read while OFF") },
      "@/server/b071-renewal-lane": b071Lane(mode, calls),
    });
    const out = await (layout.default as (p: unknown) => Promise<React.ReactNode>)({ children: <p>page</p>, params: params(calls) });
    assert.equal(renderToStaticMarkup(<>{out}</>), "<p>page</p>");
    assert.deepEqual(calls, ["consent", "path", "session", "renewal-flag"], `layout ${mode}`);
    // Lease page entry: no entry, no renewal read, no legacy reader.
    calls.length = 0;
    const entry = compile(read("src/components/v3/m/renewal/entry.tsx"), {
      react: React, "@/components/link": { default: () => assert.fail("entry while OFF") },
      "../../../renewal-comparison-entry": { RenewalComparisonEntry: () => assert.fail("legacy entry while OFF") },
      "../../../../server/b071-renewal-lane": b071Lane(mode, calls),
      "../../../../server/b071-renewal": { readRenewal: () => assert.fail("renewal read while OFF") },
      "../../../../i18n/lanes/brand-v3-renewal": { renewalV3Copy: () => ({ entry: "續約" }) },
    });
    assert.equal(await (entry.RenewalEntry as (p: unknown) => Promise<unknown>)({ session: { orgId: ORG, kind: "staff", role: "admin" }, leaseId: UNIT }), null);
    assert.deepEqual(calls, ["renewal-flag"], `entry ${mode}`);
  }
  assert.match(read("ops/flags.yaml"), /^  lease_renewal:$/m);
  assert.match(read("ops/flags.yaml"), /lease_renewal:\n(?:    .+\n)*    default: false\n/);
});

// components-basic-spec §8 / Codex r1 finding 1 on #7: the components gallery's INHERITED /m layout branch. With
// brand_v3 OFF, a failed lookup or a session that is not a native company administrator, /m/settings/components
// stops in the layout after session, path and consent: no cookie, permission, chrome, trial or other business read.
// Admitted, the layout continues exactly as for any v3 page. Every other path runs the layout as before the edit
// (src/server/kit-gallery-reviewed-edits.ts; byte-for-byte reversal proven in src/server/brand-v3-kit.test.tsx).
async function runManagerLayout(source: string, path: string, session: Record<string, unknown>, flag: "on" | "off" | "throw") {
  const calls: string[] = [];
  const allowed = new Map<string, Record<string, unknown>>([
    ["@/server/session", { getSession: async () => { calls.push("session"); return session; } }],
    ["next/headers", {
      headers: async () => { calls.push("headers"); return { get: () => path }; },
      cookies: async () => { calls.push("BUSINESS:cookies"); return { get: () => undefined }; },
    }],
    ["next/navigation", {
      notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); },
      redirect: (to: string) => { calls.push(`redirect:${to}`); throw new Error("NEXT_REDIRECT"); },
    }],
    ["@/server/consent-gate", { requireCurrentConsent: async () => { calls.push("consent"); } }],
    ["@/server/brand-v3", { brandV3EnabledForOrg: (orgId: string) => brandV3EnabledForOrg(orgId, {}, async () => {
      calls.push("flag");
      if (flag === "throw") throw new Error("flag lookup failed");
      return flag === "on";
    }, async () => true) }],
    ["@/server/perms", { can: () => true, hasPersonalReminders: () => false, noPermHref: () => { calls.push("BUSINESS:permission"); return null; } }],
    ["@/server/queries", { loadManagerChrome: async () => { calls.push("BUSINESS:loadManagerChrome"); return { flags: {}, firm: { name: "fixture" }, badge: { pending: 0, tickets: 0 } }; } }],
    ["@/server/company-switches", { loadShellV3: async () => { calls.push("BUSINESS:loadShellV3"); return { flags: {}, firm: { name: "fixture" }, badge: { pending: 0, tickets: 0 } }; } }],
    ["@/server/b056-trial", { trialBannerFor: async () => { calls.push("BUSINESS:trialBannerFor"); return null; } }],
    ["@/server/b059-maint-unit-assign", { maintUnitAssignEnabledForOrg: async () => { calls.push("BUSINESS:maintUnitAssign"); return false; } }],
    ["@/server/demo", { demoModeEnabled: () => false }],
    ["@/build-info", { BUILD_SHA: "fixture" }],
    ["@/i18n/lanes/brand-v3", { shellTodayTitle: () => "fixture" }],
    ["@/server/nav-v3", { areasFor: () => [], tabsFor: () => [] }],
    ["@/components/v3/shell/manager-shell", { ManagerShellV3: () => null }],
    // B-074 R6-FAB: pure, from the session already admitted (no read).
    ["@/server/b074-quick-action-access", { loadQuickActions: async () => [] }],
    ["@/server/staff-bell-v4", { staffBellV4: async () => false }],
    ["@/server/bank-menu-v4", { bankMenuOffV4: async () => false }],
    ["@/server/lease-menu", { leaseListClosed: async () => false }],
    ["@/server/owner-group-setup", { ownerGroupMenu: async () => false }],
    ["@/components/chrome", { Sidebar: () => null, TaskPanel: () => null }],
    ["@/components/b056-trial-banner", { TrialBanner: () => null }],
  ]);
  const layout = compile(source, (name: string) => ["react", "react/jsx-runtime"].includes(name) ? requireHere(name)
    : recordingDependency(name, calls, allowed.get(name))).default as (props: { children: React.ReactNode }) => Promise<unknown>;
  calls.length = 0;
  let outcome = "rendered";
  try { await layout({ children: null }); } catch (error) { outcome = (error as Error).message; }
  return { calls, outcome };
}

test("components gallery (inherited /m layout branch): brand_v3 OFF, a failed lookup or a non-admin 404 before any cookie, permission or business read", async () => {
  const layout = read("src/app/m/layout.tsx");
  const staffSession = (role: string, extra: Record<string, unknown> = {}) => ({ kind: "staff", role, orgId: ORG, liveOrgId: ORG, environment: "live", locale: "zh-TW", name: "fixture", ...extra });
  for (const path of ["/m/settings/components", "/m/settings/components/"]) {
    for (const flag of ["off", "throw"] as const) {
      const { calls, outcome } = await runManagerLayout(layout, path, staffSession("admin"), flag);
      assert.equal(outcome, "NEXT_NOT_FOUND", `${path} ${flag}`);
      assert.deepEqual(calls, ["session", "headers", "consent", "flag", "notFound"], `${path} ${flag}`);
    }
    for (const session of [staffSession("manager"), staffSession("accountant"), staffSession("maintenance"), staffSession("admin", { customRole: { assigned: true, nativeRole: "admin" } })]) {
      const { calls, outcome } = await runManagerLayout(layout, path, session, "on");
      assert.equal(outcome, "NEXT_NOT_FOUND", JSON.stringify(session));
      assert.deepEqual(calls, ["session", "headers", "consent", "notFound"], `${JSON.stringify(session)}: refused on the session alone, no flag read`);
    }
    // Admitted: the layout goes on as for any v3 page; every business read comes after admission.
    const admitted = await runManagerLayout(layout, path, staffSession("admin"), "on");
    assert.equal(admitted.outcome, "rendered");
    assert.deepEqual(admitted.calls.slice(0, 4), ["session", "headers", "consent", "flag"]);
    // Spec-Change: MGT-193 — the 3.0 shell reads the company's name with its switches, not the older menu's counts.
    assert.ok(admitted.calls.includes("BUSINESS:loadShellV3"));
  }
  // Every other path (including neighbours of the gallery) never takes the branch: same calls and outcome as the layout
  // without the reviewed edit, for every flag state and role.
  const base = withoutKitGalleryLayoutEdit(layout);
  for (const path of ["/m", "/m/settings", "/m/settings/components-x", "/m/settings/components/x", "/m/assign"]) {
    for (const flag of ["on", "off", "throw"] as const) for (const role of ["admin", "manager", "maintenance"]) {
      const head = await runManagerLayout(layout, path, staffSession(role), flag), before = await runManagerLayout(base, path, staffSession(role), flag);
      assert.deepEqual(head, before, `${path} ${flag} ${role}`);
    }
  }
  // The defect this branch closes (Codex r1 #1): without it, the OFF gallery path reached cookies, chrome and trial reads.
  const unfixed = await runManagerLayout(base, "/m/settings/components", staffSession("admin"), "off");
  for (const read of ["BUSINESS:cookies", "BUSINESS:loadManagerChrome", "BUSINESS:trialBannerFor"]) assert.ok(unfixed.calls.includes(read), read);
});

// B-041 S-a2.4 (PLT-34; DESIGN-r3 §5 switcher endpoints, §6 OFF behaviour, §10 OFF parity / registry). Both account
// context routes are gated by multi_login_context: OFF, a malformed setting, an account with no allowlisted grant or a
// throwing lookup answer 404 before the request body is read, with no write, session touch or audit statement.
const B041_ACCOUNT_ROUTES = [
  { path: "src/app/api/account/context/route.ts", method: "POST" },
  { path: "src/app/api/account/contexts/route.ts", method: "GET" },
] as const;
test("B-041 S-a2.4 account context registry: multi_login_context OFF or a failed lookup is 404 before input, no write or audit", async () => {
  const { createAccountContextHandlers, MULTI_LOGIN_CONTEXT_FLAG } = await import("./b041-account-context");
  const { buildStoredConsent } = await import("./consent");
  assert.equal(MULTI_LOGIN_CONTEXT_FLAG, "multi_login_context");
  assert.deepEqual(walk("src/app/api/account").filter(p => p.endsWith("/route.ts")).sort(), B041_ACCOUNT_ROUTES.map(r => r.path).sort());
  const loaded: Record<string, Record<string, unknown>> = {
    "src/app/api/account/context/route.ts": await import("../app/api/account/context/route"),
    "src/app/api/account/contexts/route.ts": await import("../app/api/account/contexts/route"),
  };
  for (const route of B041_ACCOUNT_ROUTES) {
    const mod = loaded[route.path];
    assert.equal(mod.dynamic, "force-dynamic", route.path);
    const methods = Object.keys(mod).filter(key => typeof mod[key] === "function");
    assert.deepEqual(methods, [route.method], `${route.path}: one exported method`);
    assert.equal((mod[route.method] as Record<symbol, unknown>)[FLAG_GATE], "multi_login_context", route.path);
  }
  assert.match(read("ops/flags.yaml"), /^  multi_login_context:$/m);
  assert.match(read("ops/flags.yaml"), /multi_login_context:\n(?:    .+\n)*    default: false\n/);
  const settings: [string, unknown][] = [["off", { enabled: false, allowed_org_ids: [ORG] }], ["string true", { enabled: "true", allowed_org_ids: [ORG] }],
    ["bad allowlist", { enabled: true, allowed_org_ids: [ORG, 1] }], ["empty allowlist", { enabled: true, allowed_org_ids: [] }],
    ["no allowlisted grant", { enabled: true, allowed_org_ids: [ORG] }], ["missing row", undefined], ["lookup throws", "throw"]];
  // Review r1 #1 (DESIGN-r3 §5/§6): a cross-origin POST is also a 404 while the flag is closed; Origin is read after it.
  for (const [label, setting] of settings) for (const route of B041_ACCOUNT_ROUTES) for (const origin of route.method === "POST" ? [URL, "http://evil.example"] : [URL]) {
    const sql: string[] = [], logs: string[] = [];
    const handlers = createAccountContextHandlers({
      log: tag => { logs.push(tag); },
      db: async fn => fn({ query: (async (text: string) => {
        sql.push(text);
        if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return { rows: [] };
        if (text.includes("FROM public.auth_sessions s")) return { rows: [{ session_id: UNIT, user_id: UNIT, consent: buildStoredConsent("signup") }] };
        if (text.includes("platform_settings")) {
          if (setting === "throw") throw new Error("lookup failed");
          return { rows: setting === undefined ? [] : [{ value: setting }] };
        }
        if (text.includes("b041_account_grants")) return { rows: [] }; // the account holds no grant in an allowlisted company
        throw new Error(`unexpected statement: ${text}`);
      }) as unknown as import("pg").Client["query"] }),
    });
    const stream = { pulls: 0 };
    const body = new ReadableStream<Uint8Array>({ pull(controller) { stream.pulls++; controller.enqueue(encode("{}")); controller.close(); } }, { highWaterMark: 0 });
    const request = new Request(`${URL}${route.path.slice("src/app".length, -"/route.ts".length)}`, { method: route.method,
      headers: { Cookie: "condola_session=token", Origin: origin, "Content-Type": "application/json" },
      ...(route.method === "POST" ? { body, duplex: "half" } : {}) } as RequestInit & { duplex?: "half" });
    const response = await handlers[route.method](request);
    const what = `${route.path} ${label} origin=${origin}`;
    assert.equal(response.status, 404, what);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [], what);
    assert.deepEqual([request.bodyUsed, stream.pulls], [false, 0], `${what}: no body read`);
    assert.deepEqual(sql.filter(text => /\b(INSERT|UPDATE|DELETE)\b|audit_log|FOR (UPDATE|SHARE|KEY SHARE)/i.test(text)), [], `${what}: no write, lock or audit`);
    assert.equal(sql[0], "BEGIN READ ONLY", `${what}: the gate runs read only`);
    assert.deepEqual(logs, setting === "throw" ? ["b041-account-context-flag"] : [], `${what}: a failed lookup is logged once`);
  }
});

// B-065 P2-A has an existing vendor-account workbench/P1 gateway, not a member Session. Test the actual
// route's admission ordering independently rather than pretending it uses the staff/tenant brand_v3 wrapper.
test("B065 account stamp POST: OFF, failed gate lookup and missing account read no request input or writer", async () => {
  const file = "src/app/api/vendor-account/stamp/route.ts";
  for (const state of ["off", "other", "anonymous", "consent", "throw", "p1-off", "no-cookie", "cross-org"] as const) {
    let viewReads = 0;
    const accessCalls: unknown[][] = [];
    let unexpected = 0;
    const preferredOrg = state === "cross-org" ? UNIT : ORG;
    const forbidden = () => { unexpected++; throw new Error(`unexpected work ${state}`); };
    const { POST } = compile(read(file), {
      "@/server/auth": { SESSION_COOKIE: "session" },
      "@/server/org-scope": { ORG_COOKIE: "org" },
      "@/server/vendor-workbench": {
        cookieFrom: requireHere("./vendor-workbench").cookieFrom,
        vendorWorkbenchAccess: async (credential: string, org: string) => {
          accessCalls.push([credential, org]);
          if (state === "cross-org") return { state: "off" };
          if (state === "throw") throw new Error("flag lookup unavailable");
          if (state === "p1-off") return { state: "on", scope: { orgId: ORG } };
          if (state === "no-cookie") return forbidden();
          return { state };
        },
      },
      "@/server/b065-stamp": { vendorStampView: async () => { viewReads++; throw new FlowError("errors.forbidden"); }, saveVendorStamp: forbidden },
      "@/server/b065-stamp-generator": { generateVendorStamp: forbidden, StampGenerationError: Error },
      "@/server/b065-account-stamp": { generateAccountStamp: forbidden, parseAccountStampRequest: forbidden },
      "@/server/http-body": { readCapped: forbidden },
      "@/server/errors": { FlowError },
    }) as { POST: (request: Request) => Promise<Response> };
    const request = { headers: { get(name: string) {
      if (name !== "cookie") return forbidden();
      return state === "no-cookie" ? null : `session=synthetic; org=${preferredOrg}`;
    } }, get body() { return forbidden(); }, get url() { return forbidden(); } } as unknown as Request;
    const response = await POST(request);
    assert.deepEqual(accessCalls, state === "no-cookie" ? [] : [["synthetic", preferredOrg]], state);
    assert.equal(response.status, 404, state); assert.equal(await response.text(), "", state);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store", state);
    assert.equal(viewReads, state === "p1-off" ? 1 : 0, state);
    assert.equal(unexpected, 0, state);
  }
});

test("B065 account stamp POST admitted input is one request ID, bounded, same-origin, status-only result", async () => {
  const file = "src/app/api/vendor-account/stamp/route.ts";
  const uuid = "00000000-0000-4000-8000-000000000001";
  const scope = { orgId: ORG, view: { state: "none" } };
  let admitted = 0, parsed = 0, generated = 0, saves = 0;
  let denySave = false;
  const accessCalls: unknown[][] = [], viewCalls: unknown[][] = [], saveCalls: unknown[][] = [];
  const helpers = requireHere("./b065-account-stamp") as typeof import("./b065-account-stamp");
  const { POST } = compile(read(file), {
    "@/server/auth": { SESSION_COOKIE: "session" }, "@/server/org-scope": { ORG_COOKIE: "org" },
    "@/server/vendor-workbench": { cookieFrom: requireHere("./vendor-workbench").cookieFrom,
      vendorWorkbenchAccess: async (credential: string, org: string) => {
        admitted++; accessCalls.push([credential, org]); return { state: "on", scope };
      } },
    "@/server/b065-stamp": { vendorStampView: async (credential: string, org: string) => {
      viewCalls.push([credential, org]);
      return { state:"none", status:"needs_stamp", current:null, consents:[], inputsFit:true,
        inputs:{name:"Synthetic",tax_id:"00000000",representative:null,address:null,phone_e164:null}, inputsSha256:"a".repeat(64) };
      },
      saveVendorStamp: async (credential: string, orgId: string, input: {requestId:string}) => {
        saveCalls.push([credential, orgId]);
        saves++; assert.equal(credential,"synthetic"); assert.equal(orgId, ORG); assert.equal(input.requestId, uuid);
        if (denySave) throw new FlowError("errors.forbidden");
        return {status:"recorded",version:7,sha256:"a".repeat(64),replayed:false};
      } },
    "@/server/b065-stamp-generator": { generateVendorStamp: async () => { generated++; return {svg:"synthetic",inputsSha256:"a".repeat(64),fontId:"test",generatorVersion:"test",fallbackCodepoints:[]}; }, StampGenerationError: Error },
    "@/server/b065-account-stamp": { ...helpers, parseAccountStampRequest: (value:unknown) => { parsed++; return helpers.parseAccountStampRequest(value); } },
    "@/server/http-body": requireHere("./http-body"), "@/server/errors": { FlowError },
  }) as {POST: (request:Request)=>Promise<Response>};
  const request = (body:string, origin=URL, contentType="application/json") => new Request(`${URL}/api/vendor-account/stamp`, {method:"POST",headers:{origin,"content-type":contentType,cookie:`session=synthetic; org=${UNIT}`},body});
  assert.equal((await POST(request(JSON.stringify({requestId:uuid}), "http://other.test"))).status,403);
  assert.equal((await POST(request(JSON.stringify({requestId:uuid}),URL,"text/plain"))).status,415);
  assert.equal((await POST(request(" ".repeat(257)))).status,413);
  assert.equal((await POST(request(JSON.stringify({requestId:uuid, orgId:ORG})))).status,400);
  assert.equal(admitted,4); assert.equal(parsed,1); assert.equal(generated,0); assert.equal(saves,0);
  const success = await POST(request(JSON.stringify({requestId:uuid})));
  assert.equal(success.status,200); assert.deepEqual(await success.json(),{status:"recorded"});
  assert.equal(generated,1); assert.equal(saves,1); assert.equal(success.headers.get("Cache-Control"),"private, no-store");
  // A single-org workbench may fall back from the cookie preference; only the admitted scope reaches P1.
  assert.deepEqual(accessCalls, Array.from({length: 5}, () => ["synthetic", UNIT]));
  assert.deepEqual(viewCalls, Array.from({length: 5}, () => ["synthetic", ORG]));
  assert.deepEqual(saveCalls, [["synthetic", ORG]]);
  denySave = true;
  const refused = await POST(request(JSON.stringify({requestId:uuid})));
  assert.equal(refused.status, 404);
  assert.equal(await refused.text(), "");
  assert.equal(refused.headers.get("Cache-Control"), "private, no-store");
  assert.equal(admitted, 6); assert.equal(generated, 2); assert.equal(saves, 2);
  assert.deepEqual(saveCalls, [["synthetic", ORG], ["synthetic", ORG]]);
});

test("B065 VEN-18 account stamp page: workbench and P1 denials, admitted scope and rendering states", async () => {
  const stamp = requireHere("./b065-stamp") as typeof import("./b065-stamp");
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="1" y="1" width="98" height="98" fill="#B31B1B"/></svg>';
  const none: import("./b065-stamp").StampView = { state: "none", status: "needs_stamp", inputs: null,
    inputsFit: true, inputsSha256: null, current: null, consents: [] };
  const generated: typeof none = { ...none, state: "generated", status: "needs_consent",
    current: { source: "generated", version: 1, svg, sha256: stamp.stampSha256(svg), sealId: null, consented: false, createdAt: "2026-12-01T00:00:00Z" } };
  for (const state of ["off", "cross-org", "p1-off", "non-exempt", "none", "generated", "hidden", "error"] as const) {
    const calls: unknown[][] = [];
    const preferredOrg = state === "cross-org" || state === "generated" ? UNIT : ORG;
    const notFound = () => { throw new Error("NEXT_NOT_FOUND"); };
    const paths = requireHere("../lib/vendor-workbench-paths");
    const workbench = requireHere("../components/v3/vendor/workbench");
    const workbenchRoute = compile(read("src/components/v3/vendor/workbench-page.tsx"), {
      "../../../server/line/shell-switch": {}, "next/navigation": { notFound },
      "../../../lib/vendor-workbench-paths": paths,
      "../../../server/vendor-workbench": { currentVendorWorkbench: async () => {
        calls.push(["workbench", preferredOrg]);
        return state === "off" || state === "cross-org" ? { state: "off" }
          : { state: "on", scope: { orgId: ORG, name: "Synthetic", company: "Synthetic company" } };
      } },
      "./account-sync": {}, "../../../server/vendor-notification-access": {}, "./workbench-shell": {}, "./workbench": workbench,
    });
    const { default: Page } = compile(read("src/app/vendor-account/account/stamp/page.tsx"), {
      "next/headers": { cookies: async () => ({ get: (key: string) => key === "session" ? { value: "synthetic" } : key === "org" ? { value: preferredOrg } : undefined }) },
      "next/navigation": { notFound },
      "@/components/v3/vendor/workbench-page": workbenchRoute,
      "@/components/v3/vendor/workbench-shell": { VendorShellV3: ({ children }: { children: React.ReactNode }) => <main>{children}</main> },
      "@/server/vendor-notification-access": { vendorBellAdmitted: async (orgId: string) => { calls.push(["bell", orgId]); return false; } },
      "@/server/auth": { SESSION_COOKIE: "session" },
      "@/server/b065-vendor-activation": { vendorIssuerType: async (credential: string, orgId: string) => {
        calls.push(["issuer", credential, orgId]); return state === "non-exempt" ? "invoice_business" : "exempt_business";
      } },
      "@/server/session": { requestPrefs: async () => ({ locale: "zh-TW" }) },
      "@/i18n/lanes/brand-v3-vendor-activation": requireHere("../i18n/lanes/brand-v3-vendor-activation"),
      "@/components/v3/vendor/account-stamp": requireHere("../components/v3/vendor/account-stamp"),
      "@/components/v3/vendor/vendor-activation": requireHere("../components/v3/vendor/vendor-activation"),
      "@/components/v3/vendor/workbench": workbench,
      "@/server/b065-stamp": { vendorStampView: async (credential: string, orgId: string) => {
        calls.push(["view", credential, orgId]);
        if (state === "p1-off") throw new FlowError("errors.forbidden");
        if (state === "error") throw new Error("read unavailable");
        return state === "none" ? none : state === "hidden" ? { ...generated, current: { ...generated.current!, source: "uploaded" } } : generated;
      } },
      "@/server/b065-account-stamp": requireHere("./b065-account-stamp"),
      "@/server/errors": { FlowError }, "@/lib/vendor-workbench-paths": paths,
    }) as { default: () => Promise<React.ReactElement> };
    const expected: unknown[][] = [["workbench", preferredOrg]];
    if (state === "off" || state === "cross-org") {
      await assert.rejects(Page(), /NEXT_NOT_FOUND/);
    } else {
      expected.push(["issuer", "synthetic", ORG]);
      if (state === "non-exempt") await assert.rejects(Page(), /NEXT_NOT_FOUND/);
      else {
        expected.push(["view", "synthetic", ORG]);
        if (state === "p1-off") await assert.rejects(Page(), /NEXT_NOT_FOUND/);
        else {
          const html = renderToStaticMarkup(await Page());
          expected.push(["bell", ORG]);
          assert.match(html, /<h1[^>]*>印章<\/h1>/);
          if (state === "none") {
            assert.match(html, /尚無印章/); assert.match(html, /產生印章/);
            assert.doesNotMatch(html, /account-stamp-preview|重新產生/);
          } else if (state === "generated") {
            assert.match(html, /account-stamp-preview/); assert.match(html, /重新產生/); assert.match(html, /尚無同意紀錄/);
          } else if (state === "hidden") {
            assert.doesNotMatch(html, /account-stamp-preview|產生印章|重新產生|同意紀錄/);
          } else {
            assert.match(html, /再試一次/); assert.match(html, /href="\/vendor-account\/account\/stamp"/);
            assert.doesNotMatch(html, /account-stamp-preview|產生印章|重新產生/);
          }
        }
      }
    }
    assert.deepEqual(calls, expected, state);
  }
});

// #324: primary remains legacy-eligible; only co-tenant admission requires the strict opt-in.
// Recording connection exercises the server helper with synthetic parameters. Actual write-free
// issue, web, LINE and resend fixtures are covered by the corresponding disposable integration files.
test("B005 #324 co-tenant portal flag OFF and failed lookup stop at the eligibility read", async () => {
  const issue = read("src/server/portal-invite.ts");
  const issueStart = issue.indexOf("export async function issuePortalInvite");
  const issueGate = issue.indexOf("portalTenantPartyAllowedOn(client",issueStart);
  assert.ok(issueGate>issueStart && issueGate<issue.indexOf("const login = ",issueStart),
    "co-tenant issue must use the default-off eligibility gate before business work");
  const gate = compile(read("src/server/portal-tenant-gate.ts"), {}) as unknown as typeof import("./portal-tenant-gate");
  for (const failure of [false, true]) {
    const calls: string[] = [];
    const c = { query: async (sql: string, params: unknown[]) => {
      calls.push(sql);
      assert.deepEqual(params, ["org", "lease", "contact"]);
      assert.match(sql, /lp\.role='primary' OR \(lp\.role='co_tenant' AND o\.feature_flags->'cotenant_portal_invite'='true'::jsonb\)/);
      if (failure) throw new Error("fixture lookup failure");
      return { rows: [] };
    } } as unknown as Pick<import("pg").Client,"query">;
    if (failure) await assert.rejects(gate.portalTenantPartyAllowedOn(c,"org","lease","contact"));
    else assert.equal(await gate.portalTenantPartyAllowedOn(c,"org","lease","contact"),false);
    assert.equal(calls.length,1);
    assert.doesNotMatch(calls[0], /\b(INSERT|UPDATE|DELETE)\b|audit_log/i);
  }
  const registry = read("ops/flags.yaml");
  assert.match(registry,/cotenant_portal_invite:\n[\s\S]*?default: false/);
  const line = read("src/server/line/login-link.ts");
  const creation = line.slice(line.indexOf("export async function createLineFlow"),line.indexOf("export async function admitFlow"));
  assert.ok(creation.indexOf("portalTenantPartyAllowedOn")>=0 && creation.indexOf("portalTenantPartyAllowedOn")<creation.indexOf("await admit(c,"));
  const admission = line.slice(line.indexOf("export async function admitFlow"),line.indexOf("export async function verifyFlowOn"));
  assert.ok(admission.indexOf("portalTenantPartyAllowedOn")>=0 && admission.indexOf("portalTenantPartyAllowedOn")<admission.indexOf("await admit(c,"));
  const accept = line.slice(line.indexOf("export async function acceptLineLink"));
  assert.ok(accept.indexOf("portalTenantPartyAllowedOn")>=0 && accept.indexOf("portalTenantPartyAllowedOn")<accept.indexOf("await verifyFlowOn"));
});

test("B005 #324 manager primary party lock does not require org admin; co-tenant pins only its flag", async () => {
  const gate = compile(read("src/server/portal-tenant-gate.ts"), {}) as unknown as typeof import("./portal-tenant-gate");
  for (const [role, flag, expected, flagReads] of [
    ["primary", false, true, 0], ["co_tenant", false, false, 1],
    ["co_tenant", true, true, 1], [null, true, false, 0],
  ] as const) {
    let calls = 0, locks = 0;
    const c = { query: async (sql: string, params: unknown[]) => {
      calls++;
      assert.deepEqual(params, ["org", "lease", "contact"]);
      assert.match(sql, /FOR SHARE OF lp/);
      assert.doesNotMatch(sql, /JOIN organizations|FOR SHARE OF lp,o/);
      return { rows: role ? [{ role }] : [] };
    } } as unknown as Pick<import("pg").Client,"query">;
    const result = await gate.portalTenantPartyAllowedOn(c, "org", "lease", "contact", true, async () => {
      locks++;
      assert.equal(calls, 1);
      return flag;
    });
    assert.equal(result, expected);
    assert.equal(calls, 1);
    assert.equal(locks, flagReads);
  }
});

// B-074 / MGT-139: the read-only search POST must not consume a search term,
// resolve entity permissions, read business data, or audit on OFF/failed flags.
test("B-074 global search endpoint registry: brand OFF or failed lookup returns 404 before input", async () => {
  const path = "src/app/api/m/global-search/route.ts";
  for (const mode of ["off", "throws", "anonymous"] as const) {
    const calls: string[] = [];
    const mod = compile(read(path), {
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); return null; } },
      "@/server/session": { readSession: async () => { calls.push("session"); return mode === "anonymous" ? null : { orgId: ORG }; } },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => { calls.push("brand"); if (mode === "throws") throw Error("lookup"); return false; } },
      "@/server/b074-global-search": { canGlobalSearch: () => assert.fail("permission"), globalSearch: () => assert.fail("business read") },
      "@/server/read-capped-json": { readCappedJson: () => assert.fail("body") },
      "@/lib/global-search": { parseSearchInput: () => assert.fail("input") },
      "@/server/errors": { FlowError, logServerError: () => {} },
    });
    const req = new Request(URL + "/api/m/global-search", { method: "POST", headers: { Origin: URL }, body: "{}", });
    const response = await (mod.POST as (request: Request) => Promise<Response>)(req);
    assert.equal(response.status, mode === "anonymous" ? 401 : 404);
    assert.equal(req.bodyUsed, false);
    assert.deepEqual(calls, mode === "anonymous" ? ["consent", "session"] : ["consent", "session", "brand"]);
    assert.equal((mod.POST as Record<symbol, unknown>)[FLAG_GATE], "brand_v3");
  }
});

test("MGT-139: global search brand ON validates the body, enforces authority and returns uncached JSON", async () => {
  const { canGlobalSearch } = await import("./b074-global-search");
  const { parseSearchInput } = await import("../lib/global-search");
  const session: import("./types").Session = {
    kind: "staff", role: "manager", orgId: ORG, liveOrgId: ORG, userId: UNIT, sessionId: UNIT,
    name: "Fixture", email: "", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null,
  };
  const calls: unknown[] = [];
  let actor = session;
  let forbidden = false;
  const result = { sections: [{ group: "tenants", total: 1, rows: [{ id: UNIT, name: "Fixture", href: "/m/tenants/" + UNIT, detail: null }] }] };
  const mod = compile(read("src/app/api/m/global-search/route.ts"), {
    "@/server/consent-gate": { requireCurrentConsent: async () => null },
    "@/server/session": { readSession: async () => actor },
    "@/server/brand-v3": { brandV3EnabledForOrg: async (id: string) => { assert.equal(id, ORG); return true; } },
    "@/server/b074-global-search": { canGlobalSearch, globalSearch: async (s: unknown, input: unknown) => {
      calls.push([s, input]); if (forbidden) throw new FlowError("errors.forbidden"); return result;
    } },
    "@/server/read-capped-json": { readCappedJson },
    "@/lib/global-search": { parseSearchInput },
    "@/server/errors": { FlowError, logServerError: () => {} },
  });
  const post = mod.POST as (request: Request) => Promise<Response>;
  const req = (body: string, origin = URL) => new Request(URL + "/api/m/global-search", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body,
  });
  actor = { ...session, role: "maintenance" };
  const denied = req('{"q":"Fixture"}');
  assert.equal((await post(denied)).status, 403);
  assert.equal(denied.bodyUsed, false);
  actor = session;
  const crossOrigin = req('{"q":"Fixture"}', "http://other.invalid");
  assert.equal((await post(crossOrigin)).status, 403);
  assert.equal(crossOrigin.bodyUsed, false);
  for (const body of ["{", "null", '{"q":1}', '{"q":"Fixture","orgId":"other"}', '{"q":"Fixture","group":"tenants","page":0}']) {
    assert.equal((await post(req(body))).status, 400, body);
  }
  assert.equal((await post(req(JSON.stringify({ q: "x".repeat(2049) })))).status, 413);
  assert.deepEqual(calls, []);
  const response = await post(req('{"q":" Fixture ","group":"tenants","page":2}'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("vary"), "Cookie");
  assert.deepEqual(await response.json(), result);
  assert.deepEqual(calls, [[session, { q: "Fixture", group: "tenants", page: 2 }]]);
  forbidden = true;
  assert.equal((await post(req('{"q":"Fixture"}'))).status, 403);
  assert.equal(calls.length, 2);
});

// MGT-169-AC8, J3.2 S2c A: the complete-bill action has one additional flag (full_bill_v1) and
// must not inspect submitted rows or run a writer when any of its effective flags are OFF or unavailable.
test("J3.2 complete bill action registry: OFF and failed lookups are 404 before input or writer", async () => {
  const bills = await import("./b169-bills");
  const full = await import("./j32-full-bill-preview");
  const source = read("src/server/j32-full-bill-actions.ts");
  assert.deepEqual([...source.matchAll(/export async function (\w+)/g)].map(m => m[1]), ["generateFullBillsAction"]);
  for (const target of ["brand_v3", "billing_previews", "monthly_rent_posting", "full_bill_v1", "on"]) {
    for (const failure of target === "on" ? [false] : [false, true]) {
      const calls: string[] = [];
      const lookup = async (key: string) => {
        calls.push(key);
        if (key !== target) return true;
        if (failure) throw new Error("lookup failed");
        return false;
      };
      const action = compile(source, {
        "next/navigation": { notFound: () => { calls.push("notFound"); throw Error("NEXT_NOT_FOUND"); }, redirect: () => assert.fail("redirect") },
        "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
        "./session": { getSession: async () => { calls.push("session"); return { orgId: ORG }; } },
        "./brand-v3": { brandV3EnabledForOrg: async () => { try { return await lookup("brand_v3"); } catch { return false; } } },
        "./b169-bills": { billWarningsAvailable: async () => true, billPostingEnabledForOrg: (org: string) => bills.billPostingEnabledForOrg(org, (_org, key) => lookup(key)) },
        "./j32-full-bill-preview": { fullBillEnabledForOrg: (org: string) => full.fullBillEnabledForOrg(org, () => lookup("full_bill_v1")),
          readFullBillPreview: async () => assert.fail("preview read") },
        "./j32-full-bill-generate": { generateFullBills: async () => { calls.push("writer"); return { outcomes: [], totals: { generated: 0, failed: 0 } }; } },
        "./errors": { FlowError },
      }).generateFullBillsAction as (input: unknown) => Promise<unknown>;
      const input = new Proxy({}, { get() { assert.fail("input was read"); }, ownKeys() { assert.fail("input was enumerated"); } });
      const flags = ["brand_v3", "billing_previews", "monthly_rent_posting", "full_bill_v1"];
      if (target === "on") {
        await action({ month: "2030-12", rows: [] });
        assert.deepEqual(calls, ["consent", "session", ...flags, "writer"]);
      } else {
        await assert.rejects(action(input), /NEXT_NOT_FOUND/);
        assert.deepEqual(calls, ["consent", "session", ...flags.slice(0, flags.indexOf(target) + 1), "notFound"], `${target} failure=${failure}`);
      }
    }
  }
});

test("PLT-59 AC0/AC7 flag registry: additive invite behavior is OFF; existing LINE endpoints retain v2", async () => {
  // No new endpoint: strict LINE portal OFF remains covered by B033/B034. This nested
  // rollout intentionally falls back to the existing password form rather than hiding it.
  const { lineJoinEnabledOn, inviteFlowSeconds } = await import("./line/invite-join");
  const db = { query: async () => ({ rows: [] }) } as unknown as import("pg").Client;
  assert.equal(await lineJoinEnabledOn(db, "org"), false);
  assert.equal(inviteFlowSeconds("invite", "tenant", false), 300);
  assert.match(read("ops/flags.yaml"), /^  plt59_line_join:$/m);
  const migration = read("supabase/migrations/20261213090000_plt59_line_join.sql");
  const match = migration.match(/VALUES\s*\('plt59_line_join','([^']+)'::jsonb\)/);
  assert.ok(match);
  const seed = JSON.parse(match[1]);
  assert.deepEqual(seed, { enabled: false, allowed_org_ids: [] });
  assert.equal(Object.hasOwn(seed, "expires_at"), false);
  assert.match(migration, /ON CONFLICT\(key\) DO NOTHING;/);
  for (const value of [seed, { ...seed, enabled: true }]) {
    const seededDb = { query: async () => ({ rows: [{ value }] }) } as unknown as import("pg").Client;
    assert.equal(await lineJoinEnabledOn(seededDb, ORG), false);
  }
  assert.ok(listSuite("unit").flatMap(batch => batch.files).includes("src/server/line/invite-join-ui.test.ts"));
  assert.ok(listSuite("rls").flatMap(batch => batch.files).includes("src/server/plt59-line-join.integration.test.ts"));
});

test("J3.2 complete bill action: already-issued reconciliation returns stored rows or null, and redirects on forbidden preview", async () => {
  const session = { orgId: ORG };
  const input = { month: "2030-12", rows: [{ leaseId: UNIT, digest: "a".repeat(64) }] };
  const result = { outcomes: [{ leaseId: UNIT, status: "already_issued" }], totals: { generated: 1, failed: 0 } };
  const rows = [{ leaseId: UNIT, state: "generated", totalMinor: "2900000" }];
  for (const preview of [{ state: "ready", month: input.month, rows }, { state: "unavailable" }, { state: "forbidden" }]) {
    const calls: string[] = [];
    const action = compile(read("src/server/j32-full-bill-actions.ts"), {
      "next/navigation": { notFound: () => assert.fail("notFound"), redirect: (to: string) => { calls.push(to); throw new Error("NEXT_REDIRECT"); } },
      "./consent-gate": { requireCurrentConsent: async () => {} },
      "./session": { getSession: async () => session },
      "./brand-v3": { brandV3EnabledForOrg: async () => true },
      "./b169-bills": { billWarningsAvailable: async () => true, billPostingEnabledForOrg: async () => true },
      "./j32-full-bill-preview": { fullBillEnabledForOrg: async () => true,
        readFullBillPreview: async (s: unknown, m: string) => { assert.equal(s, session); assert.equal(m, input.month); calls.push("preview"); return preview; } },
      "./j32-full-bill-generate": { generateFullBills: async (s: unknown, r: unknown) => { assert.equal(s, session); assert.equal(r, input); calls.push("writer"); return result; } },
      "./errors": { FlowError },
    }).generateFullBillsAction as (input: unknown) => Promise<unknown>;
    if (preview.state === "forbidden") {
      await assert.rejects(action(input), /NEXT_REDIRECT/);
      assert.deepEqual(calls, ["writer", "preview", "/m/noperm?need=stmt.generate"]);
    } else {
      assert.deepEqual(await action(input), { ...result, reconciled: preview.state === "ready" ? rows : null });
      assert.deepEqual(calls, ["writer", "preview"]);
    }
  }
});

test("J3.2 complete bill action: forbidden generation redirects, any other error is rethrown unchanged", async () => {
  for (const error of [new FlowError("errors.forbidden"), new Error("network drop"), new FlowError("errors.invalid")]) {
    const redirects: string[] = [];
    const action = compile(read("src/server/j32-full-bill-actions.ts"), {
      "next/navigation": { notFound: () => assert.fail("notFound"), redirect: (to: string) => { redirects.push(to); throw new Error("NEXT_REDIRECT"); } },
      "./consent-gate": { requireCurrentConsent: async () => {} },
      "./session": { getSession: async () => ({ orgId: ORG }) },
      "./brand-v3": { brandV3EnabledForOrg: async () => true },
      "./b169-bills": { billWarningsAvailable: async () => true, billPostingEnabledForOrg: async () => true },
      "./j32-full-bill-preview": { fullBillEnabledForOrg: async () => true, readFullBillPreview: async () => assert.fail("preview after throw") },
      "./j32-full-bill-generate": { generateFullBills: async () => { throw error; } },
      "./errors": { FlowError },
    }).generateFullBillsAction as (input: unknown) => Promise<unknown>;
    if (error instanceof FlowError && error.key === "errors.forbidden") {
      await assert.rejects(action({ month: "2030-12", rows: [] }), /NEXT_REDIRECT/);
      assert.deepEqual(redirects, ["/m/noperm?need=stmt.generate"]);
    } else {
      await assert.rejects(action({ month: "2030-12", rows: [] }), thrown => thrown === error);
      assert.deepEqual(redirects, []);
    }
  }
});

test("Design hub #332 rent-only action: authoritative readback keeps failed submitted digests, not newly ready rows' failure tags", async () => {
  const bills = await import("./b169-bills");
  const conflict = UNIT;
  const failed = "00000000-0000-4000-8000-000000000003";
  const created = "00000000-0000-4000-8000-000000000004";
  const unattempted = "00000000-0000-4000-8000-000000000005";
  const month = "2030-12";
  const old = "a".repeat(64), fresh = "b".repeat(64);
  const preview = { state: "ready" as const, month, rows: [conflict, failed, created, unattempted].map(leaseId => ({
    leaseId, state: leaseId === created ? "generated" as const : "ready" as const,
    digest: leaseId === created ? null : fresh, currency: "TWD", place: "房屋", tenant: null, amountMinor: "10000", reason: null,
  })) };
  const request = [conflict, failed, created].map(leaseId => `${leaseId}:${old}`);
  const session = { orgId: ORG };
  const action = compile(read("src/server/b169-actions.ts"), {
    "next/navigation": { notFound: () => assert.fail("notFound"), redirect: () => assert.fail("redirect") },
    "./consent-gate": { requireCurrentConsent: async () => {} },
    "./session": { getSession: async () => session },
    "./b057-daily-ops-flags": {},
    "./brand-v3": { brandV3EnabledForOrg: async () => true },
    "./b169-bills": {
      billWarningsAvailable: async () => true,
      billPostingEnabledForOrg: async () => true, billsView: bills.billsView,
      generateBills: async (s: unknown, input: unknown) => {
        assert.equal(s, session);
        assert.deepEqual(input, { month, entries: request });
        return { month, outcomes: [{ leaseId: conflict, status: "rejected_conflict" }, { leaseId: failed, status: "error" }, { leaseId: created, status: "created" }] };
      },
      readBillPreview: async (s: unknown, m: string) => { assert.equal(s, session); assert.equal(m, month); return preview; },
    },
    "./b169-paths": await import("./b169-paths"),
    "./errors": { FlowError },
    "./b169-reject": {},
    "./same-payment": {},
  }).generateBillsAction as (form: FormData) => Promise<import("./b169-bills").BillsView>;
  const form = new FormData();
  form.set("month", month);
  for (const entry of request) form.append("lease", entry);
  const result = await action(form);
  assert.equal(result.mode, "part");
  assert.deepEqual(result.failures, [conflict, failed]);
  assert.deepEqual(result.conflicts, [conflict]);
  assert.deepEqual(result.entries, [...request.slice(0, 2), `${unattempted}:${fresh}`]);
  assert.equal(result.generated.count, 1);
  assert.equal(result.missing, 3);
});

test("MGT-169-AC7/AC8 S2c r3: readback forbidden redirects, unavailable returns null, issuance outcomes retain only failed digests", async () => {
  const bills = await import("./b169-bills");
  const month = "2030-12";
  const old = "a".repeat(64), fresh = "b".repeat(64);
  const statuses = ["already_issued", "replay", "rejected_disabled", "unsupported", "error", "rejected_conflict"] as const;
  const outcomes = statuses.map((status, i) => ({ leaseId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, status }));
  const request = outcomes.map(({ leaseId }) => `${leaseId}:${old}`);
  const form = new FormData();
  form.set("month", month);
  for (const entry of request) form.append("lease", entry);
  form.append("lease", `${outcomes[2].leaseId}:${fresh}`);
  let preview: import("./b169-bills").BillPreview = { state: "forbidden" };
  const action = compile(read("src/server/b169-actions.ts"), {
    "next/navigation": { notFound: () => assert.fail("notFound"), redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); } },
    "./consent-gate": { requireCurrentConsent: async () => {} },
    "./session": { getSession: async () => ({ orgId: ORG }) },
    "./b057-daily-ops-flags": {},
    "./brand-v3": { brandV3EnabledForOrg: async () => true },
    "./b169-bills": {
      billWarningsAvailable: async () => true,
      billPostingEnabledForOrg: async () => true, billsView: bills.billsView,
      generateBills: async () => ({ month, outcomes }),
      readBillPreview: async () => preview,
    },
    "./b169-paths": await import("./b169-paths"),
    "./errors": { FlowError },
    "./b169-reject": {},
    "./same-payment": {},
  }).generateBillsAction as (form: FormData) => Promise<import("./b169-bills").BillsView | null>;
  await assert.rejects(action(form), { message: "REDIRECT:/m/noperm?need=stmt.generate" });
  preview = { state: "unavailable" };
  assert.equal(await action(form), null);
  // Both successful outcomes are generated on authoritative readback. The planner can still show ready after a failure.
  preview = { state: "ready", month, rows: outcomes.map(({ leaseId }, i) => ({
    leaseId, state: i < 2 ? "generated" : "ready", digest: i < 2 ? null : fresh,
    currency: "TWD", place: "房屋", tenant: null, amountMinor: "10000", reason: null,
  })) };
  const result = await action(form);
  assert.ok(result);
  assert.equal(result.mode, "part");
  assert.equal(result.generated.count, 2);
  assert.deepEqual(result.failures, outcomes.slice(2).map(({ leaseId }) => leaseId));
  assert.deepEqual(result.conflicts, [outcomes[5].leaseId]);
  assert.deepEqual(result.entries, request.slice(2));
  // Even if readback still classifies a successful lease as ready, the outcome itself is not a failure.
  preview = { ...preview, rows: preview.rows.map(row => ({ ...row, state: "ready", digest: fresh })) };
  const ready = await action(form);
  assert.ok(ready);
  assert.deepEqual(ready.failures, result.failures);
  assert.deepEqual(ready.conflicts, result.conflicts);
  assert.deepEqual(ready.entries, [...outcomes.slice(0, 2).map(({ leaseId }) => `${leaseId}:${fresh}`), ...request.slice(2)]);
});

test("MGT-172 server-only entry registry: no room invite/receipt read before the new default-OFF admission", () => {
  const flags=read("ops/flags.yaml");
  assert.match(flags,/^  room_invite_v1:\n[\s\S]*?default: false/m);
  const issue=read("src/server/portal-invite.ts").split("export async function issuePortalInvite")[1];
  assert.ok(issue.indexOf('if (!enabled) throw new FlowError("errors.required")') < issue.indexOf("const issued = await tx"));
  assert.ok(issue.indexOf('if (!enabled) throw new FlowError("errors.required")') >= 0);
  const readState=read("src/server/room-invite.ts").split("export async function readRoomInviteState")[1];
  assert.ok(readState.indexOf("roomInviteEnabledForOrg") < readState.indexOf("return svc"));
  const state=read("src/server/esign/create-signing-state.ts").split("async function staffOperation")[1];
  assert.ok(state.indexOf("roomInviteEnabledOn") < state.indexOf("return operation(c)"));
  const domain=read("src/server/domain.ts").split("export async function createLease")[1];
  assert.ok(domain.indexOf("await roomInviteEnabledForOrg") < domain.indexOf("await validateLeaseCreateSigning"));
  assert.match(domain,/if \(signing && idempotencyKey\.value\) \{/);
});

// Spec-Change: MGT-172 — the form adapter must distinguish missing signing
// from malformed signing so the domain can validate only after keyed replay.
test("MGT-172 lease form forwards supplied malformed signing only when ON",async()=>{
  const money=await import("./money"),rules=await import("./lease-rules");
  const {validateLeaseCreateSigning}=await import("./esign/create-signing");
  const signingForm=await import("./esign/send-form-input");
  for(const enabled of [false,true]) {
    const source=compile(read("src/server/lease-form.ts"),{
      "@/server/b017-custom-role-governance":{guardEffectiveSession:async(s:unknown)=>s},
      "./domain":{createLease:async(_s:unknown,input:import("./domain").LeaseInput)=>input},
      "./money":money,"./lease-rules":rules,
      "./esign/send-form-input":signingForm,
      "./room-invite":{roomInviteEnabledForOrg:async()=>enabled},
    });
    const run=source.createLeaseFromForm as (s:unknown,f:FormData)=>Promise<import("./domain").LeaseInput>;
    const form=new FormData();
    assert.equal((await run({},form)).signing,undefined);
    form.set("pair","invalid");
    const supplied=(await run({},form)).signing;
    if(enabled) {
      assert.ok(supplied);
      await assert.rejects(()=>validateLeaseCreateSigning(supplied),/errors.required/);
    } else assert.equal(supplied,undefined);
  }
});

test("MGT-172 AC7 wizard create parses exact signing fields ON, never reads signing fields or PDF OFF", async()=>{
  const money=await import("./money"),rules=await import("./lease-rules");
  const signingForm=await import("./esign/send-form-input");
  const {validateLeaseCreateSigning}=await import("./esign/create-signing");
  const {PDFDocument}=await import("pdf-lib");
  const doc=await PDFDocument.create(); doc.addPage();
  const bytes=await doc.save();
  const signer="11111111-1111-4111-8111-111111111111", tenant="22222222-2222-4222-8222-222222222222";
  const form=new FormData();
  form.set("idempotencyKey","33333333-3333-4333-8333-333333333333");
  form.set("pair","company_tenant"); form.set("companySignerId",signer);
  form.set("signBy","2026-12-24"); form.append("foreign",signer); form.append("foreign",tenant);
  form.append("coTenantContactIds",tenant);
  const file=new File([Buffer.from(bytes)],"fixture.pdf");
  let pdfReads=0;
  const readPdf=file.arrayBuffer.bind(file);
  file.arrayBuffer=()=>{pdfReads++;return readPdf();};
  form.set("pdf",file);
  const plain=new FormData(); plain.set("idempotencyKey",form.get("idempotencyKey")!);
  const signingKeys=new Set(["pair","companySignerId","signBy","foreign","coTenantContactIds","pdf"]);
  for(const enabled of [false,true]){
    const compiled=compile(read("src/server/lease-form.ts"),{
      "@/server/b017-custom-role-governance":{guardEffectiveSession:async(s:unknown)=>s},
      "./domain":{createLease:async(_s:unknown,input:import("./domain").LeaseInput)=>input},
      "./money":money,"./lease-rules":rules,"./esign/send-form-input":signingForm,
      "./room-invite":{roomInviteEnabledForOrg:async()=>enabled},
    });
    const run=compiled.createLeaseFromForm as (s:unknown,f:FormData)=>Promise<import("./domain").LeaseInput>;
    const errors=await import("./errors");
    const mocks:Record<string,unknown>={
      "./errors":errors,
      "./esign/access":await import("./esign/access"),
      "./esign/failure-v3":await import("./esign/failure-v3"),
      "@/server/b017-custom-role-governance":{guardEffectiveSession:async(s:unknown)=>s},
      "./consent-gate":{requireCurrentConsent:async()=>{}},
      "./session":{getSession:async()=>({orgId:ORG})},
      "./lease-form":{createLeaseFromForm:async(s:unknown,f:FormData)=>{
        const input=await run(s,f);
        if(input.signing)await validateLeaseCreateSigning(input.signing);
        return {leaseId:UNIT,tenantUserId:ORG};
      }},
      "next/headers":{cookies:async()=>({set(){}})},
      "./public-origin":{appCookieOptions:()=>({})},
      "next/cache":{revalidatePath(){}},
    };
    const action=compile(read("src/server/actions.ts"),name=>mocks[name]??{}).actionCreateLease as typeof import("./actions").actionCreateLease;
    if(!enabled){
      const poisoned=new Proxy(form,{get(target,key){
        if (key==="get" || key==="getAll" || key==="has") return (name:string)=>{
          assert.ok(!signingKeys.has(name),"OFF read a signing field");
          return target[key](name);
        };
        return Reflect.get(target,key,target);
      }});
      assert.deepEqual(await run({},poisoned),await run({},plain));
      assert.deepEqual(await action({error:""},poisoned),await action({error:""},plain));
      assert.equal(pdfReads,0);
    } else {
      const actual=await run({},form);
      assert.equal(pdfReads,1);
      assert.equal(actual.idempotencyKey,form.get("idempotencyKey"));
      assert.deepEqual(actual.signing,{pair:"company_tenant",companySignerId:signer,signBy:"2026-12-24",
        foreign:[signer,tenant],coTenantContactIds:[tenant],pdf:bytes});
      await validateLeaseCreateSigning(actual.signing);
      assert.equal((await action({error:""},form)).error,"");
      for(const invalid of [new File(["not PDF"],"bad.pdf"),new File([new Uint8Array(7*1024*1024+1)],"large.pdf")]){
        form.set("pdf",invalid);
        await assert.rejects(()=>run({},form).then(input=>validateLeaseCreateSigning(input.signing)),/errors.required/);
        assert.deepEqual(await action({error:""},form),{error:"errors.required"});
      }
    }
  }
});

// Spec-Change: MGT-172 — Today is an optional reader, not a new HTTP route.
// Its OFF result is omission of the extra source, not an unavailable Today.
// Spec-Change: MGT-193-AC1 — a failed lookup is no longer read as OFF; 今天 names 邀請 and the log says so.
test("MGT-172 Today room-invite OFF and failed flag probe precede guard and business reads", async () => {
  const { management, EsignDenied, EsignUnavailable } = await import("./esign/access");
  const { can } = await import("./perms");
  const viewer = { kind: "staff", role: "admin", orgId: ORG } as import("./types").Session;
  const off = { state: "off" } as const;
  for (const failed of [false, true]) {
    const calls: string[] = [], logged: string[] = [];
    const {roomInviteEnabledForOrg} = compile(read("src/server/room-invite.ts"), name => {
      if (name === "./db") return {query: async () => { calls.push("flag"); if (failed) throw new Error("fixture lookup failure"); return {rows:[{enabled:false}]}; }};
      if (name === "./portal-tenant-gate") return {roomInviteFlagSql: () => "false", roomInviteTargetSql: () => "false"};
      return {};
    }) as typeof import("./room-invite");
    const reader = compile(read("src/server/esign/create-signing-state.ts"), name => {
      if (name === "./access") return {management, esignEnabled: () => true, EsignDenied, EsignUnavailable};
      if (name === "../errors") return {FlowError, logServerError: (tag: string) => { logged.push(tag); }};
      if (name === "../room-invite") return {roomInviteEnabledForOrg};
      if (name === "../b017-custom-role-governance") return {guardEffectiveSession: () => assert.fail("OFF authority guard")};
      if (name === "../db") return {svc: () => assert.fail("OFF business read")};
      return {};
    }) as typeof import("./esign/create-signing-state");
    const expected = { state: failed ? "unavailable" : "off" } as const;
    assert.deepEqual(await reader.readInviteFailureTurns(viewer), expected);
    assert.deepEqual(logged, failed ? ["mgt172_invite_failure_turns"] : []);
    assert.equal(await roomInviteEnabledForOrg(ORG), false, "every other caller still reads a failure as OFF"); calls.pop();
    const today = compile(read("src/server/today-v3.ts"), name => {
      if (name === "./perms") return {can};
      if (name === "./errors") return {FlowError, logServerError: () => undefined};
      if (name === "./reminders-not-sent") return {remindersNotSentAllowed};
      return {};
    }) as typeof import("./today-v3");
    const deps = {enabled: async () => true, payments: async () => off, rentals: async () => off,
      overdue: async () => off, repairs: async () => off, bank: async () => off, monthClose: async () => off,
      reply: async () => off, roomUnits: async () => ({})};
    const baseline = await today.readTodayTurns(viewer,deps);
    assert.deepEqual(await today.readTodayTurns(viewer,{...deps,inviteFailures:reader.readInviteFailureTurns}),failed ? {...baseline,inviteFailures:expected} : baseline);
    assert.deepEqual(calls,["flag","flag"]);
    assert.equal("inviteFailures" in baseline,false);
  }
});

// Spec-Change: MGT-172 — disabled or unauthorized optional readers are off;
// a failure of an admitted read is the only unavailable branch.
test("MGT-172 Today invite failure reader distinguishes permission/esign OFF from a real read failure", async () => {
  const { management, EsignDenied, EsignUnavailable } = await import("./esign/access");
  const viewer = { kind: "staff", role: "admin", orgId: ORG } as import("./types").Session;
  for (const scenario of ["native-denied", "esign-global-off", "permission-denied", "esign-org-off", "read-failed"] as const) {
    const calls: string[] = [];
    const logged: string[] = [];
    const reader = compile(read("src/server/esign/create-signing-state.ts"), name => {
      if (name === "./access") return { management, esignEnabled: () => scenario !== "esign-global-off", EsignDenied, EsignUnavailable,
        requireManagement: () => undefined, requireEsign: () => undefined,
        requireEsignOrganization: async () => { if (scenario === "esign-org-off") throw new EsignUnavailable("fixture"); } };
      if (name === "../errors") return {FlowError, logServerError: (tag: string) => { logged.push(tag); }};
      if (name === "../room-invite") return {roomInviteEnabledForOrg: async () => { calls.push("flag"); return true; }};
      if (name === "../b017-custom-role-governance") return {
        guardEffectiveSession: async () => { calls.push("guard"); if (scenario === "permission-denied") throw new FlowError("errors.forbidden"); return viewer; },
        withEffectiveAuthority: async (_c: unknown, _s: unknown, _k: unknown, run: () => Promise<unknown>) => run(),
      };
      if (name === "../portal-tenant-gate") return {roomInviteEnabledOn: async () => true};
      if (name === "../record-archive-caller") return {assertCurrentArchiveCaller: async () => undefined};
      if (name === "../db") return {svc: async (_u: unknown, run: (c: unknown) => Promise<unknown>) => {
        calls.push("svc"); return run({query:async () => { calls.push("read"); throw new Error("fixture read failure"); }});
      }};
      return {};
    }) as typeof import("./esign/create-signing-state");
    const subject = scenario === "native-denied" ? {...viewer,role:"accountant" as const} : viewer;
    assert.deepEqual(await reader.readInviteFailureTurns(subject),{state:scenario === "read-failed" ? "unavailable" : "off"},scenario);
    // MGT-193-AC1: only a real failure is logged, so the staging log can name it.
    assert.deepEqual(logged, scenario === "read-failed" ? ["mgt172_invite_failure_turns"] : [], scenario);
    assert.deepEqual(calls, scenario === "native-denied" || scenario === "esign-global-off" ? [] :
      scenario === "permission-denied" ? ["flag","guard"] :
      scenario === "esign-org-off" ? ["flag","guard","svc"] : ["flag","guard","svc","read"],scenario);
  }
});

test("MGT-170 C5 actual route and adapter: full-bill OFF and P-MNT refusal",async()=>{
 const {r3moAction}=await import("./b011-r3mo");
 const perms=await import("./perms");
 for(const [role,fullBill,query,expected,bodyReads] of [
  ["admin",false,true,404,0],["admin",false,false,404,1],["maintenance",true,true,403,0],["maintenance",false,true,404,0],
  ["accountant",true,true,403,0],["accountant",true,false,403,1],["maintenance",true,false,403,0],["maintenance",false,false,403,0],
 ] as const){
  const session={orgId:ORG,liveOrgId:ORG,userId:ORG,sessionId:ORG,role,kind:"staff",environment:"live",locale:"zh-TW",calendar:"gregorian",leaseId:null,name:"",email:""} as const;
  let reads=0;
  const guard=async(s:typeof session,key:Parameters<typeof perms.can>[1])=>{if(!perms.can(s,key))throw new FlowError("errors.forbidden");return s;};
  const route=compile(read("src/app/api/settlement-r3mo/route.ts"),{
   "@/server/consent-gate":{requireCurrentConsent:async()=>null},
   "@/server/session":{readSession:async()=>session},
   "@/server/errors":{FlowError,logServerError:()=>{}},
   "@/server/b017-custom-role-governance":{guardEffectiveSession:guard},
   "@/server/b011-r3mo":{r3moEnabled:async()=>true,r3moAction:(s:typeof session,readInput:Parameters<typeof r3moAction>[1],_:unknown,hint:"addElectricity"|undefined)=>r3moAction(s,readInput,{v3:async()=>true,enabled:async()=>true,fullBill:async()=>fullBill,gateways:{addElectricity:async()=>assert.fail("unexpected write")}},hint)},
   "@/server/read-capped-json":{readCappedJson:async(request:Request)=>{reads++;return {ok:true,value:await request.json()};}},
  });
  const response=await (route.POST as (r:Request,c:unknown)=>Promise<Response>)(new Request("http://localhost/api/settlement-r3mo"+(query?"?action=addElectricity":""),{method:"POST",headers:{origin:"http://localhost","content-type":"application/json"},body:JSON.stringify({action:"addElectricity",form:{requestId:ORG,leaseId:ORG,settlementId:ORG,registrationId:ORG,expectedRevision:"1"}})}),{});
  assert.equal(response.status,expected);assert.equal(reads,bodyReads);
 }
});

test("MGT-170 C3 electricity registration page renders the deducted status from the run detail",async()=>{
 const {j32Copy}=await import("../i18n/lanes/brand-v3-j32");
 const {makeT}=await import("../i18n");
 const format=await import("./format");
 const money=await import("./money");
 const billPeriod=await import("../lib/bill-period");
 const utilityPost=await import("./utility-post");
 const zh=j32Copy("zh-TW"),asToday="電費已記入租客本期帳單";
 // MGT-170-AC8: a part names its amount; after registering, the sentence follows where the electricity goes (null: complete bills are off).
 for(const status of ["posted","approved"] as const)for(const [deductedFromDeposit,deductedMinor,goesTo,sentence] of [
  [true,undefined,null,asToday],[false,undefined,"bill",zh.registered.bill],[true,"42000","settlement",zh.registered.settlement]] as const){
  const noop=()=>null;
  const detail={run:{id:ORG,unit_id:ORG,property_id:ORG,property_name:"A",unit_label:"A",currency:"TWD",status,period_start:"2030-11-01",period_end:"2030-11-30"},correctionSpaces:[],correctionAvailable:false,
   lines:[{id:ORG,bearer:"tenant",tenant:"Synthetic Tenant",description:"電費",amount:"861",deductedFromDeposit,deductedMinor}],adjustments:{publicKwhMilli:0,billGapWarn:false,publicAmountMinor:0,billGapMinor:0,remainderMinor:0}};
  const mod=compile(read("src/app/m/rent/utilities/page.tsx"),{
   "@/components/management-empty-state":{ManagementEmptyState:noop}, "@/server/consent-gate":{requireCurrentConsent:async()=>null},
   "@/components/link":{default:({children}:{children:React.ReactNode})=><span>{children}</span>},"next/server":{connection:async()=>{}},
   "@/i18n/lanes/brand-v3-j32":{j32Copy},"@/i18n":{makeT},"@/i18n/record-archive":{archiveCopy:()=>({})},
   "@/components/ui":{ErrorBanner:noop,PageHeader:noop},"@/server/actions":{actionPrepareUtility:noop,actionVoidUtility:noop},
   "@/server/brand-v2":{brandV2EnabledForOrg:async()=>true},"@/components/utility-confirm":{PendingSubmit:noop,UtilityConfirmForm:()=><span data-testid="synthetic-confirm"/>},
   "@/components/utility-unit-select":{UtilityUnitSelect:noop},"@/server/format":format,"@/server/money":money,"@/server/utility-post":utilityPost,
   "@/server/perms":{can:()=>true},"@/server/session":{getSession:async()=>({orgId:ORG,locale:"zh-TW"})},
   // MGT-198 is 3.0 only: outside it the reader gives null and the page shows nothing new.
   "@/components/v3/m/utilities/taipower-form":{TaipowerChoice:noop},"@/components/v3/m/utilities/taipower-panel":{TaipowerPanel:noop},
   "@/i18n/lanes/brand-v3-taipower":{taipowerCopy:()=>({})},"@/i18n/lanes/brand-v3-expense-correct-staff":{expenseCorrectStaffCopy:()=>({})},"@/server/statement-corrections":{},"@/server/expense-correction-view":{},"@/server/taipower-bill":{taipowerView:async()=>null},"@/server/taipower-action":{actionRecordTaipowerBill:noop},
   // 3.0 only too: the last registered reading.
   "@/server/brand-v3":{brandV3ReadForOrg:async()=>false},
   "@/server/brand-v4":{pageBrandV4:async()=>false},"@/components/v4/utilities":{},
   "@/components/v3/m/utilities/electricity-fields":{ElectricityFields:noop},"@/i18n/lanes/brand-v3-electricity-again":{againCopy:()=>({})},"@/server/utility-correction":{openElectricity:async()=>null,typedElectricity:async()=>null,electricityReview:async()=>null},"@/server/utility-taken-days":{takenDays:async()=>null},"@/i18n/lanes/brand-v3-bill-days":{billDaysCopy:()=>({})},"@/lib/bill-period":billPeriod,
   "@/components/v3/m/utilities/reading-refusal":{ReadingRefusal:noop,readingRefusal:()=>false},
   "@/i18n/lanes/brand-v3-reading":{readingCopy:()=>({})},"@/i18n/lanes/brand-v3-room-rate":{roomRateCopy:()=>({})},"@/server/utility-last-reading":{readingView:async()=>null},
   "@/server/utility-posting":{listUtilityBoard:async()=>({spaces:[],runs:status==="approved"?[{...detail.run,property_name:"Synthetic board"}]:[],page:1,runPage:1,hasMore:false,runHasMore:false}),utilityRunDetail:async()=>detail,registeredElectricityGoesTo:async()=>goesTo},
  });
  const jsx=await (mod.default as (p:unknown)=>Promise<React.ReactElement>)({searchParams:Promise.resolve({run:ORG,month:"2030-11",saved:"posted"})});
  const html=renderToStaticMarkup(jsx);assert.match(html,/data-testid="utility-share"/);assert.equal(html.includes("已用押金扣抵"),deductedFromDeposit);
  assert.equal(html.includes("已用押金扣抵 NT$420"),deductedMinor==="42000");
  for(const text of [asToday,zh.registered.bill,zh.registered.settlement])assert.equal(html.includes(text),status==="posted"&&text===sentence,text);
  assert.equal(html.includes("Synthetic board"),status==="approved");
  assert.equal(html.includes('data-testid="synthetic-confirm"'),status==="approved");
 }
});

test("PLT-59 handoff redeem OFF and failed lookup precede all body, cookie and business access", async () => {
 const { createHandoffRedeemHandler } = await import("./line/invite-handoff-route");
 const admission = { scopes: [], channel: { id: "", liff_id: "", login_channel_id: "", login_channel_secret_ref: "", line_provider_id: "" } };
 for (const failed of [false, true]) {
  const handler = createHandoffRedeemHandler({ admission: async () => admission, enabled: async () => {
   if (failed) throw Error("flag lookup"); return false;
  } });
  const request = new Proxy({}, { get() { assert.fail("OFF input read"); } }) as Request;
  const response = await handler(request);
  assert.equal(response.status, 404); assert.equal(response.headers.get("set-cookie"), null);
 }
 assert.match(read("src/app/api/line/handoff/redeem/route.ts"), /export const POST = redeemHandoffHandler/);
});

// Spec-Change: MGT-172 UI actions join the flag-OFF inventory. No form reads or business calls.
test("MGT-172 UI actions are 404 with room invite OFF",async()=>{
  const {can}=await import("./perms");
  for (const action of ["actionMgt172RoomInvite","actionMgt172RetryMail","actionMgt172SigningOptions"] as const) for (const failed of [false,true]) {
    const calls:string[]=[];
    const {roomInviteEnabledForOrg}=compile(read("src/server/room-invite.ts"),name=>{
      if(name==="./db")return {query:async()=>{calls.push("flag");if(failed)throw new Error("flag unavailable");return {rows:[{enabled:false}]};}};
      if(name==="./portal-tenant-gate")return {roomInviteFlagSql:()=>"false",roomInviteTargetSql:()=>"false"};
      return {};
    }) as typeof import("./room-invite");
    const mod=compile(read("src/server/mgt172-actions.ts"), name=>{
      if(name==="next/navigation")return {notFound:()=>{throw new Error("NEXT_NOT_FOUND");}};
      if(name==="./consent-gate")return {requireCurrentConsent:async()=>{calls.push("consent");}};
      if(name==="./session")return {getSession:async()=>{calls.push("session");return {kind:"staff",role:"admin",orgId:ORG};}};
      if(name==="./perms")return {can};
      if(name==="./room-invite")return {roomInviteEnabledForOrg};
      if(name==="./b017-custom-role-governance")return {guardEffectiveSession:()=>assert.fail("OFF guard")};
      if(name==="./portal-invite")return {issuePortalInvite:()=>assert.fail("OFF issue")};
      if(name==="./esign/create-signing-state")return {retryCreateSigningMail:()=>assert.fail("OFF retry")};
      return {};
    }) as typeof import("./mgt172-actions");
    const input=new Proxy(new FormData(),{get(){assert.fail("OFF form read");}});
    await assert.rejects(()=>mod[action](input),/NEXT_NOT_FOUND/);
    assert.deepEqual(calls,["consent","session","flag"]);
  }
});

// MGT-176 / Round 46: new owner page and read/write API. The staff billing
// and property financial pages already have their separate combined-lane gate.
test("MGT-176 new API and owner page fail closed before input or business reads", async () => {
  for(const condition of ["brand_off","brand_error","item_off","item_error"] as const){
    const calls:string[]=[];
    const session={orgId:ORG,userId:UNIT,kind:"owner",role:null};
    const brandOff=condition==="brand_off" || condition==="brand_error";
    const flagAdapter=compile(read("src/server/mgt176-payee.ts"),{
      "./db":{svc:async (id:unknown,run:(c:unknown)=>Promise<unknown>)=>{
        calls.push(`svc:${id}`);
        return run({query:async(sql:string,args:unknown[])=>{
          calls.push(`query:${sql}:${JSON.stringify(args)}`);
          if(condition==="item_error")throw new Error("flag unavailable");
          return {rows:[{enabled:false}]};
        }});
      }},
      "./b017-custom-role-governance":{},
      "./payee-rules":{},
    });
    const itemCalls=brandOff?[]:["item",`svc:${session.userId}`,`query:SELECT app.m176_enabled($1::uuid) enabled:${JSON.stringify([session.orgId])}`];
    const mocks={
      "@/server/consent-gate":{requireCurrentConsent:async()=>{calls.push("consent");return null;}},
      "@/server/session":{readSession:async()=>{calls.push("session");return session;},getSession:async()=>{calls.push("session");return session;}},
      "@/server/errors":{logServerError:()=>{}},
      "@/server/brand-v3":{brandV3EnabledForOrg:(orgId:string)=>brandV3EnabledForOrg(orgId,{},async id=>{
        calls.push(`brand_v3:${id}`);
        if(condition==="brand_error")throw new Error("brand lookup failed");
        return !brandOff;
      },async()=>true)},
      "@/server/mgt176-payee":{m176Enabled:async(s:unknown)=>{calls.push("item");assert.equal(s,session);return (flagAdapter.m176Enabled as (s:unknown)=>Promise<boolean>)(s);},m176Admitted:()=>assert.fail("permission before flag"),m176Call:()=>assert.fail("business read before flag")},
      "@/server/read-capped-json":{readCappedJson:()=>assert.fail("body before flag")},
      "@/components/v3/payee/settings":{},
      "@/components/v3/m/custodian/loading":{},
      "next/navigation":{notFound:()=>{throw new Error("M176_NOT_FOUND");}},
    };
    const route=compile(read(mgt176GatePaths.api),mocks);
    assert.deepEqual(Object.keys(route).filter(key=>HTTP_METHODS.includes(key)).sort(),["GET","POST"]);
    for(const method of ["GET","POST"]){
      calls.length=0;
      const stream=method==="POST"?streamed([encode("{}")],undefined,"/api/mgt176-payee"):null;
      const req=stream?.request ?? new Request(URL+"/api/mgt176-payee",{method,headers:{Origin:URL}});
      assert.equal((await (route[method] as (r:Request)=>Promise<Response>)(req)).status,404);
      assert.equal(req.bodyUsed,false);
      if(stream)assert.deepEqual(stream.calls,{pulls:0,cancels:0});
      assert.deepEqual(calls,["consent","session",`brand_v3:${session.orgId}`,...itemCalls]);
      assert.equal((route[method] as Record<symbol,unknown>)[FLAG_GATE],"mgt176_payee_s1");
    }
    const page=compile(read(mgt176GatePaths.page),mocks).default as ((props:unknown)=>Promise<unknown>) & {readonly [FLAG_GATE]:string};
    assert.equal(page[FLAG_GATE],"mgt176_payee_s1");
    calls.length=0;
    await assert.rejects(page({params:trackPageInput("params",{},calls),searchParams:trackPageInput("searchParams",{},calls)}),/M176_NOT_FOUND/);
    assert.deepEqual(calls,["consent","session",`brand_v3:${session.orgId}`,...itemCalls]);

    // Spec-Change: MGT-176 — the parent layout must also bypass its business reads for the new OFF page.
    for(const path of ["/o/payee","/o/payee/"]){
      const allowed=new Map<string,unknown>(Object.entries({
        ...mocks,
        "next/headers":{headers:async()=>{calls.push("path");return new Headers({"x-pathname":path});}},
        "@/server/brand-v2":{brandV2EnabledForOrg:async()=>{calls.push("brand_v2");return true;}},
        "@/server/b062-owner-overview":{ownerOverviewLayoutBypass},
      }));
      const Layout=compile(read("src/app/o/layout.tsx"),name=>allowed.get(name) ?? recordingDependency(name,calls)).default as (props:{children:React.ReactNode})=>Promise<unknown>;
      calls.length=0;
      const child=<i data-page=""/>;
      assert.equal(await Layout({children:child}),child,condition+" "+path);
      // Spec-Change: OWN-37-AC1 — the layout reads the request's headers first, so a signed-out owner keeps the mail's target; no other order changes.
      assert.deepEqual(calls,["path","session","brand_v2","consent",`brand_v3:${session.orgId}`,...itemCalls]);
    }
  }
});

// OWN-38 AC8 — the complete S1 server-action registry. No UI/route in S1.
test("B062 O-PAY actions: OFF and lookup failure refuse before input or any business operation", async () => {
  const file="src/server/b062-owner-payment-actions.ts";
  const entries=["ownerPendingPaymentsAction","ownerConfirmPaymentAction","ownerRejectPaymentAction","ownerSamePaymentAction"];
  for (const enabled of [false,"error"]) {
    const calls:string[]=[];
    const compiled=compile(read(file),{
      "next/navigation":{notFound:()=>{throw new Error("404");}},
      "./consent-gate":{requireCurrentConsent:async()=>{calls.push("consent");}},
      "./session":{getSession:async()=>{calls.push("session");return {orgId:ORG,userId:UNIT,kind:"owner",role:null};}},
      "./b017-custom-role-governance":{guardEffectiveSession:()=>assert.fail("guard before item flag")},
      "./brand-v3":{brandV3EnabledForOrg:()=>assert.fail("brand read while item OFF")},
      "./b062-owner-payment-context":{
        ownerPaymentsEnabled:async()=>{calls.push("flag");if(enabled==="error")throw new Error("lookup");return enabled;},
        isOwnerPaymentPersona:()=>assert.fail("persona before item flag"),
      },
      "./same-payment":{ownerRecordSamePayment:()=>assert.fail("writer while OFF")},
      "./b062-owner-payments":{decideOwnerPayment:()=>assert.fail("writer while OFF"),ownerPendingPayments:()=>assert.fail("reader while OFF")},
    });
    assert.deepEqual(Object.keys(compiled).sort(),[...entries].sort());
    for (const entry of entries) {
      calls.length=0;
      const unread=new Proxy({}, {get:()=>assert.fail("input read while OFF")});
      await assert.rejects((compiled[entry] as (input:unknown)=>Promise<unknown>)(unread),/404/);
      assert.deepEqual(calls,["consent","session","flag"]);
    }
  }
});

test("PLT-55 preference GET and PATCH: existing portal flag OFF or failed lookup before input or preferences", async () => {
  for (const mode of ["off", "throw"] as const) {
    const session = { kind: "tenant", orgId: ORG, consent: {} };
    const mod = compile(read("src/server/notification-preferences.ts"), {
      "node:crypto": requireHere("node:crypto"),
      "./auth": { SESSION_COOKIE: "session" },
      "./org-scope": { ORG_COOKIE: "org" },
      "./portal-role": { PORTAL_ROLE_COOKIE: "portal" },
      "./vendor-workbench": { cookieFrom: () => "synthetic" },
      "./session": { readSessionOn: async () => ({ session }), sessionTokenHash: () => assert.fail("hash while OFF") },
      "./consent": { consentCoversCurrent: () => true },
      "./brand-v3": { brandV3EnabledForOrg: async () => { if (mode === "throw") throw Error("lookup"); return false; } },
      "./notification-center": { centerSessionAdmission: async () => assert.fail("center read while OFF") },
      "./vendor-notification-access": { vendorNotificationAccess: async () => assert.fail("vendor fallback") },
      "./db": { svc: async () => assert.fail("preference gateway while OFF"), withClient: async (fn: (c: unknown) => unknown) => fn({}) },
      "./read-capped-json": { readCappedJson: async () => assert.fail("body while OFF") },
    });
    const channelRoute = compile(read("src/app/api/notifications/channels/route.ts"), {
      "@/server/notification-preferences": mod,
      "@/server/db": { svc: async () => assert.fail("channel gateway while OFF") },
    });
    for (const method of ["GET", "POST"] as const) {
      const handler = channelRoute[method] as (request: Request) => Promise<Response>;
      assert.equal((await handler(new Request(URL + "/api/notifications/channels", { method, headers: { origin: URL } }))).status, 404);
    }
    const route = compile(read("src/app/api/notifications/preferences/route.ts"), { "@/server/notification-preferences": mod });
    for (const method of ["GET", "PATCH"] as const) {
      const handler = route[method] as (request: Request) => Promise<Response>;
      const response = await handler(new Request(URL + "/api/notifications/preferences", { method, headers: { origin: URL } }));
      assert.equal(response.status, 404);
    }
  }
});

test("PLT-55 channels GET and POST map gateway denial to 404 and unexpected errors to 500", async () => {
  for (const [error, status] of [[{ code: "42501" }, 404], [new Error("gateway failure"), 500]] as const) {
    let calls = 0;
    const route = compile(read("src/app/api/notifications/channels/route.ts"), {
      "@/server/notification-preferences": {
        admitNotificationPreferences: async () => ({ hash: "synthetic", orgId: ORG, persona: "vendor" }),
        matchesNotificationPage: () => true,
      },
      "@/server/db": { svc: async () => { calls++; throw error; } },
    });
    for (const method of ["GET", "POST"] as const) {
      calls = 0;
      const handler = route[method] as (request: Request) => Promise<Response>;
      const response = await handler(new Request(URL + "/api/notifications/channels", { method, headers: { origin: URL } }));
      assert.equal(calls, 1);
      assert.equal(response.status, status);
    }
  }
});

test("MGT-204-AC3/AC10 brand_v3 OFF or failed stops adding and removing a co-tenant before input, authority, reader, writer and audit", async () => {
  for (const failed of [false, true]) for (const action of ["actionCoTenantOptions", "actionAddCoTenant", "actionRemoveCoTenant"] as const) {
    const calls: string[] = [];
    const unexpected = () => assert.fail("MGT-204 reached while OFF");
    const mod = compile(read("src/server/cotenants-action.ts"), {
      "next/navigation": { notFound: () => { throw new Error("NEXT_NOT_FOUND"); } },
      "next/cache": { revalidatePath: unexpected },
      "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "./session": { getSession: async () => { calls.push("session"); return { kind: "staff", orgId: ORG }; } },
      "./brand-v3": { brandV3EnabledForOrg: async () => { calls.push("v3"); if (failed) throw new Error("lookup"); return false; } },
      "./b017-custom-role-governance": { guardEffectiveSession: unexpected },
      "./errors": { FlowError, logServerError: unexpected },
      "./cotenants": { coTenantOptions: unexpected, addCoTenant: unexpected, removeCoTenant: unexpected },
    }) as unknown as Record<typeof action, (input: unknown) => Promise<unknown>>;
    await assert.rejects(() => mod[action](new Proxy({}, { get: unexpected })), /NEXT_NOT_FOUND/);
    assert.deepEqual(calls, ["consent", "session", "v3"]);
  }
});

test("MGT-190-AC1 brand_v3 OFF or failed stops cancellation before input, authority, writer and audit", async () => {
  for (const failed of [false, true]) {
    const calls: string[] = [];
    const unexpected = () => assert.fail("MGT-190 cancellation reached while OFF");
    const mod = compile(read("src/server/mgt190-action.ts"), {
      "next/navigation": { notFound: () => { throw new Error("NEXT_NOT_FOUND"); } },
      "next/cache": { revalidatePath: unexpected },
      "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "./session": { getSession: async () => { calls.push("session"); return { kind: "staff", orgId: ORG }; } },
      "./brand-v3": { brandV3EnabledForOrg: async () => { calls.push("v3"); if (failed) throw new Error("lookup"); return false; } },
      "./b017-custom-role-governance": { guardEffectiveSession: unexpected },
      "./errors": { FlowError },
      "./mgt190": { cancelLease: unexpected },
    }) as typeof import("./mgt190-action");
    const input = new Proxy({} as import("./mgt190").CancelInput, { get: unexpected });
    await assert.rejects(() => mod.actionCancelLease(input), /NEXT_NOT_FOUND/);
    assert.deepEqual(calls, ["consent", "session", "v3"]);
  }
});

// MGT-178-AC4 (Round 49): the room page's 房間資料 save joins the flag-OFF inventory. brand_v3 OFF, or a failed lookup,
// is 404 after consent and session, before any form field, writer or audit. room_invite_v1 is not read (R41, #549).
class Mgt178FlowError extends Error { constructor(public key: string) { super(key); } }
function mgt178Action(v3: boolean | "throw", save: (...args: unknown[]) => unknown, calls: string[]) {
  return compile(read("src/server/mgt178-actions.ts"), {
    "next/navigation": { notFound: () => { throw new Error("NEXT_NOT_FOUND"); } },
    "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "./session": { getSession: async () => { calls.push("session"); return { kind: "staff", role: "admin", orgId: ORG }; } },
    "./brand-v3": { brandV3EnabledForOrg: async () => { calls.push("v3"); if (v3 === "throw") throw new Error("lookup"); return v3; } },
    "./errors": { FlowError: Mgt178FlowError, logServerError: () => calls.push("logged") },
    "./mgt178-room": { saveMgt178Space: save },
  }) as typeof import("./mgt178-actions");
}
test("MGT178_ACTION_FLAG_OFF: actionMgt178SaveRoom is 404 with brand_v3 OFF or failing", async () => {
  for (const v3 of [false, "throw"] as const) {
    const calls: string[] = [];
    const mod = mgt178Action(v3, () => assert.fail("MGT178_ACTION_FLAG_OFF: writer reached"), calls);
    const input = new Proxy(new FormData(), { get() { assert.fail("MGT178_ACTION_FLAG_OFF: form read"); } });
    await assert.rejects(() => mod.actionMgt178SaveRoom(input), /NEXT_NOT_FOUND/, "MGT178_ACTION_FLAG_OFF");
    assert.deepEqual(calls, ["consent", "session", "v3"], "MGT178_ACTION_FLAG_OFF order");
  }
});
test("MGT178_ACTION_RESULTS: ON saves the form's fields; field errors pass through; FlowError and crashes are 「沒有存成功」", async () => {
  const form = new FormData();
  for (const [key, value] of Object.entries({ kind: "whole_unit", id: "w", label: "5F", roomType: "", area: "8", rent: "12000", electricity: "",
    notes: "n", rate: "5", rateReason: "r", ownerContactId: "ignored", taipowerKwh: "1" })) form.set(key, value);
  const calls: string[] = [];
  let seen: unknown[] = [];
  const ok = mgt178Action(true, async (...args: unknown[]) => { seen = args.slice(1); return { state: "saved" }; }, calls);
  assert.deepEqual(await ok.actionMgt178SaveRoom(form), { state: "saved" }, "MGT178_ACTION_RESULTS saved");
  assert.deepEqual(seen, ["whole_unit", "w", { label: "5F", roomType: "", area: "8", rent: "12000", electricity: "", notes: "n", rate: "5", rateReason: "r" }], "MGT178_ACTION_RESULTS fields");
  const invalid = { state: "invalid", errors: { label: "taken" } };
  assert.deepEqual(await mgt178Action(true, async () => invalid, calls).actionMgt178SaveRoom(form), invalid, "MGT178_ACTION_RESULTS invalid");
  const flowCalls: string[] = [];
  const forbidden = mgt178Action(true, async () => { throw new Mgt178FlowError("errors.forbidden"); }, flowCalls);
  assert.deepEqual(await forbidden.actionMgt178SaveRoom(form), { state: "failed" }, "MGT178_ACTION_RESULTS failed");
  assert.ok(!flowCalls.includes("logged"), "MGT178_ACTION_RESULTS FlowError not logged");
  const crashCalls: string[] = [];
  assert.deepEqual(await mgt178Action(true, async () => { throw new Error("db"); }, crashCalls).actionMgt178SaveRoom(form), { state: "failed" }, "MGT178_ACTION_RESULTS crash");
  assert.ok(crashCalls.includes("logged"), "MGT178_ACTION_RESULTS crash logged");
});

// 「小幫手可以幫你做什麼」 (staging test, helper_group_test) only explains. Not a tenant on staging inside the test window, or the
// company flag OFF / failing → 404 before any read. It has no action: nothing on it can be saved.
function helperExplain(on: { audience?: boolean; flag?: boolean }, hasHelperGroup: () => unknown) {
  const all: Record<string, unknown> = {
    "next/navigation": { notFound: () => { throw new Error("NEXT_NOT_FOUND"); } },
    "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (session: unknown) => session },
    "@/server/session": { getSession: async () => ({ kind: "tenant", role: null, orgId: ORG, locale: "zh-TW" }) },
    "@/server/errors": { FlowError, logServerError: () => {} },
    "@/server/helper-report": { helperTenantAudience: () => on.audience ?? true, hasHelperGroup },
    "@/server/helper-group-flag": { helperGroupTestEnabledForOrg: async () => on.flag ?? true },
    "@/components/v3/tenant/helper-explain": { HelperExplainPage: () => null },
    "@/server/flag-gate": { FLAG_GATE },
  };
  const mocks = { ...all, ...Object.fromEntries(Object.entries(all).filter(([name]) => name.startsWith("@/server/")).map(([name, value]) => [name.replace("@/server/", "./"), value])) };
  return compile(read("src/app/t/helper/page.tsx"), (name: string) => {
    if (name === "@/server/page-flag-gate") return compile(read("src/server/page-flag-gate.ts"), mocks);
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    return (mocks as Record<string, unknown>)[name] ?? assert.fail(`Unmocked dependency: ${name}`);
  }) as { default: (props: object) => Promise<unknown> };
}
test("HELPER_EXPLAIN_FLAG_OFF: the page is 404 outside the test, with the flag OFF, and without a linked group", async () => {
  for (const on of [{ audience: false }, { flag: false }])
    await assert.rejects(() => helperExplain(on, () => assert.fail("HELPER_EXPLAIN_FLAG_OFF: read")).default({}), /NEXT_NOT_FOUND/);
  await assert.rejects(() => helperExplain({}, async () => false).default({}), /NEXT_NOT_FOUND/);
  assert.ok(await helperExplain({}, async () => true).default({}));
});

// The sheet of 「修改或加照片」 and 「建立報修」 (staging test, helper_group_test, PLT-78-AC4): the page and 「送出報修」 share helperSheetOpen.
// Not a tenant on staging inside the test window, or the company's helper, 3.0 or visit switch OFF → 404 before any read, the form or a write.
type SheetSwitches = { audience?: boolean; helper?: boolean; v3?: boolean; visit?: boolean; broken?: boolean };
function helperSheetModules(on: SheetSwitches, reached: (what: string) => unknown) {
  const lookup = (value: boolean | undefined) => async () => { if (on.broken) throw new Error("db"); return value ?? true; };
  const all: Record<string, unknown> = {
    "next/navigation": { notFound: () => { throw new Error("NEXT_NOT_FOUND"); } },
    "next/headers": { headers: async () => new Headers() },
    "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (session: unknown) => session },
    "@/server/session": { getSession: async () => ({ kind: "tenant", role: null, orgId: ORG, locale: "zh-TW" }) },
    "@/server/errors": { FlowError, logServerError: () => {} },
    "@/server/helper-report": { helperTenantAudience: () => on.audience ?? true, readHelperSheet: async () => reached("read"), readHelperSheetTicket: async () => { reached("ticket"); return null; } },
    "@/server/helper-group-flag": { helperGroupTestEnabledForOrg: lookup(on.helper) },
    "@/server/brand-v3": { brandV3EnabledForOrg: lookup(on.v3) },
    "@/server/b088-visit": { tenantVisitEnabledForOrg: lookup(on.visit) },
    "@/server/b088-visit-rules": { canonicalSlots: (slots: string[]) => slots },
    "@/server/repair-rules": { isUuid: () => true },
    "@/server/domain": { createTicket: async () => { reached("write"); return "T"; } },
    "@/server/queries": { tenantLeases: async () => { reached("leases"); return [{ lease_id: UNIT, firm_name: "安居物業" }]; } },
    "@/server/flag-gate": { FLAG_GATE },
    "@/server/line/helper/links": { helperSheetPath: (group: string) => `/t/repair/new?group=${group}` },
    "@/server/line/helper/sheet-done": { helperSheetLiffId: () => null, inLine: () => false, SHEET_DONE_PATH: "" },
    "@/components/v3/tenant/helper-sheet": { HelperSheet: () => null },
    "@/i18n": { makeT: () => (key: string) => key },
    "@/i18n/lanes/line-helper": { helperGroupCopy: { already: "already", lost: "lost", create: "create" } },
  };
  const mocks: Record<string, unknown> = { ...all, ...Object.fromEntries(Object.entries(all).filter(([name]) => name.startsWith("@/server/")).map(([name, value]) => [name.replace("@/server/", "./"), value])) };
  const load = (name: string) => ["react", "react/jsx-runtime"].includes(name) ? requireHere(name) : mocks[name] ?? assert.fail(`Unmocked dependency: ${name}`);
  const server = compile(read("src/server/helper-sheet.ts"), load); mocks["@/server/helper-sheet"] = mocks["./helper-sheet"] = server;
  const action = compile(read("src/server/helper-sheet-action.ts"), load); mocks["@/server/helper-sheet-action"] = action;
  mocks["@/server/page-flag-gate"] = compile(read("src/server/page-flag-gate.ts"), mocks);
  return { action: (action as typeof import("./helper-sheet-action")).actionHelperSheet, page: (compile(read("src/app/t/repair/new/page.tsx"), load) as { default: (props: object) => Promise<unknown> }).default };
}
test("HELPER_SHEET_FLAG_OFF: the page and 「送出報修」 are 404 outside the test and with any of the three switches OFF; a failing lookup reads and writes nothing", async () => {
  const props = new Proxy({}, { get() { assert.fail("HELPER_SHEET_FLAG_OFF: address read"); } }), form = new Proxy(new FormData(), { get() { assert.fail("HELPER_SHEET_FLAG_OFF: form read"); } });
  for (const [on, error] of [[{ audience: false }, /NEXT_NOT_FOUND/], [{ helper: false }, /NEXT_NOT_FOUND/], [{ v3: false }, /NEXT_NOT_FOUND/], [{ visit: false }, /NEXT_NOT_FOUND/], [{ broken: true }, /db/]] as const) {
    const { page, action } = helperSheetModules(on, what => assert.fail(`HELPER_SHEET_FLAG_OFF: ${what}`));
    await assert.rejects(() => page(props), error, JSON.stringify(on)); await assert.rejects(() => action(form), error, JSON.stringify(on));
  }
});
test("HELPER_SHEET_RESULTS: no form for a person outside the group; a card that is over offers the same group's empty form; 「送出報修」 answers with the repair", async () => {
  const shown = async (answer: unknown) => JSON.stringify(await helperSheetModules({}, what => what === "read" ? answer : null).page({ searchParams: Promise.resolve({ group: ORG, card: UNIT }) }));
  assert.match(await shown(null), /i_not_found/); assert.match(await shown({ state: "new", leaseId: ORG }), /i_not_found/, "a lease that is not theirs");
  assert.match(await shown({ state: "sent", leaseId: UNIT }), /already/); assert.doesNotMatch(await shown({ state: "sent", leaseId: UNIT }), /href/);
  assert.match(await shown({ state: "lost", leaseId: UNIT }), new RegExp(`lost.*/t/repair/new\\?group=${ORG}"`));
  assert.match(await shown({ state: "new", leaseId: UNIT }), /"company":"安居物業"/);
  const form = new FormData(); for (const [name, value] of [["group", ORG], ["requestId", UNIT], ["what", "門鎖卡住"], ["slots", "weekend"]]) form.append(name, value);
  const seen: string[] = [];
  assert.deepEqual(await helperSheetModules({}, what => { seen.push(what); return { state: "new", leaseId: UNIT }; }).action(form), { ticketId: "T" }); assert.deepEqual(seen, ["ticket", "read", "write"]);
  assert.deepEqual(await helperSheetModules({}, () => null).action(form), { error: "errors.notFound" });
});

const importDepositGatePaths = {
  page: "src/app/m/leases/deposits/page.tsx",
  route: "src/app/api/import-deposit-list/route.ts",
};

test("MGT-185a-AC5/AC10 bulk security deposit registry refuses OFF and failed lookups before input", async () => {
  const real = await import("./import-deposit-list");
  const session = { orgId: ORG, liveOrgId: ORG, userId: UNIT, sessionId: UNIT, environment: "live", kind: "staff", role: "admin" } as const;
  assert.match(read("ops/flags.yaml"), /^  import_deposit_list:\n[^\n]*\n[^\n]*\n    default: false$/m);
  for (const key of ["import_deposit_list", "deposit_settlement", "b135b_custodian_settings", "brand_v4"]) {
    for (const failed of [false, true]) {
      const off = () => { if (failed) throw new Error("lookup stopped"); return false; };
      const transaction: typeof import("./db").svc = async (_user, operation) => operation({
        query: async (sql: string) => {
          const flag = ["import_deposit_list", "deposit_settlement", "b135b_custodian_settings"].find(name => sql.includes(name));
          assert.ok(flag, "only flag configuration may be queried");
          return { rows: [{ enabled: flag !== key || off() }] };
        },
      } as unknown as import("pg").Client);
      const absent = () => assert.fail("Business or request input reached");
      const notFound = () => { throw new Error("404"); };
      const mocks = {
        "next/navigation": { notFound },
        "@/server/consent-gate": { requireCurrentConsent: async () => null },
        "@/server/session": { getSession: async () => session, readSession: async () => session },
        "@/server/errors": { FlowError, logServerError: () => {} },
        "@/server/import-deposit-list": {
          importDepositSwitches: () => real.importDepositSwitches(session as never, transaction, async () => key !== "brand_v4" || off()),
          readImportDeposits: absent, saveImportDeposits: absent, hasImportDepositRows: absent,
        },
        "@/components/v4/import-deposits": {},
        "@/i18n/lanes/import-deposit-list": {},
        "@/lib/import-deposit-list": {},
        "@/server/read-capped-json": { readCappedJson: absent },
      };
      const page = compile(read(importDepositGatePaths.page), mocks).default as ((props: unknown) => Promise<unknown>) & { [FLAG_GATE]: string };
      type ImportDepositHandler = ((request: Request) => Promise<Response>) & { [FLAG_GATE]: string };
      const { POST: post, GET: get } = compile(read(importDepositGatePaths.route), mocks) as Record<string, ImportDepositHandler>;
      assert.equal(get[FLAG_GATE], "import_deposit_list");
      const offer = await get(new Request(URL + "/api/import-deposit-list"));
      assert.equal(offer.status, 404);
      assert.equal(offer.headers.get("cache-control"), "private, no-store");
      assert.equal(page[FLAG_GATE], "import_deposit_list");
      assert.equal(post[FLAG_GATE], "import_deposit_list");
      await assert.rejects(page(new Proxy({}, { get: absent })), /404/);
      const request = new Request(URL + "/api/import-deposit-list", { method: "POST", headers: { origin: URL }, body: "[]" });
      const response = await post(request);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(request.bodyUsed, false);
    }
  }
});

test("MGT-185a-AC5/AC10 bulk security deposit registry covers every entry with the switch", () => {
  const gated = walk("src/app").filter(path => /\/route\.ts$|\/page\.tsx$/.test(path) &&
    /flagKey:\s*"import_deposit_list"/.test(read(path))).sort();
  assert.deepEqual(gated, Object.values(importDepositGatePaths).sort());
});

test("PLT-60 the owners' group page and every press on it are for admin and manager of a live company on 4.0, whoever asks", async () => {
  const good = { kind:"staff", role:"admin", userId:UNIT, orgId:ORG, environment:"live", customRole:undefined as unknown }, link = requireHere("./line/group-link") as typeof import("./line/group-link"), token = link.startTokenOf("key", "channel", "group", new Date());
  const nobody: [string, object, boolean][] = [["accountant", { ...good, role:"accountant" }, true], ["maintenance", { ...good, role:"maintenance" }, true], ["an owner", { ...good, kind:"owner", role:null }, true],
    ["a tenant", { ...good, kind:"tenant", role:null }, true], ["a vendor", { ...good, kind:"vendor", role:null }, true], ["a sandbox", { ...good, environment:"sandbox" }, true],
    ["a role of the company's own", { ...good, customRole:{ assigned:true, keys:[] } }, true], ["3.0", good, false]];
  for (const [who, session, v4] of nobody) {
    const mocks = {
      "next/navigation": { notFound: () => { throw new Error("404"); } }, "next/cache": { revalidatePath: () => assert.fail(who) }, "./line/group-link": link,
      "./b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s }, "./consent-gate": { requireCurrentConsent: async () => {} }, "./session": { getSession: async () => session },
      "./brand-v4": { pageBrandV4: async () => v4 }, "./company-switches": { companySwitchOn: async () => true }, "./b057-daily-ops-flags": {}, "./repair-rules": { isUuid }, "./db": { tx: () => assert.fail(`${who}: nothing is asked of the database`) },
    };
    const setup = compile(read("src/server/owner-group-setup.ts"), mocks) as typeof import("./owner-group-setup");
    const actions = compile(read("src/server/owner-group-setup-actions.ts"), { ...mocks, "./owner-group-setup":setup }) as typeof import("./owner-group-setup-actions");
    assert.equal(await setup.ownerGroupPage(session as never, token), null, who); assert.equal(await setup.ownerGroupMenu(session as never), false, who);
    for (const press of [() => actions.startOwnerGroup({ org:ORG, token }), () => actions.stopOwnerGroup({ org:ORG, group:UNIT }), () => actions.addGroupOwner({ org:ORG, group:UNIT, owner:UNIT, told:true }), () => actions.keepGroupOwner({ org:ORG, group:UNIT, owner:UNIT, keep:false, seen:"" }), () => actions.settleGroupStop({ org:ORG, group:UNIT, seen:"" })]) await assert.rejects(press(), /404/, who);
  }
});

test("PLT-60 a start reaches the database as a hash, a lost answer is asked again, and another company's page presses nothing", async () => {
  const link = requireHere("./line/group-link") as typeof import("./line/group-link"), token = link.startTokenOf("key", "channel", "group", new Date()), calls: [string, unknown[]][] = [], paths: string[] = []; let answers: (string | Error)[] = [];
  const mocks = {
    "next/navigation": { notFound: () => { throw new Error("404"); } }, "next/cache": { revalidatePath: (path: string) => { paths.push(path); } }, "./line/group-link": link, "./b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "./consent-gate": { requireCurrentConsent: async () => {} }, "./session": { getSession: async () => ({ kind:"staff", role:"manager", userId:UNIT, orgId:ORG, environment:"live" }) }, "./brand-v4": { pageBrandV4: async () => true }, "./company-switches": {}, "./b057-daily-ops-flags": {}, "./repair-rules": { isUuid },
    "./db": { tx: async (_user: string, run: (c: unknown) => Promise<unknown>) => run({ query: async (sql: string, values: unknown[]) => { calls.push([sql.match(/app\.(\w+)/)![1], values]); const said = answers.shift() ?? "ok"; if (said instanceof Error) throw said; return { rows:[{ said }] }; } }) },
  };
  const setup = compile(read("src/server/owner-group-setup.ts"), mocks);
  const { startOwnerGroup: start, stopOwnerGroup: stop, addGroupOwner: add, keepGroupOwner: keep, settleGroupStop: settle } = compile(read("src/server/owner-group-setup-actions.ts"), { ...mocks, "./owner-group-setup":setup }) as typeof import("./owner-group-setup-actions");
  const is = async (run: () => Promise<string>, said: (string | Error)[], result: string, asked: number, again: number) => { calls.length = paths.length = 0; answers = [...said]; assert.deepEqual([await run(), calls.length, paths.length], [result, asked, again], JSON.stringify([said.map(String), result])); };
  const press = () => start({ org:ORG, token }), lost = new Error("lost");
  await is(press, ["ok"], "ok", 1, 1); assert.deepEqual(calls, [["owner_group_start", [ORG, link.startTokenHash(token)]]]); await is(press, [lost, "ok"], "ok", 2, 1); await is(press, [lost, lost], "failed", 2, 0);
  await is(press, ["gone"], "changed", 1, 1); await is(press, ["no_name"], "changed", 1, 1);
  for (const wrong of [{ org:UNIT, token }, { org:ORG, token:"x" }, { org:ORG, token:7 }, { org:ORG, token:[token] }, null]) await is(() => start(wrong as never), [], "changed", 0, 0);
  const end = () => stop({ org:ORG, group:UNIT }); await is(end, ["ok"], "ok", 1, 0); assert.deepEqual(calls, [["owner_group_end", [ORG, UNIT]]]); await is(end, ["missing"], "ok", 1, 0); await is(end, [lost, "missing"], "ok", 2, 0); await is(end, [lost, lost], "failed", 2, 0);
  await is(() => stop({ org:UNIT, group:UNIT }), [], "changed", 0, 0); for (const group of ["x", 7, undefined]) await is(() => stop({ org:ORG, group } as never), [], "failed", 0, 0);
  // An owner added by hand: 「已告知這位屋主」 goes along, and without it nothing is asked of the database.
  const by = { org:ORG, group:UNIT, owner:UNIT }, adding = () => add({ ...by, told:true }), still = () => keep({ ...by, keep:true, seen:"left 1" });
  await is(adding, ["ok"], "ok", 1, 0); assert.deepEqual(calls, [["owner_group_hand_add", [ORG, UNIT, UNIT, true]]]); await is(adding, [lost, "ok"], "ok", 2, 0); await is(adding, [lost, lost], "failed", 2, 0); await is(adding, ["stopped"], "ownerStopped", 1, 0); await is(adding, ["missing"], "changed", 1, 0); await is(adding, ["not_told"], "failed", 1, 0);
  await is(still, ["ok"], "ok", 1, 0); assert.deepEqual(calls, [["owner_group_hand_keep", [ORG, UNIT, UNIT, true, "left 1"]]]); await is(still, ["missing"], "changed", 1, 0); await is(still, ["changed"], "changed", 1, 0); await is(still, [lost, lost], "failed", 2, 0);
  for (const told of [false, undefined, "true"]) await is(() => add({ ...by, told } as never), [], "failed", 0, 0); for (const less of [by, { ...by, keep:true }]) await is(() => keep(less as never), [], "failed", 0, 0);
  for (const wrong of [{ ...by, owner:"x" }, { ...by, group:7 }]) { await is(() => add({ ...wrong, told:true } as never), [], "failed", 0, 0); await is(() => keep({ ...wrong, keep:true, seen:"" } as never), [], "failed", 0, 0); }
  const done = () => settle({ org:ORG, group:UNIT, seen:"1" }); await is(done, ["ok"], "ok", 1, 0); assert.deepEqual(calls, [["owner_group_unclear_done", [ORG, UNIT, "1"]]]); await is(done, ["changed"], "changed", 1, 0); await is(done, ["missing"], "changed", 1, 0); await is(done, [lost, lost], "failed", 2, 0);
  await is(() => settle({ org:UNIT, group:UNIT, seen:"1" }), [], "changed", 0, 0); for (const wrong of [{ org:ORG, group:"x", seen:"1" }, { org:ORG, group:UNIT }]) await is(() => settle(wrong as never), [], "failed", 0, 0);
  await is(() => add({ ...by, org:UNIT, told:true }), [], "changed", 0, 0); await is(() => keep({ ...by, org:UNIT, keep:true, seen:"" }), [], "changed", 0, 0);
});

test("PLT-60 the button in the group leads everybody the same way: to the page, or to the sign-in and then the page", async () => {
  const link = requireHere("./line/group-link") as typeof import("./line/group-link"), token = link.startTokenOf("key", "channel", "group", new Date()); let session: object | null = null, terms = false;
  const { GET } = compile(read("src/app/line-group/[token]/route.ts"), { "@/server/line/group-link": link, "@/server/session": { readSession: async () => session }, "@/server/consent-gate": { resolveEntryLocation: async (next: string) => terms ? `/consent?next=${encodeURIComponent(next)}` : next } }) as typeof import("../app/line-group/[token]/route");
  const go = async (value: string) => { const answer = await GET(new Request(`https://local.invalid/line-group/${value}?openExternalBrowser=1`), { params:Promise.resolve({ token:value }) }); assert.deepEqual([answer.status, answer.headers.get("referrer-policy"), answer.headers.get("cache-control")], [303, "no-referrer", "private, no-store"]); return answer.headers.get("location"); };
  assert.equal(await go(token), `/login?next=${encodeURIComponent(`/m/owner-groups?start=${token}`)}`); assert.equal(await go("//evil.example"), "/login?next=%2Fm%2Fowner-groups");
  session = { kind:"tenant" }; assert.equal(await go(token), `/m/owner-groups?start=${token}`); assert.equal(await go("x"), "/m/owner-groups");
  terms = true; assert.equal(await go(token), `/consent?next=${encodeURIComponent(`/m/owner-groups?start=${token}`)}`, "new terms first, and the token isn't lost");
});

test("PLT-60 the page passes on what the link carries, once, and is 404 for everybody else without a link", async () => {
  let shown: unknown = { on:true }, asked: unknown[] = [], props: { token?: unknown } = {}, role = "manager", v4 = true;
  const page = compile(read("src/app/m/owner-groups/page.tsx"), name => name.endsWith("/owner-groups") ? { OwnerGroupsV4: (given: object) => { props = given; return null; } } : name.endsWith("-actions") ? {}
    : name.endsWith("/owner-group-setup") ? { mayOwnerGroups: (s: { role: string }) => s.role === "manager", ownerGroupPage: async (_s: unknown, token: unknown) => { asked.push(token); return shown; } } : name === "@/server/consent-gate" ? { requireCurrentConsent: async () => {} } : name === "@/server/session" ? { getSession: async () => ({ kind:"staff", role, orgId:ORG, environment:"live", locale:"zh-TW" }) }
    : name === "@/server/brand-v4" ? { pageBrandV4: async () => v4 } : name === "@/server/flag-gate" ? { FLAG_GATE } : name === "next/navigation" ? { notFound: () => { throw new Error("404"); } } : requireHere(name)).default as (props: object) => Promise<React.ReactElement>;
  const open = async (query: object) => { asked = []; renderToStaticMarkup(await page({ searchParams:Promise.resolve(query) })); return [...asked, props.token]; };
  assert.deepEqual([await open({}), await open({ start:"abc" }), await open({ start:"" }), await open({ start:["a", "b"] })], [[null, null], ["abc", "abc"], ["", ""], ["", ""]]);
  // A link gets the same words from whoever may not start anything here; without one, or on 3.0, there is no such address.
  shown = null; await assert.rejects(open({}), /404/); assert.deepEqual([await open({ start:"abc" }), (props as { page?: unknown }).page], [["abc", "abc"], null]);
  shown = { on:true }; role = "accountant"; await assert.rejects(open({}), /404/); assert.deepEqual([await open({ start:"abc" }), (props as { page?: unknown }).page], [["abc"], null], "nothing is read for them");
  v4 = false; await assert.rejects(open({ start:"abc" }), /404/); assert.deepEqual(asked, []);
});

test("PLT-60 an owner's own group section and its press are for owners of a live company, and another company's page presses nothing", async () => {
  type Said = boolean | Error; const calls: unknown[][] = [], paths: string[] = []; let answers: Said[] = [], session: object = { kind:"owner", role:null, userId:UNIT, orgId:ORG, environment:"live" };
  const mocks = {
    "next/navigation": { notFound: () => { throw new Error("404"); } }, "next/cache": { revalidatePath: (path: string) => { paths.push(path); } }, "./b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "./consent-gate": { requireCurrentConsent: async () => {} }, "./session": { getSession: async () => session }, "./repair-rules": { isUuid },
    "./db": { tx: async (_user: string, run: (c: unknown) => Promise<unknown>) => run({ query: async (sql: string, values?: unknown[]) => { calls.push([sql.match(/app\.(\w+)/)![1], ...values ?? []]); const ok = answers.shift() ?? true; if (ok instanceof Error) throw ok; return { rows:[{ ok, groups:["one"] }] }; } }) },
  };
  const { ownerGroupOwn } = compile(read("src/server/owner-group-own.ts"), mocks) as typeof import("./owner-group-own"), { saveOwnerGroupOwn: save } = compile(read("src/server/owner-group-own-action.ts"), mocks) as typeof import("./owner-group-own-action");
  const good = session as never, press = { org:ORG, account:UNIT, group:UNIT, stop:true };
  assert.deepEqual(await ownerGroupOwn(good), ["one"]); assert.equal(await save(press), "ok"); assert.deepEqual(calls.splice(0), [["owner_group_own"], ["owner_group_own_save", UNIT, true]]); assert.deepEqual(paths.splice(0), ["/o/notifications"]);
  for (const [said, result, asked] of [[[false], "changed", 1], [[new Error("lost"), true], "ok", 2], [[new Error("lost"), new Error("lost")], "failed", 2]] as [Said[], string, number][]) { answers = said; assert.equal(await save(press), result); assert.equal(calls.splice(0).length, asked); }
  for (const [over, result] of [[{ org:UNIT }, "changed"], [{ account:ORG }, "changed"], [{ group:"x" }, "failed"], [{ stop:"yes" }, "failed"]] as const) assert.equal(await save({ ...press, ...over } as never), result);
  for (const over of [{ kind:"staff", role:"admin" }, { kind:"tenant" }, { kind:"vendor" }, { environment:"sandbox" }]) { session = { ...good as object, ...over }; assert.deepEqual(await ownerGroupOwn(session as never), []); await assert.rejects(save(press), /404/); }
  assert.deepEqual(calls, []);
});
