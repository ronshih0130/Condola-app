import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { attachBrandV4, brandRoot } from "../lib/brand-root";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// Brand 4.0 簽署 mounted: the tenant's four steps with the real component and the real styles, at phone and desktop width. Only the server actions,
// the PDF response, the drawing of its pages (contract-pages-mounted.test.tsx has the real one) and the Next router are stubs; the stub "server" moves the persisted state, and router.refresh reads it again, as in the app.
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { SignerV4 } from "./src/components/v4/signer";
  window.calls = [];
  let view = { caseId: "case", versionId: "version", leaseId: "lease", company: "測試管理公司", timezone: "Asia/Taipei", place: "測試公寓 4B",
    maskedEmail: "c***@example.com", versionStatus: "sent", digest: "digest", status: "pending_consent", identityMethods: ["email"],
    signBy: "2026-12-01T16:00:00.000Z", halted: null, expired: false, pages: null, secondsUntilResend: 0, resendsLeftToday: 5, documentCheckPending: false,
    challenge: null, identityFailed: false, identityAvailable: { email: true, line: false }, tenantName: null };
  const next = { consent: "pending_identity", confirm: "pending_review", review: "pending_signature" };
  const ok = { ok: true, leaseId: "lease" };
  const actions = {
    step: async form => { const step = form.get("step"); window.calls.push(step); if (window.refuse) { window.refuse = false; return { ok: false, error: "errors.forbidden" }; } view = step === "object" ? { ...view, halted: "objection" } : { ...view, status: next[step] }; return ok; },
    email: async () => { window.calls.push("email"); const now = Date.now();
      view = { ...view, challenge: { issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 600000).toISOString() } }; return { ...ok, emailOutcome: "sent" }; },
    sign: async input => { window.calls.push("sign:" + input.strokes.length); if (window.refuse) { window.refuse = false; return { ok: false, error: "errors.forbidden" }; } return { ...ok, completion: "done" }; },
  };
  const root = createRoot(document.getElementById("root"));
  window.refresh = () => { window.refreshes = (window.refreshes ?? 0) + 1; root.render(<SignerV4 key="version" view={{ ...view, pages: view.status === "pending_review" ? 2 : null }} party={new URLSearchParams(location.search).get("party") ?? "t"} actions={actions} />); };
  window.refresh();
