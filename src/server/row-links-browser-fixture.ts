import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { followRowLink } from "../components/row-links";
import type { Browser, Page } from "playwright";

const origin = "https://rows.test";
const listUrl = `${origin}/m/properties`;

// MGT-05 regression: a row link must not intercept the create action or other
// controls; each row's non-link cells must still navigate to its own detail.
const globals = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
const tokens = readFileSync(new URL("../app/tokens.css", import.meta.url), "utf8");
// Inline the real CSS and its tokens; omit only Tailwind's build-time directives/imports.
const css = tokens + globals.replace(/^@(import|config) .*;$/gm, "");
const markup = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
  <style>${css}</style></head><body>
  <main class="main" style="position:relative">
    <div class="ph"><div><h1>物件</h1></div><span class="sp"></span>
      <a class="btn" href="/m/archive">封存</a>
      <a class="btn pri" href="/m/properties/new">+ 新增物件</a>
    </div>
    <div class="card">
      <form class="filters" method="get" action="/m/properties">
        <label for="list-q">搜尋</label><span class="qbox">
          <input class="inp" id="list-q" name="q" value="sample">
        </span><button class="btn" type="submit">搜尋</button>
      </form>
      <table class="t rf"><thead><tr><th>物件</th><th>出租方式</th><th>屋主</th></tr></thead><tbody>
        <tr class="click"><td><a class="hit" href="/m/properties/one"><b>One</b></a>
          <div class="small muted">Address one</div></td>
          <td data-label="出租方式">整戶</td>
          <td data-label="屋主"><a href="/m/leases/secondary">Secondary link</a></td></tr>
        <tr class="click"><td><a class="hit" href="/m/properties/two"><b>Two</b></a>
          <div class="small muted">Address two</div></td>
          <td data-label="出租方式">分租</td><td data-label="屋主">Owner two</td></tr>
      </tbody></table>
    </div>
    <div class="row" style="margin-top:12px"><span>1–2</span><span class="sp"></span>
      <a class="btn" href="/m/properties?page=2">下一頁</a></div>
  </main></body></html>`;

// Brand 3.0 slim list (public/brand/v3/ops-list.css, what brand_v3 orgs such as staging Org1 see).
const v3Css = tokens + readFileSync(new URL("../../public/brand/v3/ops-list.css", import.meta.url), "utf8");
const v3Row = (id: string, name: string) => `<tr data-testid="property-row"><td><a data-row-link="" class="v3-ops-row-link" href="/m/properties/${id}"><strong>${name}</strong><span>Address</span></a></td>
  <td data-label="狀態"><span class="v3-ops-badges">待出租</span></td><td><a class="btn v3-ops-action" href="/m/properties/${id}/view">查看</a></td></tr>`;
const v3Markup = `<!doctype html><html lang="zh-Hant" data-brand="v2" data-brand-v3><head><meta charset="utf-8">
  <style>${v3Css}</style></head><body><main class="main" style="position:relative"><section class="v3-ops" data-testid="v3-property-list"><h1>物件</h1>
  <header class="v3-ops-head"><p class="v3-ops-lead">2 間</p><nav class="v3-ops-actions"><a class="btn txt" href="/m/archive">封存</a>
  <a class="btn pri" href="/m/properties/new">新增物件</a></nav></header><div class="v3-ops-card"><div class="v3-ops-toolbar"><input type="search"></div>
  <table class="v3-ops-table"><thead><tr><th>物件</th><th>狀態</th><th></th></tr></thead><tbody>${v3Row("one", "One")}${v3Row("two", "Two")}</tbody></table></div></section></main></body></html>`;

let current = markup;
async function resetList(page: Page) {
  await page.goto(listUrl);
  await page.setContent(current);
  // This static harness has no React hydration. Install the real tbody handler.
  await page.addScriptTag({ content: `document.querySelector("tbody").addEventListener("click", ${followRowLink});` });
}

async function assertClickNavigates(page: Page, selector: string, destination: string) {
  await resetList(page);
  const box = await page.locator(selector).boundingBox();
  assert.ok(box, `Missing click target: ${selector}`);
  // Exercise actual pointer hit-testing at the center of the requested cell.
  await Promise.all([
    page.waitForURL(url => url.href !== listUrl, { timeout: 5000 }),
    page.mouse.click(box.x + box.width / 2, box.y + box.height / 2),
  ]);
  assert.equal(page.url(), origin + destination, `Click on ${selector}`);
}

export async function assertRowLinks(browser: Browser) {
  current = markup;
  await assertLegacyRowLinks(browser);
  current = v3Markup;
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    try {
      await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Destination</title>" }));
      await assertClickNavigates(page, 'a[href="/m/properties/new"]', "/m/properties/new");
      await assertClickNavigates(page, 'a[href="/m/archive"]', "/m/archive");
      await assertClickNavigates(page, "tbody tr:nth-child(1) td:nth-child(2)", "/m/properties/one");
      await assertClickNavigates(page, "tbody tr:nth-child(2) td:nth-child(2)", "/m/properties/two");
      await assertClickNavigates(page, 'a[href="/m/properties/two/view"]', "/m/properties/two/view");
    } finally {
      await page.close();
    }
  }
}

async function assertLegacyRowLinks(browser: Browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    // All documents are fulfilled locally, including every navigation target.
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Destination</title>" }));
    await assertClickNavigates(page, 'a[href="/m/properties/new"]', "/m/properties/new");
    await assertClickNavigates(page, "tbody tr:nth-child(1) td:nth-child(2)", "/m/properties/one");
    await assertClickNavigates(page, "tbody tr:nth-child(2) td:nth-child(2)", "/m/properties/two");
    await assertClickNavigates(page, 'a[href="/m/archive"]', "/m/archive");
    await assertClickNavigates(page, ".filters button", "/m/properties?q=sample");
    await assertClickNavigates(page, 'a[href="/m/properties?page=2"]', "/m/properties?page=2");
    // The legacy tenant list has a second, independent link within its row.
    await assertClickNavigates(page, 'a[href="/m/leases/secondary"]', "/m/leases/secondary");
    await resetList(page);
    const hit = page.locator("a.hit").first();
    await hit.focus();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("href")), "/m/properties/one");
    await Promise.all([
      page.waitForURL(url => url.href !== listUrl, { timeout: 5000 }),
      page.keyboard.press("Enter"),
    ]);
    assert.equal(page.url(), origin + "/m/properties/one");
  } finally {
    await page.close();
  }
}
