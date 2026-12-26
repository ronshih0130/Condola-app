import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import type { Plugin } from "esbuild";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import type { Mgt178Model } from "../components/v3/m/properties/room-page";
import type { Mgt172Room } from "../components/v3/m/properties/room-rows";
import { RoomV4 } from "../components/v4/room";
import { BRAND_V4_STYLES } from "../lib/brand-root";
import { appReact, launchMountedBrowser } from "./mounted-browser";

(globalThis as { React?: typeof React }).React = React;

const LINK = "https://example.invalid/accept/made-up-link";
/** The server action and the router, made up: the dialog itself is the real one. */
const stubs: Plugin = { name: "stubs", setup(build) {
  build.onResolve({ filter: /mgt172-actions$|^next\/navigation$/ }, args => ({ path: args.path, namespace: "stub" }));
  build.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "js", contents: args.path === "next/navigation"
    ? "const router={refresh(){window.refreshed=(window.refreshed||0)+1}};export const useRouter=()=>router;"
    : `export const actionMgt172RoomInvite=async form=>{window.sent=(window.sent||0)+1;return {state:"link",url:${JSON.stringify(LINK)},name:form.get("tenantName")}};` }));
} };

test("邀請租客: 4.0 has the cross, says what is missing beside the field, and 複製連結 is its main button; 3.0 is as before", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';
    import {RoomInvitePanel} from './src/components/v3/m/properties/room-invite-panel';
    createRoot(document.getElementById('root')).render(<RoomInvitePanel targetId="room" place="永和中正路公寓 4B" locale="zh-TW"/>);`, resolveDir: process.cwd(), loader: "tsx" },
  bundle: true, write: false, platform: "browser", jsx: "automatic", logLevel: "silent", plugins: [appReact, stubs], define: { "process.env.NODE_ENV": '"test"' } });
  const css = ["src/app/globals.css", "public/brand/v3/property.css", "public/brand/v3/invite-card.css", "public/brand/v4/tokens.css", "public/brand/v4/shell.css"].map(file => readFileSync(file, "utf8")).join("\n");
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const open = async (v4: boolean, clipboard: string) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
    await page.setContent(`<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3="1" ${v4 ? 'data-brand-v4="1"' : ""}><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.evaluate(`Object.defineProperty(navigator,'clipboard',{configurable:true,value:${clipboard}})`);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByRole("button", { name: "邀請租客" }).click();
    return page;
  };
  const allowed = "{writeText:async text=>{window.copied=text}}", refused = "undefined";
  const classOf = (page: Awaited<ReturnType<typeof open>>, id: string) => page.getByTestId(id).getAttribute("class");

  const page = await open(true, allowed);
  const box = async (id: string) => { const found = await page.getByTestId(id).boundingBox(); assert.ok(found, id); return found; };
  const phone = await box("mgt172-room-phone"), send = await box("mgt172-room-send");
  assert.ok(phone.width > 200 && phone.x + phone.width <= 390 - 20, "the number has its place beside the country code");
  assert.ok(send.width > 300, "the main button is as wide as the fields");
  await page.getByTestId("mgt172-room-send").click();
  assert.equal(await page.getByRole("alert").textContent(), "還有必填欄位沒有填。請補齊後再送出。");
  const name = page.getByTestId("mgt172-room-name");
  assert.equal(await name.getAttribute("aria-invalid"), "true");
  assert.equal(await page.evaluate("document.activeElement.dataset.testid"), "mgt172-room-name");
  assert.equal(await page.evaluate("window.sent"), undefined, "nothing was sent");
  await name.fill("周子涵");
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.getByTestId("mgt172-room-send").click();
  const number = page.getByTestId("mgt172-room-phone"), wrong = page.getByTestId("mgt172-room-phone-error");
  assert.equal(await wrong.textContent(), "還有必填欄位沒有填。請補齊後再送出。");
  assert.equal(await page.evaluate("document.activeElement.dataset.testid"), "mgt172-room-phone");
  assert.notEqual(await number.evaluate(e => getComputedStyle(e).boxShadow), "none", "marked like the name");
  await number.fill("0912"); await page.getByTestId("mgt172-room-send").click();
  assert.equal(await wrong.textContent(), "請輸入 10 碼手機號碼，例 0912 345 678");
  await number.fill("0900000041");
  assert.equal(await wrong.count(), 0); assert.equal(await page.evaluate("window.sent"), undefined, "still nothing was sent");
  await page.getByTestId("mgt172-room-send").click();
  await page.getByText("把這個連結傳給周子涵，").waitFor();
  assert.equal(await classOf(page, "mgt172-room-copy"), "btn pri"); assert.equal(await classOf(page, "mgt172-room-done"), "v3-invite-quiet");
  const place = async () => [(await box("mgt172-room-copy")).y, (await box("mgt172-room-qr")).y], before = await place();
  await page.getByTestId("mgt172-room-copy").click();
  await page.getByText("已複製連結").waitFor();
  assert.deepEqual(await place(), before, "nothing moves under the finger");
  assert.equal(await page.evaluate("window.copied"), LINK); assert.equal(await page.getByTestId("mgt172-room-copy").textContent(), "複製連結");
  await page.getByTestId("mgt172-room-qr").click();
  assert.equal(await page.getByTestId("mgt172-room-qr-image").locator("svg").count(), 1);
  await page.getByTestId("b4-invite-x").click();
  assert.equal(await page.locator("dialog[open]").count(), 0);
  assert.equal(await page.evaluate("document.activeElement.dataset.testid"), "mgt172-room-invite-open");

  const blocked = await open(true, refused);
  await blocked.getByTestId("mgt172-room-name").fill("周子涵"); await blocked.getByTestId("mgt172-room-phone").fill("0900000041"); await blocked.getByTestId("mgt172-room-send").click();
  await blocked.getByTestId("mgt172-room-copy").click();
  assert.equal(await blocked.getByRole("alert").textContent(), "連結沒有複製成功，請按「複製」，或長按連結自己複製");
  assert.equal(await blocked.getByTestId("mgt172-room-copy-fallback").inputValue(), LINK);
  assert.equal(await blocked.getByTestId("mgt172-room-copy").textContent(), "複製");

  const old = await open(false, allowed);
  assert.equal(await old.getByTestId("b4-invite-x").count(), 0);
  await old.getByTestId("mgt172-room-send").click();
  assert.equal(await old.getByRole("alert").count(), 0, "3.0 leaves the empty field to the browser");
  await old.getByTestId("mgt172-room-name").fill("周子涵"); await old.getByTestId("mgt172-room-send").click();
  await old.getByTestId("mgt172-invite-created").waitFor();
  assert.equal(await classOf(old, "mgt172-room-copy"), "btn"); assert.equal(await classOf(old, "mgt172-room-done"), "btn pri");
  await old.getByTestId("mgt172-room-copy").click();
  await old.getByRole("button", { name: "已複製連結" }).waitFor();
});

