import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

// 電費登記 in Brand 4.0, mounted: what is on the screen, and what the form would send, before anything is sent.
const source = `
  import React from "react";
  import { createRoot, hydrateRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { renderToString } from "react-dom/server.browser";
  import { ElectricityFieldsV4 } from "./src/components/v4/electricity-fields";
  import { againCopy } from "./src/i18n/lanes/brand-v3-electricity-again";
  const last = (id, kwh) => ({ id, name: id, label: "tenant", kwh: "", last: { kwh, sums: false, source: "source", filled: null, differs: "differs" }, rate: { href: "/m/units/room/" + id, unset: false, last: "5", missing: false } });
  let n = 0, root;
  const form = over => <form key={n++} onSubmit={event => { event.preventDefault(); window.sent = (window.sent ?? 0) + 1; }}>
      <ElectricityFieldsV4 locale="zh-TW" title="台電帳單" payer={null} price={null} filled="filled" refusal={null}
        copy={againCopy("zh-TW")} labels={{ bill: "bill", total: "total", rooms: "rooms", evenHelp: "", prev: "prev", curr: "curr" }} kind="rooms" spaces={[last("a", 100), last("b", 200)]} registered="registered" sums={null} one={false} again={null} refused={false}
        values={{ bill: "6000", total: "900", "prev:a": "100", "curr:a": "520", "prev:b": "200", "curr:b": "680", "rate:a": "5", "rate:b": "6" }} typed={{}} {...over}><button>go</button></ElectricityFieldsV4></form>;
  window.show = (over = {}) => { root?.unmount(); const box = document.getElementById("root"); box.innerHTML = ""; root = createRoot(box); flushSync(() => root.render(form(over))); };
  // The server's page is there and an answer is given; only then does the page come alive.
  window.early = answer => { root?.unmount(); const box = document.getElementById("root"), node = form({}); box.innerHTML = renderToString(node);
    const before = !!document.querySelector("[data-testid=electricity-fields]").hidden; document.querySelector('[value="' + answer + '"]').checked = true; root = hydrateRoot(box, node); return before; };
`;
test("電費登記: the fields wait for an answer without leaving the form, and what was typed never hides", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No installed browser");
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: source }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" }, alias: { "@": `${process.cwd()}/src` } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.setContent('<!doctype html><div id="root"></div>'); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const show = async (over: object = {}) => { await page.evaluate(props => (window as unknown as { show(props: object): void }).show(props), over); await page.waitForTimeout(100); };
  const fields = () => page.evaluate(() => { const all: Record<string, string[]> = {}; for (const [name, value] of new FormData(document.querySelector("form")!)) (all[name] ??= []).push(String(value)); return all; });
  const seen = () => page.locator('[name="billTotal"]').isVisible();
  const both = { billTotal: ["6000"], totalKwh: ["900"], spaceId: ["a", "b"], kwh: ["", ""], prevKwh: ["100", "200"], currKwh: ["520", "680"], roomRate: ["5", "6"] };

  await show();
  assert.equal(await seen(), false);
  assert.deepEqual(await fields(), { meters: ["1"], ...both }, "hidden, not removed: the price and every room are sent together");
  await page.click("button:text-is('go')");
  assert.equal(await page.evaluate(() => (window as unknown as { sent?: number }).sent ?? 0), 0);
  assert.equal(await page.textContent('fieldset [role="alert"]'), "請選擇這次要更正，還是加上另一個電表。");
  await page.check('[value="correct"]');
  assert.equal(await seen(), true);
  assert.equal(await page.textContent('fieldset [role="alert"]'), "");
  assert.deepEqual(await fields(), { again: ["correct"], meters: ["1"], ...both });

  await page.check('[value="second"]');
  assert.deepEqual(await fields(), { again: ["second"], meters: ["2"], ...both, billTotal: [""], totalKwh: [""] }, "the sums start empty; the rooms keep their own readings");
  const sentence = page.getByTestId("electricity-second");
  assert.equal(await sentence.textContent(), "房間的度數照各自的分表填。總表度數和帳單金額請填兩個電表的合計。");
  const said = (await sentence.boundingBox())!, bill = (await page.locator('[name="billTotal"]').boundingBox())!;
  assert.ok(said.y + said.height <= bill.y);
  assert.equal(await page.evaluate(() => { const between = [...document.querySelectorAll("input:not([type=hidden]), h2, p, label")].filter(node => node.compareDocumentPosition(document.querySelector('[data-testid="electricity-second"]')!) & Node.DOCUMENT_POSITION_PRECEDING); return between[0].querySelector("input")?.name; }), "billTotal", "directly above the first field that needs a sum");

  // Typed, and refused because somebody registered the month in between: open at once, with what was typed.
  await show({ refused: true, typed: { bill: "7000" } });
  assert.equal(await seen(), true);
  assert.deepEqual((await fields()).billTotal, ["7000"]);
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLInputElement).name), "again");
  // A figure that equals the registered one was not typed for two meters; another reading stays.
  await show({ typed: { bill: "6000", total: "950", "prev:a": "110" } });
  await page.check('[value="second"]');
  const second = await fields();
  assert.deepEqual([second.billTotal, second.totalKwh, second.prevKwh], [[""], ["950"], ["110", "200"]]);

  // Answered before the page was ready.
  assert.equal(await page.evaluate(() => (window as unknown as { early(answer: string): boolean }).early("second")), true);
  await page.locator('[name="billTotal"]').waitFor({ state: "visible" });
  assert.deepEqual([(await fields()).again, (await fields()).billTotal, (await fields()).currKwh], [["second"], [""], ["520", "680"]]);

  // MGT-241-AC2/AC3: 修改 opens the price in its own row, for this registration only; the other room keeps its own.
  await show({ registered: null });
  const hint = page.getByTestId("rate-last");
  assert.deepEqual([await page.locator('input[name="roomRate"]:visible').count(), await hint.allTextContents()], [0, ["", "上次登記的電價是每度 NT$5，請確認。"]]);
  await page.getByTestId("rate-edit-a").click();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "rate-a");
  await page.getByTestId("rate-a").fill("5.25");
  assert.deepEqual((await fields()).roomRate, ["5.25", "6"]);
  assert.equal((await hint.allTextContents())[0], "上次登記的電價是每度 NT$5，請確認。");
  assert.equal(await page.getByTestId("rate-help").textContent(), "此處的修改只用於此次登記。之後也要使用新的電價時，請到房間資料修改。");
  assert.equal(await page.getByRole("link", { name: "房間資料" }).getAttribute("href"), "/m/units/room/a");

  await show({ registered: null });
  assert.equal(await seen(), true, "nothing registered, nothing to ask");
  assert.equal(await page.locator("[name=again]").count(), 0);

  await show({ refusal: { id: "b", says: "why" } });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "b curr");
  await page.setViewportSize({ width: 1280, height: 900 });
  assert.equal(await seen(), true);
});

