import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { launchMountedBrowser } from "./mounted-browser";
import { TenantOverviewLoading, TenantOverviewView } from "../components/v3/m/tenants/tenant-overview";
import { overviewFixture, accountantFixture, managerReach, accountantReach } from "../components/v3/m/tenants/tenant-overview.fixtures";

// MGT-140 AC1/AC2/AC5: mount the actual server-rendered markup and real brand CSS.
// No writer, real data, service or outbound request.
test("R6-TENANT responsive manager/accountant/loading/error views", { timeout: 120000 }, async t => {
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    try {
      await page.route("**/*", r => r.abort());
      for (const [name, node, expected] of [
        ["manager", <TenantOverviewView key="manager" id={overviewFixture.id} data={overviewFixture} />, ["contact", "lease", "payments", "repairs", "messages"]],
        ["accountant", <TenantOverviewView key="accountant" id={overviewFixture.id} data={accountantFixture} />, ["lease", "payments"]],
        ["manager loading", <TenantOverviewLoading key="manager-loading" reach={managerReach} />, ["contact", "lease", "payments", "repairs", "messages"]],
        ["accountant loading", <TenantOverviewLoading key="accountant-loading" reach={accountantReach} />, ["lease", "payments"]],
        ["repair error", <TenantOverviewView key="repair-error" id={overviewFixture.id} data={{ ...overviewFixture, repairs: { state: "unavailable" } }} />, ["contact", "lease", "payments", "repairs", "messages"]],
      ] as const) {
        await page.setContent(`<!doctype html><html data-brand="v2" data-brand-v3="" lang="zh-Hant"><body>${renderToStaticMarkup(node)}</body></html>`);
        for (const path of ["public/brand/v2/theme.css", "public/brand/v3/theme.css", "public/brand/v3/data-tokens.css", "public/brand/v3/tenants.css"]) {
          await page.addStyleTag({ content: readFileSync(path, "utf8") });
        }
        const boxes = await page.locator("[data-overview-section]").evaluateAll(els => els.map(e => {
          const { top, bottom, left, right } = e.getBoundingClientRect();
          return { key: e.getAttribute("data-overview-section"), top, bottom, left, right };
        }));
        assert.deepEqual(boxes.map(b => b.key), expected, name);
        const stack = boxes.filter(b => b.key !== "contact");
        for (let i = 1; i < stack.length; i++) assert.ok(stack[i].top >= stack[i - 1].bottom, `${name}: operations order`);
        if (boxes.some(box => box.key === "contact")) {
          if (width === 390) assert.ok(boxes[0].bottom <= boxes[1].top, `${name}: contact first`);
          else assert.ok(boxes[0].left >= boxes[1].right && Math.abs(boxes[0].top - boxes[1].top) < 2, `${name}: contact at right`);
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: no horizontal overflow`);
        for (const height of await page.locator(".v3-overview-action").evaluateAll(els => els.map(e => e.getBoundingClientRect().height))) assert.ok(height >= 44, name);
        if (name.includes("loading")) assert.equal(await page.locator(".v3-overview-action").count(), 0);
        if (name === "accountant") assert.equal(await page.locator('a[href^="/m/messages"], a[href^="/m/tickets"], form, button').count(), 0);
        if (name === "repair error") {
          assert.equal(await page.getByText("目前無法載入，請再試一次。").count(), 1);
          assert.equal(await page.getByText("測試訊息", { exact: true }).count(), 1);
        }
      }
    } finally { await page.close(); }
  }
});
