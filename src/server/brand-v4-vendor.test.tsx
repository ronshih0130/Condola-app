import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VendorTokenShell } from "@/components/v3/vendor/token-shell";
import { VendorCaseView, type VendorCaseViewProps } from "@/components/v3/vendor/vendor-case";
import { VendorCasePhotos } from "@/components/v3/vendor/vendor-case-photos";
import { VendorDoneForm } from "@/components/v3/vendor/vendor-done";
import { VendorBackV4, VendorJobV4, VendorPageV4, vendorJobTitle } from "@/components/v4/vendor-job";
import { withoutBrandV4HostEdits } from "@/server/brand-v4-reviewed-edits";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

(globalThis as { React?: typeof React }).React = React;
const company = "安禾租賃管理", property = "永和中正路公寓", phone = "+886900000000";
const visit = (over: object) => ({ choice: "home", slots: ["weekday_evening", "weekend"], state: "none", start: null, phoneAgreed: false, timezone: "Asia/Taipei", blocker: null, ...over }) as VendorCaseViewProps["visit"];
const base: VendorCaseViewProps = { locale: "zh-TW", token: "t", heading: property, company, stage: "open", presetDate: null, scheduledOn: null, ownerWaitVersion: null, estimates: false,
  sharedDescription: "浴室水龍頭漏水\n關緊後仍滴水。", sharedPhotos: [{ id: "a" }], dispatch: { address: "中正路 218 號 3A", contactWindow: "平日晚上", status: "處理中" }, completion: { need: "photo" } };
const old = (over: Partial<VendorCaseViewProps>) => renderToStaticMarkup(<VendorCaseView {...base} {...over} />);
const now = (over: Partial<VendorCaseViewProps>, tel: string | null = phone) => renderToStaticMarkup(<VendorCaseView {...base} {...over}
  draw={view => <VendorJobV4 view={view} locale="zh-TW" token="t" company={company} property={property} place="3A" phone={tel} line={over.line} lineDone={over.lineDone} />} />);
const at = "2026-12-23T10:30:00Z", money = { jobVersionNo: 2, amount: "NT$5,200", day: "12/20" };
const states: Record<string, Partial<VendorCaseViewProps>> = {
  accept: { stage: "accept", completion: null }, "accept again": { stage: "accept", completion: null, reopened: { date: "12/26", reason: "仍漏水" } },
  "no visit": {}, "to agree": { visit: visit({}) }, asked: { visit: visit({ state: "question", start: at, proposalReason: "晚上已排滿" }) },
  another: { visit: visit({ state: "waiting", priorStart: at }) }, agreed: { visit: visit({ state: "agreed", start: at }), visitSent: true }, work: { visit: visit({ state: "agreed", start: at }), report: true },
  "tenant left": { visit: visit({ state: "agreed", start: at, blocker: "no_choice" }) }, "read failed": { visitUnavailable: true }, company: { proxy: { recordedOn: "2026-12-20" } },
  reopened: { reopened: { date: "12/26", reason: "仍漏水" }, reopenCanSchedule: true }, "reopened, no phone": { reopened: { date: "12/26", reason: "仍漏水" }, reopenCanSchedule: false }, "reopened, waits": { reopened: { date: "12/26", reason: "仍漏水" }, visitWaits: true },
  "waits only": { visitWaits: true }, closed: { stage: "closed", completion: null }, reported: { stage: "closed", completion: null, closedByReport: true, cost: { company, checked: false } },
  "cost sent": { relay: "confirm_cost", cost: { company, checked: false } }, "cost checked": { relay: "confirm_cost", cost: { company, checked: true } }, dispatch: { relay: "dispatch" }, "report cost": { relay: "report_cost" },
  fill: { estimates: true, estimate: { kind: "fill" } as never, completion: { need: "photo" } }, "fill, moving": { estimates: true, estimate: { kind: "fill" } as never, visit: visit({ state: "waiting", priorStart: at }) },
  "fill, agreed": { estimates: true, estimate: { kind: "fill" } as never, visit: visit({ state: "agreed", start: at }) },
  returned: { estimates: true, estimate: { kind: "returned", state: "rejected", reason: "太高", ...money } as never, revision: "solid", completion: { need: "rejected" } as never }, "approved": { estimates: true, estimate: { kind: "approved", ...money } as never, revision: "outline", visit: visit({}) },
  "other version": { estimates: true, revision: "other" }, "owner waits": { stage: "owner_wait", estimates: true, ownerWaitVersion: 2, completion: { need: "pending_approval" } as never },
  declined: { stage: "declined" }, unavailable: { stage: "unavailable" },
};
const links = (page: string) => [...page.matchAll(/ href="(\/v\/[^"]*)"/g)].map(match => match[1]).sort();
const buttons = (page: string) => [...page.matchAll(/<button[^>]*>([^<]*)</g)].map(match => match[1]).sort();

