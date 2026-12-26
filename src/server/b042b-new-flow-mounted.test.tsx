import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// B-042b 新增物件 mounted: the real PropertyNewFlow (React state, focus) in a local headless browser; only the server
// action and the Next router are stubbed. u-new → u-new-err (no request) → u-new-rooms → u-owner (three options, no
// 「我自己就是屋主」) → u-owner-new → u-saving (one send, inputs locked) → u-save-fail (GS-02, inputs kept, same token on
// 再試一次) → success lands on R41 with ?created=v3. A 戶 added to a property with an owner skips step 2.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { PropertyNewFlow } from "./src/components/v3/m/properties/new-flow";
  window.calls = []; window.pushed = [];
  window.submit = input => new Promise((resolve, reject) => window.calls.push({ input, resolve, reject }));
  window.mount = () => {
    const owners = [{ id: "owner-1", name: "林美華", phoneTail: "678", properties: ["中山路 8 號"], propertyCount: 1 },
      { id: "owner-2", name: "王大同", phoneTail: null, properties: [], propertyCount: 0 },
      { id: "owner-3", name: "王大同", phoneTail: "321", properties: ["和平東路 1 號", "復興南路 2 號"], propertyCount: 5 },
      { id: "owner-4", name: "李小美", properties: [], propertyCount: 0 }];
    const properties = [{ id: "prop-1", name: "信義路二段 100 號", ownerName: "陳美玲" }, { id: "prop-2", name: "復興南路一段 88 號", ownerName: null }];
    createRoot(document.getElementById("root")).render(
      <PropertyNewFlow owners={owners} properties={properties} submit={input => window.submit(input)} newToken={() => "token-" + window.calls.length} />);
  };
