import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PHOTO_MAX_BYTES } from "./repair-rules";
import { PhotoRepairRefused, savePhotoRepair, type PhotoRepairAttempt } from "../components/v3/m/photo-repair/form";

test("MGT-143-AC3: durable create and confirmation replays without a second create or upload", async t => {
  const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "photo.jpg", { type: "image/jpeg" });
  let attempt: PhotoRepairAttempt | null = null;
  const calls: { url: string; body: unknown }[] = [];
  let create: unknown = "offline", put = false, confirm = false;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    calls.push({ url, body: options.method === "PUT" ? options.body : JSON.parse(String(options.body)) });
    if (url === "/api/m/photo-repair") {
      assert.ok(attempt, "the attempt was persisted first");
      if (create === "offline") throw Error("offline");
      return Response.json(create);
    }
    if (url === "/api/tickets/photos/sign") return Response.json({ ok: true, path: "photo-path", uploadUrl: "https://storage.example/upload", uploadToken: "fixture-grant" });
    if (url === "https://storage.example/upload") return new Response(null, { status: put ? 200 : 503 });
    if (url === "/api/tickets/photos/confirm") {
      if (!confirm) throw Error("lost answer");
      return Response.json({ ok: true, id: "photo-id" });
    }
    throw Error("unexpected endpoint");
  });
  const save = (photo: File | null = file) => savePhotoRepair({ attempt, scope: "test", unitId: "a", description: "漏水", file: photo, remember: next => { attempt = next; } });
  await assert.rejects(save(), /offline/);
  const first = calls[0];
  assert.deepEqual(first.body, { requestId: (attempt as PhotoRepairAttempt | null)?.requestId, unitId: "a", description: "漏水" });
  await assert.rejects(save(), /offline/);
  assert.deepEqual(calls[1], first);
  create = { ok: true, ticketId: "repair-id" };
  await assert.rejects(save(), /errors.photoStorage/);
  assert.equal((attempt as PhotoRepairAttempt | null)?.ticketId, "repair-id");
  assert.deepEqual(calls.slice(2).map(c => c.url), ["/api/m/photo-repair", "/api/tickets/photos/sign", "https://storage.example/upload"]);
  put = true;
  await assert.rejects(save(), /lost answer/);
  assert.deepEqual(calls.slice(5).map(c => c.url), ["/api/tickets/photos/sign", "https://storage.example/upload", "/api/tickets/photos/confirm"]);
  const confirmation = calls.at(-1);
  attempt = JSON.parse(JSON.stringify(attempt)); // browser reload
  confirm = true;
  assert.deepEqual(await save(null), { ticketId: "repair-id" });
  assert.deepEqual(calls.slice(8), [confirmation]);
});

test("MGT-143-AC3: blocked response stops before signing, and storage failure stops before creation", async t => {
  const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "photo.jpg", { type: "image/jpeg" });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    return Response.json({ ok: false, error: "vacant" }, { status: 400 });
  });
  const args = { attempt: null, scope: "test", unitId: "b", description: "", file };
  await assert.rejects(savePhotoRepair({ ...args, remember: () => { throw Error("storage unavailable"); } }), /storage unavailable/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await savePhotoRepair({ ...args, remember: () => {} }), { blocked: "vacant", unitId: "b" });
  assert.deepEqual(calls, ["/api/m/photo-repair"]);
});

