// Set BASE_URL and STORAGE_STATE (path to a Playwright storage-state file).
// Use a production build. Each view starts with a fresh browser context.
import { chromium } from "playwright";

const views = ["/m", "/m/properties", "/m/leases", "/m/tenants", "/m/tickets"];
const rows = [
  "a.v3-today-row", "a.v3-wide-row-link", "a.v3-ops-row-link",
  "a.v3-leases-row-link", "a.v3-tenants-row-link", "tbody a.hit",
  'tbody a[data-testid^="ticket-open-"]',
].join(", ");

function countRequests(page, origin) {
  const counts = { requests: 0, prefetches: 0 };
  page.on("request", request => {
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.origin !== origin) return;
    const headers = request.headers();
    const document = request.resourceType() === "document" && request.frame() === page.mainFrame();
    if (!document && headers.rsc !== "1" && !url.searchParams.has("_rsc")) return;
    counts.requests++;
    // A normal navigation can also have _rsc. Only count explicit prefetch signals.
    if (headers["next-router-prefetch"] || headers["next-router-segment-prefetch"] ||
        /\bprefetch\b/i.test([headers.purpose, headers["sec-purpose"]].join(" "))) {
      counts.prefetches++;
    }
  });
  return counts;
}

async function firstRow(page, view, origin) {
  const row = page.locator(".main").locator(rows).filter({ visible: true }).first();
  if (!await row.count()) return { status: "no visible row" };
  const target = new URL(await row.getAttribute("href"), origin);
  if (target.origin !== origin || !target.pathname.startsWith("/m/")) return { status: "unexpected target" };
  const drawer = target.pathname === view && (target.searchParams.has("lease") || target.searchParams.has("ticket"));

  await row.click({ trial: true });
  await row.evaluate(link => {
    window.measuredRow = link;
    link.addEventListener("click", () => performance.mark("row-click"), { once: true, capture: true });
  });
  const start = performance.now();
  await row.click();
  // A URL update alone can leave the old list or a Suspense skeleton on screen.
  const finish = await page.waitForFunction(({ path, search, drawer }) => {
    if (location.pathname !== path || location.search !== search) return false;
    const main = document.querySelector(".shell-search-origin") ?? document.querySelector(".main");
    const content = drawer ? document.querySelector('.v3-ops-drawer[role="dialog"]') : main;
    if (!content?.getClientRects().length || !content.innerText.trim()) return false;
    if (!drawer && window.measuredRow?.isConnected) return false;
    if (content.querySelector('[aria-busy="true"]:not(button):not(a)')) return false;
    const click = performance.getEntriesByName("row-click", "mark")[0];
    return { elapsed: click ? performance.now() - click.startTime : null };
  }, { path: target.pathname, search: target.search, drawer }, { timeout: 15000 });
  const { elapsed } = await finish.jsonValue();
  // A full document navigation replaces the performance timeline.
  return { status: drawer ? "drawer" : "page", clickToContentMs: Math.round(elapsed ?? performance.now() - start) };
}

async function measure(browser, origin, storageState, view) {
  const context = await browser.newContext({ storageState });
  let result = { view, clickToContentMs: null };
  try {
    const page = await context.newPage();
    const counts = countRequests(page, origin);
    const response = await page.goto(origin + view, { waitUntil: "networkidle" });
    const loaded = new URL(page.url());
    if (!response?.ok() || loaded.origin !== origin || loaded.pathname !== view) {
      return { ...result, status: "view unavailable or redirected" };
    }
    result = { ...result, ...counts }; // Freeze the idle window before any pointer movement.
    return { ...result, ...await firstRow(page, view, origin) };
  } catch {
    return { ...result, status: result.requests ? "click or content failed" : "load or idle failed" };
  } finally {
    await context.close();
  }
}

async function main() {
  const { BASE_URL, STORAGE_STATE } = process.env;
  const base = new URL(BASE_URL);
  if (!STORAGE_STATE || !/^https?:$/.test(base.protocol) || base.username || base.password) throw new Error();
  const browser = await chromium.launch();
  try {
    for (const view of views) {
      const result = await measure(browser, base.origin, STORAGE_STATE, view);
      console.log(JSON.stringify(result));
      if (result.clickToContentMs === null && result.status !== "no visible row") process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

// Playwright errors may contain private URLs or storage-state details.
main().catch(() => {
  console.error("Measurement failed. Check BASE_URL, STORAGE_STATE and Playwright Chromium.");
  process.exitCode = 1;
});