test("a unit's and a room's invitation pages lead back to 單位與房間 in 4.0, without a jump; 3.0 has no such link", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: `import React from 'react';import {hydrateRoot} from 'react-dom/client';import {renderToString} from 'react-dom/server.browser';
    import {RoomInviteList} from './src/components/staff-invite/room-invites';
    const page=<RoomInviteList locale="zh-TW" place="3F" rooms={[{roomId:"r",label:"A",currentLeaseId:null}]}/>,root=document.getElementById('root');
    root.innerHTML=renderToString(page);window.served=root.innerHTML;window.before=root.querySelector('h1').getBoundingClientRect().top;hydrateRoot(root,page,{onRecoverableError(e){window.mismatch=String(e)}});`, resolveDir: process.cwd(), loader: "tsx" },
  bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" } });
  const css = [readFileSync("src/components/staff-invite/panel.css", "utf8"), readFileSync("public/brand/v4/shell.css", "utf8")].join("\n");
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  for (const v4 of [true, false]) {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3="1" ${v4 ? 'data-brand-v4="1"' : ""}><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const back = page.getByTestId("b4-units-back");
    if (v4) {
      await back.waitFor();
      assert.equal(await back.textContent(), "單位與房間"); assert.equal(await back.getAttribute("href"), "/m/units");
      assert.equal(await page.evaluate("document.querySelector('h1').getBoundingClientRect().top - window.before"), 0, "the heading stays where it was");
    } else {
      await page.waitForTimeout(200);
      assert.equal(await page.evaluate("document.getElementById('root').innerHTML === window.served"), true, "3.0 keeps the page the server sent");
    }
    assert.equal(await page.evaluate("window.mismatch"), undefined);
    await page.close();
  }
});