test("the answer of the server is brought into view when it is out of sight, once", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No installed browser");
  const { build } = await import("esbuild");
  const contents = `import React from "react"; import { createRoot } from "react-dom/client"; import { flushSync } from "react-dom"; import { ShownV4 } from "./src/components/v4/shown";
    const root = createRoot(document.getElementById("root")); window.show = answer => flushSync(() => root.render(<><div style={{ height: 300 }} />{answer ? <ShownV4 key={answer}><p>{answer}</p></ShownV4> : null}<div style={{ height: 2000 }} /></>)); window.show("");`;
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.setContent('<!doctype html><style>.b4-shown{scroll-margin-top:120px}</style><div id="root"></div>'); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const show = async (answer: string, from: number) => { await page.evaluate(([says, y]) => { scrollTo(0, y as number); (window as unknown as { show(says: string): void }).show(says as string); }, [answer, from] as const); await page.waitForTimeout(200);
    return page.evaluate(() => ({ top: Math.round(document.querySelector(".b4-shown")!.getBoundingClientRect().top), read: document.activeElement?.className === "b4-shown", y: scrollY })); };
  assert.equal((await show("in sight", 0)).y, 0, "a page that opens at the top stays there");
  const answered = await show("saved", 1100);
  assert.ok(answered.top >= 100 && answered.top < 200, JSON.stringify(answered)); assert.equal(answered.read, true);
  assert.equal((await show("saved", 900)).y, 900, "drawn again, nothing moves");
});
