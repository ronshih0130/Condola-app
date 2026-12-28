import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import test from "node:test";
import type { Page } from "playwright";
import { ownerGroupSetupCopy } from "../i18n/lanes/owner-group-setup";
import { staffLineCopy } from "../i18n/lanes/staff-line";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

/** PLT-60 in a browser: the page with stand-ins for its two actions. OWNER_GROUP_PICTURES=<folder> also keeps a picture of every step (made-up names). */
const pictures = process.env.OWNER_GROUP_PICTURES, c = ownerGroupSetupCopy["zh-TW"];
const source = `
  import React, { useState } from "react"; import { createRoot } from "react-dom/client"; import { OwnerGroupsV4 } from "./src/components/v4/owner-groups";
  window.calls = []; window.answers = { start:"ok", stop:"ok", add:"ok", keep:"ok", settle:"ok" };
  window.one = over => ({ id:"g1", name:"範例大樓屋主群", startedAt:"2026-12-27T02:00:00Z", silent:null, owners:[{ id:"o9", name:"王範例", homes:2 }], hand:[], others:false, joinedAt:null, unclear:null, ...over });
  const run = async (what, input) => { window.calls.push([what, input]); if (window.slow) await new Promise(done => { window.answer = done; }); const said = window.answers[what]; if (said === "lost") throw new Error("lost"); return said; };
  function App() { const [view, set] = useState({ on:true, company:"範例管理公司", groups:[], token:null, locale:"zh-TW" }); window.show = more => set(old => ({ ...old, ...more })); window.go = address => { window.address = address; };
    return <OwnerGroupsV4 key={view.token} locale={view.locale} org="org" token={view.token} linkLine={view.linkLine} page={{ on:view.on, company:view.company, groups:view.groups, owners:view.owners ?? [], ...("start" in view ? { start:view.start } : {}) }} startGroup={input => run("start", input)} stopGroup={input => run("stop", input)} addOwner={input => run("add", input)} keepOwner={input => run("keep", input)} settleStop={input => run("settle", input)} />; }
  createRoot(document.getElementById("root")).render(<App />);
`;
type Fake = { calls: [string, Record<string, unknown>][]; answers: { start: string; stop: string; add: string; keep: string; settle: string }; show: (more: object) => void; go: (address: string) => void; address: string; one: (over?: object) => object; slow?: boolean; answer: () => void; refreshed?: number };
const run = <T,>(page: Page, what: (fake: Fake) => T) => page.evaluate(`(${what.toString()})(window)`) as Promise<T>;