test("the room's page in 4.0, by the colours really shown: 「邀請租客」 is outlined for the next tenant and filled in an empty room; never two filled buttons", { timeout: 120_000 }, async t => {
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  const css = ["src/app/globals.css", "public/brand/v3/property.css", "public/brand/v3/invite-card.css", ...BRAND_V4_STYLES.map(file => `public${file}`)].map(file => readFileSync(file, "utf8")).join("\n");
  const rented: Mgt172Room = { id: "r1", label: "3G", place: "示範公寓 3F 3G", leaseId: "l1", leaseStatus: "active", tenantHref: "/m/tenants/t1", personName: "示範租客" };
  const empty: Mgt172Room = { id: "r1", label: "3G", place: "示範公寓 3F 3G", leaseId: null, leaseStatus: null, inviteAvailable: true };
  const draw = (row: Mgt172Room, extra: Partial<Mgt178Model>) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><RoomV4 locale="zh-TW" model={{
    space: { kind: "room", id: "r1", propertyId: "p1", propertyName: "示範公寓", currency: "TWD", unitId: "u3", unitLabel: "3F", label: "3G", floor: "3F", roomType: "suite", area: null, rentMinor: "1200000", electricity: "submeter", notes: null, rate: null, rateReason: null, country: "TW" },
    rows: { manage: true, money: true, month: "12", rows: [row] }, lease: row.leaseId ? { status: "active", startDate: "2025-10-01", endDate: "2027-09-30", tenant: "示範租客" } : null,
    units: 1, today: "2026-12-15", money: true, editable: true, repairsHref: "/m/tickets", ...extra }} /></AppRouterContext.Provider>);
  const next = (...states: ("pending" | "joined")[]): Partial<Mgt178Model> => ({ next: { callingCode: "+886", people: states.map((state, index) => ({ contactId: `c${index}`, name: "下一位", state, tenantPage: true })) } });
  const left = { ...rented, tenantLeft: true as const }, reported: Partial<Mgt178Model> = { urgency: { kind: "reported", roomId: "r1", label: "3G", href: "/m/leases/l1", tone: "warn" } };
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const cases: [string, string, "outlined" | "filled", string[], boolean][] = [
    ["day ahead, nobody listed", draw(rented, next()), "outlined", [], false],
    ["day ahead, somebody invited", draw(rented, next("pending")), "outlined", [], false],
    ["day ahead, somebody joined", draw(rented, next("joined")), "outlined", ["建立租約"], false],
    ["day ahead, two joined and a reported payment", draw(rented, { ...next("joined", "joined"), ...reported }), "outlined", ["去確認"], false],
    ["the tenant has left, nobody listed", draw(left, { tenantLeft: true, ...next() }), "outlined", [], true],
    ["the tenant has left, somebody joined", draw(left, { tenantLeft: true, ...next("joined") }), "outlined", ["建立租約"], true],
    ["an empty room", draw(empty, {}), "filled", ["邀請租客"], true],
  ];
  for (const [name, html, look, filled, vacant] of cases) {
    await page.setContent(`<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3="1" data-brand-v4="1"><head><style>${css}</style></head><body>${html}</body></html>`);
    const seen = await page.evaluate(`(() => {
      const probe = document.createElement("i"); document.querySelector(".b4-room-page").append(probe);
      const shade = token => { probe.style.color = "var(" + token + ")"; return getComputedStyle(probe).color; };
      const primary = shade("--c-primary"), surface = shade("--c-surface"), line = shade("--c-line-2"), ink = shade("--c-text"), onPrimary = shade("--c-on-primary");
      const of = e => { const s = getComputedStyle(e); return [s.backgroundColor, s.borderTopColor, s.color].join(); };
      const all = [...document.querySelectorAll("a, button, summary")].filter(e => e.checkVisibility()), invites = all.filter(e => e.dataset.testid === "mgt172-room-invite-open");
      return { different: new Set([primary, surface, ink, line]).size, invites: invites.map(e => of(e) === [surface, line, ink].join() ? "outlined" : of(e) === [primary, primary, onPrimary].join() ? "filled" : of(e)),
        filled: all.filter(e => getComputedStyle(e).backgroundColor === primary).map(e => e.textContent), line1: document.querySelector("[data-testid=mgt178-line1]").textContent };
    })()`) as { different: number; invites: string[]; filled: string[]; line1: string };
    assert.equal(seen.different, 4, "the colours can be told apart");
    assert.deepEqual(seen.invites, [look], name); assert.deepEqual(seen.filled, filled, name);
    assert.equal(seen.line1 === "此房間待出租。", vacant, name);
  }
});
