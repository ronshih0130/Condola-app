import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { coTenantBlockText, mgt204Copy } from "@/i18n/lanes/brand-v3-mgt204";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";
import { Mgt180TenantsCard } from "./mgt180-view";

// MGT-204-AC3, AC4, AC5, AC10. The real dialogs in a local headless browser; only the server actions are stubbed.
const LEASE = "00000000-0000-4000-8000-000000000301", KEY = "00000000-0000-4000-8000-000000000302", A = "00000000-0000-4000-8000-00000000030a", B = "00000000-0000-4000-8000-00000000030b";

test("MGT-204 the approved sentences, in both languages", () => {
  const zh = mgt204Copy("zh-TW"), en = mgt204Copy("en");
  assert.deepEqual(Object.keys(zh), Object.keys(en));
  assert.equal(coTenantBlockText("unfinished", true), "簽署尚未完成，無法新增租客。如需新增，請先作廢此份簽署，新增後再重新送出。");
  assert.equal(coTenantBlockText("unfinished", false), "簽署尚未完成，無法新增租客。請由管理員作廢該份簽署後，再新增。");
  assert.equal(coTenantBlockText("online", true), "這份租約已在線上簽署完成，無法再新增租客。");
  assert.deepEqual([zh.addedInvite("王小明"), zh.added("王小明"), zh.exists("王小明"), zh.joined("王小明")],
    ["已新增王小明。請把邀請連結傳給對方。", "已新增王小明。", "王小明已經是這份租約的租客。", "王小明已加入，無法移除。"]);
  assert.equal(en.removeInvite + en.removeKept("Ann"), "The invitation link for this lease will stop working. Ann's entry stays under Tenants.");
});

test("MGT-204-AC3/AC10 the 租客 card: without the right to change it stays as it was; with it, a row's action belongs to that row", () => {
  const tenants = [{ contactId: A, name: "甲", role: "primary" }, { contactId: B, name: "乙", role: "co_tenant" }] as React.ComponentProps<typeof Mgt180TenantsCard>["tenants"];
  const plain = renderToStaticMarkup(<Mgt180TenantsCard tenants={tenants} joined={null} phones={false} />);
  assert.doesNotMatch(plain, /cotenant|button/);
  assert.deepEqual(plain.match(/主要租客|共同承租人/g), ["主要租客", "共同承租人"]);
  assert.doesNotMatch(renderToStaticMarkup(<Mgt180TenantsCard tenants={tenants.slice(0, 1)} joined={null} phones={false} />), /主要租客/, "one tenant: as before");
  const card = (saysJoined: boolean) => renderToStaticMarkup(<Mgt180TenantsCard tenants={tenants} joined={new Set([A, B])} phones={false}
    change={{ saved: "已新增乙。", add: <button>add</button>, row: tenant => tenant.role === "co_tenant" ? { below: <i>{tenant.contactId}</i>, saysJoined } : null }} />);
  const html = card(false);
  assert.match(html, /role="status"[^>]*>已新增乙。/);
  assert.equal(html.split("<i>").length, 2);
  assert.ok(html.indexOf(`<i>${B}`) > html.indexOf(`data-contact="${B}"`) && html.indexOf("<button>add") > html.indexOf("<i>"));
  assert.equal(html.split(">已加入<").length - 1, 2, "both have joined");
  assert.equal(card(true).split(">已加入<").length - 1, 1, "the sentence under the row replaces the second one");
});

const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { AddCoTenantDialog, RemoveCoTenantDialog } from "./src/components/v3/m/leases/cotenants";
  window.calls = [];
  const stub = name => input => new Promise((resolve, reject) => window.calls.push({ name, input, resolve, reject }));
  window.mount = props => createRoot(document.getElementById("root")).render(<section className="v3-lease-card">
    {props.remove ? <RemoveCoTenantDialog leaseId="${LEASE}" contactId="${A}" name="王小明" invited={props.invited} idempotencyKey="${KEY}" action={stub("remove")} />
      : <AddCoTenantDialog leaseId="${LEASE}" paper={props.paper} admin={props.admin} idempotencyKey="${KEY}" options={stub("options")} action={stub("add")} />}</section>);