async function open(t: { after: (fn: () => Promise<void>) => void }) {
  const js = (await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "next", setup(b) { b.onResolve({ filter: /components\/link$|^next\/link$|^next\/navigation$/ }, args => ({ path: args.path.endsWith("navigation") ? "navigation" : "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "jsx", resolveDir: process.cwd(), contents: args.path === "navigation"
        ? "const router = { push: to => window.go(to), replace: to => window.go(to), refresh: () => { window.refreshed = (window.refreshed ?? 0) + 1; } }; export const useRouter = () => router;"
        : "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default ({ prefetch, ...rest }) => <a {...rest} onClick={event => { event.preventDefault(); window.go(rest.href); }} />;" })); } }] })).outputFiles[0].text;
  const css = ["tokens", "components", "shell"].map(name => readFileSync(`public/brand/v4/${name}.css`, "utf8")).join("\n");
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } }), page = await context.newPage(), broken: string[] = [];
  page.on("pageerror", error => broken.push(error.message)); page.on("console", message => { if (message.type() === "error") broken.push(message.text()); });
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="zh-TW" data-brand="v4"><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root" style="padding:16px"></div></body></html>` }));
  await page.goto("http://127.0.0.1/m/owner-groups"); await page.addScriptTag({ content: js }); await page.getByTestId("owner-groups-v4").waitFor(); assert.deepEqual(broken, []);
  const picture = async (name: string) => { if (!pictures) return; for (const width of [390, 1280]) { await page.setViewportSize({ width, height: 844 }); await page.screenshot({ path: `${pictures}/${name}-${width}.png`, fullPage: !await page.locator("dialog[open]").count() }); } await page.setViewportSize({ width: 390, height: 844 }); };
  const fits = async (name: string) => assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true, `${name}: nothing sticks out at 390`);
  return { page, broken, picture: async (name: string) => { await fits(name); await picture(name); } };
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("PLT-60 from the button in LINE to a started group", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No local Chromium or Chrome");
  const { page, broken, picture } = await open(t), box = page.getByTestId("owner-groups-v4"), text = () => box.innerText(), start = page.getByTestId("owner-group-start");
  await run(page, fake => fake.show({ token: "t", start: { name: null, started: false } })); await page.getByText(c.noName).waitFor(); assert.equal(await start.count(), 0, "without a name there is no start"); await picture("01-no-name");
  await button(page, c.reload).click(); assert.equal(await run(page, fake => fake.refreshed), 1);
  await run(page, fake => fake.show({ start: { name: "範例大樓屋主群", started: false } })); await start.waitFor(); for (const words of [c.ask, "範例大樓屋主群", "範例管理公司", c.check, c.next]) assert.ok((await text()).includes(words), words); await picture("02-start");
  for (const [answer, words] of [["failed", c.failed], ["lost", c.unsure], ["changed", c.changed]] as const) { await page.evaluate(`window.answers.start = ${JSON.stringify(answer)}`); await start.click(); await page.getByRole("alert").getByText(words).waitFor(); if (answer === "failed") await picture("03-not-saved"); }
  await run(page, fake => { fake.answers.start = "ok"; fake.calls.length = 0; fake.slow = true; }); await start.click(); assert.equal(await start.isDisabled(), true); await page.waitForFunction("!!window.answer"); await run(page, fake => fake.answer());
  assert.deepEqual(await run(page, fake => fake.calls), [["start", { org: "org", token: "t" }]]); await run(page, fake => fake.show({ start: { name: "範例大樓屋主群", started: true } })); await page.getByText(c.doneNext).waitFor(); assert.equal(await page.evaluate("document.activeElement.textContent"), c.done); await picture("04-started");
  await run(page, fake => fake.show({ token: "x", start: null })); await page.getByText(c.bad).waitFor(); assert.doesNotMatch(await text(), /範例/, "no hint at a group or a company"); await picture("05-bad-link");
  assert.equal(await page.evaluate("JSON.stringify([localStorage, sessionStorage, document.cookie])"), '[{},{},""]'); assert.deepEqual(broken, []);
});
test("PLT-60 the list, why the helper is silent, and stopping", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No local Chromium or Chrome");
  const { page, broken, picture } = await open(t), box = page.getByTestId("owner-groups-v4"), text = () => box.innerText(), yes = page.getByTestId("owner-group-stop-yes"), title = c.askStop;
  assert.ok((await text()).includes(c.none)); for (const line of [...c.how, c.howTitle, c.howNote]) assert.ok((await text()).includes(line)); await picture("06-empty");
  assert.equal(await page.getByTestId("owner-groups-line").count(), 0); await run(page, fake => fake.show({ linkLine: true })); await page.getByTestId("owner-groups-line").waitFor(); await picture("09-link-tip");
  await page.getByRole("link", { name: staffLineCopy["zh-TW"].connect, exact: true }).click(); assert.equal(await run(page, fake => fake.address), "/m/account?panel=line"); await run(page, fake => fake.show({ linkLine: false }));
  await run(page, fake => fake.show({ groups: [fake.one(), fake.one({ id: "g2", name: "很長的群組名稱很長的群組名稱很長的群組名稱很長的群組名稱", silent: "channel" }), fake.one({ id: "g3", name: "第三個群組", silent: "off" })] })); await page.getByTestId("owner-groups").waitFor();
  for (const words of ["範例大樓屋主群", "2026/12/27 啟用", c.inUse, c.paused, c.channel, c.off]) assert.ok((await text()).includes(words), words); await picture("07-list");
  assert.ok((await text()).includes("王範例（2 個物件）")); await run(page, fake => fake.show({ groups: [fake.one({ owners: [], others: true, joinedAt: "2026-12-27T03:00:00Z" })] })); await page.getByText(c.others).waitFor(); for (const words of [c.noOwner, c.joined.replace("{date}", "2026/12/27")]) assert.ok((await text()).includes(words), words); await picture("10-others"); await run(page, fake => fake.show({ groups: [fake.one()] })); await page.getByText(c.others).waitFor({ state: "detached" });
  await button(page, `${c.stop} 範例大樓屋主群`).click(); await page.getByRole("heading", { name: title }).waitFor(); assert.ok((await page.locator("dialog[open]").innerText()).includes("範例大樓屋主群"), "which group"); await picture("08-ask-stop"); await button(page, c.cancel).click(); assert.equal(await yes.count(), 0); assert.equal(await run(page, fake => fake.calls.length), 0, "cancelling changes nothing");
  await button(page, `${c.stop} 範例大樓屋主群`).click(); await run(page, fake => { fake.answers.stop = "failed"; }); await yes.click(); await page.getByRole("alert").getByText(c.failed).waitFor(); await run(page, fake => { fake.answers.stop = "lost"; }); await yes.click(); await page.getByRole("alert").getByText(c.unsureStop).waitFor(); await run(page, fake => { fake.answers.stop = "ok"; fake.calls.length = 0; });
  await yes.click(); await yes.waitFor({ state: "detached" }); assert.deepEqual(await run(page, fake => fake.calls), [["stop", { org: "org", group: "g1" }]]); assert.equal(await run(page, fake => fake.refreshed), 1);
  await run(page, fake => fake.show({ on: false, groups: [fake.one({ silent: "off" })] })); await page.getByText(c.how[0]).waitFor({ state: "detached" }); // Switched off: nothing new.
  await button(page, `${c.stop} 範例大樓屋主群`).click(); await yes.click(); await yes.waitFor({ state: "detached" }); assert.equal(await run(page, fake => fake.address), "/m/more"); assert.deepEqual(broken, []);
});
test("PLT-60 an owner added by hand: the homes stand there first, 「已告知」 is needed, and a pause asks the manager", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No local Chromium or Chrome");
  const { page, broken, picture } = await open(t), box = page.getByTestId("owner-groups-v4"), text = () => box.innerText(), pick = page.getByTestId("owner-group-pick"), yes = page.getByTestId("owner-group-add-yes"), group = "範例大樓屋主群", calls = () => run(page, fake => fake.calls.splice(0));
  await run(page, fake => fake.show({ groups: [fake.one()], owners: [{ id: "o1", name: "陳範例", homes: ["範例小屋", "範例大樓"] }, { id: "o2", name: "林範例", homes: ["範例之家"] }, { id: "o9", name: "王範例", homes: ["範例二館"] }] }));
  await button(page, `${c.add} ${group}`).click(); await page.getByRole("heading", { name: c.add, exact: true }).waitFor(); assert.equal(await yes.isDisabled(), true); assert.equal(await page.getByLabel(c.told).isDisabled(), true); assert.deepEqual(await pick.locator("option").allInnerTexts(), [c.choose, "陳範例", "林範例"], "nor whom LINE shows there"); await picture("11-add");
  await pick.selectOption("o1"); await page.getByText(c.addHomes.replace("{homes}", "範例小屋、範例大樓")).waitFor(); assert.equal(await yes.isDisabled(), true, "not before 「已告知」"); await page.getByLabel(c.told).check(); assert.equal(await yes.isDisabled(), false); await picture("12-add-chosen");
  await pick.selectOption("o2"); assert.equal(await yes.isDisabled(), true, "another owner has to be told too"); await page.getByLabel(c.told).check();
  for (const [answer, words] of [["failed", c.failed], ["lost", c.unsureStop], ["ownerStopped", c.ownerStopped], ["ownerKnown", c.ownerKnown]] as const) { await page.evaluate(`window.answers.add = ${JSON.stringify(answer)}`); await yes.click(); await page.getByRole("alert").getByText(words).waitFor(); } await calls();
  await run(page, fake => { fake.answers.add = "ok"; }); await yes.click(); await yes.waitFor({ state: "detached" }); assert.deepEqual(await calls(), [["add", { org: "org", group: "g1", owner: "o2", told: true }]]); assert.equal(await run(page, fake => fake.refreshed), 1);
  const by = (id: string, name: string, off?: string) => ({ id, name, seen: `seen ${id}`, informedAt: "2026-12-27T04:00:00Z", ...off ? { off } : {} });
  await page.evaluate(`window.show({ groups: [window.one({ owners: [], hand: ${JSON.stringify([by("o2", "林範例"), by("o3", "黃範例", "paused"), by("o4", "吳範例", "stopped"), by("o5", "周範例", "gone"), by("o6", "鄭範例", "asked"), { ...by("o7", "許範例", "asked"), informedAt: undefined }])} })] })`); await page.getByText(c.byHand.replace("{name}", "林範例").replace("{date}", "2026/12/27")).waitFor();
  for (const [words, name] of [[c.handPaused, "黃範例"], [c.handStopped, "吳範例"], [c.handGone, "周範例"], [c.handAsked, "鄭範例"], [c.handAsked, "許範例"]]) assert.ok((await text()).includes(words.replace("{name}", name)), words); assert.ok(!(await text()).includes(c.noOwner)); assert.equal(await button(page, `${c.remove} 許範例`).count(), 0, "only the request is left"); assert.equal(await button(page, `${c.dropAsked} 許範例`).count(), 1); const top = async (name: string) => (await button(page, name).boundingBox())!.y; assert.ok(await top(`${c.stop} ${group}`) < await top(`${c.remove} 林範例`), "the end of the whole group stands above every owner"); await picture("13-by-hand");
  assert.equal(await page.getByRole("button", { name: new RegExp(`^${c.stillHere}`) }).count(), 1, "only where it is asked"); await button(page, `${c.stillHere} 黃範例`).click(); await button(page, `${c.resumeHand} 鄭範例`).click(); await button(page, `${c.remove} 林範例`).click();
  assert.deepEqual(await calls(), [["keep", { org: "org", group: "g1", owner: "o3", keep: true, seen: "seen o3" }], ["keep", { org: "org", group: "g1", owner: "o6", keep: true, seen: "seen o6" }], ["keep", { org: "org", group: "g1", owner: "o2", keep: false, seen: "seen o2" }]]);
  await button(page, `${c.add} ${group}`).click(); assert.deepEqual(await pick.locator("option").allInnerTexts(), [c.choose, "陳範例", "王範例"], "who is added isn't offered again"); await button(page, c.cancel).click();
  // Somebody asked for the end whom nobody can place: the time, and a press that goes with it.
  await run(page, fake => fake.show({ groups: [fake.one({ unclear: { at: "2026-12-27T06:05:00Z", seen: "7" } })] })); await page.getByText(c.unclear.replace("{time}", "2026/12/27 14:05")).waitFor(); await picture("14-unclear"); await button(page, `${c.unclearDone} ${group}`).click(); assert.deepEqual(await calls(), [["settle", { org: "org", group: "g1", seen: "7" }]]);
  await run(page, fake => { fake.answers.settle = "changed"; }); await button(page, `${c.unclearDone} ${group}`).click(); await page.getByRole("alert").getByText(c.changed).waitFor(); await calls(); await page.evaluate(`window.show({ groups: [window.one({ owners: [], hand: ${JSON.stringify([by("o2", "林範例")])} })] })`);
  await run(page, fake => fake.show({ on: false })); await button(page, `${c.add} ${group}`).waitFor({ state: "detached" }); assert.equal(await button(page, `${c.remove} 林範例`).count(), 1, "switched off: nothing new, and taking away still works"); assert.deepEqual(broken, []);
});
