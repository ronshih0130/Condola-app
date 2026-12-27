import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

/* The real wizard and the real 4.0 pages in a browser; only the three server calls are replaced. */
const setup = `
import React from 'react'; import {createRoot} from 'react-dom/client';
import {LocaleProvider} from '@/components/locale'; import {LeaseNewV4} from '@/components/v4/lease-new'; import {LeaseWizard} from '@/components/lease-wizard';
const room=(id,name,unit,rent,extra={})=>({id,propertyName:name,unitLabel:unit,label:'',baseRentMinor:rent*100,currency:'TWD',leases:[],...extra});
const rooms=[room('r1','永和中正路公寓','4B',9000),room('r2','中和景平路套房','701',8500),room('r3','永和中正路公寓','2F',9200,{leases:[{start:'2026-02-01',end:'2099-01-31',tenant:null}]})];
const tenants=[{id:'t1',name:'周文彬',phone:'0900000052',email:'pin@example.com'}];
const props={rooms,tenants,firmLocale:'zh-TW',callingCode:'+886',billingEnabled:true,showLine:false,v3:true,notice:null,...(window.over||{})};
window.sent=[];
const root=createRoot(document.getElementById('root'));
root.render(<LocaleProvider locale="zh-TW">{window.old?<LeaseWizard {...props}/>:<LeaseNewV4 {...props}/>}</LocaleProvider>);
`;
async function open(t: { after: (fn: () => Promise<void>) => void }, over: object = {}) {
  const { build } = await import("esbuild");
  const stubs: Record<string, string> = {
    "@/server/actions": "export async function actionCreateLease(prev,form){window.sent.push([...form.entries()].filter(([,v])=>typeof v==='string'));return window.answer||{error:'errors.leaseNetwork'}}",
    "@/server/deposit-rules-actions": "export async function actionDepositPolicy(){return {regionalEnabled:true,maxMonths:window.cap??null,enforcement:'reason'}}",
    "@/server/mgt172-actions": "export async function actionMgt172SigningOptions(){return null}",
    "next/navigation": "export const useRouter=()=>({push(){},replace(){},refresh(){}});export const usePathname=()=>'/m/leases/new';export const useSearchParams=()=>new URLSearchParams();",
  };
  const bundle = await build({ stdin: { contents: setup, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, tsconfig: "tsconfig.json",
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /.*/ }, args => args.path in stubs ? { path: args.path, namespace: "stub" } : undefined);
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path], loader: "js" }));
    } }] });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  await page.goto("https://app.test/m/leases/new");
  await page.evaluate(value => Object.assign(window, value), over);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  return page;
}

