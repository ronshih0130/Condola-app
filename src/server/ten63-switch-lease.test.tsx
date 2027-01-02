// TEN-63-AC2: 更多 → 切換租約 opens 「選擇要查看的租約」 for a tenant with two or more leases, in 3.0 and 4.0.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { attachBrandV4, brandRoot } from "../lib/brand-root";
import type { TenantShellView } from "./b090-tenant-shell";
import { appReact, launchMountedBrowser } from "./mounted-browser";

const requireHere = createRequire(import.meta.url);
type Lease = { lease_id: string; firm_name: string; property_name: string; unit_label: string; room_label: string | null; lease_status: string };
const lease = (id: string, firm = "安居物業", unit = "2 樓"): Lease => ({ lease_id: id, firm_name: firm, property_name: "信義路四段 120 號", unit_label: unit, room_label: null, lease_status: "active" });
const TWO = [lease("a"), lease("b", "安居物業", "5 樓")];

/** The real file; what it reads from the server is a stand-in. Anything not named here does nothing. */
function load(path: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const nothing = new Proxy({}, { get: (_, name) => name === "__esModule" ? true : async () => null });
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (/^react(\/|$)/.test(name)) return requireHere(name);
    if (/^(@|\.\.)\/i18n|^@\/lib\//.test(name)) return requireHere(name.replace(/^@/, ".."));
    return nothing;
  }, exports);
  return exports;
}
const session = (leaseId: string | null, locale: "zh-TW" | "en" = "zh-TW") => ({ orgId: "org", locale, name: "陳怡君", kind: "tenant", leaseId });
const shellView = (leases: Lease[], leaseId: string | null = "a", locale: "zh-TW" | "en" = "zh-TW") => (load("src/server/b090-tenant-shell.ts", {
  "./queries": { tenantLeases: async () => leases }, "./sandbox-data": { displaySampleName: (text: string) => text },
  "./handover": { readHandover: async () => { throw new Error("none"); } }, "./notification-center": { centerSessionAdmission: async () => "enabled" },
}).tenantShellView as (s: unknown, line: boolean) => Promise<TenantShellView>)(session(leaseId, locale), true);
const home = async (leases: Lease[], o: { v3: boolean; leaseId: string | null; query?: Record<string, string | string[]> }) => renderToStaticMarkup(await (load("src/app/t/page.tsx", {
  "@/server/session": { getSession: async () => session(o.leaseId) }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => o.v3 }, "@/server/brand-v2": { brandV2EnabledForOrg: async () => true },
  "next/headers": { cookies: async () => ({ get: () => undefined }) }, "@/server/actions": { actionPickLease: "/pick" }, "@/server/tenant-account": { tenantHomeLeases: async () => ({ leases, accountAllowed: false }) },
  "@/server/esign/signer-ui": { leasesToSign3: async () => ["b"] }, "@/server/sandbox-data": { displaySampleName: (text: string) => text }, "@/server/format": { moneyLabel: () => "" },
  "@/server/tenant-payment-history": { tenantPaymentHistory: async () => ({ state: "unavailable" }) }, "@/components/link": { __esModule: true, default: "a" },
  "@/components/handover-entry": { HandoverEntry: () => null }, "@/components/notification-center-entry": { NotificationCenterEntry: () => null },
  "@/components/v3/tenant/home-route": { TenantHomeV3Route: (p: { leaseId: string }) => <i data-home={p.leaseId} />, UnsignedLease: () => null },
}).default as (p: unknown) => Promise<React.ReactElement>)({ searchParams: Promise.resolve(o.query ?? {}) }));
const CHOOSE = { leases: "choose" }, PICKER = /data-testid="lease-picker"/;

test("更多 has 切換租約 with two or more leases, also when they are with different companies, and not with one", async () => {
  const labels = async (...args: Parameters<typeof shellView>) => (await shellView(...args)).more.map(entry => entry.label);
  assert.deepEqual((await labels(TWO)).slice(0, 2), ["我的租約", "切換租約"]);
  for (const leases of [TWO, [lease("a"), lease("c", "樂居管理")]]) for (const chosen of ["a", null]) {
    const entries = (await shellView(leases, chosen)).more.filter(entry => entry.id === "switch-lease");
    assert.deepEqual(entries, [{ id: "switch-lease", href: "/t?leases=choose", label: "切換租約", icon: "doc" }]);
  }
  assert.ok((await labels(TWO, "a", "en")).includes("Switch lease"));
  for (const leases of [[], [lease("a")]]) assert.ok(!(await labels(leases)).includes("切換租約"));
});

