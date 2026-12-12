import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { handleError } from "../app/api/vendor-documents/_http";
import { mapDbError } from "./errors";
import { defaultFont } from "./esign/flow";
import { EsignDenied } from "./esign/access";
import { loadVendorPdfFont } from "./vendor-receipt-pdf";

const FONT_PATH = "/fonts/DroidSansFallback-subset.ttf";
const fixture = readFileSync("public" + FONT_PATH);
const contextSymbol = Symbol.for("__cloudflare-context__");
const globals = globalThis as Record<symbol | string, unknown>;
const unavailable = (error: unknown) => error instanceof Error && error.message === "vendor_pdf_font_unavailable";

function setGlobal(t: TestContext, key: symbol | string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else delete globals[key];
  });
}

function setEnv(t: TestContext, key: string, value?: string) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function withAssets(t: TestContext, respond: () => Promise<Response>) {
  const assets = {
    async fetch(request: Request) {
      assert.equal(this, assets, "binding receiver preserved");
      assert.equal(request.url, "https://assets.local" + FONT_PATH);
      assert.equal(request.method, "GET");
      assert.equal(request.redirect, "manual");
      return respond();
    },
  };
  const assetFetch = t.mock.method(assets, "fetch");
  setGlobal(t, contextSymbol, { env: { ASSETS: assets }, cf: undefined });
  const externalFetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected public fetch"); });
  return { assetFetch, externalFetch };
}

// VEN-05 / J5.11: the Worker reads the current version's pinned asset,
// not the public hostname (including when APP_URL is not configured).
test("vendor PDF Worker ASSETS wins without APP_URL and ignores a configured public origin", async t => {
  setEnv(t, "APP_URL");
  const { assetFetch, externalFetch } = withAssets(t, async () => new Response(fixture));
  assert.deepEqual(Buffer.from(await loadVendorPdfFont()), fixture);
  assert.deepEqual(Buffer.from(await loadVendorPdfFont("https://example.invalid")), fixture);
  assert.equal(assetFetch.mock.callCount(), 2);
  assert.equal(externalFetch.mock.callCount(), 0);
});

test("vendor PDF rejects non-200 responses, short/oversize bodies and wrong SHA with safe stage logs", async t => {
  const log = t.mock.method(console, "error", () => {});
  const wrongHash = Buffer.from(fixture);
  wrongHash[0] ^= 1;
  const responses = [
    new Response(null, { status: 302, headers: { Location: "https://example.invalid/private" } }),
    new Response(fixture, { status: 206 }),
    new Response(new Uint8Array(1)),
    new Response(new Uint8Array(fixture.length + 1)),
    new Response(wrongHash),
  ];
  const { externalFetch } = withAssets(t, async () => responses.shift()!);
  for (let i = 0; i < 5; i++) await assert.rejects(loadVendorPdfFont(), unavailable);
  assert.equal(externalFetch.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    [{ event: "b065_vendor_pdf_font", stage: "fetch", cls: "Error", status: 302 }],
    [{ event: "b065_vendor_pdf_font", stage: "fetch", cls: "Error", status: 206 }],
    [{ event: "b065_vendor_pdf_font", stage: "length", cls: "Error", status: 200 }],
    [{ event: "b065_vendor_pdf_font", stage: "length", cls: "Error", status: 200 }],
    [{ event: "b065_vendor_pdf_font", stage: "hash", cls: "Error", status: 200 }],
  ]);
});

test("vendor PDF logs only allow-listed classes, never arbitrary names/messages or thrown values", async t => {
  const log = t.mock.method(console, "error", () => {});
  const named = new Error("private detail");
  named.name = "private vendor name";
  const errors = [new TypeError("private URL"), named, "private thrown value"];
  const { assetFetch, externalFetch } = withAssets(t, async () => { throw errors.shift(); });
  for (let i = 0; i < 3; i++) await assert.rejects(loadVendorPdfFont(), unavailable);
  assert.equal(assetFetch.mock.callCount(), 3);
  assert.equal(externalFetch.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    [{ event: "b065_vendor_pdf_font", stage: "fetch", cls: "TypeError" }],
    [{ event: "b065_vendor_pdf_font", stage: "fetch", cls: "UnknownError" }],
    [{ event: "b065_vendor_pdf_font", stage: "fetch", cls: "UnknownError" }],
  ]);
});