`;

test("4.0 簽署: four steps, and stopping takes a second press, at 390 px and on a desktop", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium or Chrome"); return; }
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/(link|navigation)$/ }, args => ({ path: args.path, namespace: "stub" }));
      b.onResolve({ filter: /^\.\.\/\.\.\/chrome$/ }, () => ({ path: "chrome", namespace: "stub" }));
      b.onResolve({ filter: /lib\/contract-pages$/ }, () => ({ path: "drawing", namespace: "stub" }));
      // As in company-signer-mounted.test.tsx: window.held keeps a page waiting, window.broken refuses to draw it.
      b.onLoad({ filter: /^drawing$/, namespace: "stub" }, () => ({ loader: "js", contents: `
        export const release = canvas => canvas.remove(), browserCannotDraw = async () => false;
        export const startWait = () => ({ signal: new AbortController().signal, begin() {}, alive() {}, rest() {}, end() {} });
        export const fetchFile = async address => { const answer = await fetch(address); if (!answer.ok) throw new Error("Not the file"); return new Uint8Array(await answer.arrayBuffer()); };
        export const openPageDrawer = async () => ({ close() {}, async draw(file, width) {
          if (window.broken || new TextDecoder().decode(file.slice(0, 5)) !== "%PDF-") throw new Error("Not a PDF");
          await window.held; return Object.assign(document.createElement("canvas"), { width, height: 440 }); } });` }));
      b.onResolve({ filter: /esign\/actions(-v3)?$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onLoad({ filter: /^next\/navigation$/, namespace: "stub" }, () => ({ loader: "js",
        contents: 'export const usePathname = () => "/t/lease"; const router = { refresh() { window.refresh(); }, push() {}, replace() {} }; export const useRouter = () => router;' }));
      b.onLoad({ filter: /^next\/link$/, namespace: "stub" }, () => ({ loader: "jsx", resolveDir: process.cwd(),
        contents: "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default function Link({ href, prefetch, children, ...rest }) { return <a href={href} {...rest}>{children}</a>; }" }));
      b.onLoad({ filter: /^chrome$/, namespace: "stub" }, () => ({ loader: "js", contents: "export const LocaleLinks = () => null, SignOutButton = () => null, ResetButton = () => null;" }));
      b.onLoad({ filter: /^actions$/, namespace: "stub" }, () => ({ contents: "export const actionEsignStep = () => { throw new Error('real action used'); };", loader: "js" }));
    } }],
  });
  assert.doesNotMatch(bundle.outputFiles[0].text, /SELECT |FOR UPDATE/, "no server code in the browser bundle");
  const doc = await PDFDocument.create(); doc.addPage(); const pdf = Buffer.from(await doc.save());
  // globals.css imports Tailwind, which a plain <style> cannot: its reset goes in by hand, or every paragraph has margins the app does not have.
  const css = `@layer base {${readFileSync("node_modules/tailwindcss/preflight.css", "utf8")}}\n` + ["src/app/globals.css", ...attachBrandV4(brandRoot({ v2: true, v3: true })).stylesheets.map(href => `public${href}`)]
    .map(file => readFileSync(file, "utf8")).join("\n");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const open = async (viewport: { width: number; height: number }, party = "t") => {
    const page = await browser.newPage({ viewport }), errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => { const url = new URL(route.request().url());
      return url.pathname === "/api/esign/case/version" ? route.fulfill({ contentType: "application/pdf", body: pdf })
        : url.pathname === "/t/lease" ? route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3="1" data-brand-v4="1"><meta name="viewport" content="width=device-width"><style>${css}</style><body><div id="root"></div></body></html>` })
        : route.abort(); });
    await page.goto(`http://127.0.0.1/t/lease?party=${party}`);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    return { page, errors };
  };
  type Page = Awaited<ReturnType<typeof open>>["page"];
  const calls = (page: Page) => page.evaluate(() => (window as unknown as { calls: string[] }).calls);
  const refuseNext = (page: Page) => page.evaluate(() => { (window as unknown as { refuse: boolean }).refuse = true; });
  const shots = process.env.SIGNER_V4_SHOTS;
  for (const [name, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 900 }]] as const) {
    await t.test(`${name}: four steps`, async () => {
      const { page, errors } = await open(viewport);
      const frame = async (step: number, heading: string, button: string) => {
        await page.getByRole("heading", { level: 1, name: heading }).waitFor();
        assert.equal(await page.getByText(`步驟 ${step}／4`, { exact: true }).count(), 1);
        const solid = page.locator(".b4-btn.pri"); assert.equal(await solid.count(), 1); assert.equal(await solid.textContent(), button);
        const box = await solid.boundingBox(); assert.ok(box && box.height >= 44 && box.x >= 0 && box.x + box.width <= viewport.width, `${name} step ${step}: button in view`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name} step ${step}: no sideways scroll`);
        if (shots) await page.screenshot({ path: `${shots}/${name}-${step}.png`, fullPage: true });
        return solid;
      };
      await (await frame(1, "測試管理公司邀請你簽署租約", "同意並開始簽署")).click();
      const confirm = await frame(2, "身分驗證", "確認");
      await refuseNext(page); await page.getByLabel("驗證碼").fill("000000"); await confirm.click();
      await page.getByRole("alert").filter({ hasText: "驗證碼不正確或已逾期" }).waitFor();
      assert.equal(await page.getByLabel("驗證碼").getAttribute("aria-invalid"), "true");
      await page.getByLabel("驗證碼").fill("123456"); await confirm.click();
      const read = await frame(3, "閱讀租約內容", "已閱讀，下一步");
      assert.equal(await read.isDisabled(), true, "not before the last page");
      await page.locator('[aria-label="閱讀租約內容"] canvas').last().waitFor();
      await page.waitForFunction(() => { const el = document.querySelector('[aria-label="閱讀租約內容"]')!; el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll"));
        return !document.querySelector<HTMLButtonElement>(".b4-btn.pri")!.disabled; }, undefined, { polling: 100 });
      const top = async (what: ReturnType<typeof page.locator>) => (await what.boundingBox())!.y;
      const order = [await top(page.getByText("共 2 頁，請閱讀至最後一頁。")), await top(page.getByRole("button", { name: "放大" })), await top(page.locator('[aria-label="閱讀租約內容"]')), await top(read), await top(page.getByRole("link", { name: "下載 PDF" }))];
      assert.deepEqual(order, [...order].sort((a, b) => a - b), "what to do, the size, the pages, the step, the file");
      const larger = (await page.getByRole("button", { name: "放大" }).boundingBox())!; assert.ok(larger.height >= 44 && larger.width >= 44);
      await read.click();
      const sign = await frame(4, "手寫簽名", "完成簽署");
      assert.equal(await sign.isDisabled(), true, "not before a signature");
      const canvas = (await page.locator("canvas").boundingBox())!;
      await page.mouse.move(canvas.x + 20, canvas.y + 20); await page.mouse.down();
      await page.mouse.move(canvas.x + 120, canvas.y + 60, { steps: 5 }); await page.mouse.move(canvas.x + 200, canvas.y + 30, { steps: 5 }); await page.mouse.up();
      await refuseNext(page); await sign.click();
      const failed = page.getByRole("alert").filter({ hasText: "沒有存成功，請再試一次。" }); await failed.waitFor();
      assert.ok((await failed.boundingBox())!.y < (await sign.boundingBox())!.y, "what went wrong stands above the button");
      if (shots) await page.screenshot({ path: `${shots}/${name}-4-failed.png`, fullPage: true });
      await sign.click();
      await page.getByRole("heading", { level: 1, name: "你已完成簽署。" }).waitFor();
      assert.equal(await page.getByRole("link", { name: "回首頁" }).getAttribute("href"), "/t");
      assert.deepEqual(await calls(page), ["consent", "email", "confirm", "confirm", "review", "sign:1", "sign:1"]);
      assert.deepEqual(errors, []); await page.close();
    });
    await t.test(`${name}: paper instead says first what it does, and sends nothing before the second press`, async () => {
      const { page, errors } = await open(viewport);
      const stop = () => page.getByRole("button", { name: "不同意，改為紙本簽約" }).click(), go = page.getByRole("button", { name: "確認改為紙本簽約" });
      await stop();
      await page.getByText("按下確認後，此份線上簽署會停止，其他簽署人也無法繼續線上簽署。").waitFor(); await page.getByText("請與測試管理公司約定紙本簽約的時間。").waitFor(); assert.deepEqual(await calls(page), []);
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "H1");
      if (shots) await page.screenshot({ path: `${shots}/${name}-stop.png`, fullPage: true });
      await page.waitForTimeout(650); await page.getByRole("button", { name: "返回線上簽署" }).click();
      await page.getByRole("heading", { level: 1, name: "測試管理公司邀請你簽署租約" }).waitFor(); assert.deepEqual(await calls(page), []);
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "H1", "back at the step, its heading has the focus");
      await page.waitForTimeout(650); await stop(); await refuseNext(page); await page.waitForTimeout(650); await go.click();
      await page.getByRole("alert").filter({ hasText: "沒有存成功，請再試一次。" }).waitFor();
      await go.click(); await go.waitFor({ state: "detached" });
      assert.deepEqual(await calls(page), ["object", "object"]); assert.deepEqual(errors, []); await page.close();
      // A page that is still being drawn, or can't be drawn, isn't read: the step stays shut, and another try is at hand (as in 3.0).
      const { page: slow, errors: slowErrors } = await open(viewport);
      await slow.evaluate(() => { const w = window as unknown as { held: Promise<void>; show: () => void }; w.held = new Promise(done => { w.show = done; }); });
      await slow.getByRole("button", { name: "同意並開始簽署" }).click(); await slow.getByLabel("驗證碼").fill("123456"); await slow.getByRole("button", { name: "確認" }).click();
      const pages = slow.locator('[aria-label="閱讀租約內容"]'), next = slow.getByRole("button", { name: "已閱讀，下一步" });
      await pages.getByRole("img", { name: "第 1 頁" }).waitFor(); await pages.evaluate(el => { el.scrollTop = el.scrollHeight; }); await slow.waitForTimeout(300); assert.equal(await next.isDisabled(), true);
      await slow.evaluate(() => { const w = window as unknown as { broken: boolean; show: () => void }; w.broken = true; w.show(); });
      const alert = slow.getByRole("alert"); await alert.waitFor(); assert.match((await alert.textContent())!, /也可以先下載 PDF 閱讀。$/); assert.equal(await next.isDisabled(), true); assert.equal(await slow.getByRole("link", { name: "下載 PDF" }).count(), 1);
      if (shots) await slow.screenshot({ path: `${shots}/${name}-3-failed.png`, fullPage: true });
      await slow.evaluate(() => { (window as unknown as { broken: boolean }).broken = false; }); await slow.getByRole("button", { name: "再試一次" }).click();
      await pages.locator("canvas").last().waitFor(); await alert.waitFor({ state: "detached" }); assert.deepEqual(await calls(slow), ["consent", "email", "confirm"]); assert.deepEqual(slowErrors, []); await slow.close();
      // The company's own signer reads the same step, without a company to arrange a time with (TEN-60-AC16).
      const { page: own, errors: ownErrors } = await open(viewport, "m");
      await own.getByRole("button", { name: "不同意，改為紙本簽約" }).click(); await own.getByText("按下確認後，此份線上簽署會停止").waitFor();
      assert.equal(await own.getByText("約定紙本簽約的時間").count(), 0); assert.deepEqual(await calls(own), []);
      if (shots) await own.screenshot({ path: `${shots}/${name}-stop-company.png`, fullPage: true });
      assert.deepEqual(ownErrors, []); await own.close();
    });
    await t.test(`${name}: the second press of a double press neither agrees nor stops`, async () => {
      let shared = 0, covered = 0, lowest = 0;
      for (const party of ["t", "o", "m"]) {
        const { page, errors } = await open(viewport, party), button = (label: string) => page.getByRole("button", { name: label });
        const agree = button("同意並開始簽署"), object = button("不同意，改為紙本簽約"), go = button("確認改為紙本簽約"), back = button("返回線上簽署");
        await agree.waitFor(); const under = (await agree.boundingBox())!, first = (await object.boundingBox())!;
        await object.click(); const over = (await back.boundingBox())!;
        // 不同意 pressed twice opens the stop step and leaves it open, also where 返回 lies under the second press.
        await page.waitForTimeout(650); await back.click(); await page.waitForTimeout(650);
        const from = Math.max(first.y, over.y), to = Math.min(first.y + first.height, over.y + over.height), left = Math.max(first.x, over.x), right = Math.min(first.x + first.width, over.x + over.width);
        if (to - from > 2 && right - left > 2) shared++;
        await page.mouse.dblclick(...(to - from > 2 && right - left > 2 ? [(left + right) / 2, (from + to) / 2] as const : [first.x + first.width / 2, first.y + first.height / 2] as const), { delay: 20 });
        await page.waitForTimeout(150); assert.equal(await go.count(), 1, `${party}: 不同意 pressed twice leaves the stop step open`); assert.deepEqual(await calls(page), []);
        await page.waitForTimeout(650);
        // 返回, and the second press at once on 同意: in one place where the two lie over each other (that depends on the machine's fonts), else each on its own.
        const top = Math.max(under.y, over.y), bottom = Math.min(under.y + under.height, over.y + over.height);
        if (party === "t" && name === "desktop") assert.ok(bottom - top > 2, "the two buttons share a place, or this proves nothing");
        const second = bottom - top > 2 ? [over.x + over.width / 2, (top + bottom) / 2] as const : [under.x + under.width / 2, under.y + under.height / 2] as const;
        lowest = Math.max(lowest, Math.round(under.y + under.height));
        if (bottom - top > 2) { covered++; await page.mouse.dblclick(...second, { delay: 20 }); }
        else { await page.mouse.click(over.x + over.width / 2, over.y + over.height / 2); await page.mouse.click(...second, { delay: 20 }); }
        await page.waitForTimeout(150); assert.deepEqual(await calls(page), [], `${party}: 返回 pressed twice`);
        // Null outside the visible part of the page, where a press would hit nothing.
        assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("button")?.textContent, second), "同意並開始簽署", `${party}: the first press went back, and the second one hit 同意`);
        assert.deepEqual(await agree.boundingBox(), under, `${party}: 同意 stands where it stood`); await page.waitForTimeout(650);
        await object.click();
        // Wherever the buttons are: whatever comes at once is not meant.
        await go.click(); await page.waitForTimeout(150); assert.deepEqual(await calls(page), [], `${party}: 確認 at once after 不同意`);
        await page.waitForTimeout(650); await back.click(); await agree.click(); await page.waitForTimeout(150); assert.deepEqual(await calls(page), [], `${party}: 同意 at once after 返回`);
        await page.waitForTimeout(650); await agree.click(); await button("確認").waitFor(); assert.deepEqual(await calls(page), ["consent", "email"], `${party}: a press of its own agrees`);
        assert.deepEqual(errors, []); await page.close();
      }
      t.diagnostic(`${name}: 返回 lies under 不同意 for ${shared} and over 同意 for ${covered} of 3 parties; the lowest 同意 pressed ends at ${lowest} of ${viewport.height} px`);
    });
  }
});