test("the link opens the list with a lease chosen, and only in 3.0 and 4.0", async () => {
  const list = await home(TWO, { v3: true, leaseId: "a", query: CHOOSE });
  assert.match(list, PICKER);
  assert.match(list, /選擇要查看的租約/);
  assert.deepEqual([...list.matchAll(/name="leaseId" value="([^"]+)"/g)].map(m => m[1]), ["a", "b"], "the chosen one too");
  assert.equal(list, await home(TWO, { v3: true, leaseId: null }), "the page that exists");
  // Without the link, with another value, or with one lease: 首頁 of the chosen lease, as before.
  for (const query of [undefined, { leases: "1" }, { leases: ["choose", "choose"] }]) assert.equal(await home(TWO, { v3: true, leaseId: "b", query }), '<i data-home="b"></i>');
  assert.equal(await home([lease("a")], { v3: true, leaseId: "a", query: CHOOSE }), '<i data-home="a"></i>');
  // 首頁 in the bottom menu, without choosing in the list: the lease from before; with none chosen before, the list again.
  for (const leaseId of ["a", "b"]) assert.equal(await home([lease("a"), lease("b", "樂居管理")], { v3: true, leaseId }), `<i data-home="${leaseId}"></i>`);
  assert.match(await home(TWO, { v3: true, leaseId: null }), PICKER);
  // The page that needed a lease goes along, once per lease; a doubled value doesn't.
  const back = await home(TWO, { v3: true, leaseId: null, query: { to: "/t/pay?report=1" } });
  assert.deepEqual([...back.matchAll(/name="to" value="([^"]+)"/g)].map(m => m[1]), ["/t/pay?report=1", "/t/pay?report=1"]);
  assert.deepEqual([...back.matchAll(/name="lease" value="([^"]+)"/g)].map(m => m[1]), ["a", "b"]);
  assert.equal(back.split('<form action="/t/lease/open">').length, 3); assert.doesNotMatch(back, /action="\/pick"|leaseId/);
  assert.equal(await home(TWO, { v3: true, leaseId: null, query: { to: ["/t/pay", "/t/pay"] } }), list);
  assert.equal(await home(TWO, { v3: false, leaseId: null, query: { to: "/t/pay" } }), await home(TWO, { v3: false, leaseId: null }));
  // 2.0 is untouched.
  assert.doesNotMatch(await home(TWO, { v3: false, leaseId: "a", query: CHOOSE }), PICKER);
  assert.equal(await home(TWO, { v3: false, leaseId: "a", query: CHOOSE }), await home(TWO, { v3: false, leaseId: "a" }));
});

test("on a phone: 更多, 切換租約, the list, in 3.0 and 4.0", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const source = `
    import React from "react"; import { createRoot } from "react-dom/client";
    import { TenantShellV3 } from "./src/components/v3/tenant/shell";
    createRoot(document.getElementById("root")).render(<TenantShellV3 locale="zh-TW" view={window.view}><div dangerouslySetInnerHTML={{ __html: window.body }} /></TenantShellV3>);`;
  const code = (await build({ stdin: { contents: source, loader: "tsx", resolveDir: process.cwd() }, bundle: true, write: false, platform: "browser", jsx: "automatic", logLevel: "silent",
    define: { "process.env.NODE_ENV": '"test"' }, plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/(link|navigation)$/ }, args => ({ path: args.path, namespace: "stub" }));
      b.onResolve({ filter: /^\.\.\/\.\.\/chrome$/ }, () => ({ path: "chrome", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "jsx", resolveDir: process.cwd(), contents: args.path === "chrome" ? "export const LocaleLinks=()=>null, SignOutButton=()=>null;"
        : args.path.endsWith("navigation") ? 'export const usePathname=()=>location.pathname; export const useSearchParams=()=>new URLSearchParams(location.search); export const useRouter=()=>({push(){},refresh(){}});'
        : "import React from 'react'; export const useLinkStatus=()=>({pending:false}); export default function Link({href,prefetch,children,...rest}){return <a href={href} {...rest}>{children}</a>}" }));
    } }] })).outputFiles[0].text;
  // The sheets and marks the real layout gives the page.
  const look = (on: boolean) => {
    const root = brandRoot({ v2: true, v3: true }); if (on) attachBrandV4(root);
    return { css: ["src/app/tokens.css", "src/app/globals.css", "src/app/ui-targets.css", ...root.stylesheets.map(href => `public${href}`), "public/brand/v3/tenant.css"].map(file => readFileSync(file, "utf8").replace(/^@(import|tailwind) .*$/gm, "")).join("\n"),
      attributes: Object.entries(root.attributes).map(([name, value]) => `${name}="${value}"`).join(" ") };
  };
  const two = [lease("a"), lease("b", "樂居管理", "5 樓")], shot = process.env.LEASE_SHOT;
  const pages = { "/t/lease": "<h2>我的租約</h2>", "/t": "<h2>home</h2>", "/t/pay": "<h2>pay</h2>", "/t?leases=choose": await home(two, { v3: true, leaseId: "a", query: CHOOSE }) } as Record<string, string>;
  const view = async (leases: Lease[]) => JSON.stringify(await shellView(leases));
  const views = { two: await view(two), one: await view([two[0]]) };
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const sent: string[] = [];
  const open = async (on: boolean, leases: keyof typeof views) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 780 } }), { css, attributes } = look(on);
    await page.route("**/*", route => {
      if (route.request().method() !== "GET") sent.push(route.request().url());
      const url = new URL(route.request().url()), body = pages[url.pathname + url.search];
      return body === undefined ? route.fulfill({ status: 204, body: "" }) : route.fulfill({ contentType: "text/html",
        body: `<!doctype html><html lang="zh-Hant-TW" ${attributes}><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style><body><div id="root"></div><script>window.view=${views[leases]};window.body=${JSON.stringify(body)}</script><script>${code.replaceAll("</script", "<\\/script")}</script></body></html>` });
    });
    await page.goto("http://127.0.0.1/t/lease");
    await page.locator(".tabbar").getByRole("button", { name: "更多" }).click();
    await page.getByRole("menuitem", { name: "我的租約" }).waitFor();
    return page;
  };
  for (const on of [false, true]) {
    const page = await open(on, "two"), entry = page.getByRole("menuitem", { name: "切換租約" });
    const box = (await entry.boundingBox())!;
    assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
    assert.equal(await page.locator('.shell-more-entry[aria-current="page"]').innerText(), "我的租約");
    if (shot) await page.screenshot({ path: `${shot}-${on ? "40" : "30"}-more.png` });
    await entry.click();
    await page.getByTestId("lease-picker").waitFor();
    assert.equal(new URL(page.url()).search, "?leases=choose");
    assert.equal(await page.getByTestId("lease-picker").getByRole("button").count(), 2);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    if (shot) await page.screenshot({ path: `${shot}-${on ? "40" : "30"}-list.png` });
    // Every row looks the same, also under the pointer; the focused one has the usual ring.
    const rows = page.getByTestId("lease-picker").getByRole("button");
    const looks = () => rows.evaluateAll(all => all.map(row => { const s = getComputedStyle(row); return [s.backgroundColor, s.borderColor, s.borderWidth, s.color, s.boxShadow].join(" "); }));
    const [first, second] = await looks();
    assert.equal(first, second);
    assert.match(first, /^rgb\(255, 255, 255\) /);
    if (!on) { await rows.first().hover(); assert.deepEqual(await looks(), [first, first]); }
    await rows.first().focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    assert.notEqual(await rows.first().evaluate(row => getComputedStyle(row).outlineColor), "rgb(255, 255, 255)");
    // 繳款 or 首頁 without choosing: their own pages, and no choice is sent.
    for (const [name, path, text] of [["繳款", "/t/pay", "pay"], ["首頁", "/t", "home"]]) {
      await page.goto("http://127.0.0.1/t?leases=choose");
      await page.locator(".tabbar").getByRole("link", { name }).click();
      await page.getByRole("heading", { name: text, exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, path);
    }
    assert.deepEqual(sent, []);
    await page.close();
    const single = await open(on, "one");
    assert.equal(await single.getByRole("menuitem", { name: "切換租約" }).count(), 0);
    await single.close();
  }
});
