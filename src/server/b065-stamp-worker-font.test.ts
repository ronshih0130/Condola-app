import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import * as fontkitModule from "@pdf-lib/fontkit";
import { b065FontLoader, generateVendorStamp, StampGenerationError } from "./b065-stamp-generator";
import { generateAccountStamp } from "./b065-account-stamp";
import type { StampView } from "./b065-stamp";

const FONT_PATH = "/fonts/LXGWWenKaiTC-Regular-Big5-subset.ttf";
const contextSymbol = Symbol.for("__cloudflare-context__");
const globals = globalThis as Record<symbol | string, unknown>;
const unavailable = (error: unknown) => error instanceof StampGenerationError && error.code === "stamp_font_unavailable";
const view: StampView = {
  state: "none", status: "needs_stamp", inputsFit: true, inputsSha256: "a".repeat(64),
  inputs: { name: "測試", tax_id: null, representative: null, address: null, phone_e164: null },
  current: null, consents: [],
};

function setGlobal(t: TestContext, key: symbol | string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else delete globals[key];
  });
}

function withAssets(t: TestContext, respond: () => Promise<Response>) {
  const assets = {
    async fetch(request: Request) {
      assert.equal(this, assets, "binding receiver preserved");
      assert.equal(request.url, "https://assets.local" + FONT_PATH);
      assert.equal(request.redirect, "manual");
      assert.equal(request.method, "GET");
      return respond();
    },
  };
  const assetFetch = t.mock.method(assets, "fetch");
  setGlobal(t, contextSymbol, { env: { ASSETS: assets }, cf: undefined });
  const externalFetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected public fetch"); });
  return { assetFetch, externalFetch };
}

// VEN-18-AC6/7/10, J5.10: use the current Worker version's pinned static asset.
test("Worker ASSETS wins without APP_URL; parallel loads share the pinned face", async t => {
  const old = process.env.APP_URL;
  delete process.env.APP_URL;
  t.after(() => { if (old !== undefined) process.env.APP_URL = old; });
  const { assetFetch, externalFetch } = withAssets(t, async () => new Response(readFileSync("public" + FONT_PATH)));
  const fonts = b065FontLoader();
  const [first, second] = await Promise.all([generateVendorStamp(view, fonts), generateVendorStamp(view, fonts)]);
  assert.deepEqual(first, second);
  assert.equal(assetFetch.mock.callCount(), 1);
  assert.equal(externalFetch.mock.callCount(), 0);
});

test("Worker HTTP redirects, short/oversize bodies and hash mismatches fail closed with stage-only logs", async t => {
  const log = t.mock.method(console, "error", () => {});
  const wrongHash = readFileSync("public" + FONT_PATH);
  wrongHash[0] ^= 1;
  const responses = [
    new Response(null, { status: 302, headers: { Location: "https://example.invalid/private" } }),
    new Response(new Uint8Array(1)),
    new Response(new Uint8Array(wrongHash.length + 1)),
    new Response(wrongHash),
  ];
  const { externalFetch } = withAssets(t, async () => responses.shift()!);
  const fonts = b065FontLoader();
  for (let i = 0; i < 4; i++) await assert.rejects(fonts.kai(), unavailable);
  assert.equal(externalFetch.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    [{ event: "b065_stamp_font", stage: "fetch", cls: "Error", status: 302 }],
    [{ event: "b065_stamp_font", stage: "length", cls: "Error", status: 200 }],
    [{ event: "b065_stamp_font", stage: "length", cls: "Error", status: 200 }],
    [{ event: "b065_stamp_font", stage: "hash", cls: "Error" }],
  ]);
});

test("Worker binding rejection logs only the error class and never retries via APP_URL", async t => {
  const log = t.mock.method(console, "error", () => {});
  const { assetFetch, externalFetch } = withAssets(t, async () => { throw new TypeError("private URL or vendor data"); });
  await assert.rejects(b065FontLoader().kai(), unavailable);
  assert.equal(assetFetch.mock.callCount(), 1);
  assert.equal(externalFetch.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[{ event: "b065_stamp_font", stage: "fetch", cls: "TypeError" }]]);
});

