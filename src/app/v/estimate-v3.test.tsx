import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

// B-066 (design note r3.1 §4.1; VEN-19-AC7): runtime OFF parity and admission order of /v/[token]/estimate.
// The legacy read comes first and is unchanged; only a positive, lock-free vendor_job_v3 probe opens the 3.0 page,
// and after it a failure never falls back to legacy, except the not-built superseded state (Q3s).
const requireHere = createRequire(import.meta.url);
// This file stays outside [token]: the test runner reads square brackets in a path as a pattern.
const here = (name: string) => new URL(name, new URL("./[token]/estimate/", import.meta.url));
const NOT_FOUND = new Error("NEXT_NOT_FOUND");
function compile(path: URL, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const token = Buffer.alloc(32, 3).toString("base64url");
const context = { headId: null, currency: "TWD", minorUnit: 2, photos: [{ id: "p1" }], timezone: "Asia/Taipei", versions: [{ secret: "own version" }] };

type PageScenario = { context?: unknown; waits?: boolean; probe?: boolean; v3?: unknown; compose?: string; over?: string };
async function page(scenario: PageScenario) {
  const calls: string[] = [];
  let formContext: unknown;
  const LEGACY = Symbol("legacy");
  const mod = compile(here("./page.tsx"), {
    "node:crypto": { randomUUID: () => "00000000-0000-4000-8000-000000000009" },
    "next/navigation": { notFound: () => { calls.push("notFound"); throw NOT_FOUND; }, redirect: (to: string) => { calls.push(`redirect ${to}`); throw NOT_FOUND; } },
    "@/components/link": { default: (props: React.ComponentProps<"a">) => <a {...props} /> },
    "@/server/errors": { FlowError: class FlowError extends Error { key = "errors.forbidden"; } },
    "@/server/vendor-estimates": { vendorEstimateContext: async () => {
      calls.push("context"); if (scenario.context instanceof Error) throw scenario.context; return scenario.context === undefined ? context : scenario.context;
    }, vendorEstimateWaits: async (value: string) => { assert.equal(value, token); return scenario.waits ?? false; } },
    "@/i18n/vendor-estimates": { vendorEstimateCopy: { title: "廠商估價", back: "返回工單" } },
    "./estimate-form": { EstimateForm: (props: { context: unknown }) => { formContext = props.context; return <form data-testid="legacy-form" />; } },
    "@/components/ticket-photos": { TicketPhotoUpload: () => <div data-testid="legacy-upload" /> },
    "@/i18n": { makeT: () => (key: string) => key },
    "@/server/session": { requestPrefs: async () => { calls.push("prefs"); return { locale: "zh-TW" }; } },
    "@/server/b105-vendor-case": { vendorCaseAdmitted: async () => { calls.push("probe"); return scenario.probe ?? false; } },
    "@/server/b097-vendor-photos": { vendorPhotosOver: async () => scenario.over ?? null },
    "./estimate-v3": { LEGACY, renderEstimateV3: async (_token: string, compose: boolean) => {
      calls.push(`v3:${compose}`); return scenario.v3 === "legacy" ? LEGACY : scenario.v3;
    } },
  });
  const render = mod.default as (props: unknown) => Promise<React.ReactElement>;
  try {
    const node = await render({ params: Promise.resolve({ token }), searchParams: Promise.resolve({ compose: scenario.compose }) });
    return { calls, html: renderToStaticMarkup(node), formContext };
  } catch (error) {
    if (error === NOT_FOUND) return { calls, html: null, formContext };
    throw error;
  }
}

test("EST OFF (null context) or a refused token: 404 from the unchanged legacy read; the probe never runs", async () => {
  assert.deepEqual((await page({ context: null })).calls, ["context", "notFound"]);
  const refused = Object.assign(new Error("x"), { cause: { code: "42501" } });
  assert.deepEqual((await page({ context: refused })).calls, ["context", "notFound"]);
});

test("VEN-01: without vendor_link the estimate page goes to the link's own page", async () => {
  assert.deepEqual((await page({ context: null, waits: true })).calls, ["context", `redirect /v/${token}`]);
});

test("EST ON, vendor_job_v3 OFF (or a failed probe): exactly one extra probe, then today's legacy page with the four old context keys", async () => {
  const off = await page({ probe: false });
  assert.deepEqual(off.calls, ["context", "probe", "prefs"]);
  assert.match(off.html ?? "", /data-testid="legacy-form"/);
  assert.match(off.html ?? "", /data-testid="legacy-upload"/);
  // VEN-29-AC4a: no step is left that would send a photo, so the sentence stands where the upload was.
  const over = (await page({ probe: false, over: "安居物業" })).html ?? "";
  assert.match(over, /<p data-testid="vendor-photos-over">i_vendor_photos_over<\/p><form data-testid="legacy-form">/);
  assert.doesNotMatch(over, /legacy-upload/);
  assert.deepEqual(off.formContext, { headId: null, currency: "TWD", minorUnit: 2, photos: [{ id: "p1" }] }, "the client payload stays as today");
});

test("vendor_job_v3 admits: the 3.0 page; superseded (Q3s, not built) keeps the legacy page; ?compose=1 is passed through", async () => {
  const v3 = await page({ probe: true, v3: <main data-testid="v3" />, compose: "1" });
  assert.deepEqual(v3.calls, ["context", "probe", "v3:true"]);
  assert.equal(v3.html, '<main data-testid="v3"></main>');
  const legacy = await page({ probe: true, v3: "legacy" });
  assert.deepEqual(legacy.calls, ["context", "probe", "v3:false", "prefs"]);
  assert.match(legacy.html ?? "", /data-testid="legacy-form"/);
});

const value = { company: "安居物業", closed: false, decision: "accepted", agreedCompletionOn: null, scheduledOn: null, ownerWaitVersion: null,
  estimates: true, photos: [], estimate: null };
type V3Scenario = { job?: unknown; brand?: unknown; loaded?: unknown; stage?: string };
async function v3(scenario: V3Scenario) {
  const calls: string[] = [];
  const mod = compile(here("./estimate-v3.tsx"), {
    "node:crypto": { randomUUID: () => "00000000-0000-4000-8000-000000000009" },
    "next/navigation": { notFound: () => { calls.push("notFound"); throw NOT_FOUND; } },
    "@/components/v3/vendor/line-match-entry": { VendorLineMatchEntry: () => null },
    "@/components/v3/vendor/token-shell": { VendorTokenShell: ({ caseView }: { caseView: React.ReactNode }) => <div data-testid="shell">{caseView}</div> },
    "@/components/v3/vendor/vendor-estimate": { EstimateReadError: () => <p data-testid="read-error" />, EstimateSkeleton: () => <p data-testid="skeleton" />,
      VendorEstimateView: () => <p data-testid="view" /> },
    "@/i18n": { makeT: () => (key: string) => key },
    "@/server/b105-vendor-case": { loadVendorCase: async () => { calls.push("case"); return scenario.loaded === undefined ? { state: "ready", value } : scenario.loaded; },
      vendorCaseStage: () => scenario.stage ?? "open" },
    "@/server/b066-estimate-versions": { loadVendorEstimateView: async () => { calls.push("view"); return null; } },
    "@/server/line/vendor-entry": { vendorLineEntryEnabled: async () => false },
    "@/server/session": { requestPrefs: async () => ({ locale: "zh-TW" }) },
    "@/server/vendor-repair": { loadVendorJob: async () => { calls.push("job"); return scenario.job === undefined ? { title: "t", address: "a", window: "w", vendorLink: { sharingApproved: true, capability: "write" } } : scenario.job; } },
    "@/server/vendor-token-brand": { vendorTokenBrand: async () => { calls.push("brand"); return scenario.brand === undefined ? { property: "p" } : scenario.brand; } },
    "@/lib/b066-estimate-props": { estimateProps: () => ({}) },
  });
  const render = mod.renderEstimateV3 as (token: string, compose: boolean) => Promise<unknown>;
  try { return { calls, out: await render(token, false), LEGACY: mod.LEGACY }; } catch (error) {
    if (error === NOT_FOUND) return { calls, out: "404", LEGACY: mod.LEGACY };
    throw error;
  }
}

test("after a positive probe: the photos-page chain; refusals 404 and a failed case read is the GS-02 error, never legacy", async () => {
  const ok = await v3({});
  assert.deepEqual(ok.calls, ["job", "brand", "case"]);
  assert.match(renderToStaticMarkup(ok.out as React.ReactElement), /data-testid="shell"/);
  for (const scenario of [{ job: null }, { job: { vendorLink: { sharingApproved: false } } }, { brand: null }, { loaded: null }] as V3Scenario[]) {
    assert.equal((await v3(scenario)).out, "404", JSON.stringify(scenario));
  }
  for (const stage of ["accept", "declined", "closed"]) assert.equal((await v3({ stage })).out, "404", stage);
  assert.equal((await v3({ loaded: { state: "ready", value: { ...value, estimates: false } } })).out, "404");
  const unavailable = await v3({ loaded: { state: "unavailable" } });
  assert.match(renderToStaticMarkup(unavailable.out as React.ReactElement), /data-testid="read-error"/);
  const superseded = await v3({ loaded: { state: "ready", value: { ...value, estimate: { state: "superseded", isCurrent: false } } } });
  assert.equal(superseded.out, superseded.LEGACY, "Q3s is not built: the legacy page renders instead");
});

test("source order: the legacy context read precedes the probe, and the legacy page never calls the locking loader", () => {
  const source = readFileSync(here("./page.tsx"), "utf8");
  const read = source.indexOf("await vendorEstimateContext(token)"), probe = source.indexOf("await vendorCaseAdmitted(token)");
  assert.ok(read > 0 && probe > read);
  assert.doesNotMatch(source, /loadVendorJob|vendorTokenBrand|loadVendorCase\(/, "no lock or cleanup on the legacy path");
});