test("vendor font class is logged before the existing transaction and HTTP 400 mapping", async t => {
  const log = t.mock.method(console, "error", () => {});
  const { externalFetch } = withAssets(t, async () => { throw new TypeError("private binding detail"); });
  const result = await loadVendorPdfFont().then(
    () => assert.fail("font read must fail"),
    error => handleError(mapDbError(error)),
  );
  assert.equal(result.status, 400);
  assert.deepEqual(await result.json(), { error: "invalid_request" });
  assert.deepEqual(log.mock.calls[0]?.arguments, [
    { event: "b065_vendor_pdf_font", stage: "fetch", cls: "TypeError" },
  ]);
  assert.equal(externalFetch.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /private binding detail/);
});

test("vendor PDF and e-sign fail closed in Worker context with no ASSETS", async t => {
  setGlobal(t, contextSymbol, { env: {}, cf: undefined });
  setEnv(t, "APP_URL", "https://example.invalid");
  setEnv(t, "ESIGN_ASSET_ORIGIN", "https://example.invalid");
  const publicFetch = t.mock.method(globalThis, "fetch", async () => new Response(fixture));
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(loadVendorPdfFont(), unavailable);
  await assert.rejects(defaultFont());
  assert.equal(publicFetch.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls[0]?.arguments, [{ event: "b065_vendor_pdf_font", stage: "fetch", cls: "Error" }]);
});

test("vendor PDF and e-sign fail closed in workerd without an initialized context", async t => {
  setGlobal(t, contextSymbol, undefined);
  setGlobal(t, "navigator", { userAgent: "Cloudflare-Workers" });
  setEnv(t, "APP_URL", "https://example.invalid");
  setEnv(t, "ESIGN_ASSET_ORIGIN", "https://example.invalid");
  const publicFetch = t.mock.method(globalThis, "fetch", async () => new Response(fixture));
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(loadVendorPdfFont(), unavailable);
  await assert.rejects(defaultFont());
  assert.equal(publicFetch.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls[0]?.arguments, [{ event: "b065_vendor_pdf_font", stage: "fetch", cls: "Error" }]);
});

test("plain Node uses configured APP_URL, manual redirects, exact 200 and the pinned bytes", async t => {
  setGlobal(t, contextSymbol, undefined);
  setEnv(t, "APP_URL", "https://example.invalid");
  const log = t.mock.method(console, "error", () => {});
  const responses = [new Response(fixture), new Response(fixture, { status: 201 })];
  const publicFetch = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://example.invalid" + FONT_PATH);
    assert.equal(init.redirect, "manual");
    return responses.shift()!;
  });
  assert.deepEqual(Buffer.from(await loadVendorPdfFont()), fixture);
  await assert.rejects(loadVendorPdfFont(), unavailable);
  assert.equal(publicFetch.mock.callCount(), 2);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    [{ event: "b065_vendor_pdf_font", stage: "fetch", cls: "Error", status: 201 }],
  ]);
});

test("e-sign default font in Worker uses ASSETS even without ESIGN_ASSET_ORIGIN", async t => {
  setEnv(t, "ESIGN_ASSET_ORIGIN");
  const { assetFetch, externalFetch } = withAssets(t, async () => new Response(fixture));
  assert.deepEqual(Buffer.from(await defaultFont()), fixture);
  assert.equal(assetFetch.mock.callCount(), 1);
  assert.equal(externalFetch.mock.callCount(), 0);
});

test("e-sign Node font keeps the configured origin policy and requires pinned content", async t => {
  setGlobal(t, contextSymbol, undefined);
  setEnv(t, "ESIGN_ASSET_ORIGIN", "http://example.invalid");
  setEnv(t, "NODE_ENV", "development");
  const wrongHash = Buffer.from(fixture);
  wrongHash[0] ^= 1;
  const responses = [new Response(fixture), new Response(wrongHash), new Response(null, { status: 302 })];
  const publicFetch = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "http://localhost:43123" + FONT_PATH);
    assert.equal(init.redirect, "manual");
    return responses.shift()!;
  });
  await assert.rejects(defaultFont());
  assert.equal(publicFetch.mock.callCount(), 0);
  process.env.ESIGN_ASSET_ORIGIN = "http://localhost:43123";
  assert.deepEqual(Buffer.from(await defaultFont()), fixture);
  // A wrong hash and a redirect are e-sign denials, never a raw error (review r1 minor 1).
  await assert.rejects(defaultFont(), (e: unknown) => e instanceof EsignDenied);
  await assert.rejects(defaultFont(), (e: unknown) => e instanceof EsignDenied);
  assert.equal(publicFetch.mock.callCount(), 3);
});