test("Worker context with missing ASSETS must not fall back to the public host", async t => {
  setGlobal(t, contextSymbol, { env: {}, cf: undefined });
  const old = process.env.APP_URL;
  process.env.APP_URL = "https://example.invalid";
  t.after(() => { if (old === undefined) delete process.env.APP_URL; else process.env.APP_URL = old; });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 500 }));
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(b065FontLoader().kai(), unavailable);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[{ event: "b065_stamp_font", stage: "fetch", cls: "Error" }]]);
});

test("Workerd without an initialized context must not fall back to APP_URL", async t => {
  setGlobal(t, contextSymbol, undefined);
  setGlobal(t, "navigator", { userAgent: "Cloudflare-Workers" });
  const old = process.env.APP_URL;
  process.env.APP_URL = "https://example.invalid";
  t.after(() => { if (old === undefined) delete process.env.APP_URL; else process.env.APP_URL = old; });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 500 }));
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(b065FontLoader().kai(), unavailable);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[{ event: "b065_stamp_font", stage: "fetch", cls: "Error" }]]);
});

test("pinned bytes that fail at font parsing log parse, not hash or fetch", async t => {
  const mod = fontkitModule as unknown as { create?: (bytes: Uint8Array) => unknown; default?: { create: (bytes: Uint8Array) => unknown } };
  t.mock.method(mod.default ?? mod, "create", () => { throw new RangeError("private parser detail"); });
  const log = t.mock.method(console, "error", () => {});
  const fonts = b065FontLoader(async () => readFileSync("public" + FONT_PATH));
  await assert.rejects(fonts.kai(), unavailable);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[{ event: "b065_stamp_font", stage: "parse", cls: "RangeError" }]]);
});

test("bundled fallback remains pinned and a read/conversion failure logs no input data", async t => {
  const fallback = readFileSync("public/fonts/DroidSansFallback-subset.ttf");
  setGlobal(t, "__CONDOLA_FONTS", { cjk: fallback });
  assert.ok((await b065FontLoader().fallback()).hasGlyphForCodePoint(19970));
  const invalid = new ArrayBuffer(1);
  structuredClone(invalid, { transfer: [invalid] });
  globals.__CONDOLA_FONTS = { cjk: invalid };
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(b065FontLoader().fallback(), unavailable);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[{ event: "b065_stamp_font", stage: "fallback", cls: "TypeError" }]]);
});

test("route outcome mapping logs null SQLSTATE, keeps 503 busy, and never saves on generation failure", async t => {
  const log = t.mock.method(console, "error", () => {});
  const generate = async () => { throw new StampGenerationError("stamp_font_unavailable"); };
  const save = t.mock.fn(async () => { throw new Error("must not save"); });
  const result = await generateAccountStamp({ orgId: "synthetic", view }, "test-request", {
    admit: async () => null, generate, save, denied: () => false, invalidGeneration: () => false,
  });
  assert.deepEqual(result, { http: 503, status: "busy" });
  assert.equal(save.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[{ event: "b065_stamp_route", stage: "generate", cls: "StampGenerationError", status: 503, sqlstate: null, errClass: "StampGenerationError" }]]);
});

test("route write failure is distinguished from generation and arbitrary error names are not logged", async t => {
  const log = t.mock.method(console, "error", () => {});
  const error = new Error("private details");
  error.name = "private vendor name";
  const result = await generateAccountStamp({ orgId: "synthetic", view }, "test-request", {
    admit: async () => null,
    generate: async () => ({ svg: "", inputsSha256: "a".repeat(64), fontId: "test", generatorVersion: "test", fallbackCodepoints: [] }),
    save: async () => { throw error; }, denied: () => false, invalidGeneration: () => false,
  });
  assert.deepEqual(result, { http: 503, status: "busy" });
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[{ event: "b065_stamp_route", stage: "save", cls: "UnknownError", status: 503, sqlstate: null, errClass: "Error" }]]);
});
