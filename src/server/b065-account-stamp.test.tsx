import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { accountStampPresentation, generateAccountStamp, parseAccountStampRequest } from "./b065-account-stamp";
import { stampSha256, type StampArtInput, type StampView, type StampWriteResult } from "./b065-stamp";
import { AccountStamp, AccountStampControls, createAccountStampSaver } from "../components/v3/vendor/account-stamp";
import { appReact } from "./mounted-browser";

const requestId = "00000000-0000-4000-8000-000000000001";
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="1" y="1" width="98" height="98" fill="#B31B1B"/></svg>';
const digest = stampSha256(svg);
const none: StampView = { state: "none", status: "needs_stamp", inputs: { name: "Synthetic", tax_id: "00000000", representative: null, address: null, phone_e164: null },
  inputsFit: true, inputsSha256: "a".repeat(64), current: null, consents: [] };
const generated: StampView = { ...none, state: "generated", status: "needs_consent", current: { version: 2, source: "generated", svg, sha256: digest, sealId: null, consented: false, createdAt: "2026-12-01T00:00:00Z" } };
const saved: StampWriteResult = { status: "recorded", version: 2, sha256: digest, replayed: false };
const art = (view: StampView): StampArtInput => ({ svg, inputsSha256: view.inputsSha256!, fontId: "test", generatorVersion: "test", fallbackCodepoints: [1] });
const scope = (view = none, orgId = "org") => ({ orgId, view });

test("account stamp presentation distinguishes real none, immutable valid generated art and non-display states", () => {
  assert.deepEqual(accountStampPresentation(none), { state: "none" });
  const view = accountStampPresentation({ ...generated, state: "stale", consents: [
    { version: 1, source: "generated", sha256: "b".repeat(64), kind: "consented", consentedAt: "2026-12-01T00:00:00Z" },
    { version: 2, source: "uploaded", sha256: "c".repeat(64), kind: "adopted_upload", consentedAt: "2026-12-02T00:00:00Z" },
  ] });
  assert.equal(view.state, "generated"); if (view.state !== "generated") throw new Error("expected generated");
  assert.equal(view.sha256, digest); assert.equal(Buffer.from(view.image.split(",")[1], "base64").toString(), svg);
  assert.deepEqual(view.history, ["2026-12-01 08:00"]); assert.equal(view.emptyHistory, false);
  assert.doesNotMatch(JSON.stringify(view), /Synthetic|00000000|bbbbbbbb|cccccccc/);
  assert.deepEqual(accountStampPresentation({ ...generated, current: { ...generated.current!, sha256: "a".repeat(64) } }), { state: "error" });
  assert.deepEqual(accountStampPresentation({ ...generated, current: { ...generated.current!, source: "uploaded" } }), { state: "hidden" });
  assert.deepEqual(accountStampPresentation({ ...generated, current: null }), { state: "error" });
  assert.deepEqual(accountStampPresentation({ ...generated, state: "none" }), { state: "error" });
  assert.equal(parseAccountStampRequest({ requestId }), requestId);
  assert.equal(parseAccountStampRequest({ requestId, svg }), null);
  assert.equal(parseAccountStampRequest({ requestId: "bad" }), null);
});

test("VEN-18 account stamp history shows the approved empty state when no displayable generated consents remain", () => {
  const uploaded = { version: 1, source: "uploaded", sha256: "b".repeat(64), kind: "adopted_upload", consentedAt: "2026-12-01T00:00:00Z" } as const;
  const invalid = { version: 2, source: "generated", sha256: digest, kind: "consented", consentedAt: "invalid" } as const;
  for (const consents of [[uploaded], [invalid], [uploaded, invalid]]) {
    const view = accountStampPresentation({ ...generated, consents });
    assert.equal(view.state, "generated");
    if (view.state !== "generated") throw new Error("expected generated");
    assert.deepEqual(view.history, []);
    assert.equal(view.emptyHistory, true);
    const html = renderToStaticMarkup(<AccountStamp locale="zh-TW" view={view}/>);
    assert.match(html, /同意紀錄/);
    assert.match(html, /尚無同意紀錄；取得同意前，無法使用此印章開立收據。/);
    assert.doesNotMatch(html, /已同意使用系統產生的印章開立收據/);
  }
  const view = accountStampPresentation({ ...generated, consents: [uploaded, invalid, { ...invalid, consentedAt: "2026-12-01T00:00:00Z" }] });
  assert.equal(view.state, "generated");
  if (view.state !== "generated") throw new Error("expected generated");
  const html = renderToStaticMarkup(<AccountStamp locale="zh-TW" view={view}/>);
  assert.match(html, /已同意使用系統產生的印章開立收據/);
  assert.match(html, /2026-12-01 08:00/);
  assert.doesNotMatch(html, /尚無同意紀錄/);
});