test("Brand 4.0 廠商的工單：每一種狀態都有和 3.0 相同的連結和按鈕，只有一顆實心按鈕", () => {
  for (const [name, state] of Object.entries(states)) {
    const before = old(state), after = now(state);
    assert.deepEqual(links(after), links(before), name); assert.deepEqual(buttons(after), buttons(before), name);
    assert.ok((after.match(/class="b4-btn pri/g) ?? []).length <= 1, name); assert.equal((after.match(/<h1/g) ?? []).length, 1, name);
    // Without the drawing the page is the 3.0 one: the older tests read it. Here only that 4.0 doesn't leak into it.
    assert.doesNotMatch(before, /class="b4/, name);
  }
});

test("Brand 4.0 廠商的工單：3.0 說的事都還在：誰在等、為什麼重開、費用、代記接單、估價", () => {
  const text = (page: string) => page.replace(/<[^>]*>/g, "|"), lead = (page: string) => [...page.matchAll(/<(?:h1|p role="status")[^>]*>([^<]+)</g)].map(match => match[1]);
  for (const [name, state] of Object.entries(states)) {
    if (name === "unavailable") continue;
    const said = text(now(state)); for (const sentence of lead(old(state))) assert.ok(said.includes(sentence), `${name}: ${sentence}`);
  }
  assert.match(now(states.returned), /第 2 版 NT\$5,200/); assert.match(now(states.returned), /太高/); assert.match(now(states.asked), /<dt>原因<\/dt><dd>晚上已排滿<\/dd>/); assert.match(now(states.another), /<s>12\/23 18:30<\/s>/);
});

test("Brand 4.0 廠商的工單：先寫哪裡壞了；約好後先寫時間、地址和電話；廠商自己回報後先寫已結案", () => {
  const h1 = (page: string) => /<h1[^>]*>([^<]*)</.exec(page)?.[1];
  assert.equal(h1(now(states["to agree"])), "浴室水龍頭漏水"); assert.match(now(states["to agree"]), /永和中正路公寓 3A<\/p>/); assert.match(now(states["to agree"]), /已接受工單，請與租客約定到場時間。/);
  assert.equal(h1(now(states.agreed)), "12/23 18:30 到場。"); assert.match(now(states.agreed), /<p class="b4-say">中正路 218 號 3A<\/p><p>租客會在家。<\/p>/);
  assert.equal(h1(now(states.reported)), "已回報完工，本案已結案。"); assert.match(now(states.reported), /安禾租賃管理 7 天內可以重開。/); assert.doesNotMatch(now(states.closed), /7 天內/);
  // The tenant's number: only once a time was sent, and only if the link may have it.
  for (const [name, state] of Object.entries(states)) assert.equal(now(state).includes(`tel:${phone}`), ["agreed", "work", "tenant left", "asked"].includes(name), name);
  assert.doesNotMatch(now(states.agreed, null), /tel:/);
  // After a reopen the earlier times are not shown as if they still held.
  assert.doesNotMatch(now(states["reopened, waits"]), /平日晚上/);
});

test("Brand 4.0 廠商的工單：結案、讀不到或只能看的連結不寫房號；說明在結案後仍在", () => {
  const shown = (over: Partial<VendorCaseViewProps>) => now(over).includes("3A"), readOnly = { dispatch: undefined };
  // 3.0 has address and room only on a link that may act, on a job to accept, open or waiting for the owner.
  assert.ok(shown({ stage: "accept" })); assert.ok(shown({})); assert.ok(shown({ stage: "owner_wait" }));
  for (const over of [states.closed, states.reported, states.unavailable, states.declined, readOnly, { ...readOnly, stage: "accept" as const }, { ...readOnly, stage: "closed" as const }]) {
    assert.ok(!shown(over), JSON.stringify(over)); assert.doesNotMatch(now(over), /中正路 218/);
  }
  assert.match(now(states.closed), /永和中正路公寓/); assert.match(now(states.unavailable), /永和中正路公寓/);
  const long = "關緊後仍滴水，請檢查墊片和龍頭，需要更換整組時請先告知。";
  assert.match(now({ ...states.closed, sharedDescription: long }), new RegExp(`<h1[^>]*>永和中正路公寓</h1>.*工作說明.*${long}`));
  assert.match(now(states.closed), /<h1[^>]*>浴室水龍頭漏水<\/h1>.*關緊後仍滴水。/); assert.doesNotMatch(now(states.closed), /<img/);
});

test("Brand 4.0 廠商的工單：標題取工作說明的第一行；太長或沒有時用物件名稱，說明一個字都不少", () => {
  assert.deepEqual(vendorJobTitle("浴室水龍頭漏水。\r\n關緊後仍滴水。\n請帶墊片。", property), { title: "浴室水龍頭漏水", rest: "關緊後仍滴水。\n請帶墊片。" });
  const long = "關緊後仍滴水，請檢查墊片和龍頭，需要更換整組時請先告知。"; assert.deepEqual(vendorJobTitle(long, property), { title: property, rest: long });
  assert.deepEqual(vendorJobTitle(undefined, property), { title: property, rest: "" }); assert.deepEqual(vendorJobTitle("漏水", property), { title: "漏水", rest: "" });
});

test("Brand 4.0 廠商的工單：外框寫公司名稱並帶 4.0 的設定；沒有開關時和現在相同", () => {
  const shell = (brandV4?: true) => renderToStaticMarkup(<VendorTokenShell locale="zh-TW" context={{ name: "順發", company, property, status: "assigned", accounts: false, ...(brandV4 ? { brandV4 } : {}) }} title="" address="" window="" status="" reported={false} canReport={false} caseView={<p>內容</p>}>{null}</VendorTokenShell>);
  assert.match(shell(true), /^<div class="v-token-v3 b4-vendor"[^>]*data-brand-v4="1"/); assert.match(shell(true), /<strong>安禾租賃管理<\/strong>/); assert.doesNotMatch(shell(true), /順發/);
  assert.ok(shell(true).indexOf("/brand/v4/components.css") < shell(true).indexOf("/brand/v4/shell.css"));
  assert.match(shell(), /^<div class="v-token-v3" /); assert.match(shell(), /租多啦・廠商<\/strong><p>順發 你好｜管理方：安禾租賃管理/); assert.doesNotMatch(shell(), /brand\/v4|b4-vendor/);
});

test("Brand 4.0 回報完工和照片：欄位和按鈕與 3.0 相同，多一條回到本案的路", () => {
  const messages = { size: "", type: "", heic: "", limit: "" }, back = <VendorBackV4 locale="zh-TW" token="t" />, same = (page: string) => [buttons(page), [...page.matchAll(/<(?:label|textarea|input)[^>]*?(?:name|type)="([^"]+)"/g)].map(match => match[1]).sort()];
  const done = (way?: React.ReactNode) => renderToStaticMarkup(<VendorPageV4><VendorDoneForm back={way} locale="zh-TW" token="t" company={company} messages={messages} photos={[{ id: "a", name: "a.jpg", removable: true }]} /></VendorPageV4>);
  assert.deepEqual(same(done(back)), same(done())); assert.match(done(back), /class="b4-back" href="\/v\/t"/); assert.ok(done(back).indexOf("說明（選填）") < done(back).indexOf("處理前照片（選填）")); assert.ok(done().indexOf("說明（選填）") > done().indexOf("處理前照片（選填）"));
  const value = { company, closed: false, decision: "accepted", photos: [{ id: "a", name: "a.jpg", phase: "after", viewable: true, removable: true }] } as never;
  const photos = (way?: React.ReactNode) => renderToStaticMarkup(<VendorCasePhotos back={way} locale="zh-TW" token="t" heading="本案" phase="after" messages={messages} value={value} />);
  assert.deepEqual(same(photos(back)), same(photos())); assert.match(photos(), /本案 › 照片/); assert.doesNotMatch(photos(back), /本案 › 照片/);
});

test("Brand 4.0 廠商的工單：開關跟著連結所屬的公司，沒有開關時頁面檔案和現在逐字相同", () => {
  const read = readFileSync("src/server/vendor-token-brand.ts", "utf8");
  assert.match(read, /if \(!found\) return null;\s+return await brandV4EnabledForOrg\(job\.org_id\)/);
  const file = "src/app/v/[token]/page.tsx", page = readFileSync(file, "utf8"), was = withoutBrandV4HostEdits(file, page);
  assert.doesNotMatch(was, /brandV4|V4/); assert.notEqual(was, page);
  for (const step of ["time", "done", "photos"]) { const source = readFileSync(`src/app/v/[token]/${step}/page.tsx`, "utf8"); assert.ok(source.lastIndexOf("notFound()") < source.indexOf("brand.brandV4"), step); }
  for (const name of readdirSync("src/components/v3/vendor")) if (!name.includes(".test.")) assert.doesNotMatch(readFileSync(`src/components/v3/vendor/${name}`, "utf8"), /from "[^"]*\/v4\//, name);
});

test("Brand 4.0 約時間：按一下就選好日期和時間；其他時間要等租客同意；電話約好的另外記下", { timeout: 90_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { build } = await import("esbuild"), { expect } = await import("playwright/test");
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {VendorTimeV4} from '@/components/v4/vendor-time';
    window.sent=[]; window.fetch=async (url,init)=>{window.sent.push([url,JSON.parse(init.body)]); return new Response('{}',{status:503});};
    createRoot(document.getElementById('root')).render(<div className="b4"><VendorTimeV4 token="t" title="約時間" noPhone={false} phone="+886900000000" autoAgree nowIso={window.now}
      visit={{choice:'home',slots:['weekday_evening','weekend'],state:'none',start:null,phoneAgreed:false,timezone:'Asia/Taipei',blocker:null,reopenId:'r'}}/></div>);` },
    bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, tsconfig: "tsconfig.json" });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }));
  const open = async () => { await page.goto("http://127.0.0.1/v/t/time"); await page.clock.setFixedTime(new Date("2026-12-22T01:00:00Z")); await page.evaluate(() => { (window as never as { now: string }).now = "2026-12-22T01:00:00Z"; }); await page.addScriptTag({ content: bundle.outputFiles[0].text }); };
  const sent = () => page.evaluate(() => (window as never as { sent: [string, Record<string, unknown>][] }).sent);
  const send = (scope: ReturnType<typeof page.getByRole> | typeof page = page) => scope.getByRole("button", { name: "送出時間" });
  await open();
  await expect(page.locator(".b4-times li")).toHaveCount(7); await expect(send()).toBeDisabled();
  await page.getByRole("button", { name: "12/23（三） 18:30" }).click();
  await expect(page.getByRole("button", { name: "12/23（三） 18:30" })).toHaveAttribute("aria-pressed", "true"); await expect(page.getByText("這個時間在租客方便的時段內，送出就約好。")).toBeVisible();
  await send().click(); await expect(page.getByRole("alert")).toHaveText("目前無法載入，請再試一次。");
  const [first] = await sent(); assert.equal(first[1].start, "2026-12-23T10:30:00.000Z"); assert.equal(first[1].reason ?? null, null);
  // A failed send can only be sent again as it was.
  await expect(page.getByRole("button", { name: "12/24（四） 18:30" })).toBeDisabled(); await page.getByRole("button", { name: "再試一次" }).click(); await expect.poll(async () => (await sent()).length).toBe(2);
  assert.deepEqual((await sent())[1], first);

  await open();
  await page.getByRole("button", { name: "其他時間" }).click(); const panel = page.getByRole("dialog", { name: "其他時間" });
  await panel.getByText("12/24（四）").click(); await panel.getByLabel("選時間").fill("14:00"); await expect(panel.getByText("這個時間不在租客方便的時段，要等租客按「可以」才算約好。")).toBeVisible();
  await panel.getByLabel(/原因/).fill("晚上已排滿"); await send(panel).click(); await expect.poll(async () => (await sent()).length).toBe(1);
  const other = (await sent())[0][1]; assert.deepEqual([other.start, other.reason], ["2026-12-24T06:00:00.000Z", "晚上已排滿"]);

  await open();
  await page.getByRole("button", { name: "其他時間" }).click(); await panel.getByText("12/24（四）").click(); await panel.getByRole("button", { name: "取消" }).click(); await expect(panel).toBeHidden(); await expect(page.getByRole("button", { name: "其他時間" })).toBeFocused(); await expect(send()).toBeDisabled();
  await page.getByRole("button", { name: "12/26（六） 14:00" }).click(); await page.getByRole("button", { name: "記下電話約好的時間" }).click();
  await expect(send()).toBeDisabled(); await expect(page.getByRole("button", { name: "記下這個時間" })).toBeDisabled(); await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "記下這個時間" }).click(); await expect.poll(async () => (await sent()).length).toBe(1);
  assert.equal((await sent())[0][1].start, "2026-12-26T06:00:00.000Z"); assert.notEqual((await sent())[0][0], first[0]);
});