test("Brand 4.0 建立租約：四頁走完，送出的欄位和現在的八步相同", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { expect } = await import("playwright/test"), page = await open(t);
  const sent = () => page.evaluate(() => (window as never as { sent: [string, string][][] }).sent);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("2 間房待出租。");
  await page.getByRole("radio", { name: /4B/ }).check();
  await page.getByTestId("wizard-next").click();
  // Nothing filled in: the page stays, says what is missing and puts the focus there.
  await page.getByTestId("wizard-next").click();
  await expect(page.getByTestId("tenant-name-error")).toBeVisible(); await expect(page.getByTestId("tenant-name")).toBeFocused();
  await page.getByTestId("tenant-email").fill("pin@example.com");
  await expect(page.getByTestId("tenant-email-exists")).toBeVisible();
  await page.getByTestId("tenant-email").fill("chou@example.com");
  await page.getByTestId("tenant-name").fill("周子涵"); await page.getByTestId("tenant-phone").fill("0900000041");
  await page.getByTestId("wizard-next").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("租期、租金與押金");
  await page.getByTestId("start-date").fill("2099-01-11"); await page.getByTestId("term-months").fill("12"); await page.getByTestId("rent").fill("9000");
  await page.getByTestId("deposit-months").fill("1.3"); await page.getByTestId("due-day").fill("32");
  await expect(page.getByTestId("wizard-next")).toBeEnabled();
  await page.getByTestId("wizard-next").click();
  await expect(page.getByTestId("deposit-error")).toBeVisible(); await expect(page.getByTestId("due-error")).toBeVisible();
  await page.getByTestId("deposit-months").fill("2"); await page.getByTestId("due-day").fill("5");
  // Spec-Change: B-008 (Ron, 2026-12-26): the 11th starts with the first month by day, so the whole month is shown after unticking.
  const byDay = page.getByRole("checkbox", { name: "首月未滿月時按日計算租金" });
  await expect(byDay).toBeChecked(); await byDay.uncheck();
  await expect(page.getByTestId("lease-first-bill")).toContainText(/首月租金2099\/1\/11 至 2099\/1\/31NT\$9,000[^]*NT\$27,000/);
  await byDay.check();
  await expect(page.getByTestId("lease-first-bill")).toContainText(/2099\/1\/11 至 2099\/1\/31[^]*NT\$9,000 ÷ 30 × 21 天[^]*NT\$6,300[^]*NT\$18,000[^]*NT\$24,300/);
  await page.getByTestId("wizard-next").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/第一張帳單 NT\$24,300/);
  assert.deepEqual(await sent(), [], "arriving on the last page sends nothing");
  // Back and forward keep everything.
  await page.getByRole("button", { name: "上一步" }).click(); await expect(page.getByTestId("rent")).toHaveValue("9000");
  await page.getByTestId("wizard-next").click(); await expect(page.getByTestId("submit-lease")).toBeEnabled();
  await page.getByTestId("submit-lease").click();
  await expect(page.getByTestId("lease-error")).toHaveText("租約沒有送出成功，填好的資料都還在，請再送出一次。");
  // templateLang: the old radios have no value of their own (they send "on") and the server never reads it.
  const fields = (list: [string, string][][]) => list[0].filter(([key]) => !key.startsWith("b4-") && !["idempotencyKey", "templateLang"].includes(key)).sort((x, y) => x[0].localeCompare(y[0]));
  const now = fields(await sent()); assert.match(Object.fromEntries((await sent())[0]).idempotencyKey, /^[0-9a-f-]{36}$/);
  assert.equal(Object.fromEntries(now).phoneCountry, "+886"); assert.equal(Object.fromEntries(now).rent, "9000"); assert.equal(Object.fromEntries(now).tenantName, "周子涵");

  const old = await open(t, { old: true });
  const next = () => old.getByTestId("wizard-next").click();
  await old.getByTestId("lease-room").selectOption("r1"); await next();
  await old.getByTestId("tenant-name").fill("周子涵"); await old.getByTestId("tenant-phone").fill("0900000041"); await old.getByTestId("tenant-email").fill("chou@example.com"); await next();
  await old.getByTestId("start-date").fill("2099-01-11"); await old.getByTestId("term-months").fill("12"); await old.getByTestId("rent").fill("9000"); await old.getByRole("checkbox", { name: /按日計算/ }).check(); await next();
  await old.getByTestId("deposit-months").fill("2"); await next(); await old.getByTestId("due-day").fill("5"); await next(); await next(); await next();
  await old.getByTestId("submit-lease").click(); await expect(old.getByTestId("lease-error")).toBeVisible();
  const before = fields(await old.evaluate(() => (window as never as { sent: [string, string][][] }).sent));
  assert.deepEqual(now, before);
});

test("Brand 4.0 建立租約：從房間進來直接問租客；日期重疊就不能往下；已經開始的租約不寫第一張帳單金額", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { expect } = await import("playwright/test"), page = await open(t, { over: { initialRoomId: "r3", roomFixed: true } });
  await expect(page.getByTestId("lease-room-fixed")).toContainText("永和中正路公寓 2F"); await expect(page.getByRole("button", { name: "上一步" })).toHaveCount(0);
  await page.getByTestId("tenant-mode-existing").check(); await page.getByTestId("wizard-next").click();
  await expect(page.getByTestId("tenant-pick-error")).toBeVisible();
  await page.getByTestId("tenant-option").first().click(); await page.getByTestId("wizard-next").click();
  await page.getByTestId("start-date").fill("2098-01-01"); await page.getByTestId("term-months").fill("12"); await page.getByTestId("rent").fill("9200"); await page.getByTestId("deposit-months").fill("2"); await page.getByTestId("due-day").fill("5");
  await expect(page.getByTestId("room-lease-overlap")).toHaveText("此房間在 2026/2/1–2099/1/31 已有租約，請更改起租日。"); await expect(page.getByTestId("wizard-next")).toBeDisabled(); await expect(page.getByTestId("lease-first-bill")).toHaveCount(0);
  // Before that lease, and before today: no overlap, and the bill is held, so the page promises no amount.
  await page.getByTestId("start-date").fill("2020-01-01"); await expect(page.getByTestId("wizard-next")).toBeEnabled(); await expect(page.getByTestId("lease-first-bill")).toHaveCount(0);
  await page.getByTestId("wizard-next").click(); await expect(page.getByRole("heading", { level: 1 })).toHaveText("確認租約條件"); await expect(page.getByTestId("lease-confirm-tenant")).toHaveText("周文彬");
});