`;
type Call = { input: Record<string, unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
type W = { calls: Call[]; pushed: string[]; mount: () => void };

test("B-042b 新增物件 mounted: step 1 validation, rooms, owner step, saving, GS-02 failure and retry, landing; inherited owner", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = existsSync(chromium.executablePath()) ? undefined : existsSync(system) ? system : null;
  if (executablePath === null) { t.skip("No local Chromium or Chrome for the mounted flow test"); return; }
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next-navigation", namespace: "stub" }));
      b.onLoad({ filter: /^next-navigation$/, namespace: "stub" }, () => ({ contents: "export const useRouter = () => ({ push: href => { window.pushed.push(href); }, replace() {}, refresh() {} });", loader: "js" }));
    } }],
  });
  assert.doesNotMatch(bundle.outputFiles[0].text, /INSERT INTO|pg_advisory|createPropertyV3/, "no server code in the browser bundle");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const open = async () => {
    const page = await browser.newPage();
    await page.route("**/*", route => route.request().url().startsWith("http://127.0.0.1/")
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort());
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => (window as unknown as W).mount());
    return page;
  };
  const page = await open();
  const calls = () => page.evaluate(() => (window as unknown as W).calls.map(c => c.input));
  const focused = () => page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute("data-testid") || document.activeElement?.tagName || null);
  const summary = () => page.textContent('[data-testid="b042b-summary"]');

  // B042B_NEW_FLOW_V3 u-new-err: name typed, no 出租方式 → inline error, focus on it, no request; blank 單位號碼 is no error.
  await page.fill("#b042b-name", "民生東路三段 25 號");
  await page.click('[data-testid="b042b-next"]');
  assert.equal(await page.textContent('[data-testid="b042b-mode-error"]'), "請選擇一種出租方式。", "B042B_NEW_FLOW_V3 mode error");
  assert.equal(await page.textContent('[data-testid="b042b-error-summary"]'), "還有 1 個欄位要填：出租方式。", "B042B_ERROR_SUMMARY u-new-err verbatim");
  assert.equal(await focused(), "b042b-mode-error", "B042B_NEW_FLOW_V3 focus on the first error");
  assert.equal(await page.getAttribute("#b042b-unit", "aria-invalid"), null);
  assert.deepEqual(await calls(), [], "B042B_NEW_FLOW_V3 no request while step 1 is invalid");
  // Empty name too: the name field is the first error.
  await page.fill("#b042b-name", "");
  await page.click('[data-testid="b042b-next"]');
  assert.equal(await page.getAttribute("#b042b-name", "aria-invalid"), "true");
  assert.equal(await focused(), "b042b-name");
  assert.equal(await page.textContent('[data-testid="b042b-error-summary"]'), "還有 2 個欄位要填：物件名稱、出租方式。", "B042B_ERROR_SUMMARY two fields");
  await page.fill("#b042b-name", "民生東路三段 25 號");
  await page.fill("#b042b-unit", "3F");

  // u-new-rooms: 分房 → 房間數 with chips 房間 A…; 5 rooms; rename one chip; 「將建立」 shows 5 間.
  await page.click('[data-kit-field="b042b-mode"] [data-value="by_room"]');
  assert.equal(await page.locator('[data-testid="b042b-mode-error"]').count(), 0);
  assert.equal(await page.locator('[data-testid="b042b-error-summary"]').count(), 0, "B042B_ERROR_SUMMARY clears once filled");
  for (let i = 0; i < 4; i += 1) await page.click('button[aria-label="增加房間數"]');
  assert.deepEqual(await page.locator('[data-testid="b042b-room-chips"] input').evaluateAll(els => els.map(e => (e as HTMLInputElement).value)),
    ["房間 A", "房間 B", "房間 C", "房間 D", "房間 E"], "B042B_NEW_FLOW_V3 chips");
  await page.fill('[data-testid="b042b-room-chips"] input >> nth=0', "主臥");
  assert.match(await summary() ?? "", /民生東路三段 25 號.*3F.*分房出租.*5 間/, "B042B_NEW_FLOW_V3 將建立");
  // MGT-79-AC7 (walk finding W13): left blank, the summary says 「整戶」 as the field's help does, in both modes.
  await page.fill("#b042b-unit", " ");
  assert.match(await summary() ?? "", /單位號碼整戶出租方式分房出租/, "W13 分房");
  await page.fill("#b042b-unit", "3F");
  assert.doesNotMatch((await page.textContent("body") ?? "").replace("這只是用來辨認各單位的代號，不是地址，也不是樓層。", ""), /電|月租|地址|還有必填/, "B042B_NEW_FLOW_V3 MGT-90-AC1, errors cleared");

  // u-owner: three options and the skip link; no 我自己就是屋主.
  await page.click('[data-testid="b042b-next"]');
  const body = await page.textContent("body") ?? "";
  // Spec-Change: MGT-54 set-up list (adopted 2026-12-22) — the skip button says what it does.
  for (const text of ["屋主之後也能補。想快點開始，直接選第一項或先跳過。", "選現有屋主", "從已建立的屋主挑一位", "新增屋主（只要姓名）", "只填姓名，手機、Email 選填", "先跳過屋主，建立物件"])
    assert.ok(body.includes(text), `B042B_NEW_FLOW_V3 u-owner ${text}`);
  assert.ok(!body.includes("我自己就是屋主"), "B042B_NEW_FLOW_V3 「我自己就是屋主」 is out of B-042b");
  // 建立物件 with no option chosen asks for one; nothing sent.
  assert.match(await page.textContent('[data-testid="b042b-create"]') ?? "", /^建立物件/, "B042B_NEW_FLOW_V3 createButton");
  await page.click('[data-testid="b042b-create"]');
  assert.deepEqual(await calls(), []);
  // u-owner-new: only a name; phone and email folded away.
  await page.click('[data-kit-field="b042b-owner"] [data-value="new"]');
  assert.equal(await page.isVisible("#b042b-owner-phone"), false, "B042B_NEW_FLOW_V3 phone folded");
  await page.click('[data-testid="b042b-create"]');
  assert.equal(await page.getAttribute("#b042b-owner-name", "aria-invalid"), "true");
  assert.deepEqual(await calls(), []);
  await page.fill("#b042b-owner-name", "林美華");

  // B042B_SAVE_FAIL_GS02 u-saving: one send, button busy with 建立中…, inputs locked, 正在建立「…」…
  await page.click('[data-testid="b042b-create"]');
  await page.click('[data-testid="b042b-create"]');
  await page.waitForFunction(() => (window as unknown as W).calls.length === 1);
  assert.equal((await calls()).length, 1, "B042B_SAVE_FAIL_GS02 one send while saving");
  assert.equal(await page.getAttribute('[data-testid="b042b-create"]', "aria-busy"), "true");
  assert.equal(await page.isDisabled("#b042b-owner-name"), true, "B042B_SAVE_FAIL_GS02 inputs locked");
  assert.equal(await page.textContent('[data-testid="b042b-saving"]'), "正在建立「民生東路三段 25 號 3F」…");
  const first = (await calls())[0];
  assert.deepEqual({ ...first, submitToken: undefined }, { name: "民生東路三段 25 號", existingPropertyId: null, unitLabel: "3F", rentalMode: "by_room",
    rooms: ["主臥", "房間 B", "房間 C", "房間 D", "房間 E"], owner: { mode: "new", name: "林美華", phone: "", email: "" }, submitToken: undefined }, "B042B_NEW_FLOW_V3 payload");

  // u-save-fail: 沒有存成功，請再試一次。 + 再試一次, every input kept; 再試一次 resends the same payload and token.
  await page.evaluate(() => (window as unknown as W).calls[0].reject(new Error("network")));
  await page.waitForSelector('[data-testid="b042b-save-fail"]');
  assert.match(await page.textContent('[data-testid="b042b-save-fail"]') ?? "", /沒有存成功，請再試一次。.*再試一次/, "B042B_SAVE_FAIL_GS02");
  assert.equal(await page.inputValue("#b042b-owner-name"), "林美華", "B042B_SAVE_FAIL_GS02 input kept");
  assert.equal(await page.isDisabled("#b042b-owner-name"), false);
  await page.click('[data-testid="b042b-retry"]');
  await page.waitForFunction(() => (window as unknown as W).calls.length === 2);
  const [a, b] = await calls();
  assert.deepEqual(b, a, "B042B_SAVE_FAIL_GS02 retry is the same submit (token included)");
  // A server refusal (not a field error) is the same GS-02 state.
  await page.evaluate(() => (window as unknown as W).calls[1].resolve({ ok: false, error: "errors.generic" }));
  await page.waitForSelector('[data-testid="b042b-save-fail"]');
  // Success lands on the property page with ?created=v3 (R41-PROP-NEW toast).
  await page.click('[data-testid="b042b-retry"]');
  await page.waitForFunction(() => (window as unknown as W).calls.length === 3);
  await page.evaluate(() => (window as unknown as W).calls[2].resolve({ ok: true, href: "/m/properties/p1?created=v3" }));
  await page.waitForFunction(() => (window as unknown as W).pushed.length === 1);
  assert.deepEqual(await page.evaluate(() => (window as unknown as W).pushed), ["/m/properties/p1?created=v3"], "B042B_LANDS_R41_TOAST push");

  // B042B_INHERIT_OWNER_UI: picking a property that has an owner skips step 2 and shows 屋主 read only.
  const second = await open();
  await second.fill("#b042b-name", "信義");
  await second.click('#b042b-name-list button:has-text("信義路二段 100 號")');
  await second.click('[data-kit-field="b042b-mode"] [data-value="whole_unit"]');
  assert.match(await second.textContent('[data-testid="b042b-inherited-owner"]') ?? "", /屋主.*陳美玲/, "B042B_INHERIT_OWNER_UI side panel");
  assert.equal(await second.locator('[data-testid="b042b-next"]').count(), 0, "B042B_INHERIT_OWNER_UI no 下一步：屋主");
  await second.click('[data-testid="b042b-create"]');
  await second.waitForFunction(() => (window as unknown as W).calls.length === 1);
  const inherit = (await second.evaluate(() => (window as unknown as W).calls.map(c => c.input)))[0];
  assert.deepEqual([inherit.existingPropertyId, inherit.owner], ["prop-1", { mode: "skip" }], "B042B_INHERIT_OWNER_UI payload");

  // Two owners with one name differ in the line under the name.
  const pick = await open();
  await pick.fill("#b042b-name", "復興南路一段 88 號");
  await pick.click('[data-kit-field="b042b-mode"] [data-value="whole_unit"]');
  await pick.click('[data-testid="b042b-next"]');
  await pick.click('[data-kit-field="b042b-owner"] [data-value="existing"]');
  assert.deepEqual(await pick.locator(".v3-property-new-picks button small").allTextContents(),
    ["電話末三碼 678，物件：中山路 8 號", "尚未填寫電話，尚無物件", "電話末三碼 321，物件：和平東路 1 號、復興南路 2 號 等 5 個", "尚無物件"]);

  // B042B_OWNER_SKIP_UI: a property without an owner still asks step 2; 先跳過 sends owner skip.
  const third = await open();
  await third.fill("#b042b-name", "復興南路一段 88 號");
  await third.click('[data-kit-field="b042b-mode"] [data-value="whole_unit"]');
  await third.click('[data-testid="b042b-next"]');
  await third.click('[data-testid="b042b-skip"]');
  await third.waitForFunction(() => (window as unknown as W).calls.length === 1);
  const skipped = (await third.evaluate(() => (window as unknown as W).calls.map(c => c.input)))[0];
  assert.deepEqual([skipped.existingPropertyId, skipped.owner], ["prop-2", { mode: "skip" }], "B042B_OWNER_SKIP_UI");
});