`;
type W = { calls: { name: string; input: unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void }[]; mount: (props: unknown) => void };

test("MGT-204 dialogs mounted: both ways to add, what is said first, refusals keep what was typed, one press one save, removing", { timeout: 180000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome for the mounted test"); return; }
  const { build } = await import("esbuild");
  const { expect } = await import("@playwright/test");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` } });
  assert.doesNotMatch(bundle.outputFiles[0].text, /lease_parties|pg_advisory/, "no server code in the browser bundle");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const open = async (props: object) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.route("**/*", route => {
      const file = `public${new URL(route.request().url()).pathname}`;
      if (file.endsWith(".css") && existsSync(file)) return route.fulfill({ contentType: "text/css", body: readFileSync(file, "utf8") });
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><head><link rel="stylesheet" href="/brand/v2/theme.css"><link rel="stylesheet" href="/brand/v3/lease-page.css"><link rel="stylesheet" href="/brand/v3/esign.css"></head><body><div id="root"></div></body></html>` });
    });
    await page.goto("http://127.0.0.1/m/leases/x");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(p => (window as unknown as W).mount(p), props);
    return page;
  };
  type Page = Awaited<ReturnType<typeof open>>;
  const calls = (page: Page, name: string) => page.evaluate(n => (window as unknown as W).calls.filter(c => c.name === n).map(c => c.input), name);
  const answer = (page: Page, value: unknown) => page.evaluate(v => (window as unknown as W).calls.at(-1)!.resolve(v), value);
  const list = { state: "ready", callingCode: "+886", tenants: [{ id: A, name: "王小明", phone: "+886912345678", email: "a@example.com", joined: true }, { id: B, name: "李小華", phone: null, email: null, joined: false }] };
  const add = (page: Page) => page.getByRole("button", { name: "新增另一位租客" }), save = (page: Page) => page.getByTestId("cotenant-save");

  await t.test("a new person: what is missing is named, a refusal keeps it all, two presses save once", async () => {
    const page = await open({ paper: true, admin: true });
    await add(page).click();
    await answer(page, list);
    const dialog = page.getByRole("dialog", { name: "共同承租人" });
    await expect(dialog.getByText("每位租客各自加入租多啦。帳單仍是一張，不會拆開。")).toBeVisible();
    await expect(dialog.getByText("請先確認紙本租約上有這位租客的姓名和簽名。")).toBeVisible();
    await save(page).click();
    await expect(page.getByRole("alert")).toContainText("姓名");
    await page.getByTestId("cotenant-name").fill("陳新");
    await save(page).click();
    await expect(page.getByRole("alert")).toContainText("手機");
    await page.getByTestId("cotenant-phone").fill("0912345679");
    await page.getByTestId("cotenant-email").fill("new@example.com");
    if (process.env.MGT204_SHOTS) await page.screenshot({ path: `${process.env.MGT204_SHOTS}/add-new.png` });
    await save(page).dblclick();
    assert.deepEqual(await calls(page, "add"), [{ leaseId: LEASE, idempotencyKey: KEY, name: "陳新", phone: "+886912345679", email: "new@example.com" }]);
    await expect(dialog.getByRole("button", { name: "取消" })).toBeDisabled();
    await answer(page, { state: "unfinished" });
    await expect(page.getByRole("alert")).toHaveText("簽署尚未完成，無法新增租客。如需新增，請先作廢此份簽署，新增後再重新送出。");
    await expect(page.getByTestId("cotenant-name")).toHaveValue("陳新");
    await save(page).click();
    await page.evaluate(() => (window as unknown as W).calls.at(-1)!.reject(new Error("offline")));
    await expect(page.getByRole("alert")).toHaveText("沒有存成功，請再試一次。");
    await save(page).click();
    assert.equal((await calls(page, "add") as { idempotencyKey: string }[]).every(c => c.idempotencyKey === KEY), true, "a repeat is the same request");
    await answer(page, { state: "saved", contactId: B });
    await page.waitForURL(`**/m/leases/${LEASE}?added=${B}#lease-tenants`);
    await page.close();
  });

  await t.test("the phone number has room beside the country code, on a phone and on a computer", async () => {
    for (const width of [390, 1280]) {
      const page = await open({ paper: false, admin: true });
      await page.setViewportSize({ width, height: 900 });
      // The app's own style sheet comes first, as in the layout.
      await page.evaluate(css => { const style = document.createElement("style"); style.textContent = css; document.head.prepend(style); },
        ["src/app/tokens.css", "src/app/globals.css"].map(file => readFileSync(file, "utf8")).join("\n"));
      await add(page).click();
      await answer(page, list);
      await page.getByTestId("cotenant-phone").focus();
      const dialog = (await page.getByRole("dialog").boundingBox())!, number = (await page.getByTestId("cotenant-phone").boundingBox())!;
      assert.ok(number.width >= 180, `${width}: the number field is ${number.width} px wide`);
      assert.ok(number.x + number.width <= dialog.x + dialog.width, `${width}: the number field ends inside the dialog`);
      assert.equal(await page.getByRole("dialog").evaluate(element => element.scrollWidth - element.clientWidth), 0, `${width}: nothing to slide sideways`);
      if (process.env.MGT204_SHOTS) await page.screenshot({ path: `${process.env.MGT204_SHOTS}/phone-${width}.png` });
      await page.close();
    }
  });

  await t.test("somebody from the list: who already uses 租多啦 is said before the press, also when that changed meanwhile", async () => {
    const page = await open({ paper: false, admin: false });
    await add(page).click();
    await answer(page, list);
    await expect(page.getByTestId("cotenant-paper")).toHaveCount(0);
    await page.getByLabel("現有租客").check();
    await save(page).click();
    await expect(page.getByRole("alert")).toContainText("現有租客");
    await page.getByTestId("cotenant-search").fill("王");
    await expect(page.getByTestId("cotenant-option")).toHaveCount(1);
    await page.getByTestId("cotenant-option").click();
    await expect(page.getByTestId("cotenant-joins")).toHaveText("王小明已在使用租多啦。新增後，對方就會看到這份租約。");
    if (process.env.MGT204_SHOTS) await page.screenshot({ path: `${process.env.MGT204_SHOTS}/add-existing.png` });
    await page.getByTestId("cotenant-search").fill("李");
    await expect(page.getByTestId("cotenant-joins")).toHaveCount(0);
    await page.getByTestId("cotenant-option").click();
    await save(page).click();
    assert.deepEqual(await calls(page, "add"), [{ leaseId: LEASE, idempotencyKey: KEY, contactId: B, confirmedJoined: false }]);
    await answer(page, { state: "joins", name: "李小華" });
    await expect(page.getByTestId("cotenant-joins")).toHaveText("李小華已在使用租多啦。新增後，對方就會看到這份租約。");
    await save(page).click();
    assert.equal((await calls(page, "add") as { confirmedJoined?: boolean }[])[1].confirmedJoined, true);
    await answer(page, { state: "exists", name: "李小華" });
    await expect(page.getByRole("alert")).toHaveText("李小華已經是這份租約的租客。");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(add(page)).toBeFocused();
    await page.close();
  });

  await t.test("removing: the invitation is named only when there is one; who joined meanwhile stays", async () => {
    const page = await open({ remove: true, invited: true });
    await page.getByRole("button", { name: "移除 王小明" }).click();
    const dialog = page.getByRole("dialog", { name: "將王小明移出這份租約？" });
    await expect(dialog.getByText("這份租約的邀請連結會失效。王小明的資料會保留在「租客」。")).toBeVisible();
    if (process.env.MGT204_SHOTS) await page.screenshot({ path: `${process.env.MGT204_SHOTS}/remove.png` });
    await page.getByTestId("cotenant-remove-save").dblclick();
    assert.deepEqual(await calls(page, "remove"), [{ leaseId: LEASE, contactId: A, idempotencyKey: KEY }]);
    await answer(page, { state: "joined", name: "王小明" });
    await expect(page.getByRole("alert")).toHaveText("王小明已加入，無法移除。");
    await page.close();
    const plain = await open({ remove: true, invited: false });
    await plain.getByRole("button", { name: "移除 王小明" }).click();
    await expect(plain.getByText("王小明的資料會保留在「租客」。", { exact: true })).toBeVisible();
    await plain.close();
  });
});