test("stale-only retry re-admits same org and reuses client request ID; covered outcomes preserve writer limits", async () => {
  const refreshed = { ...none, inputsSha256: "b".repeat(64) };
  const calls: string[] = []; const writes: (StampArtInput & {requestId: string})[] = [];
  const deps = {
    admit: async () => { calls.push("admit"); return scope(refreshed); },
    generate: async (view: StampView) => { calls.push("generate"); return art(view); },
    save: async (_orgId: string, input: StampArtInput & {requestId: string}): Promise<StampWriteResult> => {
      calls.push("save"); writes.push(input); return writes.length === 1 ? { status: "rejected_stale" } : saved;
    }, denied: () => false, invalidGeneration: () => false,
  };
  assert.deepEqual(await generateAccountStamp(scope(), requestId, deps), { http: 200, status: "recorded" });
  assert.deepEqual(calls, ["generate", "save", "admit", "generate", "save"]);
  assert.deepEqual(writes.map(w => [w.requestId, w.inputsSha256]), [[requestId, none.inputsSha256], [requestId, refreshed.inputsSha256]]);
  for (const status of ["rejected_conflict", "rejected_superseded", "busy", "rejected_invalid"] as const) {
    let count = 0;
    const actual = await generateAccountStamp(scope(), requestId, { ...deps, admit: async () => { throw new Error("no re-admission"); },
      save: async () => { count++; return { status }; } });
    assert.equal(count, 1); assert.equal(actual.http, status === "busy" ? 503 : status === "rejected_invalid" ? 400 : 409);
  }
  let second = 0;
  assert.equal((await generateAccountStamp(scope(), requestId, { ...deps, save: async () => { second++; return {status:"rejected_stale"}; } })).http, 409);
  assert.equal(second, 2);
  for (const record of [null, scope(refreshed, "another"), scope({...generated, current:{...generated.current!, source:"uploaded"}})]) {
    let writes = 0;
    const r = await generateAccountStamp(scope(), requestId, { ...deps, admit: async () => record, save: async () => { writes++; return { status: "rejected_stale" }; } });
    assert.equal(writes, 1); assert.equal(r.http, record?.orgId === "org" ? 409 : 404);
  }
  const before = calls.length;
  assert.equal((await generateAccountStamp(scope({...none, inputsFit: false}), requestId, deps)).http, 400);
  assert.equal(calls.length, before, "invalid inputs do not reach the generator or writer");
});

test("transport retry uses same ID; terminal outcomes clear ID and refresh only on recovery", async () => {
  let refresh = 0, ids = 0; const posts: string[] = [];
  const responses = [503, 409, 200];
  const saver = createAccountStampSaver({ newId: () => `id-${++ids}`, refresh: () => { refresh++; }, fetch: async (_path, init) => {
    posts.push(JSON.parse(String(init.body)).requestId);
    const status = responses.shift()!; return Response.json({ status: status === 200 ? "recorded" : "busy" }, {status});
  } });
  assert.equal(await saver.save(), "retryable"); assert.equal(refresh, 0);
  assert.equal(await saver.save(), "terminal"); assert.deepEqual(posts, ["id-1", "id-1"]);
  saver.recover(); assert.equal(refresh, 1); assert.equal(posts.length, 2);
  assert.equal(await saver.save(), "saved"); assert.deepEqual(posts, ["id-1", "id-1", "id-2"]); assert.equal(refresh, 2);
});