test("MGT-143-AC3: page renders unavailable read state and forwards ready choices, prefill and cancel href", async () => {
  const { readFileSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const ts = await import("typescript");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { brandV3NavigationCopy } = await import("../i18n/lanes/brand-v3");
  const { photoRepairCopy } = await import("../i18n/lanes/brand-v3-photo-repair");
  const requireHere = createRequire(import.meta.url);
  const code = ts.transpileModule(readFileSync("src/app/m/tickets/new/photo/page.tsx", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const units = [{ unitId: "a", propertyName: "甲物件", unitLabel: "101", status: "one" }];
  let view: unknown = { state: "unavailable" }, formProps: Record<string, unknown> | undefined, prefills = 0;
  const session = { orgId: "o", userId: "u", sessionId: "s", locale: "zh-TW" };
  const mocks: Record<string, unknown> = {
    "@/components/v3/m/photo-repair/form": { PhotoRepairForm: (props: Record<string, unknown>) => { formProps = props; return null; } },
    "@/i18n/lanes/brand-v3": { brandV3NavigationCopy },
    "@/i18n/lanes/brand-v3-photo-repair": { photoRepairCopy },
    "@/server/b074-photo-repair": {
      photoRepairChoices: async () => view, photoRepairPrefill: async () => { prefills++; return "a"; },
      photoRepairBackHref: () => "/m/units/a", photoRepairEnabledForOrg: async () => true,
    },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/server/page-flag-gate": { withPageFlagGate: (_spec: unknown, page: (props: unknown, session: unknown) => unknown) => (props: unknown) => page(props, session) },
  };
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : requireHere(name), exports);
  const page = exports.default as (props: unknown) => Promise<Parameters<typeof renderToStaticMarkup>[0]>;
  const render = async () => renderToStaticMarkup(await page({ searchParams: Promise.resolve({ from: "/m/units/a" }) }));
  const unavailable = await render();
  assert.match(unavailable, /維修 › 拍照建立報修/);
  assert.match(unavailable, /目前無法載入，請再試一次。/);
  assert.match(unavailable, /data-state="unavailable"/);
  assert.equal(prefills, 0);
  assert.equal(formProps, undefined);
  view = { state: "ready", units };
  assert.match(await render(), /data-state="ready"/);
  assert.equal(prefills, 1);
  assert.deepEqual(formProps, { units, initialUnitId: "a", cancelHref: "/m/units/a", storageScope: JSON.stringify(["o", "u", "s", "/m/units/a"]) });
  view = { state: "ready", units: [] };
  assert.match(await render(), /data-state="empty"/);
});

test("Gemini MAJOR 1: a definite 4xx refusal (invalid, forbidden, not found) throws PhotoRepairRefused before any upload", async t => {
  const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "photo.jpg", { type: "image/jpeg" });
  for (const [status, error] of [[400, "errors.invalid"], [403, "errors.forbidden"], [404, "errors.notFound"], [401, undefined]] as const) {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => { calls.push(url); return Response.json({ ok: false, error }, { status }); });
    await assert.rejects(savePhotoRepair({ attempt: null, scope: "s", unitId: "u", description: "", file, remember: () => {} }),
      (e: unknown) => e instanceof PhotoRepairRefused && e.key === error);
    assert.deepEqual(calls, ["/api/m/photo-repair"]);
  }
  // A 5xx or a lost answer is not a refusal: the attempt is kept for the same-key retry.
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false, error: "errors.generic" }, { status: 500 }));
  await assert.rejects(savePhotoRepair({ attempt: null, scope: "s", unitId: "u", description: "", file, remember: () => {} }),
    (e: unknown) => !(e instanceof PhotoRepairRefused));
});

test("Gemini MAJOR 1: the form drops a refused attempt so 單位 and 發生什麼事 can be corrected", () => {
  const source = readFileSync("src/components/v3/m/photo-repair/form.tsx", "utf8");
  assert.match(source, /if \(caught instanceof PhotoRepairRefused\) forget\(\);/);
  // Design 12/07 #492 r2/r3: with no attempt the kit Field renders the editable text input; a locked attempt is §4 read-only text.
  assert.match(source, /\{attempt \? \(attempt\.description \? <ReadOnlyField id="photo-repair-description"[\s\S]*?: <Field id="photo-repair-description" label=\{c\.description\}\s+input=\{\{ type: "text", maxLength: 200,/);
  // Storage first, so a throwing sessionStorage never leaves an adopted attempt that was never stored.
  assert.ok(source.indexOf("sessionStorage.setItem(STORAGE_KEY") < source.indexOf("setAttempt(next);"));
});

test("MGT-143-AC3: invalid or missing photos cannot create or upload a repair even when bypassing the picker", async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    throw new Error("unexpected request");
  });
  const oversized = new Uint8Array(PHOTO_MAX_BYTES + 1);
  oversized.set([0xff, 0xd8, 0xff, 0xe0]);
  const args = { attempt: null, scope: "test", unitId: "a", description: "", remember: () => assert.fail("invalid file must not start an attempt") };
  for (const file of [
    null,
    new File(["not an image"], "wrong.jpg", { type: "image/jpeg" }),
    new File([oversized], "big.jpg", { type: "image/jpeg" }),
  ]) {
    await assert.rejects(savePhotoRepair({ ...args, file }));
  }
  assert.deepEqual(calls, []);
});