test("Brand 4.0 建立租約：從邀請進來，房間和人都已經帶入；名單很長時先列八位", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { expect } = await import("playwright/test");
  const tenants = Array.from({ length: 30 }, (_, n) => ({ id: `p${n}`, name: `租客 ${n + 1}`, phone: "", email: "" }));
  // r3 is let now: the invitation is for the next tenant.
  const page = await open(t, { over: { initialRoomId: "r3", roomFixed: true, tenants, initialTenantId: "p24" } });
  await expect(page.getByTestId("lease-room-fixed")).toContainText("永和中正路公寓 2F"); await expect(page.getByTestId("tenant-mode-existing")).toBeChecked();
  await expect(page.getByTestId("tenant-option")).toHaveText(["租客 25"]); await expect(page.getByRole("radio", { name: "租客 25" })).toBeChecked();
  await page.getByTestId("wizard-next").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("租期、租金與押金"); await expect(page.locator(".b4-ln-page")).toContainText("永和中正路公寓 2F，租客 25");
  await page.getByRole("button", { name: "上一步" }).click(); await page.getByTestId("tenant-search").fill("");
  await expect(page.getByTestId("tenant-option")).toHaveCount(8); await page.getByRole("button", { name: "再看 22 位" }).click(); await expect(page.getByTestId("tenant-option")).toHaveCount(30);
});

test("Brand 4.0 建立租約：沒有開關就是現在的畫面；讀到權限之後才換", () => {
  const page = readFileSync("src/app/m/leases/new/page.tsx", "utf8");
  assert.ok(page.indexOf("i_forbidden") < page.indexOf("await pageBrandV4(session.orgId)"));
  assert.match(page, /<LeaseWizard\n/);
  assert.equal(page.match(/LeaseNewV4 /g)?.length, 2);
});

for (const old of [false, true]) test(`B-008 ${old ? "3.0" : "4.0"} 建立租約：不是 1 日起租就先勾選按日計算，動過以後改日期不再更動`, { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { expect } = await import("playwright/test");
  const terms = async (over: object = {}) => {
    const page = await open(t, { old, over: { initialRoomId: "r1", roomFixed: true, ...over } });
    await page.getByTestId("tenant-name").fill("周子涵"); await page.getByTestId("tenant-phone").fill("0900000041"); await page.getByTestId("tenant-email").fill("chou@example.com"); await page.getByTestId("wizard-next").click();
    await page.getByTestId("term-months").fill("12"); await page.getByTestId("rent").fill("12000");
    const box = page.getByRole("checkbox", { name: "首月未滿月時按日計算租金" }), hidden = page.locator('input[name="firstPeriodProrate"]');
    const start = async (day: string, on: boolean, amount: string) => {
      await page.getByTestId("start-date").fill(day);
      await expect(box).toBeChecked({ checked: on });
      await expect(hidden).toHaveValue(String(on));
      if (old) await expect(page.getByTestId("first-period-preview")).toContainText(`${amount} ·`);
      else await expect(page.getByTestId("lease-confirm-first-rent")).toHaveText(amount);
    };
    return { page, box, hidden, start };
  };
  const { box, start } = await terms();
  await expect(box).not.toBeChecked();
  await start("2099-01-10", true, "NT$8,800");
  await start("2099-01-01", false, "NT$12,000");
  await start("2099-01-31", true, "NT$400");
  await start("2099-02-10", true, "NT$7,600");
  await start("2099-02-01", false, "NT$12,000");
  await start("2099-01-10", true, "NT$8,800");
  // Touched: the date doesn't change it any more, in either direction.
  await box.uncheck();
  await start("2099-01-10", false, "NT$12,000");
  await start("2099-01-20", false, "NT$12,000");
  await box.check();
  await start("2099-01-01", true, "NT$12,000");
  await start("2099-01-20", true, "NT$4,800");
  // A lease that has begun shows no first bill, so 4.0's last page says how the first month is counted.
  if (!old) {
    const begun = await terms();
    await begun.page.getByTestId("deposit-months").fill("2"); await begun.page.getByTestId("due-day").fill("5");
    const review = async (day: string, text: string) => {
      await begun.page.getByTestId("start-date").fill(day);
      await expect(begun.page.getByTestId("lease-first-bill")).toHaveCount(0);
      await begun.page.getByTestId("wizard-next").click();
      await expect(begun.page.getByTestId("lease-confirm-rent")).toHaveText(text);
      await begun.page.getByRole("button", { name: "上一步" }).click();
    };
    await review("2020-01-10", "NT$12,000首月未滿月時按日計算租金");
    await review("2020-01-01", "NT$12,000");
    await begun.page.getByTestId("start-date").fill("2020-01-10"); await begun.box.uncheck();
    await review("2020-01-10", "NT$12,000");
  }
  // Without full bills there is no box and nothing is sent.
  const off = await terms({ billingEnabled: false });
  await off.page.getByTestId("start-date").fill("2099-01-10");
  await expect(off.box).toHaveCount(0); await expect(off.hidden).toHaveCount(0);
});