test("approved generated and none UI: only current preview, exact historical copy, no new consent/upload or EN control", () => {
  const view = accountStampPresentation(generated); assert.equal(view.state, "generated"); if (view.state !== "generated") throw new Error("expected view");
  const html = renderToStaticMarkup(<AccountStamp locale="zh-TW" view={view}/>);
  // Spec-Change: Ron 2026-12-04 approved (decision-sheet item 2) — formal no-consent stamp status copy.
  for (const label of ["收據印章", "重新產生", "同意紀錄", "尚無同意紀錄；取得同意前，無法使用此印章開立收據。", "系統產生的印章"]) assert.ok(html.includes(label), label);
  assert.match(html, /<img[^>]*src="data:image\/svg\+xml;base64,/); assert.doesNotMatch(html, /<svg|上傳印章|使用這枚印章並繼續/);
  assert.equal(renderToStaticMarkup(<AccountStamp locale="en" view={view}/>), "");
  assert.match(renderToStaticMarkup(<AccountStampControls locale="zh-TW" regenerate={false}/>), /產生印章/);
  assert.equal(renderToStaticMarkup(<AccountStampControls locale="en" regenerate={false}/>), "");
});

test("mounted account stamp: mobile/desktop current art, pending/failed retry, terminal reload without POST", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const { readFileSync } = await import("node:fs");
  const { launchMountedBrowser } = await import("./mounted-browser");
  const view = accountStampPresentation(generated); assert.equal(view.state, "generated");
  if (view.state !== "generated") throw new Error("expected generated");
  const bundle = await build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client';
    import {AccountStamp} from './src/components/v3/vendor/account-stamp';
    createRoot(document.getElementById('root')).render(<AccountStamp locale="zh-TW" view={${JSON.stringify(view)}}/>);`,
    resolveDir: process.cwd(), loader: "tsx" }, bundle:true, write:false, platform:"browser", plugins:[appReact], jsx:"automatic", logLevel:"silent",
    define:{"process.env.NODE_ENV": '"test"'} });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{width:390,height:800} });
  let gets=0; const posted: string[]=[]; const responses: ((status:number)=>void)[]=[];
  const css = readFileSync("public/brand/v3/theme.css","utf8") + readFileSync("public/brand/v3/vendor-activation.css","utf8");
  await page.route("**/*", async route => {
    const url = route.request().url();
    if (url === "http://127.0.0.1/") { gets++; return route.fulfill({contentType:"text/html",body:`<html lang="zh-TW" data-brand="v2" data-brand-v3><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script src="/test-bundle.js"></script></html>`}); }
    if (url === "http://127.0.0.1/test-bundle.js") return route.fulfill({contentType:"application/javascript",body:bundle.outputFiles[0].text});
    if (url === "http://127.0.0.1/api/vendor-account/stamp") {
      posted.push(JSON.parse(route.request().postData()!).requestId);
      const status=await new Promise<number>(resolve=>responses.push(resolve));
      return route.fulfill({status,contentType:"application/json",body:JSON.stringify({status:status===200?"recorded":"busy"})});
    }
    return route.abort();
  });
  const answer=async(status:number)=>{for(let i=0;!responses.length&&i<200;i++)await new Promise(r=>setTimeout(r,20));assert.ok(responses.length);responses.shift()!(status)};
  await page.goto("http://127.0.0.1/");
  const preview=page.getByTestId("account-stamp-preview"), regen=page.getByRole("button",{name:"重新產生"});
  await regen.waitFor(); assert.equal(await preview.getAttribute("src"),view.image);
  for(const width of [390,1280]) {
    await page.setViewportSize({width,height:800}); const rect=await preview.boundingBox();assert.ok(rect&&rect.width>0&&rect.width<=width&&rect.height>0&&rect.x>=0&&rect.x+rect.width<=width);
    assert.ok(await page.getByText("同意紀錄",{exact:true}).isVisible());
  }
  await regen.click(); await page.waitForFunction(()=>document.querySelector('[aria-busy="true"]')!==null); assert.equal(await regen.isDisabled(),true);
  await answer(503); await page.getByRole("button",{name:"再試一次"}).waitFor(); assert.equal(await preview.getAttribute("src"),view.image);
  await page.getByRole("button",{name:"再試一次"}).click(); await answer(409); await page.getByRole("button",{name:"再試一次"}).waitFor();
  assert.equal(posted.length,2); assert.equal(posted[1],posted[0]);
  await Promise.all([page.waitForNavigation(),page.getByRole("button",{name:"再試一次"}).click()]); await regen.waitFor();
  assert.equal(gets,2); assert.equal(posted.length,2); assert.equal(await preview.getAttribute("src"),view.image);
  await regen.click(); await Promise.all([page.waitForNavigation(),answer(200)]); await regen.waitFor();
  assert.equal(gets,3); assert.equal(posted.length,3); assert.notEqual(posted[2],posted[1]);
});
